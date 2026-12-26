import type {
  AgentSession,
  AgentSessionRuntime,
  ExtensionFactory,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { EvaluateResult, Evaluator, TaskContract } from '@oms/contract';
import type { BudgetCaps, BudgetLedger, ExecutionMode } from '@oms/core';
import type { SandboxResult } from '@oms/sandbox';
import type { Task, Workspace } from '../workspace/index.ts';
import type { ChainControls } from './chain.ts';
import type { ChatFolder } from './chat-folder.ts';
import type { NativeChatControls } from './claude-code.ts';
import type { EdgeCheckSummary } from './edge-check.ts';
import type { Helpers } from './helpers/index.ts';
import type { HostApproval, HostApprovalPolicy, HostTrust } from './host-approval.ts';
import type { CommitAttributionSource } from './git-identity.ts';
import type { KnowledgeConfig } from './knowledge-service.ts';
import type { OmsAccountControls } from './oms-account.ts';
import type { ProviderControls } from './provider-controls.ts';
import type { HarnessSettingsControls } from './settings-controls.ts';
import type { TaskFileAccess } from './task-files.ts';
import type { TaskTerminal } from './task-terminal.ts';
import type { WebConfig, WebSearchControls, WebUsage } from './web.ts';

export interface HarnessEnvironment {
  backend?: 'host' | 'docker';
  binary: string;
  image: string;
  forwarderImage: string;
  buildProfile?: boolean;
  /** Trusted lockfile checkout; never discovered from contender workspaces. */
  dependencies?: string;
}
export interface HarnessTaskDefinition {
  contract: TaskContract;
  verifierPaths: string[];
  codePaths: string[];
  snapshotPath?: string;
  testTimeoutMs?: number;
}
export interface ClientIo {
  /** Absolute path inside the session root; returns the editor's buffer text. */
  readTextFile?(path: string, signal?: AbortSignal): Promise<string>;
  writeTextFile?(path: string, content: string, signal?: AbortSignal): Promise<void>;
  /** Runs one fully prepared host argv (already Seatbelt-wrapped when the sandbox is on) in the editor's terminal. */
  launch?(run: ClientLaunch): Promise<ClientLaunchResult>;
  /** Approves a shell command before the host approval policy, including helper lanes and YOLO sessions. */
  guardCommand?(
    request: { command: string; toolCallId?: string; requester?: string },
    signal?: AbortSignal,
  ): Promise<boolean>;
}
export interface ClientLaunch {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  toolCallId?: string;
  onOutput?: (chunk: string) => void;
  outputByteLimit?: number;
}
export interface ClientLaunchResult {
  exitCode: number | null;
  signal?: string | null;
  output: string;
  truncated: boolean;
  timedOut?: boolean;
}

export interface BenchmarkProgressState {
  startedMs?: number;
  actionsUsed?: number;
  submissionsLeft?: number;
  secondsLeft?: number;
  budgetReadMs?: number;
  lastSubmissionMs?: number;
}

/** Responses reasoning summaries accepted by the subscription parity payload override. */
export type ResponsesReasoningSummary = 'none' | 'auto' | 'concise' | 'detailed';

/** What a pinned task session and a folder chat are opened with alike. */
export interface CommonSessionOptions {
  environment: HarnessEnvironment;
  hostApprovalPolicy?: HostApprovalPolicy;
  /** A folder chat's trust; pinned tasks and headless runs never set it and keep asking. */
  hostTrust?: HostTrust;
  caps: BudgetCaps;
  maxOutputTokens: number;
  /** Trusted text-only local transport bound; omitted in normal sessions. */
  maxInputTokens?: number;
  /** Benchmark runner only: bounded ChatGPT-subscription calls are not held to the API-dollar cap (they cost no API credit). */
  subscriptionSpendExempt?: boolean;
  executionMode?: ExecutionMode;
  /** Opt-in model/user command previews and session-scoped read_log; never verifier output. */
  outputMode?: 'head-tail';
  /** Benchmark runner only: an already-admitted final provider stream may finish this far after the logical wall cap so its usage receipt can settle. New provider dispatches still stop at caps.wallClockMs. */
  wallClockCompletionGraceMs?: number;
  /** Trusted launcher metadata recorded for benchmark comparability; never repository-discovered. */
  engineCommit?: string;
  /** Trusted clock injection for deterministic execution-window tests. */
  clock?: () => number;
  sessionId?: string;
  /** Trusted host/test injection, never repository-discovered executable code. */
  modelRuntime?: ModelRuntime;
  model?: Model<Api>;
  modelSelection?: { provider: string; id: string };
  /** Trusted host configuration for the Solana knowledge service, for the benchmark harness. Absent: the session uses
   * OMS_KNOWLEDGE_URL plus OMS_KNOWLEDGE_TOKEN when both are set, else the signed-in OMS account, else the tools are hidden. */
  knowledge?: KnowledgeConfig;
  /** The look-it-up nudge in the system prompt. Defaults on whenever a knowledge credential exists; false turns it off. */
  knowledgeHint?: boolean;
  /** The Co-Authored-By trailer rule for commits the agent creates. Defaults on; false removes it. */
  coAuthorTrailer?: boolean;
  /** Trusted CLI-shared-session attribution, read again for each turn and command. Never repository-controlled. */
  commitAttribution?: CommitAttributionSource;
  /** The search_docs rule and the top task-matched doc snippets in the first user turn (headless). Defaults on whenever a knowledge credential exists. */
  knowledgeInject?: boolean;
  /** Trusted RPC endpoint for chain reads and command environments. Absent means the session's local Surfpool. */
  chainRpcUrl?: string;
  /** Benchmark runner diagnostic only: disable measured-submit RPC simulation while keeping strict wire validation. Default true. */
  benchmarkSimulationPreflight?: boolean;
  /** Benchmark runner only: Responses reasoning summary override; `none` omits the optional provider field. */
  reasoningSummary?: ResponsesReasoningSummary;
  /** Trusted per-task inference gateway. Absent means the provider's normal transport and credentials. */
  modelProxy?: { baseUrl: string; token: string };
  /** Web access (web_search, web_fetch, Solana MCP), host-side. Absent means the tools do not exist: the bench never sets it. */
  web?: WebConfig;
  /** Optional repetition-guard override; benchmark contenders exempt real submissions but still guard read-only repeats. */
  toolCallRepetition?: { threshold?: number; window?: number; exemptSubmissions?: boolean };
  /** Benchmark runner only: measured-action cells use the adaptive scoreboard and clock-pace procedure. */
  cappedWorkRules?: 'standard' | 'benchmark';
  /** Benchmark-only mutable progress shared by the measured submission wrapper and stall guard. */
  benchmarkProgress?: BenchmarkProgressState;
  /** Trusted editor integration: file buffers and terminal launches stay host-side and are never repository-discovered. */
  clientIo?: ClientIo;
}
export interface HarnessSessionOptions extends CommonSessionOptions {
  workspace: Workspace;
  task: Task;
  /** Stop the run at a successful propose_done: the verifier answers next, with no closing model reply (headless). */
  endRunOnProposal?: boolean;
  /** Hold the first propose_done on a program change for a bounded edge-case pass (A3). Off by default. */
  edgeCheck?: boolean;
  /** Headless no-progress continuations before stopping; Infinity disables that benchmark-hostile guard. */
  maxNoProgressTurns?: number;
  /** Benchmark-only mutable external state: do not reuse verifier evidence keyed only by immutable workspace bytes. */
  disableVerifierCache?: boolean;
  /** Benchmark runner only: many premature proposals must not permanently block a long-running score task. */
  maxReopen?: number;
  /** Benchmark runner only: verify measured_submit_tx, benchmark RPC, web search, knowledge MCP and Docker egress before Turn 0. */
  failClosedStartup?: boolean;
}
export interface HarnessVerification {
  itemId: string;
  result: EvaluateResult;
}
/** What every live session offers, whether it is a pinned task or a folder chat. */
export interface SessionCore extends ProviderControls {
  nativeChat?: NativeChatControls;
  /** The folder the agent edits. */
  root: string;
  runtime: AgentSessionRuntime;
  session: AgentSession;
  /** Exact leading prompt after session hook additions, once the first model turn has started. */
  effectiveSystemPrompt(): string | undefined;
  /** The hook-augmented leading prompt the first turn would use now, including before any dispatch. */
  plannedSystemPrompt(): string;
  budget: BudgetLedger;
  settings: HarnessSettingsControls;
  account: OmsAccountControls;
  runCommand(command: string, signal?: AbortSignal): Promise<SandboxResult>;
  files: TaskFileAccess;
  startTerminal(columns: number, rows: number): Promise<TaskTerminal>;
  setHostApproval?(approve: HostApproval | undefined): void;
  /** Present only when the session was opened with `web`; `set` is the `/web on|off` switch. */
  web?: { enabled(): boolean; set(on: boolean): void; usage(): WebUsage; search: WebSearchControls };
  /** The task's local Surfpool, for chain commands (never another network). */
  chain?: ChainControls;
  /** decode_error text for a program error code; throws when no knowledge credential exists. */
  knowledge: {
    decodeError(code: string, program?: string, signal?: AbortSignal): Promise<string>;
    /** The credential the knowledge tools use right now, read on each call. */
    config(): KnowledgeConfig | undefined;
  };
  close(): Promise<void>;
}
/** A conversation that works in place in the user's folder, with no pinned task, verifier or proposal tool. */
export interface ChatSession extends SessionCore {
  kind: 'chat';
  folder: ChatFolder;
  /** Helper agents: the ones that can be started, and the ones that ran in this conversation. */
  helpers: Helpers;
  /** YOLO: commands run without asking and without the sandbox. */
  yolo: { enabled(): boolean; set(on: boolean): void };
}
export interface ChatSessionOptions extends CommonSessionOptions {
  folder: ChatFolder;
  /** Cancels runtime startup, before ownership passes to the caller. */
  startupSignal?: AbortSignal;
  /** Where OMS keeps this folder's state: `<stateRoot>/folders/<key>`. */
  stateRoot: string;
  /** Start with YOLO on. */
  yolo?: boolean;
  /** Let multiple threads in this process share the folder lease; other processes remain excluded. */
  shareProcessLease?: boolean;
  /** Trusted host injection from the launching CLI; never repository-discovered. They load after the built-in extensions. */
  extensions?: readonly ExtensionFactory[];
  /** The tools those extensions register. The session's tool list drops any tool it does not name (`*` patterns allowed). */
  extensionTools?: readonly string[];
}
export type OmsSession = HarnessSession | ChatSession;
export interface HarnessSession extends SessionCore {
  kind: 'task';
  workspace: Workspace;
  task: Task;
  evaluator: Evaluator;
  verify(itemId?: string): Promise<HarnessVerification>;
  /** Present only when the session was opened with `edgeCheck`. */
  edgeCheck?: { summary(): EdgeCheckSummary };
}
