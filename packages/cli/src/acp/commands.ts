import type { AvailableCommand, SessionUpdate } from '@agentclientprotocol/sdk';
import type { ChatSession } from '@oms/engine';
import type { Connectors } from '../connectors/runtime.ts';
import { parseCommand } from '../tui/commands.ts';
import {
  prepareAccount,
  prepareAirdrop,
  prepareChain,
  prepareError,
  prepareProgram,
  prepareRewind,
  prepareTransaction,
} from '../tui/solana-commands.ts';
import type { Prepared } from '../tui/prepared.ts';
import { touchesMainnet, type AskPermission } from './permissions.ts';

const textBlock = (text: string) => ({ type: 'text' as const, text });
const toolText = (text: string) => ({ type: 'content' as const, content: textBlock(text) });
const clip = (text: string, length = 96) => (text.length <= length ? text : `${text.slice(0, length - 1)}…`);

export function availableCommands(): AvailableCommand[] {
  return [
    { name: 'chain', description: 'Local chain status' },
    { name: 'rewind', description: 'Reset the local chain', input: { hint: '[confirm]' } },
    { name: 'airdrop', description: 'Airdrop SOL on the local chain', input: { hint: '<address> [sol]' } },
    {
      name: 'account',
      description: 'Inspect a chain account',
      input: { hint: '[address] [--cluster devnet|mainnet]' },
    },
    { name: 'tx', description: 'Inspect a transaction', input: { hint: '<signature> [--cluster devnet|mainnet]' } },
    { name: 'program', description: 'Look up a program (offline)', input: { hint: '<name|id> [instruction]' } },
    { name: 'error', description: 'Decode a program error code', input: { hint: '<code> [program]' } },
    { name: 'web', description: 'Web access and search providers', input: { hint: 'on|off' } },
    { name: 'status', description: 'Model and budget' },
    { name: 'usage', description: 'Tokens, spend and time' },
  ];
}

function message(emit: (u: SessionUpdate) => void, text: string): void {
  emit({ sessionUpdate: 'agent_message_chunk', content: textBlock(text) });
}

async function confirm(
  ctx: { sessionId: string; ask: AskPermission; signal?: AbortSignal },
  title: string,
  detail: string,
  toolCallId: string,
): Promise<boolean> {
  try {
    const response = await ctx.ask(
      {
        sessionId: ctx.sessionId,
        toolCall: {
          toolCallId,
          title,
          kind: 'execute',
          status: 'pending',
          rawInput: detail,
          content: [toolText(detail)],
        },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      },
      ctx.signal,
    );
    return response.outcome.outcome === 'selected' && response.outcome.optionId === 'allow_once';
  } catch {
    return false;
  }
}

export async function runSlashCommand(
  text: string,
  ctx: {
    chat: ChatSession;
    connectors?: Connectors;
    sessionId: string;
    emit: (u: SessionUpdate) => void;
    ask: AskPermission;
    signal?: AbortSignal;
  },
): Promise<'handled' | 'not-a-command' | 'pass-to-model'> {
  const parsed = parseCommand(text.trim());
  if (!parsed) return 'not-a-command';
  const { name, argument } = parsed;
  const known = new Set(['chain', 'rewind', 'airdrop', 'account', 'tx', 'program', 'error', 'web', 'status', 'usage']);
  if (!known.has(name)) return 'pass-to-model';

  if (name === 'web') {
    const on = argument.trim().toLowerCase();
    if (on !== 'on' && on !== 'off') {
      message(ctx.emit, 'Usage: /web on|off');
      return 'handled';
    }
    ctx.chat.web?.set(on === 'on');
    message(ctx.emit, ctx.chat.web ? `Web access ${on === 'on' ? 'on' : 'off'}.` : 'This session has no web access.');
    return 'handled';
  }

  if (name === 'status' || name === 'usage') {
    const { used, remaining } = ctx.chat.budget.snapshot();
    const model = ctx.chat.session.model;
    const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
    const lines = [
      `Model: ${model && model.provider !== 'unknown' ? `${model.provider}/${model.id}` : 'not set up (run oms, then /connect and /model)'}`,
      `Used: ${used.tokens.toLocaleString('en-US')} tokens, ${usd(used.spendMicroUsd)}`,
      `Left: ${remaining.tokens.toLocaleString('en-US')} tokens, ${usd(remaining.spendMicroUsd)}, ${Math.max(0, Math.round(remaining.wallClockMs / 60_000))} min`,
    ];
    message(ctx.emit, (name === 'status' ? lines : [lines[1]!, lines[2]!, lines[0]!]).join('\n'));
    return 'handled';
  }
  const prepared = (): Prepared => {
    switch (name) {
      case 'chain':
        return prepareChain(argument, ctx.chat);
      case 'rewind':
        return prepareRewind('confirm', ctx.chat);
      case 'airdrop':
        return prepareAirdrop(argument, ctx.chat);
      case 'account':
        return prepareAccount(argument, ctx.chat, ctx.connectors);
      case 'tx':
        return prepareTransaction(argument, ctx.chat, ctx.connectors);
      case 'program':
        return prepareProgram(argument);
      case 'error':
        return prepareError(argument, ctx.chat);
      default:
        throw new Error('unreachable');
    }
  };

  const title = clip(`/${name}${argument ? ` ${argument}` : ''}`);
  const toolCallId = `cmd-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ctx.emit({
    sessionUpdate: 'tool_call',
    toolCallId,
    title,
    kind: 'execute',
    status: 'in_progress',
    rawInput: { command: text },
    content: [],
  });
  const fail = (text: string) => {
    ctx.emit({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [toolText(text)] });
    return 'handled' as const;
  };

  if (name === 'rewind') {
    const approved = await confirm(
      ctx,
      'Reset the local chain?',
      'This restarts the local chain from its starting state. Accounts, deployed programs and transactions made since this session started are lost; your files stay.',
      toolCallId,
    );
    if (!approved) return fail('The user did not approve resetting the local chain.');
  }
  if ((name === 'tx' || name === 'account') && touchesMainnet(argument)) {
    const approved = await confirm(
      ctx,
      `Mainnet: ${title}`,
      `This reads data from Solana mainnet.\n\n${title}`,
      toolCallId,
    );
    if (!approved) return fail('The user did not approve this mainnet action.');
  }

  const work = prepared();
  if (!work.ok) return fail(work.message);
  try {
    const output = await work.run(ctx.signal ?? new AbortController().signal);
    ctx.emit({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      content: [toolText(output?.text ?? 'Done')],
      ...(output ? { rawOutput: output } : {}),
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  return 'handled';
}
