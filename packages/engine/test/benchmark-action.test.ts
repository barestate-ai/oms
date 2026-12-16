import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEASURED_SUBMIT_TOOL,
  SIMULATE_TX_TOOL,
  benchmarkScoreboardText,
  createBenchmarkScoreboard,
  createMeasuredSubmitExtension,
  extractTransactionPairs,
  parseMeasuredSubmitOutput,
  provablyCoveredTransaction,
  recordMeasuredSubmission,
} from '../src/runtime/benchmark-action.ts';
import { BENCH_CAPPED_WORK, omsSystemPrompt } from '../src/runtime/system-prompt.ts';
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
import type { BenchmarkProgressState, CommonSessionOptions } from '../src/runtime/session-types.ts';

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

const VALID_PAIR_TRANSACTION =
  'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';

const shortvec = (value: number) => Buffer.from(value < 0x80 ? [value] : [(value & 0x7f) | 0x80, value >> 7]);

function extraSignerTransaction(mode: 'valid' | 'missing' | 'invalid' = 'valid') {
  const payer = Buffer.alloc(32, 1);
  const program = Buffer.alloc(32, 2);
  const blockhash = Buffer.alloc(32, 3);
  const keys = generateKeyPairSync('ed25519');
  const extra = Buffer.from(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const message = Buffer.concat([
    Buffer.from([2, 0, 1]),
    shortvec(3),
    payer,
    extra,
    program,
    blockhash,
    shortvec(1),
    Buffer.from([2]),
    shortvec(0),
    shortvec(1),
    Buffer.from([9]),
  ]);
  const signature = mode === 'missing' ? Buffer.alloc(64) : Buffer.from(sign(null, message, keys.privateKey));
  if (mode === 'invalid') signature[0] = signature[0]! ^ 1;
  const transaction = Buffer.concat([shortvec(2), Buffer.alloc(64), signature, message]).toString('base64');
  return { transaction, message };
}

test('the benchmark scoreboard reports coverage and execution facts without allocation or pace advice', () => {
  const now = 1_000_000;
  const board = createBenchmarkScoreboard(now - 600_000);
  recordMeasuredSubmission(
    board,
    'spl-token',
    parseMeasuredSubmitOutput(
      JSON.stringify(
        submitResult(1, 49, 1200, [
          'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA:3',
          'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA:7',
        ]),
      ),
    ),
    now,
  );
  board.coveredPairs.add('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA:1');
  board.attemptedSubmitCalls = 4;
  board.executedSubmitCalls = 2;
  board.attemptedTransactions = 5;
  board.executedTransactions = 3;
  board.executedInstructions = 12;
  const text = benchmarkScoreboardText(board, now);
  assert.match(text, /budget: 49 submissions and 1200 seconds left/);
  assert.match(text, /submit calls: 2\/4 executed/);
  assert.match(text, /transaction entries: 3\/5 executed/);
  assert.match(text, /instructions per executed transaction: 4\.0/);
  assert.match(text, /spl-token 2\/1 new pairs\/executed submission, 1 programs, 1 ok/);
  assert.match(
    text,
    /TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: scored first bytes 3,7; proven non-scoring first bytes 1; bundled reference 28 instructions/,
  );
  assert.doesNotMatch(
    text,
    /pace:|allocation:|breadth pressure|exploit |probe an untried|do not slow sending|Never hold back a verified action/,
  );
});

test('the benchmark scoreboard names unknown bundled-reference coverage without inventing an instruction count', () => {
  const board = createBenchmarkScoreboard();
  recordMeasuredSubmission(board, 'unknown-app', {
    ok: true,
    newPairs: ['UnknownProgram1111111111111111111111111111:9'],
  });
  assert.match(
    benchmarkScoreboardText(board),
    /UnknownProgram1111111111111111111111111111: scored first bytes 9; proven non-scoring first bytes none; bundled reference instruction count unknown/,
  );
});

test('the benchmark capped prompt says the completion test never justifies a filler submission', () => {
  assert.match(BENCH_CAPPED_WORK, /simulate_tx on the exact transaction file until it passes/);
  assert.match(BENCH_CAPPED_WORK, /measured_submit_tx only for bytes that just passed exact simulation/);
  assert.match(BENCH_CAPPED_WORK, /completion test only marks the end of the run and is never a reason to submit/);
  assert.match(
    BENCH_CAPPED_WORK,
    /a transaction that adds no new pair is wasted; keep building for uncovered pairs until the clock ends; never idle or sleep to reach the clock/,
  );
});

test('the benchmark capped prompt uses the same exploit threshold as the measured scoreboard', () => {
  assert.match(BENCH_CAPPED_WORK, /at least 2 new pairs per action over its last 3 submissions/);
  assert.match(BENCH_CAPPED_WORK, /otherwise probe an untried independent ledger family/);
  assert.doesNotMatch(
    BENCH_CAPPED_WORK,
    /once a family is the best measured scorer, put remaining submissions into that family/,
  );
});

test('the benchmark system prompt does not reintroduce clock braking or holdback instructions', () => {
  const prompt = omsSystemPrompt('/work', 'ok', '', 'benchmark');
  assert.doesNotMatch(prompt, /slow only the submission cadence|Never hold back a verified action/);
});

test('benchmark bash commands cannot hide one long idle sleep in a command chain', () => {
  assert.throws(() => assertBenchmarkPaceCommand('sleep 1800'), /not idle time/);
  assert.throws(() => assertBenchmarkPaceCommand('sleep 2m'), /not idle time/);
  assert.throws(
    () => assertBenchmarkPaceCommand('sleep 1620; ./submit-tx --status; node --test complete.test.ts'),
    /not idle time/,
  );
  assert.throws(() => assertBenchmarkPaceCommand('echo waiting && sleep 90 && echo done'), /not idle time/);
  assert.throws(() => assertBenchmarkPaceCommand('sleep 1; sleep 1620; ./submit-tx --status'), /not idle time/);
  assert.throws(() => assertBenchmarkPaceCommand('sleep 60; sleep 60'), /not idle time/);
  assert.doesNotThrow(() => assertBenchmarkPaceCommand('sleep 60'));
  assert.doesNotThrow(() => assertBenchmarkPaceCommand("cat <<'EOF'\nsleep 120\nEOF"));
  assert.doesNotThrow(() => assertBenchmarkPaceCommand('echo start; sleep 2; node probe.mjs'));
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
  const progress: BenchmarkProgressState = { submissionsLeft: 50, secondsLeft: 1800, budgetReadMs: Date.now() };
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark', benchmarkProgress: progress } as CommonSessionOptions,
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
  assert.match(text, /governance 1\/1 new pairs\/executed submission/);
  assert.equal(progress.actionsUsed, 1);
  assert.equal(progress.submissionsLeft, 49);
  assert.equal(progress.secondsLeft, 1700);
  assert.equal(typeof progress.lastSubmissionMs, 'number');
});

test('measured_submit_tx reports instructions and executed/attempted volume in its scoreboard', async () => {
  const measured = submitResult(1, 49, 1700, [
    '11111111111111111111111111111111:2',
    'ComputeBudget111111111111111111111111111111:2',
  ]);
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => ({
          exitCode: 0,
          stdout:
            argv[0] === 'node'
              ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
              : JSON.stringify(measured),
          stderr: '',
          truncated: false,
          timedOut: false,
          cancelled: false,
        }),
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
  const result = await tool.execute('call', { transaction: VALID_PAIR_TRANSACTION, family: 'system' });
  const text = result.content[0].text;
  assert.match(text, /submit calls: 1\/1 executed/);
  assert.match(text, /transaction entries: 1\/1 executed/);
  assert.match(text, /instructions per executed transaction: 3\.0/);
  assert.match(
    text,
    /11111111111111111111111111111111: scored first bytes 2; proven non-scoring first bytes none; bundled reference 14 instructions/,
  );
  assert.match(
    text,
    /ComputeBudget111111111111111111111111111111: scored first bytes 2; proven non-scoring first bytes 3; bundled reference 5 instructions/,
  );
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
  const { tool, calls } = await measuredToolWithFiles({
    exitCode: 1,
    stderr: 'cat: missing.base64: No such file or directory',
  });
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
  await assert.rejects(
    tool.execute('neither', { family: 'system' }),
    /exactly one of transaction, transactionFile, or transactionFiles/,
  );
  await assert.rejects(
    tool.execute('both', { transaction: 'AA==', transactionFile: 'tx.base64', family: 'system' }),
    /exactly one of transaction, transactionFile, or transactionFiles/,
  );
  assert.deepEqual(calls, []);
});

async function measuredBatchTool(files: Record<string, string | { exitCode?: number; stderr?: string }>) {
  const calls: string[][] = [];
  let submissions = 0;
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
            const entry = files[argv[1]!];
            const value: { exitCode?: number; stderr?: string; stdout?: string } | undefined =
              typeof entry === 'string' ? { stdout: entry } : entry;
            return {
              exitCode: value === undefined ? 1 : (value.exitCode ?? 0),
              stdout: value?.stdout ?? '',
              stderr: value === undefined ? `cat: ${argv[1]}: No such file or directory` : (value.stderr ?? ''),
              truncated: false,
              timedOut: false,
              cancelled: false,
            };
          }
          if (argv[0] === 'node')
            return {
              exitCode: 0,
              stdout: JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 }),
              stderr: '',
              truncated: false,
              timedOut: false,
              cancelled: false,
            };
          submissions += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify(
              submitResult(submissions, 50 - submissions, 1700, [
                `11111111111111111111111111111111:${submissions + 1}`,
              ]),
            ),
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

const replyJson = (text: string) => JSON.parse(text.split('\n\nMeasured-action scoreboard:')[0]!);

test('measured_submit_tx submits transactionFiles in order in one call with one result per transaction', async () => {
  const { tool, calls } = await measuredBatchTool({ 'built/one.base64': 'AAECAwQ=\n', 'built/two.base64': 'BQYHCAk=' });
  const result = await tool.execute('batch', {
    transactionFiles: ['built/one.base64', 'built/two.base64'],
    family: 'system',
    expectedNewPairs: 5,
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.results.length, 2);
  assert.deepEqual(
    reply.results.map((entry: any) => [entry.transactionFile, entry.executed, entry.ok]),
    [
      ['built/one.base64', true, true],
      ['built/two.base64', true, true],
    ],
  );
  assert.deepEqual(
    calls.map((argv) => (argv[0] === 'node' ? ['node', argv[3]] : argv)),
    [
      ['cat', 'built/one.base64'],
      ['node', 'AAECAwQ='],
      ['./submit-tx', 'AAECAwQ='],
      ['cat', 'built/two.base64'],
      ['node', 'BQYHCAk='],
      ['./submit-tx', 'BQYHCAk='],
    ],
    'each file is read, simulated and submitted before the next one',
  );
  assert.equal(calls.filter((argv) => argv[0] === './submit-tx').length, 2);
});

test('measured_submit_tx batch returns a non-consuming result for a bad path and still submits later entries', async () => {
  const { tool, calls } = await measuredBatchTool({ 'built/two.base64': 'BQYHCAk=' });
  const result = await tool.execute('batch-bad-path', {
    transactionFiles: ['../outside.base64', 'built/two.base64'],
    family: 'system',
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.results.length, 2);
  assert.equal(reply.results[0].executed, false);
  assert.equal(reply.results[0].budgetConsumed, false);
  assert.equal(reply.results[0].reason, 'invalid-transaction-file');
  assert.match(reply.results[0].error, /workspace-relative|must not contain/);
  assert.equal(reply.results[1].executed, true);
  assert.deepEqual(
    calls.filter((argv) => argv[0] === './submit-tx'),
    [['./submit-tx', 'BQYHCAk=']],
  );
  assert.equal(result.isError, false, 'one successful batch item keeps the call out of tool-error state');
});

test('measured_submit_tx batch applies per-transaction duplicate checks and continues in order', async () => {
  const { tool, calls } = await measuredBatchTool({
    'built/one.base64': 'AAECAwQ=',
    'built/repeat.base64': 'AAECAwQ=',
    'built/two.base64': 'BQYHCAk=',
  });
  const result = await tool.execute('batch', {
    transactionFiles: ['built/one.base64', 'built/repeat.base64', 'built/two.base64'],
    family: 'system',
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.results.length, 3);
  assert.equal(reply.results[0].executed, true);
  assert.equal(reply.results[1].executed, false);
  assert.equal(reply.results[1].reason, 'duplicate-transaction');
  assert.equal(reply.results[1].budgetConsumed, false);
  assert.equal(reply.results[2].executed, true);
  assert.deepEqual(
    calls.filter((argv) => argv[0] === './submit-tx'),
    [
      ['./submit-tx', 'AAECAwQ='],
      ['./submit-tx', 'BQYHCAk='],
    ],
  );
});

async function directBenchmarkTools(executors: {
  submit: (transaction: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    cancelled: boolean;
  }>;
  simulate?: (transaction: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    cancelled: boolean;
  }>;
  validate?: (transaction: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    cancelled: boolean;
  }>;
  simulationPreflight?: boolean;
  requireSimulationPass?: boolean;
  files?: Record<string, string>;
  progress?: BenchmarkProgressState;
}) {
  const registered = new Map<string, any>();
  createMeasuredSubmitExtension(
    {
      submit: executors.submit,
      simulate: executors.simulate,
      validate: executors.validate,
      simulationPreflight: executors.simulationPreflight,
      requireSimulationPass: executors.requireSimulationPass,
      readFile: executors.files
        ? async (path) => ({
            exitCode: path in executors.files! ? 0 : 1,
            stdout: executors.files![path] ?? '',
            stderr: path in executors.files! ? '' : `cat: ${path}: missing`,
            truncated: false,
            timedOut: false,
            cancelled: false,
          })
        : undefined,
    },
    executors.progress,
  )({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  return registered;
}

async function directMeasuredTool(executors: Parameters<typeof directBenchmarkTools>[0]) {
  return (await directBenchmarkTools(executors)).get('measured_submit_tx');
}

const sandboxResult = (stdout: string, stderr = '') => ({
  exitCode: 0,
  stdout,
  stderr,
  truncated: false,
  timedOut: false,
  cancelled: false,
});
const simulationOk = async () => sandboxResult(JSON.stringify({ err: null, logs: [], unitsConsumed: 1 }));

test('measured_submit_tx replies submit-unconfirmed on an exception and allows the bytes to retry', async () => {
  const submissions: string[] = [];
  let fail = true;
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async (transaction) => {
      submissions.push(transaction);
      if (fail) throw new Error('sandbox timed out after submission was dispatched');
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const first = await tool.execute('first', { transaction: 'AAECAwQ=', family: 'system' });
  const firstReply = replyJson(first.content[0].text);
  assert.equal(firstReply.reason, 'submit-unconfirmed');
  assert.equal(firstReply.executed, false);
  assert.equal(firstReply.budgetConsumed, 'unknown');
  assert.equal(first.isError, true);

  fail = false;
  const second = await tool.execute('second', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(second.content[0].text).executed, true);
  assert.deepEqual(submissions, ['AAECAwQ=', 'AAECAwQ='], 'the unconfirmed bytes were not blocked as a duplicate');
});

test('measured_submit_tx replies submit-unconfirmed when submit-tx times out without throwing', async () => {
  const submissions: string[] = [];
  let timedOut = true;
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async (transaction) => {
      submissions.push(transaction);
      return timedOut
        ? { ...sandboxResult(''), exitCode: 124, timedOut: true }
        : sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const first = await tool.execute('first', { transaction: 'AAECAwQ=', family: 'system' });
  const firstReply = replyJson(first.content[0].text);
  assert.equal(firstReply.reason, 'submit-unconfirmed');
  assert.equal(firstReply.executed, false);
  assert.equal(firstReply.budgetConsumed, 'unknown');
  assert.equal(first.isError, true);

  timedOut = false;
  const second = await tool.execute('second', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(second.content[0].text).executed, true);
  assert.deepEqual(submissions, ['AAECAwQ=', 'AAECAwQ='], 'the timed-out bytes were not blocked as a duplicate');
});

test('measured_submit_tx treats unparseable submit output as unconfirmed and does not count execution', async () => {
  const submissions: string[] = [];
  let malformed = true;
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async (transaction) => {
      submissions.push(transaction);
      return malformed
        ? sandboxResult('not measurable json')
        : sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const first = await tool.execute('first', { transaction: 'AAECAwQ=', family: 'system' });
  const firstReply = replyJson(first.content[0].text);
  assert.equal(firstReply.reason, 'submit-unconfirmed');
  assert.equal(firstReply.executed, false);
  assert.equal(firstReply.budgetConsumed, 'unknown');
  assert.equal(first.isError, true);
  assert.match(first.content[0].text, /transaction entries: 0\/1 executed/);

  malformed = false;
  const second = await tool.execute('second', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(second.content[0].text).executed, true);
  assert.deepEqual(submissions, ['AAECAwQ=', 'AAECAwQ='], 'the unconfirmed bytes were not blocked as a duplicate');
});

test('measured_submit_tx re-simulates bytes after a failed simulation instead of blocking them permanently', async () => {
  const simulationResults = [
    { err: { InstructionError: [0, 'MissingAccount'] }, logs: ['prerequisite missing'], unitsConsumed: 1 },
    { err: null, logs: [], unitsConsumed: 1 },
  ];
  let simulations = 0;
  const submissions: string[] = [];
  const tool = await directMeasuredTool({
    simulate: async () => {
      simulations += 1;
      return sandboxResult(JSON.stringify(simulationResults.shift() ?? { err: null, logs: [], unitsConsumed: 1 }));
    },
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const first = await tool.execute('first', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(first.content[0].text).reason, 'simulation-failed');
  const second = await tool.execute('second', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(second.content[0].text).executed, true);
  assert.equal(simulations, 2);
  assert.deepEqual(submissions, ['AAECAwQ=']);
});

test('measured_submit_tx accepts whitespace and newlines inside a transaction file', async () => {
  const submitted: string[] = [];
  const simulated: string[] = [];
  const tool = await directMeasuredTool({
    files: { 'built/tx.base64': '  AAEC\nAwQ=\t\n' },
    simulate: async (transaction) => {
      simulated.push(transaction);
      return simulationOk();
    },
    submit: async (transaction) => {
      submitted.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const result = await tool.execute('file', { transactionFile: 'built/tx.base64', family: 'system' });
  assert.equal(replyJson(result.content[0].text).executed, true);
  assert.deepEqual(simulated, ['AAECAwQ=']);
  assert.deepEqual(submitted, ['AAECAwQ=']);
});

test('transactionFiles carry per-item families and expectations through their individual results', async () => {
  const tool = await directMeasuredTool({
    files: { 'built/one.base64': 'AAECAwQ=', 'built/two.base64': 'BQYHCAk=' },
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
  });
  const result = await tool.execute('batch', {
    transactionFiles: [
      { transactionFile: 'built/one.base64', family: 'system', expectedNewPairs: 1 },
      { transactionFile: 'built/two.base64', family: 'spl-token', expectedNewPairs: 3 },
    ],
  });
  const reply = replyJson(result.content[0].text);
  assert.deepEqual(
    reply.results.map((entry: any) => [entry.family, entry.expectation?.expectedNewPairs]),
    [
      ['system', 1],
      ['spl-token', 3],
    ],
  );
});

test('batch isError only when every item fails, and remaining entries stop at the benchmark wall', async () => {
  const submissions: string[] = [];
  const tool = await directMeasuredTool({
    files: { 'built/one.base64': 'AAECAwQ=', 'built/two.base64': 'BQYHCAk=' },
    simulate: simulationOk,
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify({ ...submitResult(1, 0, 0, []), secondsLeft: 0 }));
    },
  });
  const mixed = await tool.execute('mixed', {
    transactionFiles: ['missing.base64', 'built/one.base64', 'built/two.base64'],
    family: 'system',
  });
  assert.equal(mixed.isError, false);
  const mixedReply = replyJson(mixed.content[0].text);
  assert.equal(mixedReply.results.length, 3);
  assert.equal(mixedReply.results[2].reason, 'benchmark-wall');
  assert.deepEqual(submissions, ['AAECAwQ=']);

  const allFailed = await tool.execute('all-failed', {
    transactionFiles: ['missing.base64', '../outside.base64'],
    family: 'system',
  });
  assert.equal(allFailed.isError, true);
});
test('simulation preflight is default-on but can be disabled while wire validation stays on', async () => {
  const simulateCalls: string[] = [];
  const validateCalls: string[] = [];
  const submissions: string[] = [];
  const makeTool = () =>
    directMeasuredTool({
      validate: async (transaction) => {
        validateCalls.push(transaction);
        return sandboxResult(
          JSON.stringify(
            transaction === 'junkwire'
              ? { err: { local: 'trailing bytes after the transaction' }, logs: ['strict wire validation failed'] }
              : { err: null, logs: [] },
          ),
        );
      },
      simulate: async (transaction) => {
        simulateCalls.push(transaction);
        return simulationOk();
      },
      simulationPreflight: false,
      submit: async (transaction) => {
        submissions.push(transaction);
        return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
      },
    });
  const tool = await makeTool();
  const valid = await tool.execute('valid', { transaction: 'AAECAwQ=', family: 'system' });
  assert.equal(replyJson(valid.content[0].text).executed, true);
  assert.deepEqual(validateCalls, ['AAECAwQ=']);
  assert.deepEqual(simulateCalls, [], 'the diagnostic setting does not spend model-visible calls on RPC simulation');
  assert.deepEqual(submissions, ['AAECAwQ=']);

  const invalid = await tool.execute('invalid', { transaction: 'junkwire', family: 'system' });
  const invalidReply = replyJson(invalid.content[0].text);
  assert.equal(invalidReply.reason, 'wire-invalid');
  assert.equal(invalidReply.budgetConsumed, false);
  assert.deepEqual(submissions, ['AAECAwQ='], 'wire validation still blocks malformed bytes without simulation');
});

test('measured_submit_tx never clock-pace-gates an immediate retry', async () => {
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
  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.filter((call) => call.startsWith('./submit-tx')),
    ['./submit-tx AA==', './submit-tx AQ=='],
  );
  assert.doesNotMatch(second.content[0].text, /clock-pace/);
  assert.match(second.content[0].text, /"executed": true/);
});

test('the benchmark capped prompt never describes a clock pace gate', () => {
  assert.doesNotMatch(BENCH_CAPPED_WORK, /pace-gate|clock-pace|Never hold back a verified action/);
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
  const valid = VALID_PAIR_TRANSACTION;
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
      response.end(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { err: null, logs: [], unitsConsumed: 1 } } }),
      );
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
  const scoringFields = (transaction: string) => {
    const extraction = extractTransactionPairs(transaction);
    return (
      extraction && {
        complete: extraction.complete,
        pairs: extraction.pairs,
        unresolvedInstructions: extraction.unresolvedInstructions,
        instructionCount: extraction.instructionCount,
      }
    );
  };
  const valid = VALID_PAIR_TRANSACTION;
  assert.deepEqual(scoringFields(valid), {
    complete: true,
    pairs: [
      '11111111111111111111111111111111:2',
      'ComputeBudget111111111111111111111111111111:2',
      'ComputeBudget111111111111111111111111111111:3',
    ],
    unresolvedInstructions: 0,
    instructionCount: 3,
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
  assert.deepEqual(scoringFields(alt), {
    complete: false,
    pairs: [],
    unresolvedInstructions: 1,
    instructionCount: 1,
  });
});

test('covered-pair detection blocks only after every pair is confirmed covered', () => {
  const valid = VALID_PAIR_TRANSACTION;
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
  const valid = VALID_PAIR_TRANSACTION;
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

  const retried = await registered.get('measured_submit_tx').execute('retry', {
    transaction: 'AA==',
    family: 'spl-token',
  });
  assert.equal(calls.length, 2, 'the same bytes are simulated again rather than permanently blocked');
  assert.match(retried.content[0].text, /"reason": "simulation-failed"/);
});
test('simulate_tx simulates exact inline or file bytes without submitting or counting a measured submit call', async () => {
  const simulated: string[] = [];
  const submitted: string[] = [];
  const tools = await directBenchmarkTools({
    files: { 'built/tx.base64': ' AAEC\nAwQ=\t' },
    simulate: async (transaction) => {
      simulated.push(transaction);
      return sandboxResult(
        JSON.stringify({ err: { InstructionError: [0, 'InvalidInstructionData'] }, logs: ['bad'], unitsConsumed: 1 }),
      );
    },
    submit: async (transaction) => {
      submitted.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const tool = tools.get(SIMULATE_TX_TOOL);
  assert.ok(tool);

  const inline = await tool.execute('inline', { transaction: 'AA==' });
  const inlineReply = JSON.parse(inline.content[0].text);
  assert.equal(inlineReply.passed, false);
  assert.equal(inlineReply.budgetConsumed, false);
  assert.match(inlineReply.error, /InvalidInstructionData/);

  const file = await tool.execute('file', { transactionFile: 'built/tx.base64' });
  assert.equal(JSON.parse(file.content[0].text).passed, false);
  assert.deepEqual(simulated, ['AA==', 'AAECAwQ=']);
  assert.deepEqual(submitted, []);
  assert.doesNotMatch(file.content[0].text, /Measured-action scoreboard/);
});

test('simulate_tx gives the fresh-blockhash retry guidance for lookup-table or blockhash failures', async () => {
  const tools = await directBenchmarkTools({
    simulate: async () =>
      sandboxResult(JSON.stringify({ err: 'BlockhashNotFound', logs: ['blockhash not found'], unitsConsumed: 1 })),
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
  });
  const result = await tools.get(SIMULATE_TX_TOOL).execute('simulate', { transaction: 'AAECAwQ=' });
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.passed, false);
  assert.match(reply.instruction, /wait a few seconds, then rebuild with a fresh blockhash/);
});

test('measured_submit_tx requires one successful exact-byte simulate_tx pass first', async () => {
  const simulations: string[] = [];
  const submissions: string[] = [];
  const tools = await directBenchmarkTools({
    requireSimulationPass: true,
    simulate: async (transaction) => {
      simulations.push(transaction);
      return simulationOk();
    },
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const transaction = 'AAECAwQ=';

  const premature = await tools.get(MEASURED_SUBMIT_TOOL).execute('premature', { transaction, family: 'system' });
  const prematureReply = replyJson(premature.content[0].text);
  assert.equal(prematureReply.executed, false);
  assert.equal(prematureReply.reason, 'simulation-required');
  assert.equal(prematureReply.budgetConsumed, false);
  assert.equal(premature.isError, true);
  assert.deepEqual(simulations, []);
  assert.deepEqual(submissions, []);
  assert.match(premature.content[0].text, /1 unsimulated transactions blocked without budget/);

  const simulated = await tools.get(SIMULATE_TX_TOOL).execute('simulate', { transaction });
  assert.equal(JSON.parse(simulated.content[0].text).passed, true);
  const submitted = await tools.get(MEASURED_SUBMIT_TOOL).execute('submit', { transaction, family: 'system' });
  assert.equal(replyJson(submitted.content[0].text).executed, true);
  assert.deepEqual(
    simulations,
    [transaction, transaction],
    'simulate_tx passes once and measured_submit_tx revalidates current state',
  );
  assert.deepEqual(submissions, [transaction]);
});

test('a failed measured safety resimulation consumes the exact-byte simulation pass', async () => {
  let simulationCalls = 0;
  const submissions: string[] = [];
  const tools = await directBenchmarkTools({
    requireSimulationPass: true,
    simulate: async () => {
      simulationCalls += 1;
      return sandboxResult(
        JSON.stringify(
          simulationCalls === 1
            ? { err: null, logs: [], unitsConsumed: 1 }
            : { err: 'BlockhashNotFound', logs: [], unitsConsumed: 1 },
        ),
      );
    },
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const transaction = 'AAECAwQ=';
  await tools.get(SIMULATE_TX_TOOL).execute('simulate', { transaction });
  const failed = await tools.get(MEASURED_SUBMIT_TOOL).execute('submit', { transaction, family: 'system' });
  assert.equal(replyJson(failed.content[0].text).reason, 'simulation-failed');
  assert.equal(simulationCalls, 2);

  const retry = await tools.get(MEASURED_SUBMIT_TOOL).execute('retry', { transaction, family: 'system' });
  assert.equal(replyJson(retry.content[0].text).reason, 'simulation-required');
  assert.equal(simulationCalls, 2, 'the consumed pass does not authorize a retry without a fresh simulate_tx pass');
  assert.deepEqual(submissions, []);
});

test('simulate_tx reports extra-signer signature problems as not passed', async () => {
  const tools = await directBenchmarkTools({
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
  });
  const { transaction } = extraSignerTransaction('missing');
  const result = await tools.get(SIMULATE_TX_TOOL).execute('simulate', { transaction });
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.passed, false);
  assert.match(reply.error, /missing its signature/);
  assert.match(reply.signatureProblems[0], /missing its signature/);
  assert.match(reply.instruction, /Re-sign the exact final message/);
});

test('pre-simulated transactionFiles submit together in one measured batch', async () => {
  const submissions: string[] = [];
  const tools = await directBenchmarkTools({
    requireSimulationPass: true,
    files: { 'built/one.b64': 'AQID', 'built/two.b64': 'BAUG' },
    simulate: simulationOk,
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  await tools.get(SIMULATE_TX_TOOL).execute('sim-one', { transactionFile: 'built/one.b64' });
  await tools.get(SIMULATE_TX_TOOL).execute('sim-two', { transactionFile: 'built/two.b64' });

  const result = await tools.get(MEASURED_SUBMIT_TOOL).execute('batch', {
    transactionFiles: [
      { transactionFile: 'built/one.b64', family: 'system' },
      { transactionFile: 'built/two.b64', family: 'config' },
    ],
  });
  const reply = replyJson(result.content[0].text);
  assert.deepEqual(
    reply.results.map((entry: any) => [entry.executed, entry.family]),
    [
      [true, 'system'],
      [true, 'config'],
    ],
  );
  assert.deepEqual(submissions, ['AQID', 'BAUG']);
});

test('measured_submit_tx blocks missing or invalid non-fee-payer signatures without simulation or budget', async () => {
  for (const mode of ['missing', 'invalid'] as const) {
    const simulations: string[] = [];
    const submissions: string[] = [];
    const tool = await directMeasuredTool({
      simulate: async (transaction) => {
        simulations.push(transaction);
        return simulationOk();
      },
      submit: async (transaction) => {
        submissions.push(transaction);
        return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
      },
    });
    const { transaction } = extraSignerTransaction(mode);
    const result = await tool.execute('call', { transaction, family: 'config' });
    const reply = replyJson(result.content[0].text);
    assert.equal(reply.executed, false);
    assert.equal(reply.reason, 'signer-verification-failed');
    assert.equal(reply.budgetConsumed, false);
    assert.match(reply.error, /signature/i);
    assert.equal(result.isError, true);
    assert.deepEqual(simulations, []);
    assert.deepEqual(submissions, []);
  }
});

test('measured_submit_tx accepts valid extra-signer signatures while leaving the fee-payer slot to the harness', async () => {
  const simulations: string[] = [];
  const submissions: string[] = [];
  const tool = await directMeasuredTool({
    simulate: async (transaction) => {
      simulations.push(transaction);
      return simulationOk();
    },
    submit: async (transaction) => {
      submissions.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const { transaction } = extraSignerTransaction('valid');
  const result = await tool.execute('call', { transaction, family: 'config' });
  assert.equal(replyJson(result.content[0].text).executed, true);
  assert.deepEqual(simulations, [transaction]);
  assert.deepEqual(submissions, [transaction]);
});

test('simulation failures explain lookup-table and blockhash recovery and the tool discloses sigVerify false', async () => {
  for (const error of [
    { err: { InstructionError: [0, { Custom: 3012 }] }, logs: ['address lookup table account missing'] },
    { err: 'BlockhashNotFound', logs: [] },
  ]) {
    const tool = await directMeasuredTool({
      simulate: async () => sandboxResult(JSON.stringify({ ...error, unitsConsumed: 1 })),
      submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
    });
    assert.match(tool.description, /sigVerify false|does not check extra-signer signatures/);
    const result = await tool.execute('call', { transaction: 'AAECAwQ=', family: 'system' });
    assert.match(
      result.content[0].text,
      /wait a few seconds, then rebuild with a fresh blockhash/,
      JSON.stringify(error),
    );
  }
});

test('session wiring enforces benchmarkRequireSimulationPass through both benchmark tools', async () => {
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark', benchmarkRequireSimulationPass: true } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => ({
          exitCode: 0,
          stdout:
            argv[0] === 'node'
              ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
              : JSON.stringify(submitResult(1, 49, 1700, [])),
          stderr: '',
          truncated: false,
          timedOut: false,
          cancelled: false,
        }),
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

  const premature = await registered.get(MEASURED_SUBMIT_TOOL).execute('premature', {
    transaction: 'AAECAwQ=',
    family: 'system',
  });
  assert.equal(replyJson(premature.content[0].text).reason, 'simulation-required');
  await registered.get(SIMULATE_TX_TOOL).execute('simulate', { transaction: 'AAECAwQ=' });
  const submitted = await registered.get(MEASURED_SUBMIT_TOOL).execute('submit', {
    transaction: 'AAECAwQ=',
    family: 'system',
  });
  assert.equal(replyJson(submitted.content[0].text).executed, true);
});

test('session wiring passes benchmarkSimulationPreflight false to measured_submit_tx', async () => {
  const nodeScripts: string[] = [];
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark', benchmarkSimulationPreflight: false } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[]) => {
          if (argv[0] === 'node') nodeScripts.push(String(argv[2]));
          return {
            exitCode: 0,
            stdout:
              argv[0] === 'node'
                ? JSON.stringify({ err: null, logs: [], unitsConsumed: 1000 })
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
    transaction: 'AAECAwQ=',
    family: 'system',
  });
  assert.equal(replyJson(result.content[0].text).executed, true);
  assert.equal(nodeScripts.length, 1, 'one validation call replaces the simulation call');
  assert.doesNotMatch(nodeScripts[0]!, /simulateTransaction/);
  assert.match(nodeScripts[0]!, /validateTransactionWire/);
});

test('the active benchmark tool list exposes measured submission and simulation only in benchmark task mode', () => {
  for (const tool of [MEASURED_SUBMIT_TOOL, SIMULATE_TX_TOOL]) {
    assert.ok(sessionToolNames(false, undefined, 'task', true).includes(tool));
    assert.ok(!sessionToolNames(false, undefined, 'task', false).includes(tool));
    assert.ok(!sessionToolNames(false, undefined, 'chat', true).includes(tool));
  }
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
  assert.equal(names.includes(SIMULATE_TX_TOOL), false);
});
