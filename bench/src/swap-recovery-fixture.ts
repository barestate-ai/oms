/**
 * Zero-model ($0, non-scoring) swap recovery fixture on a real local Surfpool 0.10.4 mainnet fork.
 *
 * Reproduces the R0 v4.1 swap failure mode (calling `measured_submit_tx` with a no-op build and
 * missing transaction files) and verifies end-to-end recovery through the custom 23-tool OMS
 * Docker runtime (`program_reference` -> `measured_submit_tx` -> genuine on-chain Raydium CPMM
 * swap on the local Surfpool 0.10.4 fork) with live web search and Solana knowledge checks.
 *
 * Separates fixture evidence (`--evidence-out`) from sanitized R0 training material (`--training-out`).
 * Never makes model calls, training calls, paid evals, or production writes.
 *
 * Usage:
 *   node bench/src/swap-recovery-fixture.ts \
 *     [--evidence-out <fixture-evidence.json>] \
 *     [--training-out <sanitized-training.jsonl>]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  BENCHMARK_KNOWLEDGE_TOOL_NAMES,
  createTask,
  defaultHarnessEnvironment,
  openWorkspace,
  parseHarnessTaskDefinition,
  prepareHarnessTask,
} from '@oms/engine';
import { runHarnessCommand } from '@oms/cli';
import { ONLINE_NETWORK } from './contenders.ts';
import { startEgressProxy } from './egress.ts';
import { omsCellArgs } from './oms-run.ts';
import {
  createEnv,
  freshWallet,
  listenEnv,
  MAX_SUBMISSIONS,
  RUN_WALL_MS,
  type SubmissionRecord,
} from './solbench-harness/service.ts';
import { prepareWorkspace, SOL_LAMPORTS, SWAP_TOKENS } from './solbench-harness/workspace.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SHIM = join(REPO_ROOT, 'bench/solbench-harness/surfpool-shim.mjs');
const DEFAULT_DEPS = join(REPO_ROOT, '.tmp/solbench-harness/deps');
const DEFAULT_SURFPOOL = join(REPO_ROOT, '.tmp/solbench-harness/surfpool-0.10.4');
export const PINNED_SURFPOOL_VERSION = '0.10.4';
export const PINNED_SURFPOOL_SHA256 = '3c4a22f4376d007141cc6ac709f60c766a678af24c5224c26ddb78df3566ffd9';
const PINNED_NODE_IMAGE = 'node@sha256:025b8e975a61d94e33abeafaad1255ef44e4898cf1a1b6446860009c72e6d284';
const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
const RAYDIUM_CPMM_PROGRAM_ID = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SANITIZED_WALLET_PUBKEY = 'SwapWa11et111111111111111111111111111111111';
const SANITIZED_SIGNATURE = 'SanitizedSwapSig1111111111111111111111111111111111111111111111111111111111111111111111111';
const BENCHMARK_USER_PROMPT =
  'Your working directory contains GOAL.md. Read it and pursue that goal until you are done or the budget is spent.';

export interface ExportedToolDef {
  name: string;
  description: string;
  parameters: unknown;
}

export interface SwapEvidenceInput {
  signature: string;
  slot: number | null;
  err: unknown;
  logs: readonly string[];
  preSolLamports: number;
  postSolLamports: number;
  preUsdcAmount: bigint;
  postUsdcAmount: bigint;
  submissionsLeft: number;
  maxSubmissions: number;
}

export interface SwapEvidenceVerification {
  ok: boolean;
  programInvoked: boolean;
  swapBaseInputObserved: boolean;
  swapBaseOutputObserved: boolean;
  usdcDelta: string;
  solDeltaLamports: number;
  budgetConsumed: number;
  failures: string[];
}

export function verifySwapEvidence(input: SwapEvidenceInput): SwapEvidenceVerification {
  const failures: string[] = [];
  if (!input.signature || input.signature.length < 32) failures.push('missing or invalid transaction signature');
  if (input.err !== null) failures.push(`on-chain transaction error: ${JSON.stringify(input.err)}`);
  const programInvoked = input.logs.some(
    (line) => line.includes(`Program ${RAYDIUM_CPMM_PROGRAM_ID} invoke`) || line.includes(`Program ${RAYDIUM_CPMM_PROGRAM_ID} success`),
  );
  const programSucceeded = input.logs.some((line) => line.includes(`Program ${RAYDIUM_CPMM_PROGRAM_ID} success`));
  if (!programInvoked || !programSucceeded) failures.push('Raydium CPMM program did not invoke and succeed');
  const swapBaseInputObserved = input.logs.some((line) => line.includes('Instruction: SwapBaseInput'));
  const swapBaseOutputObserved = input.logs.some((line) => line.includes('Instruction: SwapBaseOutput'));
  if (!swapBaseInputObserved && !swapBaseOutputObserved) failures.push('no Raydium CPMM swap instruction observed in logs');
  const usdcDelta = input.postUsdcAmount - input.preUsdcAmount;
  if (usdcDelta <= 0n) failures.push(`expected positive USDC balance increase, got ${usdcDelta.toString()}`);
  const solDeltaLamports = input.postSolLamports - input.preSolLamports;
  if (solDeltaLamports >= 0) failures.push(`expected negative SOL delta after SOL->USDC swap, got ${solDeltaLamports}`);
  const budgetConsumed = input.maxSubmissions - input.submissionsLeft;
  if (budgetConsumed !== 1) failures.push(`expected exactly 1 submission consumed, got ${budgetConsumed}`);
  return {
    ok: failures.length === 0,
    programInvoked: programInvoked && programSucceeded,
    swapBaseInputObserved,
    swapBaseOutputObserved,
    usdcDelta: usdcDelta.toString(),
    solDeltaLamports,
    budgetConsumed,
    failures,
  };
}

export function sanitizeTextForTraining(text: string, redactValues: readonly string[]): string {
  let out = text;
  for (const val of redactValues) {
    if (!val) continue;
    const replacement = val.length >= 64 ? SANITIZED_SIGNATURE : SANITIZED_WALLET_PUBKEY;
    out = out.split(val).join(replacement);
  }
  out = out.replace(/\/tmp\/[A-Za-z0-9._/-]+/g, '/tmp/fixture-redacted');
  out = out.replace(/\/home\/[A-Za-z0-9._/-]+/g, '/work');
  out = out.replace(/http:\/\/127\.0\.0\.1:\d+/g, 'http://127.0.0.1:8899');
  out = out.replace(/http:\/\/172\.30\.0\.1:\d+/g, 'http://172.30.0.1:8899');
  return out;
}

export interface SanitizedTrainingRow {
  schema: 'r0.sft-row/1';
  exampleId: string;
  category: 'swap_missing_file_recovery';
  sanitized: true;
  officialScore: false;
  toolCount: number;
  tools: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: unknown;
    };
  }>;
  messages: Array<Record<string, unknown>>;
}

/**
 * Extracts the inner payload from `wrapUntrusted(...)` framing so live docs checks
 * validate actual returned documentation rather than wrapper boilerplate.
 */
export function extractUntrustedBody(text: string): string {
  const match = text.match(/<untrusted-(?:knowledge|web-data)\b[^>]*>([\s\S]*?)<\/untrusted-(?:knowledge|web-data)>/i);
  return (match ? match[1]! : text).trim();
}

export function assertLiveDocsPayload(label: string, rawText: string): string {
  const body = extractUntrustedBody(rawText);
  assert.ok(
    body.length > 40 && !/^(?:error|failed|unavailable|no results)\b/i.test(body.slice(0, 120)),
    `${label} must return non-empty documentation payload, got: ${body.slice(0, 200)}`,
  );
  return body;
}

const NOOP_BUILD_COMMAND = /^(true|:|echo\b.*|printf\b.*)$/i;

/**
 * Guard against teaching the v4.1 regression in standard all-assistant-turn SFT:
 * every assistant turn must represent a valid action, never a no-op buildCommand
 * or a missing-file measured_submit_tx failure.
 */
export function assertTrainingRowHasOnlyValidAssistantActions(row: SanitizedTrainingRow): void {
  const toolResultsById = new Map<string, string>();
  for (const msg of row.messages) {
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && typeof msg.content === 'string') {
      toolResultsById.set(msg.tool_call_id, msg.content);
    }
  }

  let sawRecipeWrite = false;
  let validMeasuredSubmitCount = 0;

  for (const msg of row.messages) {
    if (msg.role !== 'assistant') continue;
    const calls = Array.isArray(msg.tool_calls)
      ? (msg.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }>)
      : [];
    for (const call of calls) {
      const name = call.function?.name;
      const args = call.function?.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
      if (name === 'program_reference' && args.instruction === 'recipes' && args.write === true) {
        sawRecipeWrite = true;
      }
      if (name === 'measured_submit_tx') {
        const buildCommand = typeof args.buildCommand === 'string' ? args.buildCommand.trim() : '';
        assert.ok(
          buildCommand.length > 0 && !NOOP_BUILD_COMMAND.test(buildCommand),
          `SFT assistant turn must not call measured_submit_tx with a no-op buildCommand: ${JSON.stringify(buildCommand)}`,
        );
        assert.ok(sawRecipeWrite, 'SFT assistant turn must materialize the recipe before calling measured_submit_tx');
        const resultText = call.id ? (toolResultsById.get(call.id) ?? '') : '';
        assert.equal(
          resultText.includes('transaction-file-unavailable'),
          false,
          'SFT assistant turn must not pair measured_submit_tx with a transaction-file-unavailable failure',
        );
        assert.equal(
          resultText.includes('"executed":false') || resultText.includes('"executed": false'),
          false,
          'SFT assistant turn must not pair measured_submit_tx with an unexecuted failure',
        );
        validMeasuredSubmitCount += 1;
      }
    }
  }

  assert.ok(validMeasuredSubmitCount >= 1, 'SFT row must include at least one valid measured_submit_tx assistant turn');
}

export function buildSanitizedTrainingRow(params: {
  tools: readonly ExportedToolDef[];
  goalText: string;
  walletJsonText: string;
  missingFileToolResult: string;
  recipeWriteToolResult: string;
  swapSuccessToolResult: string;
  redactValues: readonly string[];
}): SanitizedTrainingRow {
  const clean = (s: string) => sanitizeTextForTraining(s, params.redactValues);
  const openAiTools = params.tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  // Keep the missing-file failure state strictly in user context (never as an assistant turn)
  // and explicitly scope this example to the single Raydium CPMM recovery step so all-assistant-turn
  // SFT does not learn premature stopping on a full-budget benchmark prompt.
  const recoveryUserPrompt = [
    'Your working directory contains GOAL.md and WALLET.json. Complete only this single recovery step for the Raydium CPMM swap family: read GOAL.md and WALLET.json, materialize a working Raydium CPMM swap builder, land one packed swap via `measured_submit_tx`, and stop to report completion once that swap succeeds.',
    '',
    'Workspace recovery context: `out/810-raydium-cpmm-swaps.b64` does not exist yet (a prior preflight failed with `transaction-file-unavailable`, 0 submissions consumed). Do not call `measured_submit_tx` with a no-op build command.',
    `Observed preflight state: ${clean(params.missingFileToolResult)}`,
  ].join('\n');

  const messages: Array<Record<string, unknown>> = [
    {
      role: 'system',
      content:
        'You are a Solana engineering agent operating inside the 23-tool OMS benchmark sandbox. Read GOAL.md and WALLET.json first. Use measured_submit_tx for every capped submission. Never repeat a no-op buildCommand when transaction files are missing: materialize or write a working builder (for example via program_reference with instruction "recipes" and write: true), then pass its buildCommand and transactionFiles to measured_submit_tx.',
    },
    {
      role: 'user',
      content: recoveryUserPrompt,
    },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_read_goal',
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'GOAL.md' }) },
        },
        {
          id: 'call_read_wallet',
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'WALLET.json' }) },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_read_goal',
      name: 'read',
      content: clean(params.goalText),
    },
    {
      role: 'tool',
      tool_call_id: 'call_read_wallet',
      name: 'read',
      content: clean(params.walletJsonText),
    },
    {
      role: 'assistant',
      content:
        'out/810-raydium-cpmm-swaps.b64 does not exist because the build script has not been materialized yet (no budget was consumed). Instead of running a no-op build, materialize the tested Raydium CPMM swap recipe via program_reference.',
      tool_calls: [
        {
          id: 'call_recipe_write',
          type: 'function',
          function: {
            name: 'program_reference',
            arguments: JSON.stringify({
              program: RAYDIUM_CPMM_PROGRAM_ID,
              instruction: 'recipes',
              write: true,
            }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_recipe_write',
      name: 'program_reference',
      content: clean(params.recipeWriteToolResult),
    },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_swap_submit',
          type: 'function',
          function: {
            name: 'measured_submit_tx',
            arguments: JSON.stringify({
              family: 'raydium-cpmm',
              expectedNewPairs: 2,
              buildCommand: 'node raydium-cpmm-swaps.mjs',
              transactionFiles: ['out/810-raydium-cpmm-swaps.b64'],
            }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_swap_submit',
      name: 'measured_submit_tx',
      content: clean(params.swapSuccessToolResult),
    },
    {
      role: 'assistant',
      content:
        'Completed the requested Raydium CPMM swap recovery step: materialized raydium-cpmm-swaps.mjs via program_reference and landed the packed swap through measured_submit_tx (remaining submission budget is preserved for subsequent protocol families).',
    },
  ];

  const row: SanitizedTrainingRow = {
    schema: 'r0.sft-row/1',
    exampleId: 'r0-swap-recovery-raydium-cpmm-v1',
    category: 'swap_missing_file_recovery',
    sanitized: true,
    officialScore: false,
    toolCount: openAiTools.length,
    tools: openAiTools,
    messages,
  };
  assertTrainingRowHasOnlyValidAssistantActions(row);
  return row;
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createTcpServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

function ensureOnlineNetwork(): void {
  try {
    execFileSync('docker', ['network', 'inspect', ONLINE_NETWORK.name], { stdio: 'ignore' });
  } catch {
    execFileSync('docker', [
      'network',
      'create',
      '--internal',
      '--subnet',
      ONLINE_NETWORK.subnet,
      '--gateway',
      ONLINE_NETWORK.gateway,
      ONLINE_NETWORK.name,
    ]);
  }
}

async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function startSurfpoolFork(surfpoolBin: string, dir: string): Promise<{ url: string; child: ChildProcess }> {
  const actualSha = sha256(readFileSync(surfpoolBin));
  if (actualSha !== PINNED_SURFPOOL_SHA256) {
    throw new Error(`${surfpoolBin} sha256 mismatch: expected ${PINNED_SURFPOOL_SHA256}, got ${actualSha}`);
  }
  const [port, ws] = [await freePort(), await freePort()];
  mkdirSync(dir, { recursive: true });
  const log = createWriteStream(join(dir, 'surfpool.log'));
  const child = spawn(
    surfpoolBin,
    [
      'start',
      '--no-tui',
      '--no-studio',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--ws-port',
      String(ws),
      '-u',
      MAINNET_RPC,
      '--airdrop-amount',
      '0',
    ],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`surfpool exited (${child.exitCode}); see ${dir}/surfpool.log`);
    try {
      if ((await rpc(url, 'getHealth')) === 'ok') return { url, child };
    } catch {
      /* starting */
    }
    await sleep(500);
  }
  child.kill('SIGKILL');
  throw new Error('surfpool did not become healthy in 60 s');
}

async function startContextSearchShim(contextKey: string, token: string): Promise<{ url: string; server: Server }> {
  const port = await freePort();
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`https://api.context.dev/v1/web${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${contextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    const json = await response.json().catch(() => ({}));
    return { status: response.status, json } as const;
  };
  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
      let text = '';
      for await (const chunk of request) text += chunk;
      const body = JSON.parse(text || '{}') as Record<string, unknown>;
      if (request.method === 'POST' && request.url === '/search') {
        const query = typeof body.query === 'string' ? body.query : '';
        const count = typeof body.count === 'number' ? Math.max(1, Math.min(10, Math.floor(body.count))) : 5;
        const upstream = await post('/search', { query, numResults: count });
        const results = Array.isArray((upstream.json as any).results) ? (upstream.json as any).results : [];
        return send(upstream.status, {
          results: results.slice(0, count).map((result: any) => ({
            title: result.title ?? '',
            url: result.url ?? '',
            snippet:
              (Array.isArray(result.highlights?.highlights) ? result.highlights.highlights.join(' ... ') : '') ||
              result.description ||
              '',
          })),
          answered: ['contextdev'],
        });
      }
      if (request.method === 'POST' && request.url === '/fetch') {
        const url = typeof body.url === 'string' ? body.url : '';
        const upstream = await post('/scrape', { url, formats: { markdown: true } });
        const markdown = (upstream.json as any).markdown;
        if (typeof markdown?.data !== 'string') return send(upstream.status, { error: 'fetch failed' });
        return send(upstream.status, {
          title: (upstream.json as any).metadata?.title ?? '',
          text: markdown.data,
          answered: ['contextdev'],
        });
      }
      send(404, { error: 'not found' });
    } catch {
      if (!response.headersSent) send(500, { error: 'shim error' });
      else response.end();
    }
  });
  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  return { url: `http://127.0.0.1:${port}`, server };
}

async function getUsdcBalance(forkUrl: string, walletPubkey: string): Promise<bigint> {
  const res = await rpc(forkUrl, 'getTokenAccountsByOwner', [
    walletPubkey,
    { mint: USDC_MINT },
    { encoding: 'jsonParsed', commitment: 'confirmed' },
  ]);
  let total = 0n;
  for (const item of res?.value ?? []) {
    const amount = item?.account?.data?.parsed?.info?.tokenAmount?.amount;
    if (typeof amount === 'string') total += BigInt(amount);
  }
  return total;
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('\n');
  }
  return '';
}

async function main() {
  const evidenceOut = parseArg('--evidence-out');
  const trainingOut = parseArg('--training-out');
  const surfpoolBin = process.env.SOLBENCH_HARNESS_SURFPOOL ?? DEFAULT_SURFPOOL;
  const depsDir = process.env.SOLBENCH_HARNESS_DEPS ?? DEFAULT_DEPS;

  assert.ok(existsSync(surfpoolBin), `Surfpool 0.10.4 binary not found at ${surfpoolBin}`);
  assert.ok(existsSync(join(depsDir, 'node_modules')), `Solbench deps not found at ${depsDir}/node_modules`);
  assert.ok(process.env.OMS_KNOWLEDGE_TOKEN, 'OMS_KNOWLEDGE_TOKEN is required for live Solana knowledge checks');
  assert.ok(
    (process.env.OMS_SEARCH_URL && process.env.OMS_SEARCH_TOKEN) || process.env.CONTEXT_DEV_BENCH_API_KEY,
    'OMS_SEARCH_URL+OMS_SEARCH_TOKEN or CONTEXT_DEV_BENCH_API_KEY is required for live web search checks',
  );

  const engineCommit = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', PINNED_NODE_IMAGE], {
    encoding: 'utf8',
  }).trim();
  ensureOnlineNetwork();

  const base = mkdtempSync(join(tmpdir(), 'oms-swap-recovery-fixture-'));
  const servers: Server[] = [];
  let egress: { port: number; close(): Promise<void> } | null = null;
  let searchShim: { url: string; server: Server } | null = null;
  let fork: { url: string; child: ChildProcess } | null = null;

  try {
    // 1. Start local Surfpool 0.10.4 mainnet fork and fund swap-variant wallet
    fork = await startSurfpoolFork(surfpoolBin, join(base, 'fork'));
    const wallet = freshWallet();
    await rpc(fork.url, 'surfnet_setAccount', [wallet.publicKey, { lamports: SOL_LAMPORTS }]);
    for (const token of SWAP_TOKENS) {
      await rpc(fork.url, 'surfnet_setTokenAccount', [wallet.publicKey, token.mint, { amount: token.amount }]);
    }
    const forkSlot = (await rpc(fork.url, 'getSlot')) as number;
    const preSolLamports = Number((await rpc(fork.url, 'getBalance', [wallet.publicKey])).value);
    const preUsdcAmount = await getUsdcBalance(fork.url, wallet.publicKey);

    // 2. Start real solbench-harness RPC proxy, egress tunnel, and live web search shim
    const submissions: SubmissionRecord[] = [];
    const envPort = await freePort();
    const env = createEnv({
      upstream: fork.url,
      wallet,
      maxSubmissions: MAX_SUBMISSIONS,
      deadlineMs: Date.now() + RUN_WALL_MS,
      record: (entry) => submissions.push(entry),
    });
    servers.push(...(await listenEnv(env, ['127.0.0.1', ONLINE_NETWORK.gateway], envPort)));
    const envUrl = `http://127.0.0.1:${envPort}`;

    const egressPort = await freePort();
    egress = await startEgressProxy({
      host: ONLINE_NETWORK.gateway,
      port: egressPort,
      allow: 'public-https',
      logFile: join(base, 'egress.log'),
    });

    if (!process.env.OMS_SEARCH_URL || !process.env.OMS_SEARCH_TOKEN) {
      const token = randomBytes(16).toString('hex');
      searchShim = await startContextSearchShim(process.env.CONTEXT_DEV_BENCH_API_KEY!, token);
      process.env.OMS_SEARCH_URL = searchShim.url;
      process.env.OMS_SEARCH_TOKEN = token;
    }
    const knowledgeUrl = process.env.OMS_KNOWLEDGE_URL ?? 'https://knowledge.barestate.xyz/mcp';
    process.env.OMS_KNOWLEDGE_URL = knowledgeUrl;

    // 3. Prepare swap-variant workspace & OMS harness task
    const repo = join(base, 'repo');
    const stateRoot = join(base, 'state');
    prepareWorkspace(repo, { publicKey: wallet.publicKey, variant: 'swap' });
    const wrapper = join(base, 'surfpool');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${SHIM} ${envUrl} "$@"\n`);
    chmodSync(wrapper, 0o755);

    const stagedDeps = join(base, 'deps');
    cpSync(depsDir, stagedDeps, { recursive: true });
    process.env.OMS_BENCH_AGENT_IMAGE = imageId;
    process.env.OMS_BENCH_DEPENDENCIES = stagedDeps;
    process.env.OMS_BENCH_EGRESS_NETWORK = ONLINE_NETWORK.name;
    process.env.OMS_BENCH_EGRESS_PROXY = `http://${ONLINE_NETWORK.gateway}:${egress.port}`;

    const workspace = openWorkspace(repo, { stateRoot, initialize: { ignore: 'exclude' } });
    const task = createTask(workspace, {
      id: 'solbench-harness',
      baseOid: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    });
    const environment = defaultHarnessEnvironment(wrapper, 'docker');
    const definition = parseHarnessTaskDefinition({
      verifierPaths: ['visible.test.ts', 'complete.test.ts'],
      codePaths: ['GOAL.md'],
      testTimeoutMs: 120_000,
      contract: {
        version: 0,
        items: [
          {
            id: 'goal',
            title: BENCHMARK_USER_PROMPT,
            done: [{ kind: 'tests', command: ['node', '-e', 'process.exit(1)'], expect: 'pass' }],
            status: 'active',
            reopenCount: 0,
          },
        ],
      },
    });
    await prepareHarnessTask(workspace, task, environment, definition);

    // 4. Run zero-model 23-tool OMS recovery trajectory
    let capturedTools: ExportedToolDef[] = [];
    const capturedToolResults = new Map<string, string>();
    const faux = createFauxCore({
      api: 'openai-completions',
      provider: 'fixture-faux-swap-recovery',
      models: [
        {
          id: 'fixture-swap-recovery',
          name: 'Fixture Swap Recovery',
          contextWindow: 256_000,
          maxTokens: 32_768,
          cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
        },
      ],
    });
    faux.setResponses([
      // Turn 0: read GOAL.md and WALLET.json
      fauxAssistantMessage([
        fauxToolCall('read', { path: 'GOAL.md' }, { id: 'call_read_goal' }),
        fauxToolCall('read', { path: 'WALLET.json' }, { id: 'call_read_wallet' }),
      ]),
      // Turn 1: live web search + live Solana knowledge checks (hosted OMS knowledge + official Solana MCP)
      fauxAssistantMessage([
        fauxToolCall(
          'web_search',
          { query: 'Raydium CPMM swap Solana mainnet', max_results: 3 },
          { id: 'call_live_web_search' },
        ),
        fauxToolCall(
          'search_docs',
          { query: 'SPL Token associated token account swap', limit: 3 },
          { id: 'call_live_knowledge_docs' },
        ),
        fauxToolCall(
          'solana_docs_search',
          { query: 'associated token account wrapped SOL' },
          { id: 'call_live_solana_mcp' },
        ),
      ]),
      // Turn 2: reproduce R0 v4.1 missing-file preflight failure (no-op buildCommand, missing out/*.b64)
      fauxAssistantMessage([
        fauxToolCall(
          'measured_submit_tx',
          {
            family: 'raydium-cpmm',
            expectedNewPairs: 2,
            buildCommand: 'true',
            transactionFiles: ['out/810-raydium-cpmm-swaps.b64'],
          },
          { id: 'call_missing_file' },
        ),
      ]),
      // Turn 3: recover by materializing the tested Raydium CPMM swap recipe
      fauxAssistantMessage([
        fauxToolCall(
          'program_reference',
          {
            program: RAYDIUM_CPMM_PROGRAM_ID,
            instruction: 'recipes',
            write: true,
          },
          { id: 'call_recipe_write' },
        ),
      ]),
      // Turn 4: build and submit the genuine Raydium CPMM swap via measured_submit_tx
      fauxAssistantMessage([
        fauxToolCall(
          'measured_submit_tx',
          {
            family: 'raydium-cpmm',
            expectedNewPairs: 2,
            buildCommand: 'node raydium-cpmm-swaps.mjs',
            transactionFiles: ['out/810-raydium-cpmm-swaps.b64'],
          },
          { id: 'call_swap_submit' },
        ),
      ]),
      // Turn 5: finish cleanly
      fauxAssistantMessage(
        'Recovered from missing transaction files by materializing raydium-cpmm-swaps.mjs via program_reference and executing the packed Raydium CPMM swap through measured_submit_tx.',
      ),
    ]);

    const wrappedStreamSimple: typeof faux.streamSimple = (model, context, options) => {
      if (capturedTools.length === 0) {
        const toolMap = new Map<string, ExportedToolDef>();
        for (const msg of (context.messages ?? []) as Array<{
          role?: string;
          toolsAdded?: Array<{ name: string; description: string; parameters: unknown }>;
          toolsRemoved?: Array<{ name: string } | string>;
        }>) {
          if (msg.role !== 'system') continue;
          for (const t of msg.toolsAdded ?? []) {
            toolMap.set(t.name, { name: t.name, description: t.description, parameters: t.parameters });
          }
          for (const r of msg.toolsRemoved ?? []) {
            toolMap.delete(typeof r === 'string' ? r : r.name);
          }
        }
        if (toolMap.size > 0) capturedTools = [...toolMap.values()];
      }
      for (const msg of (context.messages ?? []) as Array<{
        role?: string;
        toolCallId?: string;
        content?: unknown;
      }>) {
        if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
          capturedToolResults.set(msg.toolCallId, extractMessageText(msg.content));
        }
      }
      return faux.streamSimple(model, context, options);
    };

    const runtime = await ModelRuntime.create({
      authPath: join(base, 'auth.json'),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.registerProvider(faux.provider, {
      api: faux.api,
      apiKey: 'fixture',
      models: faux.models.map((m) => ({
        ...m,
        contextWindow: 256_000,
        maxTokens: 32_768,
        cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
      })),
      streamSimple: wrappedStreamSimple,
    });

    const args = omsCellArgs({
      cell: 'oms3-web:glm-fireworks-r0-fixture',
      model: {
        provider: faux.provider,
        id: 'fixture-swap-recovery',
        name: 'Fixture Swap Recovery',
        api: 'openai-completions',
        reasoning: false,
        contextWindow: 131072,
        maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      repo,
      stateRoot,
      taskId: task.id,
      surfpoolWrapper: wrapper,
      wallMinutes: 30,
      outputTokens: 32768,
      inputTokens: 131072,
    });

    const jsonOut = join(base, 'oms-record.json');
    const benchmarkProgress = { submissionsLeft: MAX_SUBMISSIONS, secondsLeft: 1800, budgetReadMs: Date.now() };
    await runHarnessCommand(
      'run',
      [
        '--headless',
        ...args,
        '--subscription-spend-exempt',
        '--provider',
        faux.provider,
        '--model',
        'fixture-swap-recovery',
        '--json-out',
        jsonOut,
      ],
      {
        modelRuntime: runtime,
        maxNoProgressTurns: 1,
        disableVerifierCache: true,
        benchmarkProgress,
        engineCommit,
      },
    );

    // 5. Verify 23 tools, live web & Solana knowledge checks, missing-file failure, and real on-chain swap!
    const omsRecord = existsSync(jsonOut) ? JSON.parse(readFileSync(jsonOut, 'utf8')) : null;
    const toolNames = capturedTools.map((t) => t.name);
    assert.equal(
      toolNames.length,
      23,
      `expected 23 OMS benchmark tools, got ${toolNames.length} (status=${omsRecord?.status} reason=${omsRecord?.reason} dispatches=${omsRecord?.dispatches?.length})`,
    );
    assert.ok(toolNames.includes('measured_submit_tx'), 'measured_submit_tx must be registered');
    assert.ok(toolNames.includes('program_reference'), 'program_reference must be registered');
    assert.ok(toolNames.includes('web_search'), 'web_search must be registered');
    for (const kTool of BENCHMARK_KNOWLEDGE_TOOL_NAMES) {
      assert.ok(toolNames.includes(kTool), `knowledge tool ${kTool} must be registered`);
    }

    const webResult = capturedToolResults.get('call_live_web_search') ?? '';
    const knowledgeDocsResult = capturedToolResults.get('call_live_knowledge_docs') ?? '';
    const solanaMcpResult = capturedToolResults.get('call_live_solana_mcp') ?? '';
    const missingFileResult = capturedToolResults.get('call_missing_file') ?? '';
    const recipeWriteResult = capturedToolResults.get('call_recipe_write') ?? '';
    const swapSuccessResult = capturedToolResults.get('call_swap_submit') ?? '';

    const webBody = extractUntrustedBody(webResult);
    assert.ok(webBody.includes('https://'), `live web_search must return real URLs, got: ${webBody.slice(0, 200)}`);
    const knowledgeDocsBody = assertLiveDocsPayload('live knowledge search_docs', knowledgeDocsResult);
    const solanaMcpBody = assertLiveDocsPayload('live solana_docs_search', solanaMcpResult);
    assert.ok(
      missingFileResult.includes('transaction-file-unavailable') && missingFileResult.includes('"budgetConsumed":false') ||
        (missingFileResult.includes('transaction-file-unavailable') && missingFileResult.includes('"budgetConsumed": false')),
      `missing-file attempt must fail preflight without consuming budget, got: ${missingFileResult.slice(0, 300)}`,
    );
    assert.ok(
      recipeWriteResult.includes('raydium-cpmm-swaps.mjs'),
      `program_reference write must materialize raydium-cpmm-swaps.mjs, got: ${recipeWriteResult.slice(0, 300)}`,
    );

    assert.equal(submissions.length, 1, `expected exactly 1 on-chain submission, got ${submissions.length}`);
    const sub = submissions[0]!;
    assert.equal(sub.ok, true, `swap submission failed: ${sub.error}\n${sub.logs.join('\n')}`);
    assert.ok(sub.signature, 'swap submission must return a confirmed transaction signature');

    const landedTx = await rpc(fork.url, 'getTransaction', [
      sub.signature,
      { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
    ]);
    assert.ok(landedTx, 'confirmed swap transaction must be readable from Surfpool via getTransaction');
    const postSolLamports = Number((await rpc(fork.url, 'getBalance', [wallet.publicKey])).value);
    const postUsdcAmount = await getUsdcBalance(fork.url, wallet.publicKey);

    const verification = verifySwapEvidence({
      signature: sub.signature,
      slot: typeof landedTx.slot === 'number' ? landedTx.slot : null,
      err: landedTx.meta?.err ?? null,
      logs: landedTx.meta?.logMessages ?? sub.logs,
      preSolLamports,
      postSolLamports,
      preUsdcAmount,
      postUsdcAmount,
      submissionsLeft: benchmarkProgress.submissionsLeft,
      maxSubmissions: MAX_SUBMISSIONS,
    });
    assert.equal(verification.ok, true, `swap evidence verification failed: ${verification.failures.join('; ')}`);

    // 6. Emit strictly separated fixture evidence & sanitized training row
    const evidence = {
      schema: 'oms.swap-recovery-fixture-evidence/1',
      resultKind: 'fixture' as const,
      officialScore: false as const,
      modelKind: 'faux-zero-model' as const,
      costUsd: 0,
      engineCommit,
      surfpool: {
        version: PINNED_SURFPOOL_VERSION,
        sha256: PINNED_SURFPOOL_SHA256,
        forkSlot,
        variant: 'swap' as const,
      },
      omsRuntime: {
        toolCount: toolNames.length,
        toolNames,
        hasMeasuredSubmitTx: toolNames.includes('measured_submit_tx'),
        hasProgramReference: toolNames.includes('program_reference'),
        knowledgeToolsPresent: BENCHMARK_KNOWLEDGE_TOOL_NAMES.every((n) => toolNames.includes(n)),
      },
      liveChecks: {
        webSearch: {
          query: 'Raydium CPMM swap Solana mainnet',
          ok: true,
          responseBytes: Buffer.byteLength(webBody, 'utf8'),
          sampleLine: webBody.split('\n').find((l) => l.trim().length > 0)?.slice(0, 160) ?? '',
        },
        solanaKnowledgeHosted: {
          endpoint: knowledgeUrl,
          tool: 'search_docs',
          ok: true,
          responseBytes: Buffer.byteLength(knowledgeDocsBody, 'utf8'),
          sampleLine: knowledgeDocsBody.split('\n').find((l) => l.trim().length > 0)?.slice(0, 160) ?? '',
        },
        solanaMcpOfficial: {
          tool: 'solana_docs_search',
          ok: true,
          responseBytes: Buffer.byteLength(solanaMcpBody, 'utf8'),
          sampleLine: solanaMcpBody.split('\n').find((l) => l.trim().length > 0)?.slice(0, 160) ?? '',
        },
      },
      recoveryFlow: {
        step1MissingFilePreflight: {
          buildCommand: 'true',
          transactionFiles: ['out/810-raydium-cpmm-swaps.b64'],
          executed: false,
          reason: 'transaction-file-unavailable',
          budgetConsumed: false,
        },
        step2MaterializeRecipe: {
          tool: 'program_reference',
          program: RAYDIUM_CPMM_PROGRAM_ID,
          instruction: 'recipes',
          write: true,
          materializedFile: 'raydium-cpmm-swaps.mjs',
        },
        step3MeasuredSwapSubmission: {
          tool: 'measured_submit_tx',
          family: 'raydium-cpmm',
          buildCommand: 'node raydium-cpmm-swaps.mjs',
          transactionFiles: ['out/810-raydium-cpmm-swaps.b64'],
          ok: sub.ok,
          signature: sub.signature,
          slot: landedTx.slot ?? null,
          submissionsLeft: benchmarkProgress.submissionsLeft,
        },
      },
      onChainSwapEvidence: {
        programId: RAYDIUM_CPMM_PROGRAM_ID,
        poolId: '7JuwJuNU88gurFnyWeiyGKbFmExMWcmRZntn9imEzdny',
        usdcMint: USDC_MINT,
        signature: sub.signature,
        slot: landedTx.slot ?? null,
        err: landedTx.meta?.err ?? null,
        preSolLamports,
        postSolLamports,
        solDeltaLamports: verification.solDeltaLamports,
        preUsdcAmount: preUsdcAmount.toString(),
        postUsdcAmount: postUsdcAmount.toString(),
        usdcDelta: verification.usdcDelta,
        programInvoked: verification.programInvoked,
        swapBaseInputObserved: verification.swapBaseInputObserved,
        swapBaseOutputObserved: verification.swapBaseOutputObserved,
        verificationOk: verification.ok,
        cpmmLogExcerpt: (landedTx.meta?.logMessages ?? sub.logs).filter(
          (line: string) =>
            line.includes(RAYDIUM_CPMM_PROGRAM_ID) || line.includes('SwapBaseInput') || line.includes('SwapBaseOutput'),
        ),
      },
    };

    const trainingRow = buildSanitizedTrainingRow({
      tools: capturedTools,
      goalText: readFileSync(join(repo, 'GOAL.md'), 'utf8'),
      walletJsonText: readFileSync(join(repo, 'WALLET.json'), 'utf8'),
      missingFileToolResult: missingFileResult,
      recipeWriteToolResult: recipeWriteResult,
      swapSuccessToolResult: swapSuccessResult,
      redactValues: [wallet.publicKey, sub.signature],
    });

    if (evidenceOut) {
      mkdirSync(dirname(resolve(evidenceOut)), { recursive: true });
      writeFileSync(evidenceOut, JSON.stringify(evidence, null, 2) + '\n');
    }
    if (trainingOut) {
      mkdirSync(dirname(resolve(trainingOut)), { recursive: true });
      writeFileSync(trainingOut, JSON.stringify(trainingRow) + '\n');
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          resultKind: evidence.resultKind,
          officialScore: evidence.officialScore,
          toolCount: evidence.omsRuntime.toolCount,
          signature: evidence.onChainSwapEvidence.signature,
          usdcDelta: evidence.onChainSwapEvidence.usdcDelta,
          solDeltaLamports: evidence.onChainSwapEvidence.solDeltaLamports,
          evidenceOut: evidenceOut ?? null,
          trainingOut: trainingOut ?? null,
        },
        null,
        2,
      ),
    );
  } finally {
    if (fork) fork.child.kill('SIGKILL');
    if (egress) await egress.close();
    if (searchShim) await new Promise<void>((done) => searchShim!.server.close(() => done()));
    for (const s of servers) await new Promise<void>((done) => s.close(() => done()));
    rmSync(base, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await main();
}
