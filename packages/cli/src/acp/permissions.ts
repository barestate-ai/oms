import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { ChatSession } from '@oms/engine';
import type { ApprovalRequest, Approver } from '../connectors/extension.ts';

type HostApproval = NonNullable<Parameters<NonNullable<ChatSession['setHostApproval']>>[0]>;
type HostApprovalRequest = Parameters<HostApproval>[0];

export type AskPermission = (req: RequestPermissionRequest, signal?: AbortSignal) => Promise<RequestPermissionResponse>;

/** Whether command text or JSON input is aimed at Solana mainnet. */
export function touchesMainnet(text: string): boolean {
  const lower = text.toLowerCase();
  if (/mainnet(?:-beta)?/.test(lower)) return true;
  if (/api\.mainnet-beta\.solana\.com|mainnet\.helius-rpc\.com/.test(lower)) return true;
  if (/(?:^|\s)-u\s*m(?:\s|$)/.test(lower)) return true;
  if (/--(?:url|cluster)(?:\s+|=)(?:m|mainnet)(?:\s|$)/.test(lower)) return true;
  if (/provider\.cluster(?:\s*=\s*|\s+)(?:m|mainnet)(?:\s|$)/.test(lower)) return true;
  return false;
}

const allowOnce: PermissionOption = { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' };
const allowAlways: PermissionOption = {
  optionId: 'allow_always',
  name: 'Allow for this session',
  kind: 'allow_always',
};
const rejectOnce: PermissionOption = { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' };

const textBlock = (text: string) => ({ type: 'content' as const, content: { type: 'text' as const, text } });
const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
};

export function createPermissionGate(o: {
  /** A getter when the gate is made before the session it guards has an id. */
  sessionId: string | (() => string);
  ask: AskPermission;
  note: (line: string) => void;
}): {
  hostApproval: HostApproval;
  connectorApprover: Approver;
  /** Mainnet tools on the main session: solana_rpc and MCP tools. */
  mainnetGuard: ExtensionFactory;
  /** Every shell command, helpers' included, through the engine's ClientIo.guardCommand. */
  commandGuard(
    request: { command: string; toolCallId?: string; requester?: string },
    signal?: AbortSignal,
  ): Promise<boolean>;
  cancelAll(): void;
} {
  let nextId = 0;
  const pending = new Set<AbortController>();

  async function askOnce(request: {
    title: string;
    body: string[];
    rawInput: unknown;
    session: boolean;
    toolCallId?: string;
    name?: string;
    signal?: AbortSignal;
  }): Promise<boolean | 'session'> {
    const controller = new AbortController();
    pending.add(controller);
    const abort = () => controller.abort(request.signal?.reason ?? new Error('Cancelled'));
    if (request.signal?.aborted) abort();
    else request.signal?.addEventListener('abort', abort, { once: true });
    const options = [allowOnce, ...(request.session ? [allowAlways] : []), rejectOnce];
    const permissionRequest: RequestPermissionRequest = {
      sessionId: typeof o.sessionId === 'function' ? o.sessionId() : o.sessionId,
      toolCall: {
        toolCallId: request.toolCallId ?? `perm-${++nextId}`,
        title: request.title,
        kind: 'execute',
        status: 'pending',
        rawInput: request.rawInput,
        content: [textBlock(request.body.filter(Boolean).join('\n'))],
        ...(request.name ? { name: request.name } : {}),
      },
      options,
    };
    const cancelled = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason ?? new Error('Cancelled')), {
        once: true,
      });
    });
    try {
      const response = await Promise.race([o.ask(permissionRequest, controller.signal), cancelled]);
      if (response.outcome.outcome !== 'selected') return false;
      if (response.outcome.optionId === 'allow_once') return true;
      if (response.outcome.optionId === 'allow_always' && request.session) return 'session';
      return false;
    } catch {
      return false;
    } finally {
      request.signal?.removeEventListener('abort', abort);
      pending.delete(controller);
    }
  }

  async function hostApprovalInner(request: HostApprovalRequest, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    const mainnet = touchesMainnet(request.command);
    const first = request.command.split('\n', 1)[0] || request.command;
    return askOnce({
      title: `${mainnet ? 'Mainnet: ' : ''}Run ${first}`,
      body: [
        request.command,
        ...(request.reasons.length ? ['', 'Reasons:', ...request.reasons.map((reason: string) => `- ${reason}`)] : []),
        ...(request.requester ? ['', `Requested by: ${request.requester}`] : []),
      ],
      rawInput: request,
      session: !mainnet,
      name: 'bash',
      signal,
    });
  }

  const hostApproval: HostApproval = async (request, signal) => {
    try {
      return await hostApprovalInner(request, signal);
    } catch {
      return false;
    }
  };

  const connectorApprover: Approver = async (request: ApprovalRequest, signal) => {
    try {
      if (signal?.aborted) return false;
      const mainnet = touchesMainnet(
        [request.connector, request.label, request.action, request.summary, request.headline, request.detail]
          .filter(Boolean)
          .join('\n'),
      );
      return await askOnce({
        title: `${mainnet ? 'Mainnet: ' : ''}${request.label}: ${request.action}`,
        body: [
          request.summary,
          ...(request.headline ? ['', request.headline] : []),
          ...(request.detail ? ['', request.detail] : []),
        ],
        rawInput: request,
        session: request.sessionAllowable && !mainnet,
        name: String(request.connector),
        signal,
      });
    } catch {
      return false;
    }
  };

  const mainnetGuard: ExtensionFactory = (api) => {
    api.on('tool_call', async (event, ctx) => {
      try {
        const input = (event.input ?? {}) as Record<string, unknown>;
        // Shell commands are guarded in the engine (commandGuard), where helper agents' commands pass too.
        const isSolanaRpc = event.toolName === 'solana_rpc' && input.cluster === 'mainnet';
        const isMcp = event.toolName.startsWith('mcp__') && touchesMainnet(json(input));
        if (!isSolanaRpc && !isMcp) return undefined;
        const subject = `${event.toolName} ${json(input)}`;
        const approved = await askOnce({
          title: `Mainnet: ${subject.split('\n', 1)[0]}`,
          body: [
            'This action touches Solana mainnet.',
            '',
            subject,
            '',
            'Mainnet actions are never approved for the whole session.',
          ],
          rawInput: { tool: event.toolName, input },
          session: false,
          toolCallId: event.toolCallId,
          name: event.toolName,
          signal: ctx.signal,
        });
        if (approved) return undefined;
        o.note('The user did not approve this mainnet action.');
        return { block: true, reason: 'The user did not approve this mainnet action.' };
      } catch {
        return { block: true, reason: 'The user did not approve this mainnet action.' };
      }
    });
  };

  const commandGuard = async (
    request: { command: string; toolCallId?: string; requester?: string },
    signal?: AbortSignal,
  ): Promise<boolean> => {
    try {
      if (!touchesMainnet(request.command)) return true;
      return (
        (await askOnce({
          title: `Mainnet: ${request.command.split('\n', 1)[0]}`,
          body: [
            'This command touches Solana mainnet.',
            '',
            request.command,
            ...(request.requester ? ['', `Requested by: ${request.requester}`] : []),
            '',
            'Mainnet actions are never approved for the whole session.',
          ],
          rawInput: { command: request.command },
          session: false,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
          name: 'bash',
          signal,
        })) === true
      );
    } catch {
      return false;
    }
  };

  return {
    hostApproval,
    connectorApprover,
    mainnetGuard,
    commandGuard,
    cancelAll() {
      for (const controller of [...pending]) controller.abort(new Error('Session cancelled'));
    },
  };
}
