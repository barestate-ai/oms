import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { omsBase, parseRunRecord, registerOmsCatalog, SEARCH_BACKENDS, type RunRecord } from '@oms/engine';
import type { ContenderModel } from './contenders.ts';
import type { CodexCredential } from './subscription.ts';
import { parseContender } from './matrix.ts';
import { isInklingModel, registerInklingProvider, TINKER_BASE_URL } from './inkling.ts';
import { runHarnessCommand } from '@oms/cli';

export interface OmsContenderRun {
  /** Cell id, for example `oms3-web:gpt-sol`. */
  contender: string;
  runIndex: number;
  selection: { provider: string; id: string };
  /** Explicit model metadata for the cell; the subscription path uses the SDK catalog entry instead. */
  modelDefinition?: ContenderModel;
  /** The ChatGPT (Codex) subscription login OMS signs in with; absent for the Claude Code cell, which owns its login. */
  subscriptionCredential?: CodexCredential;
  /** Claude Code cell: private home holding the staged, refresh-token-free `.claude/.credentials.json`. */
  claudeHome?: string;
  jsonOut: string;
  /** Engine checkout commit verified by the operator launch path; recorded without changing behavior. */
  engineCommit?: string;
  /** Headless `oms run` arguments other than provider, model and JSON output. */
  args: string[];
  /** Exact initial measured budget read from the benchmark environment before launch. */
  benchmarkProgress?: { submissionsLeft?: number; secondsLeft?: number; budgetReadMs?: number };
}

const CUSTOM_ONLINE_OMS_CELL = /^oms3-web:[a-z0-9][a-z0-9._-]*$/i;
const onlineLabelFor = (contender: string): 'web + Solana MCP' | undefined =>
  parseContender(contender)?.online ?? (CUSTOM_ONLINE_OMS_CELL.test(contender) ? 'web + Solana MCP' : undefined);

/**
 * The record's `online` label, from the contender id. An online cell launched without --web would carry the wrong label,
 * so it refuses before the run.
 */
export function onlineStamp(contender: string, args: readonly string[]): Pick<RunRecord, 'online'> {
  const online = onlineLabelFor(contender);
  if (Boolean(online) !== args.includes('--web'))
    throw new Error(`${contender} ${online ? 'needs' : 'must not get'} --web`);
  return online ? { online } : {};
}

/**
 * `--web` for the online OMS cell, on the hosted oms-search stack only: a bring-your-own search or fetch key in the environment would add
 * a backend the cell's label does not name, and a missing or non-loopback/https OMS_SEARCH_URL would leave web_search without one.
 * Credentials come from OMS_SEARCH_URL and OMS_SEARCH_TOKEN.
 */
export function omsWebArgs(contender: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!onlineLabelFor(contender)) return [];
  if (!env.OMS_SEARCH_TOKEN || !omsBase(env.OMS_SEARCH_URL)) {
    throw new Error(
      `${contender} needs OMS_SEARCH_TOKEN and an https: or loopback OMS_SEARCH_URL (the oms-search stack)`,
    );
  }
  const byok = SEARCH_BACKENDS.filter((backend) => backend.name !== 'oms' && env[backend.key]).map(
    (backend) => backend.key,
  );
  if (env.FIRECRAWL_API_KEY) byok.push('FIRECRAWL_API_KEY');
  const provider = env.OMS_SEARCH_PROVIDER?.trim().toLowerCase();
  if (provider && provider !== 'auto' && provider !== 'oms') byok.push('OMS_SEARCH_PROVIDER');
  if (byok.length) throw new Error(`${contender} searches through oms-search only; unset ${byok.join(', ')}`);
  return ['--web'];
}

/**
 * Knowledge MCP flags for an OMS benchmark cell. Online cells fail closed when OMS_KNOWLEDGE_TOKEN is missing
 * unless OMS_BENCH_ALLOW_NO_KNOWLEDGE=1 is explicitly set for an ablation run.
 */
export function omsKnowledgeArgs(contender: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const online = Boolean(onlineLabelFor(contender));
  if (!online) {
    return env.OMS_KNOWLEDGE_TOKEN ? ['--knowledge', '--knowledge-hint', '--knowledge-inject'] : [];
  }
  if (!env.OMS_KNOWLEDGE_TOKEN) {
    if (env.OMS_BENCH_ALLOW_NO_KNOWLEDGE === '1') return [];
    throw new Error(
      `${contender} requires OMS_KNOWLEDGE_TOKEN for online knowledge access (set OMS_BENCH_ALLOW_NO_KNOWLEDGE=1 only for ablations)`,
    );
  }
  if (env.OMS_KNOWLEDGE_URL && !omsBase(env.OMS_KNOWLEDGE_URL)) {
    throw new Error(`${contender} requires an https: or loopback OMS_KNOWLEDGE_URL`);
  }
  return ['--knowledge', '--knowledge-hint', '--knowledge-inject'];
}

const ANTHROPIC_CREDENTIAL_ENV = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK)/;

/** The cell that drives the installed Claude Code CLI as OMS's model. */
export const isClaudeCodeCell = (model: { provider: string }) => model.provider === 'claude-code';

/** A Claude Code cell runs on its staged subscription login only: no Anthropic key, token or third-party switch may exist in the environment. */
export function assertNoAnthropicCredential(env: NodeJS.ProcessEnv = process.env): void {
  const found = Object.keys(env).filter((key) => ANTHROPIC_CREDENTIAL_ENV.test(key) && env[key]);
  if (found.length)
    throw new Error(`The Claude Code cell must run with no Anthropic credential; unset ${found.join(', ')}`);
}

export interface OmsCellArgsInput {
  cell: string;
  model: ContenderModel;
  repo: string;
  stateRoot: string;
  taskId: string;
  surfpoolWrapper: string;
  wallMinutes: number;
  outputTokens: number;
  inputTokens: number;
}

/** Headless `oms run` arguments of a bench cell. Claude Code builds its own request, and Inkling is free-tier/provider-bounded, so neither gets a conservative local byte cap. */
export function omsCellArgs(o: OmsCellArgsInput, env: NodeJS.ProcessEnv = process.env): string[] {
  if (isClaudeCodeCell(o.model)) assertNoAnthropicCredential(env);
  return [
    '--sandbox',
    'docker',
    '--workspace',
    o.repo,
    '--state-root',
    o.stateRoot,
    '--task',
    o.taskId,
    '--minutes',
    String(o.wallMinutes),
    '--spend-usd',
    '4',
    '--output-tokens',
    String(o.outputTokens),
    ...(isClaudeCodeCell(o.model) || isInklingModel(o.model) ? [] : ['--input-tokens', String(o.inputTokens)]),
    '--tokens',
    '40000000',
    '--surfpool-binary',
    o.surfpoolWrapper,
    '--benchmark-mode',
    '--fail-closed-startup',
    ...omsWebArgs(o.cell, env),
    ...omsKnowledgeArgs(o.cell, env),
  ];
}

/** Assistant provider errors in a headless transcript that mean the model was throttled, not that the run scored zero. */
export function transcriptHitUsageLimit(path: string | null | undefined): boolean {
  if (!path || !existsSync(path)) return false;
  const lines = readFileSync(path, 'utf8').split('\n').reverse();
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const message = (JSON.parse(line) as { message?: { role?: string; errorMessage?: unknown } }).message;
      if (message?.role !== 'assistant') continue;
      return (
        typeof message.errorMessage === 'string' &&
        /rate.?limit|too many requests|usage.?limit|\b429\b/i.test(message.errorMessage)
      );
    } catch {
      // A partial final line is not evidence.
    }
  }
  return false;
}

/** Register a newly released subscription model by cloning the closest shipped catalog entry; the provider receives only the requested id. */
export function ensureContenderModel(runtime: ModelRuntime, definition: ContenderModel) {
  const existing = runtime.getModel(definition.provider, definition.id);
  if (existing) return existing;
  const template = runtime.getPhysicalModel(definition.provider, 'gpt-6.2-astra');
  if (!template || !runtime.getProvider(definition.provider)) return undefined;
  runtime.registerProvider(definition.provider, {
    ...runtime.getRegisteredProviderConfig(definition.provider),
    models: [
      ...runtime.getAllModels(definition.provider),
      {
        ...template,
        id: definition.id,
        name: definition.name,
        reasoning: definition.reasoning,
        ...(definition.thinkingLevelMap ? { thinkingLevelMap: definition.thinkingLevelMap } : {}),
        ...(definition.compat ? { compat: definition.compat } : {}),
        contextWindow: definition.contextWindow,
        maxTokens: definition.maxTokens,
        // The subscription cell settles at $0 only after admission; admission itself requires the catalog's priced shape.
        cost: template.cost,
      },
    ],
  });
  return runtime.getModel(definition.provider, definition.id);
}

/** Runs one OMS cell through the production headless path, signed in to the Codex or Claude Code subscription. */
export async function runOmsContender(o: OmsContenderRun): Promise<number> {
  const stamp = onlineStamp(o.contender, o.args);
  const scratch = mkdtempSync(join(tmpdir(), 'oms-contender-'));
  try {
    const authPath = join(scratch, 'auth.json');
    const claude = isClaudeCodeCell(o.selection);
    const inkling = isInklingModel(o.selection);
    if (!claude && !inkling && !o.subscriptionCredential) throw new Error(`${o.contender} has no subscription login`);
    if (claude) assertNoAnthropicCredential();
    writeFileSync(authPath, JSON.stringify(claude || inkling ? {} : { 'openai-codex': o.subscriptionCredential }), {
      mode: 0o600,
    });
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: true,
      refreshOnCreate: false,
    });
    if (!o.args.includes('--task') || !o.args[o.args.indexOf('--task') + 1]) throw new Error('Cell runs need --task');
    registerOmsCatalog(runtime);
    if (inkling) registerInklingProvider(runtime);
    // The native Claude Code provider registers itself inside the OMS session, so the session resolves that model.
    const model = claude
      ? o.selection
      : (runtime.getModel(o.selection.provider, o.selection.id) ??
        (o.modelDefinition ? ensureContenderModel(runtime, o.modelDefinition) : undefined));
    if (!model) throw new Error(`Unknown model ${o.selection.provider}/${o.selection.id}`);
    const headlessOut = join(scratch, 'record.json');
    if (claude) process.env.OMS_CLAUDE_CODE_HOME = o.claudeHome;
    const exitCode = await runHarnessCommand(
      'run',
      [
        '--headless',
        ...o.args,
        ...(inkling ? [] : ['--subscription-spend-exempt']),
        '--provider',
        model.provider,
        '--model',
        model.id,
        '--json-out',
        headlessOut,
      ],
      {
        modelRuntime: runtime,
        maxNoProgressTurns: Number.POSITIVE_INFINITY,
        disableVerifierCache: true,
        maxReopen: 100,
        toolCallRepetition: { threshold: 3, window: 12, exemptSubmissions: true },
        cappedWorkRules: 'benchmark',
        failClosedStartup: true,
        ...(process.env.OMS_BENCH_SIMULATION_PREFLIGHT === '0' ? { benchmarkSimulationPreflight: false } : {}),
        ...(model.provider === 'openai-codex' ? { reasoningSummary: 'none' } : {}),
        ...(o.benchmarkProgress ? { benchmarkProgress: o.benchmarkProgress } : {}),
        // New dispatches still stop at the scoring wall; this grace only lets an already-started final stream settle usage.
        wallClockCompletionGraceMs: 120_000,
        ...(o.engineCommit ? { engineCommit: o.engineCommit } : {}),
        ...(inkling ? { useProviderContextWindow: true } : {}),
      },
    ).finally(() => {
      delete process.env.OMS_CLAUDE_CODE_HOME;
    });
    const record = parseRunRecord({
      ...JSON.parse(readFileSync(headlessOut, 'utf8')),
      contender: o.contender,
      runIndex: o.runIndex,
      funding: inkling
        ? 'baseUrl' in model && model.baseUrl === TINKER_BASE_URL
          ? 'allowance'
          : 'api'
        : 'subscription',
      ...stamp,
    });
    mkdirSync(dirname(o.jsonOut), { recursive: true, mode: 0o700 });
    writeFileSync(o.jsonOut, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return exitCode;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
