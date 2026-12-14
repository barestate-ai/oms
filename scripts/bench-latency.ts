// Offline latency bench for the audited hot paths: CLI boot, host file tools, TUI readiness per frame,
// knowledge MCP calls and Surfnet start. Runs against a temp HOME, local servers and no provider or paid API.
// Usage: node scripts/bench-latency.ts [--quick] [--slow] [--json out.json]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

const { values: flags } = parseArgs({
  options: { quick: { type: 'boolean' }, slow: { type: 'boolean' }, json: { type: 'string' } },
});
const quick = flags.quick === true;
const N = (full: number, small = 3) => (quick ? small : full);
const repo = realpathSync(new URL('..', import.meta.url));

// The product's own lookup, resolved before HOME moves: a checkout's .tmp/tools copy, else ~/.oms/tools/surfpool-<pinned>.
const { defaultHarnessEnvironment } = await import('../packages/engine/src/runtime/environment.ts');
const surfpool = defaultHarnessEnvironment(process.env.SURFPOOL_BINARY || undefined, 'host').binary;

// Fresh state root for this process and every child: no real HOME, OMS state or credentials.
const state = realpathSync(mkdtempSync(join(tmpdir(), 'oms-bench-')));
const home = join(state, 'home');
mkdirSync(home, { mode: 0o700 });
for (const name of Object.keys(process.env))
  if (/^(OMS_|PI_)|KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  HOME: home,
  OMS_HOME: join(home, '.oms'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local/share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local/state'),
});

// Counts every process start made in this process, including the ESM named imports inside the engine.
let spawns = 0;
const childProcess = createRequire(import.meta.url)('node:child_process');
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[name];
  childProcess[name] = function (this: unknown, ...args: unknown[]) {
    spawns++;
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

type Extra = Record<string, number | string>;
interface Row {
  case: string;
  n: number;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  extra: Extra;
}
const rows: Row[] = [];
const nearestRank = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
const oneToTwenty = Array.from({ length: 20 }, (_, i) => i + 1);
assert.equal(nearestRank(oneToTwenty, 0.95), 19);
assert.equal(nearestRank(oneToTwenty, 0.5), 10);
const unmeasured = (name: string, extra: Extra) =>
  void rows.push({ case: name, n: 0, p50: null, p95: null, mean: null, extra });
const skip = (name: string, reason: string) => unmeasured(name, { skipped: reason });

/**
 * Times `op` n times after `warm` untimed runs. An op that returns a number reports its own sample (ms).
 * Spawns are reported per call; each of `totals` as its change over the n timed calls.
 */
async function bench(
  name: string,
  n: number,
  warm: number,
  op: () => Promise<unknown> | unknown,
  extra: Extra = {},
  totals: Record<string, () => number> = {},
): Promise<void> {
  for (let i = 0; i < warm; i++) await op();
  const counters = Object.entries({ spawns: () => spawns, ...totals });
  const before = counters.map(([, read]) => read());
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const start = performance.now();
    const own = await op();
    times.push(typeof own === 'number' ? own : performance.now() - start);
  }
  const [spawned, ...changes] = counters.map(([key, read], i) => [key, read() - before[i]!] as const);
  const sorted = [...times].sort((a, b) => a - b);
  rows.push({
    case: name,
    n,
    p50: nearestRank(sorted, 0.5),
    p95: nearestRank(sorted, 0.95),
    mean: times.reduce((sum, t) => sum + t, 0) / n,
    extra: { spawns_per_call: spawned![1] / n, ...Object.fromEntries(changes), ...extra },
  });
}

async function cliCases(): Promise<void> {
  const bin = join(repo, 'packages/cli/src/bin.ts');
  const run = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd: state, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? resolve(stderr) : reject(new Error(`oms exited ${code}: ${stderr}`)),
      );
    });
  // A separate run with a load hook, so the hook's own cost stays out of the timed runs.
  const hook = `import{registerHooks}from'node:module';import{writeSync}from'node:fs';const s=new Set();registerHooks({load(u,c,n){if(u.startsWith('file:'))s.add(u);return n(u,c)}});process.on('exit',()=>writeSync(2,'\\nBENCH_MODULES '+s.size+'\\n'))`;
  const traced = await run('--import', `data:text/javascript,${encodeURIComponent(hook)}`, bin, '--version');
  const modules = Number(/BENCH_MODULES (\d+)/.exec(traced)?.[1] ?? NaN);
  await bench('cli_version', N(15), 2, () => run(bin, '--version'), { modules_loaded: modules });
  await bench('cli_help', N(15), 2, () => run(bin, '--help'));
}

async function toolCases(): Promise<void> {
  if (process.platform !== 'linux') return skip('tool_*', 'host tool cases target the Linux host backend');
  const { hostBackend } = await import('../packages/engine/src/runtime/execution-backend.ts');
  const { createSandboxTools } = await import('../packages/engine/src/runtime/sandbox-tools.ts');
  const { trackRuntimeProcesses } = await import('../packages/engine/src/runtime/recovery.ts');
  const { acquireMutationLease, inspectMutationLease } = await import('../packages/engine/src/workspace/lease.ts');
  const base = join(state, 'tools');
  const [root, control, leases, work] = ['project', 'control', 'leases', 'work'].map((name) => join(base, name));
  for (const dir of [root, control, leases, work, join(root, 'src')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['a', 'b', 'c', 'd'])
    writeFileSync(join(root, 'src', `${name}.ts`), `export const ${name} = 1;\n`.repeat(80));
  writeFileSync(join(root, 'notes.txt'), 'header\nvalue = alpha;\nfooter\n');
  // The chat's own per-spawn bookkeeping: a held lease and the runtime-process tracker (session-environment.ts claimRuntime).
  const leaseFile = join(leases, 'lease.json');
  const lease = acquireMutationLease(leaseFile);
  const owner = inspectMutationLease(leaseFile);
  if (owner.status !== 'live') throw new Error('bench lease is not live');
  const tracker = trackRuntimeProcesses(leaseFile, owner.owner, work, [root], true);
  // The options createSessionTools passes for a Linux host chat; approval is answered 'allow' so no human wait is timed.
  const tools = createSandboxTools({
    onSpawn: tracker.onSpawn,
    backend: hostBackend(),
    approvalPolicy: 'allow',
    hostTrust: { yolo: false, allowed: new Set<string>() },
    writeDetails: true,
    sharedSource: true,
    protectedPaths: [join(root, '.oms-agents')],
    taskName: 'bench',
    mounts: {
      projectMount: { hostPath: root, containerPath: root, mode: 'rw' },
      extraMounts: [],
      readOnlyMounts: [],
      volumes: [],
      shadowMounts: [],
    },
    leaseDir: leases,
    sourceControlDir: control,
    surfnetPort: 8899,
    signal: new AbortController().signal,
  });
  const registered = new Map<string, ToolDefinition>();
  tools.extension({ registerTool: (tool: ToolDefinition) => registered.set(tool.name, tool), on() {} } as never);
  const call = (name: string, input: unknown) =>
    registered.get(name)!.execute(`bench-${name}`, input as never, undefined, undefined, {} as never);
  try {
    await bench('tool_read', N(30), 2, () => call('read', { path: 'src/a.ts' }));
    let writes = 0;
    await bench('tool_write', N(30), 2, () =>
      call('write', { path: 'out/w.txt', content: `${'w'.repeat(2_000)}\n${++writes}\n` }),
    );
    let flip = false;
    await bench('tool_edit', N(30), 2, () => {
      const [from, to] = (flip = !flip) ? ['alpha', 'beta'] : ['beta', 'alpha'];
      return call('edit', { path: 'notes.txt', edits: [{ oldText: `value = ${from};`, newText: `value = ${to};` }] });
    });
    await bench('tool_bash', N(30), 2, () => call('bash', { command: 'true' }));
    await bench('read_batch4', N(15), 2, () =>
      Promise.all(['a', 'b', 'c', 'd'].map((name) => call('read', { path: `src/${name}.ts` }))),
    );
  } finally {
    await tools.dispose();
    tracker.clear();
    lease.release();
  }
}

/** ~200 pi messages (~500 KB): a long system prompt, then user / assistant tool call / tool result turns. */
function syntheticTranscript(): unknown[] {
  const at = Date.now();
  const messages: unknown[] = [{ role: 'user', content: [{ type: 'text', text: 'S'.repeat(24_000) }], timestamp: at }];
  for (let i = 0; messages.length < 199; i++) {
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: `Step ${i}: ${'fix the test '.repeat(20)}` }],
      timestamp: at,
    });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading the file. '.repeat(30) },
        { type: 'toolCall', id: `call_${i}`, name: 'read', arguments: { path: `src/file${i}.ts` } },
      ],
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
      stopReason: 'toolUse',
      timestamp: at,
    });
    messages.push({
      role: 'toolResult',
      toolCallId: `call_${i}`,
      toolName: 'read',
      content: [{ type: 'text', text: `export const value${i} = ${i};\n`.repeat(200) }],
      details: { truncation: 'x'.repeat(2_000) },
      isError: false,
      timestamp: at,
    });
  }
  return messages;
}

async function tuiCases(): Promise<void> {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { createCoreApi } = await import('../packages/engine/src/runtime/session-api.ts');
  const { createBudgetLedger, DEFAULT_BUDGET_CAPS } = await import('@oms/core');
  // measuredInputBound spreads every message, so this getter counts transcript measurements.
  let measurements = 0;
  const system = Object.defineProperty({ role: 'system' }, 'content', {
    enumerable: true,
    get: () => (measurements++, 'You are OMS.'),
  });
  const messages = [system, ...syntheticTranscript()];
  const transcriptBytes = Buffer.byteLength(
    JSON.stringify(messages.map((m) => ({ ...(m as object), details: undefined }))),
  );
  measurements = 0;
  const ledger = createBudgetLedger({
    caps: DEFAULT_BUDGET_CAPS,
    clock: Date.now,
    executionMode: 'interactive',
    persist: () => {},
  });
  // Pi's built-in catalog with synthetic keys in memory (as provider-controls.test.ts does); no network.
  const stored = new Map<string, { type: 'api_key'; key: string }>();
  const modelRuntime = await ModelRuntime.create({
    credentials: {
      read: async (id: string) => stored.get(id),
      list: async () => [...stored].map(([providerId, value]) => ({ providerId, type: value.type })),
      modify: async (id: string, fn: (value: unknown) => Promise<unknown>) => fn(stored.get(id)),
      delete: async (id: string) => void stored.delete(id),
    },
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  } as never);
  // The product's own session API over a stub session, as session-api-readiness.test.ts builds it.
  const core = createCoreApi({
    options: { maxOutputTokens: 32_768, environment: {} },
    life: {
      controller: new AbortController(),
      withUserOperation: (action: () => Promise<unknown>) => action(),
      surf: { mode: 'offline' },
      releaseResources: async () => {},
    },
    env: { budget: ledger, executionMode: 'interactive', root: { codeRoot: '/work', agentRoot: '/agent' } },
    tools: { sandboxTools: {} },
    model: {
      session: { agent: { state: { messages } }, settingsManager: {} },
      modelRuntime,
      settingsManager: {},
      created: {},
      checkAuthFile: () => {},
    },
    account: {},
    owner: 'bench',
  } as never);
  for (const [name, providers] of [
    ['tui_readiness_frame', ['anthropic', 'openai']],
    ['tui_readiness_frame_openrouter', ['anthropic', 'openai', 'openrouter']],
  ] as const) {
    for (const provider of providers) stored.set(provider, { type: 'api_key', key: 'synthetic-bench-key' });
    await modelRuntime.refresh({ allowNetwork: false });
    // One frame reads the catalog once (interface.ts frameModels). Frames repeat on an unchanged transcript.
    const models = core.listModels();
    measurements = 0;
    core.listModels();
    const perFrame = measurements;
    await bench(name, N(30), 2, () => void core.listModels(), {
      models_listed: models.length,
      models_selectable: models.filter((m) => m.selectable).length,
      messages: messages.length,
      transcript_kb: Math.round(transcriptBytes / 1024),
      measurements_per_frame: perFrame,
      serialized_kb_per_frame: Math.round((perFrame * transcriptBytes) / 1024),
    });
  }
}

async function knowledgeCases(): Promise<void> {
  const { createKnowledgeExtension } = await import('../packages/engine/src/runtime/knowledge-service.ts');
  // A stateless MCP tools/call answer, shaped like knowledge-service.test.ts's mock.
  const answer = 'Use getAssociatedTokenAddressSync with the token program that owns the mint. '.repeat(30);
  const reply = (id: number) =>
    JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: answer }] } });
  let connections = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'content-type': 'application/json' }).end(reply((JSON.parse(body) as { id: number }).id));
  });
  server.on('connection', () => connections++);
  // No Keep-Alive hint from the server, so the client's own idle timeout decides (a hint would override it).
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const tools = new Map<string, ToolDefinition>();
  createKnowledgeExtension({ endpoint, token: 'synthetic-bench-token' })!({
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as never);
  const calls = {
    search_docs: { query: 'create associated token account' },
    api_lookup: { name: 'getAssociatedTokenAddressSync' },
    decode_error: { code: '0x1771' },
  };
  const call = (name: keyof typeof calls) =>
    tools.get(name)!.execute(`bench-${name}`, calls[name] as never, undefined, undefined, {} as never);
  try {
    const newConnections = { new_connections: () => connections };
    for (const name of Object.keys(calls) as (keyof typeof calls)[])
      await bench(`knowledge_${name}`, N(30), 2, () => call(name), { response_bytes: reply(1).length }, newConnections);
    if (!flags.slow) skip('knowledge_idle_4.5s', 'pass --slow to time 5 calls spaced 4.5 s apart (~23 s)');
    else {
      // Sessions install their connection settings at start; this build may predate that.
      const assembly: { keepConnectionsAlive?: () => void } =
        await import('../packages/engine/src/runtime/session-assembly.ts');
      assembly.keepConnectionsAlive?.();
      // Each call follows 4.5 s of idle, past undici's default 4 s keep-alive; only the call is timed.
      await bench(
        'knowledge_idle_4.5s',
        5,
        0,
        async () => {
          await sleep(4_500);
          const start = performance.now();
          await call('search_docs');
          return performance.now() - start;
        },
        {},
        newConnections,
      );
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function surfnetCase(): Promise<void> {
  if (!existsSync(surfpool))
    return skip('surfnet_ready', `no Surfpool binary at ${surfpool} (set SURFPOOL_BINARY); not downloaded`);
  const { createSurfnet } = await import('@oms/surfnet');
  await bench('surfnet_ready', N(5, 1), quick ? 0 : 1, async () => {
    const surf = createSurfnet({ binary: surfpool, workDir: mkdtempSync(join(state, 'surfnet-')) });
    const start = performance.now();
    try {
      await surf.start();
      return performance.now() - start;
    } finally {
      await surf.stop();
    }
  });
}

function print(): void {
  const fmt = (value: number | null) => (value === null ? '-' : value.toFixed(2));
  const table = [
    ['case', 'n', 'p50 ms', 'p95 ms', 'mean ms', 'extra'],
    ...rows.map((row) => [
      row.case,
      String(row.n),
      fmt(row.p50),
      fmt(row.p95),
      fmt(row.mean),
      Object.entries(row.extra)
        .map(([key, value]) => `${key}=${value}`)
        .join(' '),
    ]),
  ];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((line) => line[column]!.length)));
  for (const line of table)
    console.log(
      line
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join('  ')
        .trimEnd(),
    );
}

try {
  for (const [name, run] of [
    ['cli', cliCases],
    ['tools', toolCases],
    ['tui', tuiCases],
    ['knowledge', knowledgeCases],
    ['surfnet', surfnetCase],
  ] as const) {
    try {
      await run();
    } catch (error) {
      process.exitCode = 1;
      unmeasured(name, { failed: String(error).slice(0, 200) });
    }
  }
  print();
  if (flags.json) writeFileSync(flags.json, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
} finally {
  rmSync(state, { recursive: true, force: true });
}
