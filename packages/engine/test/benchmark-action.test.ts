import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEASURED_SUBMIT_TOOL,
  benchmarkPaceGate,
  benchmarkScoreboardText,
  createBenchmarkScoreboard,
  createMeasuredSubmitExtension,
  extractTransactionPairs,
  parseMeasuredSubmitOutput,
  provablyCoveredTransaction,
  recordMeasuredSubmission,
} from '../src/runtime/benchmark-action.ts';
import { hostBackend } from '../src/runtime/execution-backend.ts';
import { assertBenchmarkPaceCommand, createSandboxTools } from '../src/runtime/sandbox-tools.ts';
import {
  SIMULATE_TRANSACTION_SCRIPT,
  VALIDATE_TRANSACTION_WIRE_SCRIPT,
  createSessionHooks,
} from '../src/runtime/session-hooks.ts';
import { sessionToolNames } from '../src/runtime/session-model.ts';
import type { RuntimeEnvironment } from '../src/runtime/session-environment.ts';
import type { SessionLifecycle } from '../src/runtime/session-lifecycle.ts';
import type { SessionTools } from '../src/runtime/session-tools.ts';
import type { CommonSessionOptions } from '../src/runtime/session-types.ts';

const submitResult = (submissions: number, submissionsLeft: number, secondsLeft: number, gained: string[]) => ({
  ok: true,
  signature: 'sig',
  error: null,
  logs: [],
  newPairs: gained,
  score: {
    submissions,
    headline: gained.length,
    programs: new Set(gained.map((pair) => pair.slice(0, pair.lastIndexOf(':')))).size,
    failed: 0,
  },
  submissionsLeft,
  secondsLeft,
});

test('the benchmark scoreboard keeps exact new-pair gain by family and starts in breadth without braking', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 600_000);
  recordMeasuredSubmission(
    board,
    'spl-token',
    parseMeasuredSubmitOutput(
      JSON.stringify(submitResult(1, 49, 1200, ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA:3'])),
    ),
    now,
  );
  const text = benchmarkScoreboardText(board, now);
  assert.match(
    text,
    /actions are not ahead of the clock \(0.1 vs 2.5 submissions\/minute needed\); do not slow sending/,
  );
  assert.match(text, /breadth phase with 1 measured families/);
  assert.match(text, /spl-token 1\/1 new-pairs\/action, 1 programs, 1 ok/);
  assert.match(
    text,
    /Never hold back a verified action because a fuller or higher-value action might become available\./,
  );
});

test('the benchmark scoreboard switches to exploiting the dominant measured family', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 600_000);
  const entries = [
    ['governance', 22],
    ['spl-token', 3],
    ['ore-mine', 0],
  ] as const;
  entries.forEach(([family, gain], index) => {
    recordMeasuredSubmission(
      board,
      family,
      submitResult(
        index + 1,
        50 - index - 1,
        1200,
        Array.from(
          { length: gain },
          (_, byte) => `${family === 'governance' ? 'GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw' : family}:${byte}`,
        ),
      ),
      now,
    );
  });
  const text = benchmarkScoreboardText(board, now);
  assert.match(text, /allocation: exploit governance, the best measured family at 22 new pairs\/action/);
  assert.match(text, /packed across independent deployments when the task permits/);
});


test('the scoreboard pushes an untried-family pivot after consecutive zero-new-pair submissions', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 600_000);
  recordMeasuredSubmission(board, 'compute-budget', submitResult(1, 49, 1200, []), now);
  recordMeasuredSubmission(board, 'compute-budget', submitResult(2, 48, 1190, []), now);
  const stalled = benchmarkScoreboardText(board, now);
  assert.match(stalled, /breadth pressure: the last 2 measured submissions added 0 new pairs/);
  assert.match(stalled, /switch the next probe to an untried independent ledger family/);

  recordMeasuredSubmission(board, 'compute-budget', submitResult(3, 47, 1180, ['11111111111111111111111111111111:2']), now);
  assert.doesNotMatch(benchmarkScoreboardText(board, now), /breadth pressure/);
});

test('clock pace is the only brake and only engages when actions outrun time', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 60_000);
  recordMeasuredSubmission(
    board,
    'governance',
    submitResult(25, 25, 1740, ['GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw:1']),
    now,
  );
  const text = benchmarkScoreboardText(board, now);
  assert.match(
    text,
    /actions are ahead of the clock \(25 vs 0.9 submissions\/minute needed\); slow only the submission cadence/,
  );
  assert.match(text, /use the gap to simulate independent work/);
  assert.doesNotMatch(text, /wait for a better/);
});

test('the pace gate delays only a too-soon measured submission while consumption outruns the remaining budget', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 60_000);
  for (const submissions of [1, 2, 3])
    recordMeasuredSubmission(board, 'compute-budget', submitResult(submissions, 50 - submissions, 1740, []), now);
  const gate = benchmarkPaceGate(board, now + 10_000);
  assert.ok(gate);
  assert.equal(gate.retryAfterSeconds, 27);
  assert.ok(gate.historicalRate > gate.requiredRate);

  const barelyAhead = createBenchmarkScoreboard(now - 600_000);
  recordMeasuredSubmission(barelyAhead, 'spl-token', submitResult(20, 30, 948, []), now);
  const barely = benchmarkPaceGate(barelyAhead, now);
  assert.ok(barely);
  assert.equal(barely.retryAfterSeconds, 20);
  assert.ok(benchmarkPaceGate(barelyAhead, now + 19_000));
  assert.equal(benchmarkPaceGate(barelyAhead, now + 20_000), undefined);

  const calm = createBenchmarkScoreboard(now - 600_000);
  recordMeasuredSubmission(calm, 'spl-token', submitResult(1, 49, 1200, []), now);
  assert.equal(benchmarkPaceGate(calm, now + 1_000), undefined);
});

test('benchmark bash commands cannot be one long idle sleep', () => {
  assert.throws(() => assertBenchmarkPaceCommand('sleep 1800'), /not idle time/);
  assert.throws(() => assertBenchmarkPaceCommand('sleep 2m'), /not idle time/);
  assert.doesNotThrow(() => assertBenchmarkPaceCommand('sleep 60'));
  assert.doesNotThrow(() => assertBenchmarkPaceCommand('node probe.mjs'));
});

test('the benchmark bash tool rejects a long idle sleep before execution', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-bench-pace-')));
  const root = join(base, 'project');
  const control = join(base, 'control');
  mkdirSync(root);
  mkdirSync(control, { mode: 0o700 });
  const tools = createSandboxTools({
    backend: hostBackend(),
    approvalPolicy: 'allow',
    benchmarkPace: true,
    taskName: 'bench-pace',
    mounts: {
      projectMount: { hostPath: root, containerPath: '/work', mode: 'rw' },
      extraMounts: [],
      readOnlyMounts: [],
      volumes: [],
      shadowMounts: [],
    },
    leaseDir: join(base, 'leases'),
    sourceControlDir: control,
    surfnetPort: 8899,
    signal: new AbortController().signal,
  });
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const registered = new Map<string, any>();
  tools.extension({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const bash = registered.get('bash');
  assert.ok(bash);
  const started = Date.now();
  await assert.rejects(
    bash.execute('sleep-call', { command: 'sleep 61', timeout: 1 }, undefined, undefined, {}),
    /not idle time/,
  );
  assert.ok(Date.now() - started < 1000);
});

test('benchmark sessions register measured_submit_tx and it returns exact submit feedback plus the scoreboard', async () => {
  const measured = submitResult(1, 49, 1700, ['GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw:1']);
  const calls: string[] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv.join(' '));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
                : JSON.stringify(measured),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const tool = registered.get('measured_submit_tx');
  assert.ok(tool);
  const result = await tool.execute('call', { transaction: 'AA==', family: 'Governance', expectedNewPairs: 1 });
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /^node -e /);
  assert.equal(calls[1], './submit-tx AA==');
  const text = result.content[0].text;
  assert.match(text, /"newPairs": \[/);
  assert.match(text, /GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw:1/);
  assert.match(text, /Measured-action scoreboard:/);
  assert.match(text, /governance 1\/1 new-pairs\/action/);
});

async function measuredToolWithFiles(catResult?: { exitCode?: number; stdout?: string; stderr?: string }) {
  const measured = submitResult(1, 49, 1700, ['11111111111111111111111111111111:2']);
  const calls: string[][] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv);
          if (argv[0] === 'cat') {
            return {
              exitCode: catResult?.exitCode ?? 0,
              stdout: catResult?.stdout ?? '',
              stderr: catResult?.stderr ?? '',
              truncated: false,
              timedOut: false,
              cancelled: false,
            };
          }
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
                : JSON.stringify(measured),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  return { tool: registered.get('measured_submit_tx'), calls };
}

test('measured_submit_tx reads transactionFile inside the sandbox and submits the same trimmed bytes', async () => {
  const transaction = 'AAECAwQ=';
  const inline = await measuredToolWithFiles();
  await inline.tool.execute('inline', { transaction, family: 'system' });
  const file = await measuredToolWithFiles({ stdout: `  ${transaction}\n` });
  const result = await file.tool.execute('file', { transactionFile: 'built/tx.base64', family: 'system' });

  assert.deepEqual(
    file.calls.filter((argv) => argv[0] !== 'cat'),
    inline.calls,
    'the file form reaches simulation and submission with the same bytes as the inline form',
  );
  assert.deepEqual(file.calls[0], ['cat', 'built/tx.base64']);
  assert.match(result.content[0].text, /"ok": true/);
});

test('measured_submit_tx refuses transactionFile paths outside the workspace shape', async () => {
  for (const transactionFile of ['../tx.base64', 'built/../tx.base64', '/tmp/tx.base64']) {
    const { tool, calls } = await measuredToolWithFiles({ stdout: 'AAECAwQ=' });
    await assert.rejects(
      tool.execute('bad-path', { transactionFile, family: 'system' }),
      /workspace-relative|must not contain "\.\."|must not be absolute/,
    );
    assert.deepEqual(calls, [], transactionFile);
  }
});

test('measured_submit_tx returns a clear non-consuming error for a missing transactionFile', async () => {
  const { tool, calls } = await measuredToolWithFiles({ exitCode: 1, stderr: 'cat: missing.base64: No such file or directory' });
  const result = await tool.execute('missing', { transactionFile: 'missing.base64', family: 'system' });
  const text = result.content[0].text;
  assert.match(text, /"reason": "transaction-file-unavailable"/);
  assert.match(text, /"budgetConsumed": false/);
  assert.match(text, /missing\.base64/);
  assert.equal(result.isError, true);
  assert.deepEqual(calls, [['cat', 'missing.base64']], 'the file read is the only sandbox operation');
});

test('measured_submit_tx requires exactly one transaction source', async () => {
  const { tool, calls } = await measuredToolWithFiles({ stdout: 'AAECAwQ=' });
  await assert.rejects(tool.execute('neither', { family: 'system' }), /exactly one of transaction or transactionFile/);
  await assert.rejects(
    tool.execute('both', { transaction: 'AA==', transactionFile: 'tx.base64', family: 'system' }),
    /exactly one of transaction or transactionFile/,
  );
  assert.deepEqual(calls, []);
});

test('measured_submit_tx pace-gates a too-early retry before it consumes budget', async () => {
  const measured = submitResult(25, 25, 1740, ['ComputeBudget111111111111111111111111111111:0']);
  const calls: string[] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv.join(' '));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
                : JSON.stringify(measured),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const tool = registered.get('measured_submit_tx');
  await tool.execute('first', { transaction: 'AA==', family: 'compute-budget' });
  const second = await tool.execute('second', { transaction: 'AQ==', family: 'compute-budget' });
  assert.equal(calls.length, 3);
  assert.match(calls[0]!, /^node -e /);
  assert.equal(calls[1], './submit-tx AA==');
  assert.match(calls[2]!, /^node -e /);
  assert.match(second.content[0].text, /"executed": false/);
  assert.match(second.content[0].text, /"budgetConsumed": false/);
  assert.match(second.content[0].text, /do not run a long idle sleep/);
});

test('measured_submit_tx blocks an exact duplicate after submission without consuming budget', async () => {
  const calls: string[] = [];
  const measured = submitResult(1, 49, 1700, ['11111111111111111111111111111111:0']);
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv.join(' '));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
                : JSON.stringify(measured),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const tool = registered.get('measured_submit_tx');
  await tool.execute('first', { transaction: 'AA==', family: 'system' });
  const duplicate = await tool.execute('duplicate', { transaction: 'AA==', family: 'system' });
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /^node -e /);
  assert.equal(calls[1], './submit-tx AA==');
  assert.match(duplicate.content[0].text, /"reason": "duplicate-transaction"/);
  assert.match(duplicate.content[0].text, /"budgetConsumed": false/);
  assert.match(duplicate.content[0].text, /1 duplicate transactions blocked without budget/);
});

test('strict transaction wire validation accepts valid bytes and rejects malformed bytes', () => {
  const validate = new Function(`${VALIDATE_TRANSACTION_WIRE_SCRIPT}; return validateTransactionWire;`)() as (
    raw: Buffer,
  ) => string | null;
  const valid =
    'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';
  const raw = Buffer.from(valid, 'base64');
  assert.equal(validate(raw), null);
  assert.equal(validate(Buffer.concat([raw, Buffer.alloc(1)])), 'trailing bytes after the transaction');
  assert.match(validate(raw.subarray(0, raw.length - 1))!, /truncated transaction/);

  const v0 = Buffer.concat([
    Buffer.from([1]),
    Buffer.alloc(64),
    Buffer.from([0x80, 1, 0, 0, 1]),
    Buffer.alloc(32),
    Buffer.alloc(32),
    Buffer.from([0, 1]),
    Buffer.alloc(32),
    Buffer.from([1, 0, 1, 0]),
  ]);
  assert.equal(validate(v0), null);
  assert.equal(validate(Buffer.concat([v0, Buffer.alloc(1)])), 'trailing bytes after the transaction');
});

test('simulation checks the transaction with its exact blockhash and disabled signature verification', async () => {
  const requests: unknown[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push(JSON.parse(body));
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { err: null, logs: [], unitsConsumed: 1 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.equal(typeof address, 'object');
  const raw = Buffer.concat([
    Buffer.from([1]),
    Buffer.alloc(64),
    Buffer.from([0x80, 1, 0, 0, 1]),
    Buffer.alloc(32),
    Buffer.alloc(32),
    Buffer.from([0, 1]),
    Buffer.alloc(32),
    Buffer.from([1, 0, 1, 0]),
  ]).toString('base64');
  try {
    const port = (address as { port: number }).port;
    const { stdout } = await promisify(execFile)('node', ['-e', SIMULATE_TRANSACTION_SCRIPT, raw], {
      env: { ...process.env, SOLANA_RPC_URL: `http://127.0.0.1:${port}` },
    });
    assert.deepEqual(JSON.parse(stdout), { err: null, logs: [], unitsConsumed: 1 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(requests.length, 1);
  const [transaction, options] = (requests[0] as { params: [string, Record<string, unknown>] }).params;
  assert.equal(transaction, raw);
  assert.equal(options.sigVerify, false);
  assert.equal(options.replaceRecentBlockhash, false);
});

test('transaction pair extraction resolves exact scoring pairs and stays conservative for lookup-table programs', () => {
  const valid =
    'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';
  assert.deepEqual(extractTransactionPairs(valid), {
    complete: true,
    pairs: [
      '11111111111111111111111111111111:2',
      'ComputeBudget111111111111111111111111111111:2',
      'ComputeBudget111111111111111111111111111111:3',
    ],
    unresolvedInstructions: 0,
  });
  const alt = Buffer.concat([
    Buffer.from([1]),
    Buffer.alloc(64),
    Buffer.from([0x80, 1, 0, 0, 1]),
    Buffer.alloc(32),
    Buffer.alloc(32),
    Buffer.from([1, 1, 0, 1, 7]),
    Buffer.from([1]),
    Buffer.alloc(32),
    Buffer.from([0, 0]),
  ]).toString('base64');
  assert.deepEqual(extractTransactionPairs(alt), { complete: false, pairs: [], unresolvedInstructions: 1 });
});

test('covered-pair detection blocks only after every pair is confirmed covered', () => {
  const valid =
    'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';
  const scoreboard = createBenchmarkScoreboard();
  assert.equal(provablyCoveredTransaction(scoreboard, valid), undefined);
  recordMeasuredSubmission(scoreboard, 'compute-budget', {
    ok: true,
    newPairs: ['ComputeBudget111111111111111111111111111111:2', 'ComputeBudget111111111111111111111111111111:3'],
  });
  assert.equal(provablyCoveredTransaction(scoreboard, valid), undefined);
  recordMeasuredSubmission(scoreboard, 'system', { ok: true, newPairs: ['11111111111111111111111111111111:2'] });
  const block = provablyCoveredTransaction(scoreboard, valid);
  assert.deepEqual(block?.coveredPairs, [
    '11111111111111111111111111111111:2',
    'ComputeBudget111111111111111111111111111111:2',
    'ComputeBudget111111111111111111111111111111:3',
  ]);
});

test('measured_submit_tx blocks a different-byte transaction whose pairs are already covered', async () => {
  const valid =
    'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';
  const mutatedRaw = Buffer.from(valid, 'base64');
  mutatedRaw[1] = mutatedRaw[1]! ^ 1;
  const mutated = mutatedRaw.toString('base64');
  assert.notEqual(mutated, valid);
  assert.deepEqual(extractTransactionPairs(mutated)?.pairs, extractTransactionPairs(valid)?.pairs);
  const pairs = extractTransactionPairs(valid)!.pairs;
  const calls: string[] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv.join(' '));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
                : JSON.stringify({ ...submitResult(1, 49, 1700, pairs), ok: true }),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const tool = registered.get('measured_submit_tx');
  const first = await tool.execute('first', { transaction: valid, family: 'compute-budget' });
  assert.equal(JSON.parse(first.content[0].text.split('\n\nMeasured-action scoreboard:')[0]).ok, true);
  assert.equal(calls.length, 2);
  const second = await tool.execute('second', { transaction: mutated, family: 'compute-budget' });
  assert.equal(calls.length, 2);
  const reply = JSON.parse(second.content[0].text.split('\n\nMeasured-action scoreboard:')[0]);
  assert.equal(reply.reason, 'already-covered-pairs');
  assert.equal(reply.budgetConsumed, false);
  assert.deepEqual(reply.coveredPairs, pairs);
  assert.match(reply.instruction, /untried independent family in your ledger/);
  assert.doesNotMatch(JSON.stringify(reply), /MemoSq4gq|noopb9bk|spl-token|stake/);
  assert.match(second.content[0].text, /1 already-covered transactions blocked without budget/);
});

test('measured_submit_tx blocks a failing simulation without consuming budget', async () => {
  const calls: string[] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          calls.push(argv.join(' '));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: { InstructionError: [0, 'InvalidInstructionData'] }, logs: ['bad ix'] })
                : JSON.stringify(submitResult(1, 49, 1700, [])),
            stderr: '',
            truncated: false,
            timedOut: false,
            cancelled: false,
          };
        },
      },
    } as unknown as SessionTools,
  );
  const registered = new Map<string, any>();
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const result = await registered.get('measured_submit_tx').execute('call', {
    transaction: 'AA==',
    family: 'spl-token',
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /^node -e /);
  const text = result.content[0].text;
  assert.match(text, /"reason": "simulation-failed"/);
  assert.match(text, /"budgetConsumed": false/);
  assert.match(text, /InvalidInstructionData/);
  assert.match(text, /preflight: 1 failing simulations blocked without budget/);

  const duplicate = await registered.get('measured_submit_tx').execute('duplicate', {
    transaction: 'AA==',
    family: 'spl-token',
  });
  assert.equal(calls.length, 1);
  assert.match(duplicate.content[0].text, /"reason": "duplicate-transaction"/);
  assert.match(duplicate.content[0].text, /1 duplicate transactions blocked without budget/);
});

test('the active benchmark tool list exposes measured_submit_tx only in benchmark task mode', () => {
  assert.ok(sessionToolNames(false, undefined, 'task', true).includes(MEASURED_SUBMIT_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'task', false).includes(MEASURED_SUBMIT_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'chat', true).includes(MEASURED_SUBMIT_TOOL));
});

test('standard sessions do not register the benchmark measured-action wrapper', async () => {
  const hooks = createSessionHooks(
    {} as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
  );
  const names: string[] = [];
  await hooks.policy({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      names.push(tool.name);
    },
  } as unknown as ExtensionAPI);
  assert.equal(names.includes('measured_submit_tx'), false);
});
