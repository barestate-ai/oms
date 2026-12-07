import { readFile } from 'node:fs/promises';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  agent,
  ndJsonStream,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type ClientCapabilities,
  type ContentBlock,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk';
import {
  configuredBackend,
  createChatSession,
  defaultHarnessEnvironment,
  omsCommand,
  resolveChatFolder,
  assertWritable,
  type ChatSession,
  type HarnessEnvironment,
} from '@oms/engine';
import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import { parseLaunchOptions } from '../harness.ts';
import { createConnectors, type Connectors } from '../connectors/runtime.ts';
import { mcpToolPrefix } from '../connectors/mcp.ts';
import { webSetting } from '../interactive.ts';
import { accountControls } from '../account-command.ts';
import { openInBrowser } from '../tui/open-url.ts';
import { cleanOutput } from './clean.ts';
import { createEventMapper, replayMessages, toolKind as mapToolKind } from './events.ts';
import { createPlanExtension, PLAN_TOOL_NAME } from './plan-tool.ts';
import { createPermissionGate, type AskPermission } from './permissions.ts';
import { availableCommands, runSlashCommand } from './commands.ts';
import { createClientIo, releaseClientTerminals } from './client-io.ts';

export interface AcpDeps {
  folder: string;
  stateRoot: string;
  prepare?: (environment: HarnessEnvironment, signal?: AbortSignal) => Promise<void>;
  environment?: HarnessEnvironment;
  start?: typeof createChatSession;
  input?: Readable;
  output?: Writable;
  error?: (line: string) => void;
  signal?: AbortSignal;
}

interface SessionState {
  chat: ChatSession;
  connectors?: Connectors;
  cwd: string;
  cancelled: boolean;
  unsubscribe?: () => void;
  busy: boolean;
  gate: ReturnType<typeof createPermissionGate>;
  terminals: Map<string, string>;
  mapper: ReturnType<typeof createEventMapper>;
  promptAbort?: AbortController;
}

const asText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'text' in value && typeof (value as { text?: unknown }).text === 'string')
    return (value as { text: string }).text;
  return '';
};

export function promptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'resource_link') parts.push(`${block.name || block.uri}: ${block.uri}`);
    else if (block.type === 'resource') {
      const resource = block.resource as { uri?: string; text?: string; blob?: string };
      parts.push(`Resource ${resource.uri ?? 'embedded'}:\n${resource.text ?? resource.blob ?? ''}`);
    } else if (block.type === 'image') parts.push(`[image ${block.mimeType ?? ''}]`);
  }
  return parts.filter(Boolean).join('\n\n');
}

export const toolKind = mapToolKind;

const confined = (path: string, root: string): boolean => {
  const full = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const base = resolve(root);
  return full === base || full.startsWith(base + sep);
};

const version = (): string => {
  const installRoot = new URL('../../../../', import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL('package.json', installRoot), 'utf8')) as {
    releaseVersion?: string;
    version?: string;
  };
  return pkg.releaseVersion ?? pkg.version ?? '0';
};

export class OmsAcpAgent {
  readonly sessions = new Map<string, SessionState>();
  clientCapabilities: ClientCapabilities = {};
  public ctx?: AgentContext;
  private readonly deps: AcpDeps;

  constructor(deps: AcpDeps) {
    this.deps = deps;
  }

  note(line: string): void {
    (this.deps.error ?? ((text) => process.stderr.write(`${text}\n`)))(line);
  }

  update(sessionId: string, update: SessionUpdate): void {
    void this.ctx?.notify(methods.client.session.update, { sessionId, update }).catch(() => {});
  }

  async initialize(params: { clientCapabilities?: ClientCapabilities }) {
    this.clientCapabilities = params.clientCapabilities ?? {};
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'oms', title: 'Oh My Sol', version: version() },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [
        { id: 'oms-login', name: 'Sign in to Oh My Sol', description: 'Device login in your browser' },
        ...(this.clientCapabilities.auth?.terminal
          ? [
              {
                type: 'terminal' as const,
                id: 'oms-login-terminal',
                name: 'Sign in to Oh My Sol (terminal)',
                args: ['login'],
              },
            ]
          : []),
      ],
    };
  }

  async authenticate(_params: unknown): Promise<void> {
    const signal = this.deps.signal ?? new AbortController().signal;
    const controls = accountControls(this.deps.stateRoot, signal);
    await controls.login(
      {
        showDevice: ({ verificationUri, userCode }) => {
          this.note(`Open ${verificationUri} and enter the code ${userCode}\nWaiting for approval…`);
          openInBrowser(verificationUri, { failed: () => this.note(`Open ${verificationUri} in your browser.`) });
        },
        notice: (text) => this.note(text),
      },
      signal,
    );
    if (controls.snapshot().state !== 'signed-in') throw new Error('Oh My Sol sign-in did not complete');
  }

  async sessionOptions(cwd: string, sessionId?: string) {
    process.env.PI_OFFLINE = '1';
    const launch = parseLaunchOptions([], [], []);
    const environment = this.deps.environment ?? defaultHarnessEnvironment(undefined, configuredBackend(undefined));
    await this.deps.prepare?.(environment, this.deps.signal);
    return {
      folder: resolveChatFolder(cwd, { stateRoot: this.deps.stateRoot }),
      stateRoot: this.deps.stateRoot,
      environment,
      shareProcessLease: true,
      caps: launch.caps,
      maxOutputTokens: launch.maxOutputTokens,
      executionMode: launch.executionMode,
      web: { enabled: webSetting(this.deps.stateRoot) === 'on' },
      ...(sessionId ? { sessionId } : {}),
      ...(this.deps.signal ? { startupSignal: this.deps.signal } : {}),
    };
  }

  private clientServers(mcpServers: unknown[]): any[] {
    return mcpServers.flatMap((server): any[] => {
      const s = server as Record<string, unknown>;
      const name = String(s.name ?? 'client');
      const headers = Object.fromEntries(
        Array.isArray(s.headers) ? (s.headers as { name: string; value: string }[]).map((h) => [h.name, h.value]) : [],
      );
      if (typeof s.command === 'string')
        return [
          {
            name,
            source: 'acp-client',
            scope: 'extension' as const,
            config: {
              type: 'stdio' as const,
              command: s.command,
              args: Array.isArray(s.args) ? s.args.map(String) : [],
              env: Object.fromEntries(
                Array.isArray(s.env) ? (s.env as { name: string; value: string }[]).map((v) => [v.name, v.value]) : [],
              ),
              exposure: 'direct' as const,
            },
          },
        ];
      if (s.type === 'sse') {
        this.note(`MCP server ${name}: SSE is not supported by this ACP adapter; skipping.`);
        return [];
      }
      if (typeof s.url === 'string')
        return [
          {
            name,
            source: 'acp-client',
            scope: 'extension' as const,
            config: { type: 'http' as const, url: s.url, headers, exposure: 'direct' as const },
          },
        ];
      return [];
    });
  }

  /** Conversations whose runtime is still starting, so a second load of one waits instead of opening a competing writer. */
  private readonly opening = new Map<string, Promise<SessionState>>();

  async openSession(cwd: string, requestedSessionId?: string, mcpServers: unknown[] = []): Promise<SessionState> {
    if (!requestedSessionId) return this.startSession(cwd, undefined, mcpServers);
    for (let pending = this.opening.get(requestedSessionId); pending; pending = this.opening.get(requestedSessionId))
      await pending.catch(() => {});
    const start = this.startSession(cwd, requestedSessionId, mcpServers);
    this.opening.set(requestedSessionId, start);
    const settled = () => {
      if (this.opening.get(requestedSessionId) === start) this.opening.delete(requestedSessionId);
    };
    start.then(settled, settled);
    return start;
  }

  private async startSession(
    cwd: string,
    requestedSessionId?: string,
    mcpServers: unknown[] = [],
  ): Promise<SessionState> {
    if (!this.ctx) throw new Error('ACP client connection is not ready');
    const options = await this.sessionOptions(cwd, requestedSessionId);
    if (requestedSessionId) {
      const existing = this.sessions.get(requestedSessionId);
      if (existing) {
        if (existing.cwd !== options.folder.path)
          throw RequestError.invalidParams({ sessionId: requestedSessionId }, 'Session belongs to a different project');
        return existing;
      }
    }
    const connectors = createConnectors({ stateRoot: this.deps.stateRoot, folder: options.folder.path });
    let sessionId = requestedSessionId ?? '';
    const terminals = new Map<string, string>();
    const ask: AskPermission = (req, signal) =>
      this.ctx!.request(methods.client.session.requestPermission, req, {
        cancellationSignal: signal,
        stopWaitingOnCancel: true,
      });
    const servers = this.clientServers(mcpServers);
    const gate = createPermissionGate({
      sessionId: () => sessionId,
      ask,
      note: (line) => this.note(line),
      clientMcpServers: servers.map((server) => String(server.name)),
    });
    let mapperRef: ReturnType<typeof createEventMapper> | undefined;
    const clientIo = createClientIo(
      this.ctx,
      () => sessionId,
      this.clientCapabilities,
      terminals,
      gate.commandGuard,
      (toolCallId, terminalId) => mapperRef?.terminal(toolCallId, terminalId),
    );
    const emit = (update: SessionUpdate) => sessionId && this.update(sessionId, update);
    const extensions = [
      ...connectors.extensions,
      gate.mainnetGuard,
      createPlanExtension((entries) => emit({ sessionUpdate: 'plan', entries } as SessionUpdate)),
    ];
    if (servers.length)
      extensions.push(
        createMcpExtension({
          loadConfig: () => ({ servers, errors: [] }),
          openUrl: (url) => this.note(`MCP sign-in: ${url}`),
          updateConfig: () => {},
        }) as never,
      );
    let chat: ChatSession;
    try {
      chat = await (this.deps.start ?? createChatSession)({
        ...options,
        extensions,
        extensionTools: [
          ...connectors.extensionTools,
          PLAN_TOOL_NAME,
          ...servers.map((s) => `${mcpToolPrefix(s.name)}*`),
        ],
        clientIo,
      });
    } catch (error) {
      if (requestedSessionId) throw RequestError.resourceNotFound(requestedSessionId);
      throw error;
    }
    sessionId = chat.session.sessionManager.getSessionId();
    if (requestedSessionId && sessionId !== requestedSessionId) {
      await chat.close().catch(() => {});
      throw RequestError.resourceNotFound(requestedSessionId);
    }
    chat.setHostApproval?.(gate.hostApproval);
    connectors.setApprover(gate.connectorApprover);
    const state = {} as SessionState;
    const readFileForDiff = async (absPath: string): Promise<string | undefined> => {
      if (!confined(absPath, chat.root)) return undefined;
      try {
        assertWritable(chat.root, absPath);
      } catch {
        return undefined;
      }
      if (clientIo.readTextFile) return clientIo.readTextFile(absPath);
      return readFile(absPath, 'utf8').catch(() => undefined);
    };
    const mapper = createEventMapper({
      root: chat.root,
      emit,
      clean: cleanOutput,
      readFile: readFileForDiff,
      terminalFor: (toolCallId) => terminals.get(toolCallId),
    });
    mapperRef = mapper;
    Object.assign(state, { chat, connectors, cwd: chat.root, cancelled: false, busy: false, gate, terminals, mapper });
    state.unsubscribe = chat.session.subscribe((event) => mapper.handle(event));
    this.sessions.set(sessionId, state);
    return state;
  }

  private sendCommandsSoon(sessionId: string): void {
    setImmediate(() => {
      if (this.sessions.has(sessionId))
        this.update(sessionId, {
          sessionUpdate: 'available_commands_update',
          availableCommands: availableCommands(),
        } as SessionUpdate);
    });
  }

  async newSession(params: { cwd: string; mcpServers?: unknown[] }) {
    const state = await this.openSession(params.cwd, undefined, params.mcpServers ?? []);
    const sessionId = state.chat.session.sessionManager.getSessionId();
    this.sendCommandsSoon(sessionId);
    return { sessionId };
  }

  async loadSession(params: { sessionId: string; cwd: string; mcpServers?: unknown[] }) {
    const state = await this.openSession(params.cwd, params.sessionId, params.mcpServers ?? []);
    for (const update of replayMessages((state.chat.session.messages ?? []) as unknown[], {
      root: state.cwd,
      clean: cleanOutput,
    }))
      this.update(params.sessionId, update);
    this.sendCommandsSoon(params.sessionId);
    return {};
  }

  async prompt(params: { sessionId: string; prompt: ContentBlock[] }): Promise<{ stopReason: StopReason }> {
    const state = this.sessions.get(params.sessionId);
    if (!state) throw RequestError.resourceNotFound(params.sessionId);
    if (state.busy)
      throw RequestError.invalidParams({ sessionId: params.sessionId }, 'Session already has a prompt turn running');
    const text = promptText(params.prompt);
    state.busy = true;
    state.cancelled = false;
    const promptAbort = new AbortController();
    state.promptAbort = promptAbort;
    let reply: { stopReason?: string; errorMessage?: string } | undefined;
    const off = state.chat.session.subscribe((event) => {
      const e = event as Record<string, unknown>;
      if (e.type === 'message_end' && (e.message as { role?: string } | undefined)?.role === 'assistant')
        reply = e.message as { stopReason?: string; errorMessage?: string };
    });
    try {
      const slash = await runSlashCommand(text, {
        chat: state.chat,
        connectors: state.connectors,
        sessionId: params.sessionId,
        emit: (update) => this.update(params.sessionId, update),
        ask: (req, signal) =>
          this.ctx!.request(methods.client.session.requestPermission, req, {
            cancellationSignal: signal,
            stopWaitingOnCancel: true,
          }),
        signal: promptAbort.signal,
      });
      if (slash === 'handled') return { stopReason: 'end_turn' };
      const model = state.chat.session.model;
      if (!model || model.provider === 'unknown')
        throw RequestError.authRequired(
          undefined,
          `No model is set up. Run ${omsCommand()}, then /connect and /model.`,
        );
      await state.chat.session.prompt(text, { expandPromptTemplates: true });
      if (state.cancelled) return { stopReason: 'cancelled' };
      if (reply?.stopReason === 'error')
        throw RequestError.internalError(undefined, cleanOutput(reply.errorMessage ?? 'The model turn failed.'));
      const remaining = state.chat.budget.snapshot().remaining;
      if (remaining.tokens <= 0 || remaining.spendMicroUsd <= 0 || remaining.wallClockMs <= 0)
        return { stopReason: 'max_turn_requests' };
      if (reply?.stopReason === 'length') return { stopReason: 'max_tokens' };
      if (reply?.stopReason === 'refusal') return { stopReason: 'refusal' };
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (state.cancelled) return { stopReason: 'cancelled' };
      if (error instanceof RequestError) throw error;
      throw RequestError.internalError(undefined, cleanOutput(error instanceof Error ? error.message : String(error)));
    } finally {
      await state.mapper.flush().catch(() => {});
      off();
      state.promptAbort = undefined;
      state.busy = false;
    }
  }

  cancel(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.cancelled = true;
    state.promptAbort?.abort(new Error('Session cancelled'));
    state.gate.cancelAll();
    void state.chat.session.abort().catch(() => {});
    void state.chat.helpers.cancel().catch(() => {});
    void releaseClientTerminals(this.ctx, sessionId, state.terminals);
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.sessions.entries()].map(async ([id, state]) => {
        state.unsubscribe?.();
        await releaseClientTerminals(this.ctx, id, state.terminals);
        await state.chat.close().catch(() => {});
      }),
    );
    this.sessions.clear();
  }
}

export function createAcpApp(omsAgent: OmsAcpAgent) {
  return agent()
    .onRequest(methods.agent.initialize, ({ params }) => omsAgent.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => omsAgent.authenticate(params).then(() => ({})))
    .onRequest(methods.agent.session.new, ({ params, client: ctx }) => {
      omsAgent.ctx = ctx;
      return omsAgent.newSession(params);
    })
    .onRequest(methods.agent.session.load, ({ params, client: ctx }) => {
      omsAgent.ctx = ctx;
      return omsAgent.loadSession(params);
    })
    .onRequest(methods.agent.session.prompt, ({ params, client: ctx }) => {
      omsAgent.ctx = ctx;
      return omsAgent.prompt(params);
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => omsAgent.cancel(params.sessionId));
}

export async function runAcp(deps: AcpDeps): Promise<number> {
  mkdirSync(deps.stateRoot, { recursive: true, mode: 0o700 });
  const input = deps.input ?? process.stdin;
  let output = deps.output;
  const restore: Array<() => void> = [];
  if (!output) {
    const write = process.stdout.write.bind(process.stdout);
    output = new Writable({
      write(chunk, _encoding, callback) {
        void write(chunk, () => callback());
      },
    });
    const original = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: never[]) =>
      process.stderr.write(chunk as never, ...rest)) as never;
    restore.push(() => {
      process.stdout.write = original;
    });
    for (const key of ['log', 'info', 'debug'] as const) {
      const originalConsole = console[key];
      console[key] = console.error;
      restore.push(() => {
        console[key] = originalConsole;
      });
    }
  }
  const stream = ndJsonStream(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    Readable.toWeb(input) as ReadableStream<Uint8Array>,
  );
  const omsAgent = new OmsAcpAgent(deps);
  const connection = createAcpApp(omsAgent).connect(stream);
  deps.signal?.addEventListener('abort', () => connection.close(), { once: true });
  try {
    await connection.closed;
    await omsAgent.close();
    return deps.signal?.aborted ? 130 : 0;
  } finally {
    for (const undo of restore.reverse()) undo();
  }
}
