import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  type ChatSession,
  type ChatSessionOptions,
  BENCHMARK_KNOWLEDGE_TOOL_NAMES,
  CLAUDE_CODE_CONTEXT_OVERFLOW,
  createChatSession,
  fetchMcpText,
  hideKnowledgeBlocks,
  omsBase,
  resolveChatFolder,
  validateChainRpcUrl,
  KNOWLEDGE_TOOL_NAMES,
  knowledgePrimer,
  knowledgeRequestMessages,
  measuredInputBound,
  modelReadiness,
  OMS_REFERENCE_PREFIX,
  parseRunRecord,
  promptWithKnowledge,
  type HarnessSession,
  type HarnessSessionOptions,
  type RunRecord,
} from '@oms/engine';
import { isClaudeCodeModel } from '@oms/core/usage';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { openHarnessWithOwnership } from './ownership.ts';
import { maskSecrets } from './tui/secret-mask.ts';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const harnessDigest = () =>
  digest(
    [
      import.meta.url,
      new URL('../../engine/src/runtime/session.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-types.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-lifecycle.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-environment.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-tools.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-hooks.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-model.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/session-api.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/task-definition.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/system-prompt.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/usage.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/run-record.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/knowledge-service.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/solana-diagnosis.ts', import.meta.url).href,
      new URL('../../engine/src/runtime/edge-check.ts', import.meta.url).href,
    ]
      .map((path) => readFileSync(new URL(path), 'utf8'))
      .join('\n'),
  );

function itemStates(harness: HarnessSession | undefined): RunRecord['items'] {
  const state = harness?.evaluator.read();
  if (!state?.ok) return [];
  return state.value.items.map((item) => ({
    id: item.id,
    status: item.status,
    evidence: item.evidence
      ? {
          specificationDigest: item.evidence.specificationDigest,
          codeDigest: item.evidence.codeDigest,
          verifierDigest: item.evidence.verifierDigest,
          snapshotDigest: item.evidence.snapshotDigest,
        }
      : null,
  }));
}

/** Consecutive turns that may end without any task item changing state before the run ends as 'no-verified-progress'. */
export const MAX_NO_PROGRESS_TURNS = 3;

export const HEADLESS_INSTRUCTION =
  'Complete the active trusted task item: implement the change and call propose_done only when its done criteria are already satisfied. Do not use propose_done as a progress check; only offline verifier evidence can close it. When the trusted task harness provides a signerless wallet or submission wrapper and states that the environment signs for that wallet, using that wrapper is required harness interaction, not use of user key material; never read or request private keys.';

export const BENCHMARK_START_INSTRUCTION =
  'Work the task objective directly until its wall-clock deadline. When the trusted task harness provides a signerless wallet or submission wrapper and states that the environment signs for that wallet, using that wrapper is required harness interaction, not use of user key material; never read or request private keys.';

/** Timed benchmark runs end at the wall-clock deadline; every ended turn costs a model round trip. */
export const BENCHMARK_KEEP_WORKING =
  'This is a timed benchmark run that ends at its wall-clock deadline. Keep working through tool calls the whole time: do not end your turn with a status summary.';

type BenchmarkProgress = NonNullable<HarnessSessionOptions['benchmarkProgress']>;

/** Create benchmark progress before the ownership-launch options copy so continuations and measured submissions share one object. */
export function ensureBenchmarkProgress(options: HarnessSessionOptions): BenchmarkProgress | undefined {
  if (options.cappedWorkRules === 'benchmark' && !options.benchmarkProgress) options.benchmarkProgress = {};
  return options.benchmarkProgress;
}

/** Benchmark turn continuations carry the measured budget facts and the no-filler rule rather than generic task completion pressure. */
export function benchmarkContinuationInstruction(progress?: BenchmarkProgress, nowMs = Date.now()): string {
  // The benchmark contract fixes the starting budget; use it as the pre-first-status fallback so continuations
  // never regress to meaningless "unknown" text when setup status was unavailable.
  const submissions = progress?.submissionsLeft ?? 50;
  const baselineSeconds = progress?.secondsLeft ?? 1800;
  const readMs = progress?.budgetReadMs ?? progress?.startedMs ?? nowMs;
  const seconds = Math.max(0, Math.floor(baselineSeconds - (nowMs - readMs) / 1000));
  return `Benchmark continuation: ${submissions} submissions and ${seconds} seconds are left. Continue with tool calls; do not end your turn with a status summary.`;
}

function continuationInstruction(options: HarnessSessionOptions, nowMs: number): string {
  return options.cappedWorkRules === 'benchmark'
    ? benchmarkContinuationInstruction(options.benchmarkProgress, nowMs)
    : HEADLESS_INSTRUCTION;
}

/** The model's whole starting context. Benchmark mode uses a plain objective instead of contract/proposal framing. */
export function buildFirstTurn(parts: {
  status?: unknown;
  brief: string;
  primer?: string;
  benchmark?: boolean;
}): string {
  if (!parts.benchmark)
    return [
      HEADLESS_INSTRUCTION,
      ...(parts.status === undefined
        ? []
        : [`task_status (trusted, already read; no need to call it first):\n${JSON.stringify(parts.status, null, 2)}`]),
      ...(parts.brief ? [`TASK.md (already read; no need to open it):\n${parts.brief}`] : []),
      ...(parts.primer ? [parts.primer] : []),
    ].join('\n\n');
  const items =
    typeof parts.status === 'object' &&
    parts.status !== null &&
    Array.isArray((parts.status as { items?: unknown }).items)
      ? (parts.status as { items: unknown[] }).items
          .map((item) => (typeof item === 'object' && item !== null ? (item as { title?: unknown }).title : undefined))
          .filter((title): title is string => typeof title === 'string' && title.length > 0)
      : [];
  return [
    BENCHMARK_START_INSTRUCTION,
    ...(items.length ? [`Task objective:\n${items.map((title) => `- ${title}`).join('\n')}`] : []),
    ...(parts.brief ? [`TASK.md (already read; no need to open it):\n${parts.brief}`] : []),
    ...(parts.primer ? [parts.primer] : []),
    BENCHMARK_KEEP_WORKING,
  ].join('\n\n');
}

/** Raised when fail-closed benchmark startup preflight rejects a misconfigured or unreachable runtime before Turn 0. */
export class StartupPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupPreflightError';
  }
}

const sanitizeDiagnostic = (text: string): string =>
  stripTerminalSequences(text)
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 200);

const SOLBENCH_STATUS_PROBE = [
  'const url = process.env.SOLANA_RPC_URL;',
  "if (!url) { console.error('SOLANA_RPC_URL unset'); process.exit(1); }",
  "const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },",
  "  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'solbench_status' }), signal: AbortSignal.timeout(8000) });",
  "if (!res.ok) { console.error('HTTP ' + res.status); process.exit(1); }",
  'const body = await res.json();',
  'const s = body?.result;',
  "if (!s || typeof s.submissionsLeft !== 'number' || typeof s.secondsLeft !== 'number') {",
  "  console.error('invalid solbench_status response'); process.exit(1);",
  '}',
].join(' ');

const EGRESS_PROXY_PROBE = [
  "import net from 'node:net';",
  'const raw = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;',
  "if (!raw) { console.error('proxy env unset'); process.exit(1); }",
  'const u = new URL(raw);',
  "const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));",
  'await new Promise((resolve, reject) => {',
  '  const s = net.connect({ host: u.hostname, port, timeout: 4000 }, () => { s.destroy(); resolve(); });',
  "  s.on('timeout', () => { s.destroy(); reject(new Error('proxy connect timeout')); });",
  "  s.on('error', reject);",
  '});',
].join(' ');

/**
 * Fail-closed benchmark startup check run before Turn 0 (zero model calls).
 * Verifies measured_submit_tx registration, sandbox benchmark RPC reachability,
 * online Docker egress proxy reachability, hosted web search reachability, and knowledge MCP tools/reachability.
 */
export async function verifyBenchmarkStartup(
  harness: HarnessSession,
  options: HarnessSessionOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const activeTools = new Set(harness.session.getActiveToolNames());
  const benchmark = options.cappedWorkRules === 'benchmark';

  if (benchmark && !activeTools.has('measured_submit_tx')) {
    throw new StartupPreflightError('measured_submit_tx is not registered in benchmark mode');
  }

  if (benchmark) {
    const rpcCheck = await harness.runCommand(`node --input-type=module -e ${JSON.stringify(SOLBENCH_STATUS_PROBE)}`);
    if (rpcCheck.exitCode !== 0) {
      const detail = sanitizeDiagnostic(rpcCheck.stderr || rpcCheck.stdout || `exit ${rpcCheck.exitCode}`);
      throw new StartupPreflightError(`benchmark RPC solbench_status check failed: ${detail}`);
    }
  }

  if (benchmark && options.web?.enabled && options.environment.backend === 'docker') {
    if (!env.OMS_BENCH_EGRESS_NETWORK || !env.OMS_BENCH_EGRESS_PROXY) {
      throw new StartupPreflightError(
        'online Docker benchmark requires OMS_BENCH_EGRESS_NETWORK and OMS_BENCH_EGRESS_PROXY',
      );
    }
    const proxyCheck = await harness.runCommand(`node --input-type=module -e ${JSON.stringify(EGRESS_PROXY_PROBE)}`);
    if (proxyCheck.exitCode !== 0) {
      const detail = sanitizeDiagnostic(proxyCheck.stderr || proxyCheck.stdout || `exit ${proxyCheck.exitCode}`);
      throw new StartupPreflightError(`Docker egress proxy unreachable from sandbox: ${detail}`);
    }
  }

  if (options.web?.enabled) {
    for (const tool of ['web_search', 'web_fetch']) {
      if (!activeTools.has(tool)) {
        throw new StartupPreflightError(`required web tool missing: ${tool}`);
      }
    }
    if (benchmark) {
      const searchToken = env.OMS_SEARCH_TOKEN?.trim();
      const searchBase = omsBase(env.OMS_SEARCH_URL);
      if (!searchToken || !searchBase) {
        throw new StartupPreflightError(
          'benchmark --web requires OMS_SEARCH_TOKEN and https: or loopback OMS_SEARCH_URL',
        );
      }
      const doFetch = options.web.fetch ?? fetch;
      let res: Response;
      try {
        res = await doFetch(`${searchBase}/search`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${searchToken}`,
          },
          body: JSON.stringify({ query: 'solana', count: 1 }),
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        });
      } catch (error) {
        throw new StartupPreflightError(
          `web search backend unreachable: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error))}`,
        );
      }
      if (res.status >= 300 && res.status < 400) {
        throw new StartupPreflightError(`web search backend redirected (HTTP ${res.status})`);
      }
      if (res.status === 429) {
        throw new StartupPreflightError('web search backend throttled');
      }
      if (!res.ok) {
        throw new StartupPreflightError(`web search backend returned HTTP ${res.status}`);
      }
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        throw new StartupPreflightError('web search backend returned non-JSON body');
      }
      if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { results?: unknown }).results)) {
        throw new StartupPreflightError('web search backend returned invalid JSON shape');
      }
    }
  }

  const knowledgeConfig = harness.knowledge.config();
  if (benchmark && options.web?.enabled && !knowledgeConfig && env.OMS_BENCH_ALLOW_NO_KNOWLEDGE !== '1') {
    throw new StartupPreflightError('knowledge MCP is required for online benchmark runs (set OMS_KNOWLEDGE_TOKEN)');
  }
  if (knowledgeConfig) {
    const missingKnowledge = BENCHMARK_KNOWLEDGE_TOOL_NAMES.filter((name) => !activeTools.has(name));
    if (missingKnowledge.length) {
      throw new StartupPreflightError(`missing knowledge MCP tools: ${missingKnowledge.join(', ')}`);
    }
    let probe: { text: string; isError: boolean };
    try {
      probe = await fetchMcpText(knowledgeConfig, 'list_sources', {});
    } catch (error) {
      throw new StartupPreflightError(
        `knowledge MCP unreachable: ${sanitizeDiagnostic(error instanceof Error ? error.message : String(error))}`,
      );
    }
    if (probe.isError || !probe.text.trim()) {
      throw new StartupPreflightError(
        `knowledge MCP list_sources failed: ${sanitizeDiagnostic(probe.text) || 'empty response'}`,
      );
    }
  }
}

/** Noninteractive ownership refuses contention. It never stops, recovers, or steals another owner. */
export async function runHeadlessHarness(options: HarnessSessionOptions, jsonOut: string): Promise<number> {
  const selection = options.modelSelection;
  if (!selection) {
    throw new Error('Headless requires an explicit provider and model');
  }
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  let harness: HarnessSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let firstVisiblePass: RunRecord['firstVisiblePass'] = null;
  let status: RunRecord['status'] = 'blocked';
  let reason: string | null = 'ownership';
  let cap: RunRecord['cap'] = null;
  let record: RunRecord;
  let firstTurn = HEADLESS_INSTRUCTION;
  let injection: RunRecord['injection'];
  let injectionFallback: string | undefined;
  let knowledgeBuilt: string | undefined;
  let noProgressTurns = 0;
  let noProgressContinuations = 0;
  const knowledgeCalls: Record<string, number> = {};
  try {
    ensureBenchmarkProgress(options);
    harness = await openHarnessWithOwnership(
      { ...options, endRunOnProposal: true },
      {
        prompt: {
          async choose() {
            return 'cancel';
          },
          async confirmStop() {
            return false;
          },
          close() {},
        },
      },
    );
    if (harness) {
      const current = harness;
      if (options.failClosedStartup) {
        await verifyBenchmarkStartup(current, options);
      }
      const observe = () => {
        const items = itemStates(current);
        if (!firstVisiblePass && items.length && items.every((item) => item.status === 'closed')) {
          firstVisiblePass = {
            wallMs: Math.max(0, clock() - startedAt),
            spendMicroUsd: current.budget.snapshot().used.spendMicroUsd,
          };
        }
      };
      unsubscribe = current.session.subscribe((event) => {
        if (event.type === 'tool_execution_start' && KNOWLEDGE_TOOL_NAMES.includes(event.toolName))
          knowledgeCalls[event.toolName] = (knowledgeCalls[event.toolName] ?? 0) + 1;
        observe();
      });
      const state = current.evaluator.read();
      const brief = join(options.task.codeRoot, 'TASK.md');
      const briefText = existsSync(brief) ? readFileSync(brief, 'utf8') : '';
      let primerText: string | undefined;
      const knowledgeConfig = current.knowledge.config();
      if (knowledgeConfig && options.knowledgeInject !== false) {
        const taskText = [...(state.ok ? state.value.items.map((item) => item.title) : []), briefText].join('\n');
        const primer = await knowledgePrimer(knowledgeConfig, options.task.codeRoot, taskText);
        if (primer.text) {
          primerText = primer.text;
          injection = primer.injection;
          injectionFallback = primer.fallback;
        }
        knowledgeBuilt = primer.built;
      }
      firstTurn = buildFirstTurn({
        status: state.ok ? state.value : undefined,
        brief: briefText,
        primer: primerText,
        benchmark: options.cappedWorkRules === 'benchmark',
      });
      // Readiness must compare the allowance against what dispatch will actually reserve —
      // the converted transcript (its leading system message included) plus the pending
      // instruction — not the catalog window, or a run stops early while a real request fits.
      const inputBound = async (pending: string) =>
        measuredInputBound(current.session.model!, {
          messages: knowledgeRequestMessages(current.session.sessionManager, [
            ...(await current.session.agent.convertToLlm(current.session.agent.state.messages)),
            { role: 'user', content: pending, timestamp: Date.now() },
          ]),
        });
      for (let turn = 0; ; turn++) {
        observe();
        const items = itemStates(current);
        const budget = current.budget.snapshot();
        if (items.length && items.every((item) => item.status === 'closed')) {
          status = 'closed';
          reason = null;
          break;
        }
        if (budget.remaining.wallClockMs <= 0) {
          status = 'capped';
          cap = 'wall';
          reason = 'capped:wall';
          break;
        }
        if (budget.accounting !== 'known') {
          status = 'infra';
          reason = 'usage-unknown';
          break;
        }
        if (
          options.cappedWorkRules === 'benchmark' &&
          typeof options.benchmarkProgress?.submissionsLeft === 'number' &&
          options.benchmarkProgress.submissionsLeft <= 0
        ) {
          status = 'capped';
          cap = 'submissions';
          reason = 'capped:submissions';
          break;
        }
        const model = current.session.model;
        if (!model) {
          reason = 'model-unavailable';
          break;
        }
        const nextInstruction = turn === 0 ? firstTurn : continuationInstruction(options, clock());
        const bound = await inputBound(nextInstruction);
        const ready = modelReadiness(
          model,
          current.budget,
          options.maxOutputTokens,
          'bounded',
          options.maxInputTokens,
          options.subscriptionSpendExempt,
          false,
          false,
          undefined,
          bound,
        );
        if (!ready.ready) {
          // Holds are bounded and cannot be admitted if the remaining allowance cannot cover one more call.
          // Codex and Claude Code reserve their full catalog output capacity, matching admission.
          const outputNeed =
            model.api === 'openai-codex-responses' || isClaudeCodeModel(model)
              ? model.maxTokens
              : options.maxOutputTokens;
          const effectiveInputLimit = Math.min(
            bound ?? model.contextWindow,
            options.maxInputTokens ?? model.contextWindow,
            model.contextWindow,
          );
          cap = budget.remaining.tokens < effectiveInputLimit + outputNeed ? 'tokens' : 'usd';
          status = 'capped';
          reason = `capped:${cap}`;
          break;
        }
        if (!items.length || items.some((item) => item.status === 'blocked')) {
          reason = 'task-blocked';
          break;
        }
        const before = JSON.stringify(items);
        if (noProgressTurns > 0) noProgressContinuations++;
        if (turn === 0 && primerText) await promptWithKnowledge(current.session, firstTurn, primerText);
        else await current.session.prompt(nextInstruction);
        observe();
        const last = [...current.session.messages].reverse().find((message) => message.role === 'assistant') as
          { rawStopReason?: string } | undefined;
        if (last?.rawStopReason === CLAUDE_CODE_CONTEXT_OVERFLOW) {
          status = 'capped';
          cap = 'tokens';
          reason = 'context-overflow';
          break;
        }
        if (JSON.stringify(itemStates(current)) !== before) {
          noProgressTurns = 0;
          continue;
        }
        // A narration-only response is not a completion proof, nor a reason to spend indefinitely.
        // Budget and deadline checks at the top of the loop still run before every continuation turn.
        if (
          ++noProgressTurns >= (options.maxNoProgressTurns ?? MAX_NO_PROGRESS_TURNS) &&
          modelReadiness(
            model,
            current.budget,
            options.maxOutputTokens,
            'bounded',
            options.maxInputTokens,
            options.subscriptionSpendExempt,
            false,
            false,
            undefined,
            await inputBound(nextInstruction),
          ).ready
        ) {
          reason = 'no-verified-progress';
          break;
        }
      }
    }
  } catch (error) {
    status = 'infra';
    if (error instanceof StartupPreflightError) {
      reason = `preflight-failed: ${error.message}`;
      process.stderr.write(`OMS startup preflight failed (fail-closed, 0 model turns): ${error.message}\n`);
    } else {
      reason = 'runtime-error';
    }
  } finally {
    unsubscribe?.();
    const budget = harness?.budget.snapshot();
    const reservations = harness?.budget.reservations() ?? [];
    const receipts = harness?.budget.receipts() ?? [];
    const dispatches: RunRecord['dispatches'] = reservations.map((reservation) => {
      const receipt = receipts.findLast((entry) => entry.dispatchId === reservation.dispatchId);
      return {
        dispatchId: reservation.dispatchId,
        provider: reservation.provenance?.provider ?? selection.provider,
        model: reservation.provenance?.modelId ?? selection.id,
        endpoint: reservation.provenance?.endpointId ?? 'unknown',
        outcome: receipt?.outcome ?? 'reserved',
        heldMicroUsd:
          receipt?.outcome === 'known' || receipt?.outcome === 'not_dispatched' ? 0 : (reservation.spendMicroUsd ?? 0),
        settledMicroUsd:
          receipt?.outcome === 'known' || receipt?.outcome === 'not_dispatched' ? receipt.spendMicroUsd : null,
        usage: receipt?.usage ?? null,
        ...(receipt?.cause ? { cause: receipt.cause } : {}),
      };
    });
    const items = itemStates(harness);
    const effectiveSystemPrompt =
      harness?.effectiveSystemPrompt() ?? harness?.plannedSystemPrompt() ?? harness?.session.systemPrompt ?? '';
    const staticReference = effectiveSystemPrompt.includes(OMS_REFERENCE_PREFIX);
    const knowledgeService = Boolean(harness?.knowledge.config());
    const knowledgeInject = options.knowledgeInject !== false;
    const engineCommit = /^[0-9a-f]{40}$/.test(options.engineCommit ?? '') ? options.engineCommit! : null;
    record = {
      schema: 'oms.run/1',
      taskId: options.task.id,
      contender: `${selection.provider}:${selection.id}`,
      runId: harness?.session.sessionManager.getSessionId() ?? `blocked:${options.task.id}`,
      runIndex: 0,
      status,
      reason,
      cap,
      items,
      visibleVerdict: status === 'closed' ? 'pass' : items.length ? 'fail' : null,
      privateVerdict: null,
      dispatches,
      accounting: budget?.accounting ?? 'known',
      settledMicroUsd: dispatches.reduce((sum, d) => sum + (d.settledMicroUsd ?? 0), 0),
      heldMicroUsd: dispatches.reduce((sum, d) => sum + d.heldMicroUsd, 0),
      funding: selection.provider === 'openai-codex' || selection.provider === 'claude-code' ? 'subscription' : 'api',
      wallMs: Math.max(0, clock() - startedAt),
      transcriptPath: harness?.session.sessionFile ?? null,
      firstVisiblePass,
      identities: {
        task: digest(readFileSync(options.task.pinFile)),
        harness: harnessDigest(),
        // oms3 differs from oms only in its first turn, so that turn is part of its prompt identity.
        prompt: digest((harness?.session.systemPrompt ?? '') + (injection ? `\n${firstTurn}` : '')),
        image: options.environment.image,
        forwarderImage: options.environment.forwarderImage,
      },
      caps: options.caps,
      configuration: {
        engineCommit,
        systemPrompt: effectiveSystemPrompt,
        systemPromptSha256: digest(effectiveSystemPrompt),
        systemPromptBytes: Buffer.byteLength(effectiveSystemPrompt),
        knowledge: {
          mode: !knowledgeService
            ? staticReference
              ? 'bundled-static'
              : 'none'
            : knowledgeInject
              ? 'service+inject'
              : 'service',
          staticReference,
          serviceConfigured: knowledgeService,
          hint: knowledgeService && options.knowledgeHint !== false,
          inject: knowledgeService && knowledgeInject,
        },
        guards: {
          repetitionThreshold: options.toolCallRepetition?.threshold ?? 3,
          repetitionWindow: options.toolCallRepetition?.window ?? 12,
          exemptSubmissions: options.toolCallRepetition?.exemptSubmissions === true,
          benchmarkStallWindow: 0,
          maxNoProgressTurns:
            options.maxNoProgressTurns === Number.POSITIVE_INFINITY
              ? 'unlimited'
              : (options.maxNoProgressTurns ?? MAX_NO_PROGRESS_TURNS),
        },
        pace: {
          cappedWorkRules: options.cappedWorkRules ?? 'standard',
          tokens: options.caps.tokens,
          inputTokens: options.maxInputTokens ?? null,
          outputTokens: options.maxOutputTokens,
          subscriptionSpendExempt: options.subscriptionSpendExempt === true,
          wallClockCompletionGraceMs: options.wallClockCompletionGraceMs ?? null,
        },
      },
      web: harness?.web?.usage() ?? { webSearch: 0, webFetch: 0, solanaMcp: 0, searchBy: {}, fetchBy: {} },
      ...(injection ? { injection } : {}),
      ...(injectionFallback ? { injectionFallback } : {}),
      ...(knowledgeBuilt ? { knowledgeBuilt } : {}),
      ...(harness?.knowledge.config() ? { knowledgeCalls } : {}),
      ...(harness?.edgeCheck ? { edgeCheck: harness.edgeCheck.summary() } : {}),
      noProgressContinuations,
    };
    try {
      await harness?.close();
    } catch {
      record.status = 'infra';
      record.reason = 'cleanup-uncertain';
      record.cap = null;
    }
    if (record.transcriptPath && !existsSync(record.transcriptPath)) {
      // Pi does not persist setup-only sessions. Record the observed lifecycle instead
      // of inventing user/provider messages or bypassing the SDK's persistence policy.
      record.transcriptPath += '.headless.jsonl';
      writeFileSync(
        record.transcriptPath,
        JSON.stringify({
          type: 'headless_exit',
          runId: record.runId,
          taskId: record.taskId,
          status: record.status,
          reason: record.reason,
          cap: record.cap,
          dispatchCount: record.dispatches.length,
          wallMs: record.wallMs,
        }) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
    }
    writeFileSync(jsonOut, JSON.stringify(parseRunRecord(record), null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }
  return record.status === 'closed' ? 0 : record.status === 'capped' ? 2 : 1;
}

type HeadlessEventType =
  'plan' | 'step' | 'message' | 'tool' | 'log' | 'file_change' | 'chain_check' | 'cost' | 'state' | 'done' | 'error';

interface EventWriterOptions {
  taskId: string;
  file: string;
  writeStdout?: (line: string) => void;
}

/** Contract-A JSONL writer. Sequence continuity is recovered when a checkpoint restored an earlier events file. */
class EventWriter {
  #seq = 0;
  readonly #taskId: string;
  readonly #file: string;
  readonly #writeStdout: (line: string) => void;

  constructor(options: EventWriterOptions) {
    this.#taskId = options.taskId;
    this.#file = options.file;
    this.#writeStdout = options.writeStdout ?? ((line) => process.stdout.write(line));
    if (existsSync(this.#file)) {
      const lines = readFileSync(this.#file, 'utf8').trimEnd().split('\n').filter(Boolean);
      for (const line of lines.reverse()) {
        try {
          const event = JSON.parse(line) as { seq?: unknown };
          if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) {
            this.#seq = event.seq;
            break;
          }
        } catch {}
      }
    }
  }

  event(type: HeadlessEventType, data: Record<string, unknown>): void {
    const event = { v: 1, task_id: this.#taskId, seq: ++this.#seq, ts: new Date().toISOString(), type, data };
    const line = `${JSON.stringify(event, (_key, value) => (typeof value === 'string' ? maskSecrets(value) : value))}\n`;
    this.#writeStdout(line);
    appendFileSync(this.#file, line, 'utf8');
  }
}

export interface HeadlessTask {
  taskId: string;
  text: string;
  author: string;
  title: string;
}

export interface HeadlessTaskOptions {
  folder: string;
  stateRoot: string;
  environment: ChatSessionOptions['environment'];
  caps: ChatSessionOptions['caps'];
  maxOutputTokens: number;
  maxInputTokens?: number;
  taskFile: string;
  taskId?: string;
  runtimeDir?: string;
  input?: NodeJS.ReadableStream;
  output?: (line: string) => void;
  start?: typeof createChatSession;
  modelSelection?: ChatSessionOptions['modelSelection'];
  modelRuntime?: ChatSessionOptions['modelRuntime'];
  model?: ChatSessionOptions['model'];
  clock?: ChatSessionOptions['clock'];
  resume?: string;
  web?: boolean;
  /** `--host-approval`: `deny` (the default) refuses every host command; `allow` runs them unconfined, as the user. */
  hostApproval?: 'deny' | 'allow';
  signal?: AbortSignal;
}

interface Command {
  v?: unknown;
  id?: unknown;
  task_id?: unknown;
  type?: unknown;
  data?: unknown;
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const bounded = (text: string, max = 4_000): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const clean = (text: string): string =>
  maskSecrets(
    stripTerminalSequences(hideKnowledgeBlocks(text))
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, ''),
  );

function textContent(message: unknown): string {
  const content = asObject(message)?.content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      asObject(part)?.type === 'text' && typeof asObject(part)?.text === 'string'
        ? [asObject(part)!.text as string]
        : [],
    )
    .join('\n');
}

function lineCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of text.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

function changedCounts(before: string, after: string): { added: number; removed: number } {
  const a = lineCounts(before);
  const b = lineCounts(after);
  let added = 0;
  let removed = 0;
  for (const [line, count] of b) added += Math.max(0, count - (a.get(line) ?? 0));
  for (const [line, count] of a) removed += Math.max(0, count - (b.get(line) ?? 0));
  return { added, removed };
}

function displayPath(root: string, input: string): string | undefined {
  const path = isAbsolute(input) ? input : resolve(root, input);
  const rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return rel;
}

function toolSummary(args: unknown): string {
  const object = asObject(args) ?? {};
  if (typeof object.command === 'string') return `$ ${object.command}`;
  if (typeof object.path === 'string') return object.path;
  if (typeof object.pattern === 'string') return object.pattern;
  try {
    return bounded(JSON.stringify(object) ?? '', 240);
  } catch {
    return '';
  }
}

function resultText(result: unknown): string {
  const object = asObject(result);
  const content = object?.content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      asObject(part)?.type === 'text' && typeof asObject(part)?.text === 'string'
        ? [asObject(part)!.text as string]
        : [],
    )
    .join('\n');
}

function fallbackTaskId(file: string): string {
  const slug = basename(file)
    .replace(/\.(md|txt|json)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `t_${slug || 'local'}`;
}

function readFileText(path: string): string | undefined {
  try {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** Reads plain-text tasks, or a JSON object with `text`/`task`/`prompt` plus optional `task_id`/`id` and `author`. */
export function readHeadlessTaskFile(file: string, explicitTaskId?: string): HeadlessTask {
  const raw = readFileSync(file, 'utf8');
  if (!raw.trim()) throw new Error('Task file is empty');
  let text = raw;
  let taskId = explicitTaskId ?? process.env.OMS_TASK_ID;
  let author = 'user';
  try {
    const json = asObject(JSON.parse(raw));
    if (json) {
      const body = json.text ?? json.task ?? json.prompt;
      if (typeof body !== 'string' || !body.trim()) throw new Error('Task JSON requires nonempty text');
      text = body;
      const id = json.task_id ?? json.id;
      if (!explicitTaskId && typeof id === 'string' && id) taskId = id;
      if (typeof json.author === 'string' && json.author) author = json.author;
    }
  } catch (error) {
    if (raw.trimStart().startsWith('{')) throw error instanceof Error ? error : new Error('Task JSON is invalid');
  }
  taskId ||= fallbackTaskId(file);
  const firstLine = text.trim().split('\n', 1)[0]!.trim();
  return { taskId, text, author, title: bounded(firstLine || 'Task', 120) };
}

function checkpointSessionId(input: string): string {
  if (/^[a-f0-9-]{36}$/.test(input)) return input;
  if (!existsSync(input)) throw new Error('Resume checkpoint is missing or is not a session id');
  const raw = readFileSync(input, 'utf8');
  const json = asObject(JSON.parse(raw)) ?? {};
  const oms = asObject(json.oms) ?? {};
  const value = json.sessionId ?? json.session_id ?? json.omsSessionId ?? oms.sessionId ?? oms.session_id;
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value))
    throw new Error('Resume checkpoint has no OMS session id');
  return value;
}

const cents = (microUsd: number) => Math.floor(microUsd / 10_000);

function modelProxy(): { baseUrl: string; token: string } | undefined {
  const baseUrl = process.env.OMS_MODEL_PROXY_URL?.trim();
  const token = process.env.OMS_MODEL_PROXY_TOKEN?.trim();
  if (!baseUrl && !token) return undefined;
  if (!baseUrl || !token) throw new Error('OMS_MODEL_PROXY_URL and OMS_MODEL_PROXY_TOKEN must be set together');
  return { baseUrl: validateChainRpcUrl(baseUrl), token };
}

function chainRpcUrl(): string | undefined {
  const value = process.env.OMS_CHAIN_RPC_URL?.trim();
  return value ? validateChainRpcUrl(value) : undefined;
}

/**
 * Contract-A headless task mode: one autonomous folder chat, contract events on stdout and
 * `<runtimeDir>/events.jsonl`, and newline-delimited commands on stdin.
 */
export async function runHeadlessTask(options: HeadlessTaskOptions): Promise<number> {
  const runtimeDir = options.runtimeDir ?? process.env.OMS_HEADLESS_RUNTIME_DIR ?? '/run/oms';
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const taskPath = resolve(options.taskFile);
  let task: HeadlessTask;
  try {
    task = readHeadlessTaskFile(taskPath, options.taskId);
  } catch (error) {
    const events = new EventWriter({
      taskId: options.taskId ?? process.env.OMS_TASK_ID ?? fallbackTaskId(taskPath),
      file: join(runtimeDir, 'events.jsonl'),
      ...(options.output ? { writeStdout: options.output } : {}),
    });
    const message = error instanceof Error ? error.message : 'task file could not be read';
    events.event('state', { state: 'starting', terminal: false });
    events.event('state', { state: 'crashed', terminal: true, reason: clean(bounded(message, 500)) });
    events.event('error', { code: 'OMS_FAILED', message: clean(bounded(message)), retryable: false });
    return 1;
  }
  const events = new EventWriter({
    taskId: task.taskId,
    file: join(runtimeDir, 'events.jsonl'),
    ...(options.output ? { writeStdout: options.output } : {}),
  });
  let terminalWritten = false;
  let mainPromptActive = false;
  const done = (summary: string) => {
    if (terminalWritten) return;
    terminalWritten = true;
    events.event('done', { summary });
  };
  const failure = (code: string, message: string, retryable: boolean) => {
    if (terminalWritten) return;
    terminalWritten = true;
    events.event('error', { code, message: clean(bounded(message)), retryable });
  };
  let chat: ChatSession | undefined;
  let stopRequested = false;
  let stopActor = 'user';
  let paused = false;
  let continuationNeeded = false;
  let wakeResume: (() => void) | undefined;
  let resumeWait: Promise<void> | undefined;
  const commandIds = new Set<string>();
  const pendingSteers: { id: string; author: string; text: string }[] = [];
  let assistantFailure = '';

  const pause = async () => {
    if (paused || terminalWritten) return;
    paused = true;
    if (mainPromptActive || chat?.session.isStreaming) continuationNeeded = true;
    resumeWait = new Promise((resolvePromise) => {
      wakeResume = resolvePromise;
    });
    await chat?.session.abort().catch(() => {});
  };

  const resume = () => {
    if (!paused) return;
    paused = false;
    events.event('state', { state: 'resumed', terminal: false, reason: 'Headless task resumed and is continuing.' });
    wakeResume?.();
    wakeResume = undefined;
    resumeWait = undefined;
  };

  const deliverSteer = async (id: string, author: string, text: string) => {
    if (!chat) throw new Error('session is not open');
    events.event('message', { role: 'user', author, text: clean(bounded(text, 8_000)), ref: id, delivery: 'sent' });
    if (paused) {
      pendingSteers.push({ id, author, text });
      return;
    }
    if (mainPromptActive || chat.session.isStreaming) await chat.session.steer(text, undefined, { source: 'rpc' });
    else {
      // A late steer starts its own turn; do not serialize stop behind that whole turn.
      void chat.session.prompt(text, { expandPromptTemplates: false, source: 'rpc' }).catch(() => {});
    }
    events.event('message', { role: 'user', author, text: clean(bounded(text, 8_000)), ref: id, delivery: 'read' });
  };

  const handleCommand = async (line: string) => {
    let command: Command;
    try {
      command = JSON.parse(line) as Command;
    } catch {
      return;
    }
    if (command.v !== 1 || typeof command.id !== 'string' || typeof command.type !== 'string') return;
    if (command.task_id !== task.taskId || commandIds.has(command.id)) return;
    commandIds.add(command.id);
    const data = asObject(command.data) ?? {};
    const author = typeof data.author === 'string' && data.author ? data.author : 'user';
    try {
      if (
        command.type === 'steer' &&
        typeof data.text === 'string' &&
        data.text.trim() &&
        !terminalWritten &&
        !stopRequested
      ) {
        await deliverSteer(command.id, author, data.text);
      } else if (command.type === 'stop' && !terminalWritten) {
        stopRequested = true;
        stopActor = author;
        const reason = typeof data.reason === 'string' && data.reason ? data.reason : `${author} stopped this task.`;
        events.event('state', { state: 'stopped_by_person', terminal: true, actor: author, reason });
        await chat?.session.abort().catch(() => {});
        wakeResume?.();
      } else if (command.type === 'pause' && !stopRequested) {
        await pause();
      } else if (command.type === 'resume' && !stopRequested) {
        resume();
      }
    } catch (error) {
      events.event('log', {
        stream: 'stderr',
        text: clean(bounded(error instanceof Error ? error.message : 'command failed', 500)),
      });
    }
  };

  const waitForResume = async () => {
    if (!resumeWait) return;
    const remaining = Math.max(0, chat?.budget.snapshot().remaining.wallClockMs ?? 0);
    let timeout: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolvePromise) => {
      timeout = setTimeout(resolvePromise, remaining + 10);
    });
    await Promise.race([resumeWait, expired]);
    clearTimeout(timeout);
  };

  const capSnapshot = () => {
    if (!chat) return undefined;
    const snapshot = chat.budget.snapshot();
    return snapshot.exhausted || snapshot.remaining.wallClockMs <= 0 ? snapshot : undefined;
  };

  try {
    events.event('state', { state: 'starting', terminal: false });
    events.event('message', { role: 'user', author: task.author, text: clean(bounded(task.text, 8_000)) });
    const resumed = options.resume !== undefined;
    events.event('state', {
      state: resumed ? 'resumed' : 'running',
      terminal: false,
      ...(resumed
        ? { reason: 'Headless task resumed from its last checkpoint and is re-running chain checks.' }
        : { reason: task.title }),
    });
    events.event('plan', { steps: [{ id: 'task', title: task.title, status: 'running' }] });
    events.event('step', { id: 'task', status: 'running' });

    const sessionId = options.resume === undefined ? undefined : checkpointSessionId(options.resume);
    const hostApproval = options.hostApproval === 'allow' ? 'allow' : 'deny';
    const chainRpcOverride = chainRpcUrl();
    const managedProxy = modelProxy();
    chat = await (options.start ?? createChatSession)({
      folder: resolveChatFolder(options.folder, { stateRoot: options.stateRoot }),
      stateRoot: options.stateRoot,
      environment: options.environment,
      ...(chainRpcOverride ? { chainRpcUrl: chainRpcOverride } : {}),
      ...(managedProxy ? { modelProxy: managedProxy } : {}),
      caps: options.caps,
      maxOutputTokens: options.maxOutputTokens,
      ...(options.maxInputTokens === undefined ? {} : { maxInputTokens: options.maxInputTokens }),
      executionMode: 'bounded',
      // `--host-approval allow` declares the headless container/VM the outer trust boundary, so commands run as the user.
      // Anything else refuses every host command; the task file's instructions never widen that.
      hostApprovalPolicy: hostApproval,
      yolo: hostApproval === 'allow',
      ...(sessionId ? { sessionId } : {}),
      ...(options.modelSelection || (managedProxy && !options.model && options.resume === undefined)
        ? {
            modelSelection: options.modelSelection ?? { provider: 'openai', id: 'gpt-6.1-sol' },
          }
        : {}),
      ...(options.modelRuntime ? { modelRuntime: options.modelRuntime } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.web === undefined ? {} : { web: { enabled: options.web } }),
      ...(options.signal ? { startupSignal: options.signal } : {}),
    });
    if (!chat) throw new Error('session is not open');
    const model = chat.session.model;
    if (!model || model.provider === 'unknown') throw new Error('No model is set up');

    const beforeFiles = new Map<string, { path: string; before: string }>();
    const unsubscribe = chat.session.subscribe((event) => {
      if (terminalWritten) return;
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const text = clean(textContent(event.message).trim());
        assistantFailure =
          event.message.stopReason === 'error'
            ? event.message.errorMessage || 'model request failed'
            : event.message.stopReason === 'length'
              ? 'model response reached the output token limit'
              : '';
        if (text) events.event('message', { role: 'agent', author: 'Agent', text: bounded(text) });
      }
      if (event.type === 'tool_execution_start') {
        events.event('tool', { name: event.toolName, summary: clean(bounded(toolSummary(event.args), 500)) });
        const args = asObject(event.args) ?? {};
        if ((event.toolName === 'write' || event.toolName === 'edit') && typeof args.path === 'string') {
          const shown = displayPath(options.folder, args.path);
          if (shown) {
            const path = resolve(options.folder, shown);
            const before = existsSync(path) ? readFileText(path) : '';
            if (before !== undefined) beforeFiles.set(event.toolCallId, { path: shown, before });
          }
        }
        if (event.toolName === 'bash' && typeof args.command === 'string') {
          events.event('log', { stream: 'stdout', text: clean(bounded(`$ ${args.command}`, 1_000)) });
        }
      }
      if (event.type === 'tool_execution_end') {
        const output = clean(resultText(event.result).trim());
        if (output) events.event('log', { stream: event.isError ? 'stderr' : 'stdout', text: bounded(output) });
        const tracked = beforeFiles.get(event.toolCallId);
        if (tracked && !event.isError) {
          const path = resolve(options.folder, tracked.path);
          const after = readFileText(path);
          if (after !== undefined) {
            const counts = changedCounts(tracked.before, after);
            if (counts.added || counts.removed || tracked.before !== after) {
              events.event('file_change', { path: tracked.path, ...counts });
            }
          }
        }
        beforeFiles.delete(event.toolCallId);
      }
    });

    const input = options.input ?? process.stdin;
    const commands = createInterface({ input });
    let commandChain = Promise.resolve();
    let commandsAttached = false;
    const attachCommands = () => {
      if (commandsAttached) return;
      commandsAttached = true;
      commands.on('line', (line) => {
        commandChain = commandChain.then(() => handleCommand(line));
      });
    };
    try {
      let promptText = `Work autonomously in this project and complete this task. Do not stop at analysis when a change is needed.\n\n${task.text}`;
      let firstPrompt = true;
      while (!terminalWritten && !stopRequested) {
        if (paused && resumeWait) {
          await waitForResume();
          if (stopRequested || terminalWritten) break;
          if (paused && capSnapshot()) break;
          if (paused) continue;
        }
        if (continuationNeeded && !firstPrompt) {
          promptText = 'Continue the task from the work already in this conversation.';
          const queued = pendingSteers.splice(0);
          if (queued.length) {
            promptText += `\n\nSteering sent while paused:\n${queued.map((steer) => steer.text).join('\n\n')}`;
            for (const steer of queued) {
              events.event('message', {
                role: 'user',
                author: steer.author,
                text: clean(bounded(steer.text, 8_000)),
                ref: steer.id,
                delivery: 'read',
              });
            }
          }
          continuationNeeded = false;
        }
        assistantFailure = '';
        mainPromptActive = true;
        try {
          const prompting = chat.session.prompt(promptText, { expandPromptTemplates: false, source: 'rpc' });
          attachCommands();
          await prompting;
        } catch (error) {
          if (!stopRequested && !paused) throw error;
        } finally {
          mainPromptActive = false;
        }
        firstPrompt = false;
        if (stopRequested) break;
        if (paused) continue;
        if (!continuationNeeded) break;
      }
      await commandChain;
      const snapshot = capSnapshot();
      const capped = snapshot !== undefined;
      if (stopRequested) {
        events.event('step', { id: 'task', status: 'failed', detail: 'Stopped before completion' });
        done(`Stopped by ${stopActor}. Saved the work so far.`);
        return 0;
      }
      if (capped) {
        events.event('step', { id: 'task', status: 'failed', detail: 'Usage cap reached' });
        events.event('state', {
          state: 'stopped_at_cap',
          terminal: true,
          cap_usd_cents: cents(snapshot.caps.spendMicroUsd),
          reason: 'Task reached its usage cap.',
        });
        failure('CAP_REACHED', 'Task reached its usage cap.', false);
        return 2;
      }
      if (assistantFailure) throw new Error(assistantFailure);
      events.event('step', { id: 'task', status: 'done' });
      events.event('state', { state: 'done', terminal: true });
      done('Task completed.');
      return 0;
    } finally {
      commands.close();
      unsubscribe();
    }
  } catch (error) {
    const capped = capSnapshot();
    if (capped) {
      events.event('step', { id: 'task', status: 'failed', detail: 'Usage cap reached' });
      events.event('state', {
        state: 'stopped_at_cap',
        terminal: true,
        cap_usd_cents: cents(capped.caps.spendMicroUsd),
        reason: 'Task reached its usage cap.',
      });
      failure('CAP_REACHED', 'Task reached its usage cap.', false);
      return 2;
    }
    const message = error instanceof Error ? error.message : 'headless run failed';
    events.event('step', { id: 'task', status: 'failed', detail: clean(bounded(message, 500)) });
    events.event('state', { state: 'crashed', terminal: true, reason: clean(bounded(message, 500)) });
    failure('OMS_FAILED', message, false);
    return 1;
  } finally {
    try {
      await chat?.close();
    } catch (error) {
      if (!terminalWritten) {
        events.event('state', { state: 'crashed', terminal: true, reason: 'cleanup uncertain' });
        failure('CRASHED', error instanceof Error ? error.message : 'cleanup uncertain', false);
      }
    }
  }
}
