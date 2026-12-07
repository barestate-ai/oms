import {
  methods,
  type AgentContext,
  type ClientCapabilities,
  type CreateTerminalResponse,
  type TerminalOutputResponse,
  type WaitForTerminalExitResponse,
} from '@agentclientprotocol/sdk';
import type { ClientIo, ClientLaunch } from '@oms/engine';

type TerminalMap = Map<string, string>;

const sessionIdOf = (id: string | (() => string)): string => (typeof id === 'function' ? id() : id);

/** Editor-backed file and terminal IO. commandGuard is present even when the client has no capabilities. */
export function createClientIo(
  ctx: AgentContext,
  sessionId: string | (() => string),
  caps: ClientCapabilities,
  terminals: TerminalMap,
  commandGuard: NonNullable<ClientIo['guardCommand']>,
  /** Called once the editor terminal exists, so the tool call can show it while the command runs. */
  onTerminal?: (toolCallId: string, terminalId: string) => void,
): ClientIo {
  const id = () => sessionIdOf(sessionId);
  const io: ClientIo = { guardCommand: commandGuard };

  if (caps.fs?.readTextFile) {
    io.readTextFile = async (path, signal) => {
      const response = await ctx.request(
        methods.client.fs.readTextFile,
        { sessionId: id(), path },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      return response.content;
    };
  }
  if (caps.fs?.writeTextFile) {
    io.writeTextFile = async (path, content, signal) => {
      await ctx.request(
        methods.client.fs.writeTextFile,
        { sessionId: id(), path, content },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
    };
  }
  if (caps.terminal) {
    io.launch = async (run: ClientLaunch) => {
      const environment = Object.entries(run.env).map(([name, value]) => `${name}=${value}`);
      const argv = ['/usr/bin/env', '-i', ...environment, ...run.argv];
      const created = await ctx.request<CreateTerminalResponse>(
        methods.client.terminal.create,
        {
          sessionId: id(),
          command: argv[0]!,
          args: argv.slice(1),
          cwd: run.cwd,
          env: Object.entries(run.env).map(([name, value]) => ({ name, value })),
          ...(run.outputByteLimit !== undefined ? { outputByteLimit: run.outputByteLimit } : {}),
        },
        { cancellationSignal: run.signal, stopWaitingOnCancel: true },
      );
      const terminalId = created.terminalId;
      if (run.toolCallId) {
        terminals.set(run.toolCallId, terminalId);
        onTerminal?.(run.toolCallId, terminalId);
      }
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const wait = ctx.request<WaitForTerminalExitResponse>(
        methods.client.terminal.waitForExit,
        { sessionId: id(), terminalId },
        { cancellationSignal: run.signal, stopWaitingOnCancel: true },
      );
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(1, run.timeoutMs));
      });
      try {
        const first = await Promise.race([wait.then(() => 'exit' as const), timeout]);
        if (first === 'timeout') {
          timedOut = true;
          await ctx.request(methods.client.terminal.kill, { sessionId: id(), terminalId }).catch(() => {});
          await wait.catch(() => {});
        }
      } catch (error) {
        if (!run.signal?.aborted) throw error;
        await ctx.request(methods.client.terminal.kill, { sessionId: id(), terminalId }).catch(() => {});
      } finally {
        if (timer) clearTimeout(timer);
      }
      const out = await ctx
        .request<TerminalOutputResponse>(methods.client.terminal.output, { sessionId: id(), terminalId })
        .catch(() => ({ output: '', truncated: false, exitStatus: undefined }));
      await ctx.request(methods.client.terminal.release, { sessionId: id(), terminalId }).catch(() => {});
      return {
        exitCode: out.exitStatus?.exitCode ?? null,
        signal: out.exitStatus?.signal ?? null,
        output: out.output,
        truncated: out.truncated,
        timedOut,
      };
    };
  }
  return io;
}

export async function releaseClientTerminals(
  ctx: AgentContext | undefined,
  sessionId: string,
  terminals: TerminalMap,
): Promise<void> {
  if (!ctx) return;
  const ids = new Set(terminals.values());
  terminals.clear();
  await Promise.all(
    [...ids].map(async (terminalId) => {
      await ctx.request(methods.client.terminal.kill, { sessionId, terminalId }).catch(() => {});
      await ctx.request(methods.client.terminal.release, { sessionId, terminalId }).catch(() => {});
    }),
  );
}
