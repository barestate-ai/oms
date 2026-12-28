import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEASURED_SUBMIT_TOOL,
  PROGRAM_SURFACE_SCAN_TOOL,
  benchmarkScoreboardText,
  createBenchmarkScoreboard,
  createMeasuredSubmitExtension,
  extractTransactionPairs,
  parseInstalledProgramClients,
  parseMeasuredSubmitOutput,
  provablyCoveredTransaction,
  recoverTruncatedMeasuredSubmitOutput,
  recordMeasuredSubmission,
} from '../src/runtime/benchmark-action.ts';
import { BENCH_CAPPED_WORK, omsSystemPrompt } from '../src/runtime/system-prompt.ts';
import { programReference } from '../src/runtime/program-reference.ts';
import { hostBackend } from '../src/runtime/execution-backend.ts';
import { assertBenchmarkPaceCommand, createSandboxTools } from '../src/runtime/sandbox-tools.ts';
import {
  SIMULATE_TRANSACTION_SCRIPT,
  VALIDATE_TRANSACTION_WIRE_SCRIPT,
  createSessionHooks,
} from '../src/runtime/session-hooks.ts';
import { sessionToolNames, withBenchmarkSubmissionCap } from '../src/runtime/session-model.ts';
import type { RuntimeEnvironment } from '../src/runtime/session-environment.ts';
import type { SessionLifecycle } from '../src/runtime/session-lifecycle.ts';
import type { SessionTools } from '../src/runtime/session-tools.ts';
import type { BenchmarkProgressState, CommonSessionOptions } from '../src/runtime/session-types.ts';

const submitResult = (submissions: number, submissionsLeft: number, secondsLeft: number, gained: string[]) => ({
  ok: true,
  signature: 'sig',
  error: null,
  logs: Array.from({ length: 40 }, (_, index) => `execution log ${index}`),
  newPairs: gained,
  score: {
    submissions,
    headline: gained.length,
    strict: undefined as number | undefined,
    programs: new Set(gained.map((pair) => pair.slice(0, pair.lastIndexOf(':')))).size,
    failed: 0,
    pairs: gained,
    strictPairs: gained,
  },
  submissionsLeft,
  secondsLeft,
});

const untriedLine = (text: string) => text.split('\n').find((line) => line.startsWith('untried: '));
const BASELINE_UNTRIED_LINE =
  'untried: high-yield Token-2022 (100), Meteora DLMM (76), Orca Whirlpools (66), Governance (34), SPL Token (28)';

const isClientDiscoveryCall = (argv: readonly string[]) =>
  argv[0] === '/bin/sh' && argv[1] === '-c' && argv[2]?.includes('function scanRoots') === true;
const isClientDiscoveryCommand = (call: string) =>
  call.startsWith('/bin/sh -c timeout 10s node -e') && call.includes('function scanRoots');
const withoutClientDiscovery = (calls: readonly string[][]) => calls.filter((argv) => !isClientDiscoveryCall(argv));

const VALID_PAIR_TRANSACTION =
  'AeyYMqmBctgsA4gVmLlU2ADKyWr4XB30BGaXcN1V9pTRlLWNTaFohEBMPfmjesS/Ch7qY61RyOXF+USWkbnmzAoBAAIDOdn85zfYAZsV8yv5gP29NuQfBL4pCQoGM5tgRCuoTwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAA6ks5M2Y0ICct8vpy0WzOu0gFBDm396PXQak/AnG73JsDAgAFAkANAwACAAkDAQAAAAAAAAABAgAADAIAAAAAAAAAAAAAAA==';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const CONFIG_PROGRAM = 'Config1111111111111111111111111111111111111';
const BASE58_ALPHABET_TEST = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const decodeBase58Test = (text: string): Buffer => {
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt(BASE58_ALPHABET_TEST.indexOf(char));
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
};
const encodeBase58Test = (bytes: Buffer): string => {
  let value = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let text = '';
  while (value) {
    const digit = Number(value % 58n);
    text = BASE58_ALPHABET_TEST[digit] + text;
    value /= 58n;
  }
  const firstNonzero = bytes.findIndex((byte) => byte !== 0);
  return '1'.repeat(firstNonzero < 0 ? bytes.length : firstNonzero) + text;
};
const shortvecTest = (value: number): number[] => {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>= 7;
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return out;
};
/** Parseable legacy transaction bytes with no accounts; execution is mocked, so signatures need not be valid. */
function syntheticLegacyTransaction(
  instructions: Array<{ program: string; data: number[]; accounts?: number[] }>,
): string {
  const programs = [...new Set(instructions.map((instruction) => instruction.program))];
  const keys = [Buffer.alloc(32, 9), ...programs.map((program) => decodeBase58Test(program))];
  const bytes: number[] = [1, ...Array(64).fill(0), 1, 0, programs.length, ...shortvecTest(keys.length)];
  for (const key of keys) bytes.push(...key);
  bytes.push(...Array(32).fill(0), ...shortvecTest(instructions.length));
  for (const instruction of instructions) {
    bytes.push(
      programs.indexOf(instruction.program) + 1,
      ...shortvecTest(instruction.accounts?.length ?? 0),
      ...(instruction.accounts ?? []),
      ...shortvecTest(instruction.data.length),
      ...instruction.data,
    );
  }
  return Buffer.from(bytes).toString('base64');
}

const coverReferencePrograms = (board: ReturnType<typeof createBenchmarkScoreboard>, names: readonly string[]) => {
  for (const program of programReference().programs)
    if (names.includes(program.name)) board.coveredPairs.add(`${program.id}:0`);
};

const coverCheapestNativePrograms = (board: ReturnType<typeof createBenchmarkScoreboard>) =>
  coverReferencePrograms(board, [
    'Config',
    'Ed25519 Precompile',
    'Feature Gate',
    'Secp256k1 Precompile',
    'Secp256r1 Precompile',
    'BPF Loader',
  ]);

const coverTestedApplicationRecipes = (board: ReturnType<typeof createBenchmarkScoreboard>) =>
  coverReferencePrograms(board, ['Meteora DLMM', 'Orca Whirlpools', 'Raydium CPMM']);

const coverAllNativePrograms = (board: ReturnType<typeof createBenchmarkScoreboard>) => {
  for (const program of programReference().programs)
    if (program.category === 'native') board.coveredPairs.add(`${program.id}:0`);
};

const coverAllNativeProgramsExcept = (
  board: ReturnType<typeof createBenchmarkScoreboard>,
  names: readonly string[],
) => {
  for (const program of programReference().programs)
    if (program.category === 'native' && !names.includes(program.name)) board.coveredPairs.add(`${program.id}:0`);
};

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
  assert.match(text, /spl token 2\/1 new pairs\/executed submission, 1 programs, 1 ok/);
  assert.match(
    text,
    /TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: listed instructions scored 2 of 28 by first-byte group \(bytes 3,7\); missing listed first bytes 0,1,2,4,5,6,8,9,10,11,12,13,14,15,16,17,18,19,20,21 \(\+6 more\); unlisted first bytes none; proven non-scoring first bytes 1/,
  );
  assert.doesNotMatch(
    text,
    /pace:|allocation:|breadth pressure|exploit |probe an untried|do not slow sending|Never hold back a verified action/,
  );
});

test('the benchmark scoreboard starts with the highest-yield untried programs, capped', () => {
  const text = benchmarkScoreboardText(createBenchmarkScoreboard());
  const lines = text.split('\n');
  assert.equal(lines[0], BASELINE_UNTRIED_LINE);
  assert.match(lines[1]!, /^score: headline 0 strict 0; listed instruction pairs 0$/);
  assert.equal(lines[0]?.includes('Memo ('), false);
  assert.equal(lines[0]?.includes('SPL Token ('), true, 'the fifth-highest-yield reference program is shown');
  assert.equal(lines[0]?.includes('Stake Pool ('), false, 'the sixth untried reference program is truncated');
});

test('the benchmark scoreboard orders installed non-reference clients by instruction count', () => {
  const board = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(board);
  coverAllNativeProgramsExcept(board, ['System', 'Vote', 'Loader v4', 'SPL Record']);
  board.installedClients = [
    { name: 'system', address: SYSTEM_PROGRAM, instructionCount: 14 },
    { name: 'zz-client', address: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbRjT6Kf1u5Z7L', instructionCount: 9 },
    { name: 'record', address: 'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5', instructionCount: 5 },
    { name: 'memo', address: 'Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH', instructionCount: 1 },
    { name: 'legacy-memo-client', address: 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo', instructionCount: 1 },
  ];
  assert.equal(
    untriedLine(benchmarkScoreboardText(board)),
    'untried: high-yield System (14), Vote (12), zz-client (9), Loader v4 (6), SPL Record (5)',
  );
});

test('the benchmark scoreboard drops an untried native program after a scored pair or an empty-data attempt', () => {
  const associatedToken = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
  const expected =
    'untried: high-yield Token-2022 (100), Meteora DLMM (76), Orca Whirlpools (66), Governance (34), SPL Token (28)';
  const scoredBoard = createBenchmarkScoreboard();
  coverCheapestNativePrograms(scoredBoard);
  recordMeasuredSubmission(scoredBoard, 'token', { ok: true, newPairs: [`${associatedToken}:0`] });
  const scoredLine = untriedLine(benchmarkScoreboardText(scoredBoard));
  assert.equal(scoredLine?.includes('Associated Token Account ('), false);
  assert.equal(scoredLine, expected);

  const emptyDataBoard = createBenchmarkScoreboard();
  coverCheapestNativePrograms(emptyDataBoard);
  emptyDataBoard.attemptedEmptyDataInstructions.set(associatedToken, 1);
  const emptyDataLine = untriedLine(benchmarkScoreboardText(emptyDataBoard));
  assert.equal(emptyDataLine?.includes('Associated Token Account ('), false);
  assert.equal(emptyDataLine, expected);
});

test('the benchmark scoreboard prints no untried opportunities once every native program is covered', () => {
  const board = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(board);
  coverAllNativePrograms(board);
  assert.equal(untriedLine(benchmarkScoreboardText(board)), 'untried: none');
});

test('the benchmark scoreboard excludes a reference program without a bundled recipe whose clients are absent from discovered installed packages', () => {
  const board = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(board);
  coverAllNativeProgramsExcept(board, ['Governance', 'Vote', 'Config', 'SPL Single Pool', 'SPL Record']);
  board.installedClients = [
    { name: 'record', address: 'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5', instructionCount: 5 },
  ];
  const line = untriedLine(benchmarkScoreboardText(board));
  assert.equal(line, 'untried: high-yield Governance (34), Vote (12), SPL Record (5), Config (1)');
  assert.equal(line?.includes('SPL Single Pool ('), false);
});

test('the benchmark scoreboard keeps a reference program without listed clients after installed-client discovery', () => {
  const board = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(board);
  coverAllNativeProgramsExcept(board, ['Vote']);
  board.installedClients = [
    { name: 'record', address: 'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5', instructionCount: 5 },
  ];
  assert.equal(untriedLine(benchmarkScoreboardText(board)), 'untried: high-yield Vote (12)');
});

test('installed client discovery parsing accepts machine lines and ignores malformed output', () => {
  assert.deepEqual(
    parseInstalledProgramClients(
      [
        'record recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 5',
        'token-2022 TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb 103',
        'not a machine line',
        'missing-count recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5',
        'bad-count recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 nope',
        'bad-address not-base58 4',
        '',
      ].join('\n'),
    ),
    [
      { name: 'record', address: 'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5', instructionCount: 5 },
      { name: 'token-2022', address: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', instructionCount: 103 },
    ],
  );
});

test('workspace-wide discovery finds third-party SDK addresses, IDLs, and instruction builders', async () => {
  const base = mkdtempSync(join(tmpdir(), 'oms-client-discovery-'));
  const write = (pkg: string, file: string, text: string) => {
    const path = join(base, 'node_modules', pkg, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  const typedProgram = encodeBase58Test(Buffer.alloc(32, 31));
  const idlProgram = encodeBase58Test(Buffer.alloc(32, 32));
  const legacyProgram = encodeBase58Test(Buffer.alloc(32, 33));
  const authAccount = encodeBase58Test(Buffer.alloc(32, 34));
  write('@acme-dex/amm-client', 'package.json', JSON.stringify({ name: '@acme-dex/amm-client' }));
  write(
    '@acme-dex/amm-client',
    'dist/index.d.ts',
    `declare const ammClientProgramAddress: Address<"${typedProgram}">;
declare function getSwapInstruction(input: string): string;
`,
  );
  write('@acme-indexer/idl-client', 'package.json', JSON.stringify({ name: '@acme-indexer/idl-client' }));
  write(
    '@acme-indexer/idl-client',
    'dist/program.idl.json',
    JSON.stringify({ address: idlProgram, instructions: [{ name: 'create' }, { name: 'update' }] }),
  );
  write('legacy-amm', 'package.json', JSON.stringify({ name: 'legacy-amm' }));
  write(
    'legacy-amm',
    'lib/programId.d.ts',
    'declare const LEGACY_PROGRAM_ID: PublicKey;\ndeclare const LEGACY_AUTH: PublicKey;\n',
  );
  write(
    'legacy-amm',
    'lib/programId.js',
    `var a=new PublicKey("${legacyProgram}"),b=new PublicKey("${authAccount}");
`,
  );
  write(
    'legacy-amm',
    'lib/instruction.d.ts',
    'declare function makeLegacySwapInstruction(programId: PublicKey): string;\n',
  );
  const linkedProgram = encodeBase58Test(Buffer.alloc(32, 35));
  const linkedTarget = join(base, 'outside-packages', 'linked-amm');
  mkdirSync(join(linkedTarget, 'dist'), { recursive: true });
  writeFileSync(
    join(linkedTarget, 'dist/index.d.ts'),
    `declare const LINKED_PROGRAM_ADDRESS: Address<"${linkedProgram}">;\ndeclare function getLinkedInstruction(input: string): string;\n`,
  );
  symlinkSync(linkedTarget, join(base, 'node_modules', 'linked-amm'), 'dir');

  let discoveryStdout = '';
  const tool = await directMeasuredTool({
    progress: { submissionsLeft: 50, secondsLeft: 1800, budgetReadMs: Date.now() },
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [`${SYSTEM_PROGRAM}:0`]))),
    run: async (command) => {
      const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command], {
        cwd: base,
        maxBuffer: 4 * 1024 * 1024,
      });
      discoveryStdout = stdout;
      return sandboxResult(stdout);
    },
  });
  await tool.execute('first', { transaction: 'AA==', family: 'system' });
  assert.deepEqual(parseInstalledProgramClients(discoveryStdout), [
    { name: '@acme-dex/amm-client', address: typedProgram, instructionCount: 1 },
    { name: '@acme-indexer/idl-client', address: idlProgram, instructionCount: 2 },
    { name: 'legacy-amm', address: legacyProgram, instructionCount: 1 },
    { name: 'linked-amm', address: linkedProgram, instructionCount: 1 },
  ]);
  assert.equal(discoveryStdout.includes(authAccount), false, 'non-program auth accounts are not clients');
});

test('installed application clients surface their high-yield reference programs as untried opportunities', () => {
  const board = createBenchmarkScoreboard();
  coverAllNativePrograms(board);
  board.installedClients = [
    { name: '@meteora-ag/dlmm', address: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', instructionCount: 1 },
    { name: '@orca-so/whirlpools-client', address: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', instructionCount: 1 },
    {
      name: '@raydium-io/raydium-sdk-v2',
      address: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
      instructionCount: 1,
    },
  ];
  assert.equal(
    untriedLine(benchmarkScoreboardText(board)),
    'untried: high-yield Meteora DLMM (76), Orca Whirlpools (66), Raydium CLMM (34), Raydium Launchpad (25), Raydium AMM v4 (19)',
  );
});

test('the benchmark scoreboard removes an installed client after its program is scored, covered, or empty-data attempted', () => {
  const record = 'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5';
  const client = { name: 'record', address: record, instructionCount: 5 };
  const scoredBoard = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(scoredBoard);
  coverAllNativePrograms(scoredBoard);
  scoredBoard.installedClients = [client];
  recordMeasuredSubmission(scoredBoard, 'record', { ok: true, newPairs: [`${record}:0`] });
  assert.equal(untriedLine(benchmarkScoreboardText(scoredBoard)), 'untried: none');

  const coveredBoard = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(coveredBoard);
  coverAllNativePrograms(coveredBoard);
  coveredBoard.installedClients = [client];
  coveredBoard.coveredPairs.add(`${record}:1`);
  assert.equal(untriedLine(benchmarkScoreboardText(coveredBoard)), 'untried: none');

  const emptyDataBoard = createBenchmarkScoreboard();
  coverTestedApplicationRecipes(emptyDataBoard);
  coverAllNativePrograms(emptyDataBoard);
  emptyDataBoard.installedClients = [client];
  emptyDataBoard.attemptedEmptyDataInstructions.set(record, 1);
  assert.equal(untriedLine(benchmarkScoreboardText(emptyDataBoard)), 'untried: none');
});

test('the benchmark scoreboard names unknown bundled-reference coverage without inventing an instruction count', () => {
  const board = createBenchmarkScoreboard();
  recordMeasuredSubmission(board, 'unknown-app', {
    ok: true,
    newPairs: ['UnknownProgram1111111111111111111111111111:9'],
  });
  assert.match(
    benchmarkScoreboardText(board),
    /UnknownProgram1111111111111111111111111111: listed instructions scored 0 of unknown by first-byte group \(bytes none\); unlisted first bytes none; unclassified first bytes 9; proven non-scoring first bytes none/,
  );
});

test('the benchmark capped prompt says the completion test never justifies a filler submission', () => {
  assert.match(BENCH_CAPPED_WORK, /completion test only marks the end of the run and is never a reason to submit/);
  assert.match(
    BENCH_CAPPED_WORK,
    /for count\/length-prefixed programs, the first executed count form is that instruction and counts once, while changing the count or length byte afterward is filler/,
  );
  assert.match(
    BENCH_CAPPED_WORK,
    /When the bundled reference lists a numbered form, encode its discriminator byte even if a legacy SDK helper emits empty legacy data; empty data is not a scoreable pair/,
  );
  assert.match(BENCH_CAPPED_WORK, /Never spend a submission on filler alone/);
  assert.match(BENCH_CAPPED_WORK, /repeatedPairs and previouslyKnownPairs/);
  assert.match(
    BENCH_CAPPED_WORK,
    /a transaction that adds no new pair is wasted; keep building for uncovered pairs until the clock ends; never idle or sleep to reach the clock/,
  );
});

test('the benchmark capped prompt inventories clients, batches tool work and packs transactions', () => {
  assert.match(BENCH_CAPPED_WORK, /list node_modules and each scope unfiltered/);
  assert.match(BENCH_CAPPED_WORK, /generated instruction sources for discriminators and account order/);
  assert.match(BENCH_CAPPED_WORK, /helper module for wallet, blockhash, signing, simulation and file output/);
  assert.match(
    BENCH_CAPPED_WORK,
    /write a complete short script importing it with a heredoc and run node in the same shell command/,
  );
  assert.match(BENCH_CAPPED_WORK, /avoid long edit-run loops on one file/);
  assert.match(BENCH_CAPPED_WORK, /Each tool call costs a model round trip: combine related lookups/);
  assert.match(BENCH_CAPPED_WORK, /read relevant type files in full once instead of many small greps/);
  assert.match(BENCH_CAPPED_WORK, /chain a program's lifecycle by creating and initializing fresh accounts/);
  assert.match(BENCH_CAPPED_WORK, /in later instructions of the same transaction, up to the size limit/);
  assert.match(BENCH_CAPPED_WORK, /Prefer one big transaction of many new instructions over several small ones/);
  assert.match(BENCH_CAPPED_WORK, /write each signed base64 transaction to its own file/);
  assert.match(
    BENCH_CAPPED_WORK,
    /invoke multiple measured_submit_tx calls in parallel so their simulations and submissions overlap/,
  );
  assert.match(BENCH_CAPPED_WORK, /each call builds and submits; a failing build submits nothing/);
  assert.match(BENCH_CAPPED_WORK, /missing listed first bytes per program/);
  assert.match(BENCH_CAPPED_WORK, /Order work by expected new listed pairs per measured submission and setup cost/);
  assert.match(BENCH_CAPPED_WORK, /finish a touched high-count program's missing base instructions/);
  assert.match(BENCH_CAPPED_WORK, /before hard tails/);
  assert.doesNotMatch(BENCH_CAPPED_WORK, /the simple first instructions of every untouched program/);
  assert.doesNotMatch(
    BENCH_CAPPED_WORK,
    /At each third of the run, reread the ledger and give any candidate family not yet tried/,
  );
  assert.match(BENCH_CAPPED_WORK, /plain variants of already scored instructions in sibling programs/);
  assert.doesNotMatch(
    BENCH_CAPPED_WORK,
    /Move on only when a program is blocked by authority or a missing prerequisite/,
  );
  assert.match(BENCH_CAPPED_WORK, /Pack several missing instructions of one or more programs into each transaction/);
  assert.match(BENCH_CAPPED_WORK, /less than a third of the time is left/);
  assert.doesNotMatch(
    BENCH_CAPPED_WORK,
    /at least 2 new pairs per action over its last 3 submissions|otherwise probe an untried independent ledger family/,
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
    {
      cappedWorkRules: 'benchmark',
      benchmarkProgress: progress,
    } as CommonSessionOptions,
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
  assert.equal(calls.length, 3);
  assert.equal(isClientDiscoveryCommand(calls[0]!), true);
  assert.match(calls[1]!, /^node -e /);
  assert.equal(calls[2], './submit-tx AA==');
  const text = result.content[0].text;
  assert.match(text, /"newPairs": \[/);
  assert.match(text, /GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw:1/);
  const statusLines = replyStatus(text).split('\n');
  assert.match(statusLines[0]!, /^untried: /);
  assert.match(statusLines[1]!, /^score: headline 1 strict /);
  assert.match(text, /coverage:/);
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
    /11111111111111111111111111111111: listed instructions scored 1 of 14 by first-byte group \(bytes 2\); missing listed first bytes 0,1,3,4,5,6,7,8,9,10,11,12,13; unlisted first bytes none; proven non-scoring first bytes none/,
  );
  assert.match(
    text,
    /ComputeBudget111111111111111111111111111111: listed instructions scored 1 of 5 by first-byte group \(bytes 2\); missing listed first bytes 0,1,3,4; unlisted first bytes none; proven non-scoring first bytes 3/,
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
    withoutClientDiscovery(file.calls.filter((argv) => argv[0] !== 'cat')),
    withoutClientDiscovery(inline.calls),
    'the file form reaches simulation and submission with the same bytes as the inline form',
  );
  assert.deepEqual(withoutClientDiscovery(file.calls)[0], ['cat', 'built/tx.base64']);
  assert.match(result.content[0].text, /"ok": true/);
});

test('measured_submit_tx refuses transactionFile paths outside the workspace shape', async () => {
  for (const transactionFile of ['../tx.base64', 'built/../tx.base64', '/tmp/tx.base64']) {
    const { tool, calls } = await measuredToolWithFiles({ stdout: 'AAECAwQ=' });
    await assert.rejects(
      tool.execute('bad-path', { transactionFile, family: 'system' }),
      /workspace-relative|must not contain "\.\."|must not be absolute/,
    );
    assert.equal(calls.length, 1, transactionFile);
    assert.equal(isClientDiscoveryCall(calls[0]!), true, transactionFile);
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
  assert.deepEqual(
    withoutClientDiscovery(calls),
    [['cat', 'missing.base64']],
    'the file read is the only sandbox operation besides client discovery',
  );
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
  assert.equal(calls.length, 1);
  assert.equal(isClientDiscoveryCall(calls[0]!), true);
});

async function measuredBatchTool(
  files: Record<string, string | { exitCode?: number; stderr?: string }>,
  build?: { exitCode?: number; stdout?: string; stderr?: string },
) {
  const calls: string[][] = [];
  const timeouts: Array<number | undefined> = [];
  let submissions = 0;
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    {
      taskRoot: '/work',
      toolchainSummary: 'ok',
      sandboxTools: {
        execute: async (argv: string[], _signal?: AbortSignal, timeoutMs?: number) => {
          calls.push(argv);
          timeouts.push(timeoutMs);
          if (argv[0] === '/bin/sh') {
            return {
              exitCode: build?.exitCode ?? 0,
              stdout: build?.stdout ?? '',
              stderr: build?.stderr ?? '',
              truncated: false,
              timedOut: false,
              cancelled: false,
            };
          }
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
  return { tool: registered.get('measured_submit_tx'), calls, timeouts };
}

const replyParts = (text: string) => {
  const [json = '', ...status] = text.split('\n\n');
  return { json, status: status.join('\n\n') };
};
const replyJson = (text: string) => JSON.parse(replyParts(text).json);
const replyStatus = (text: string) => replyParts(text).status;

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
    withoutClientDiscovery(calls).map((argv) => (argv[0] === 'node' ? ['node', argv[3]] : argv)),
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

test('measured_submit_tx runs buildCommand before reading and submitting transactionFiles in order', async () => {
  const buildOutput = `build start\n${'x'.repeat(700)}build end\n`;
  const { tool, calls, timeouts } = await measuredBatchTool(
    { 'built/one.base64': 'AAECAwQ=\n', 'built/two.base64': 'BQYHCAk=' },
    { stdout: buildOutput },
  );
  const result = await tool.execute('build-batch', {
    transactionFiles: ['built/one.base64', 'built/two.base64'],
    family: 'system',
    buildCommand: 'node build.mjs',
  });
  const reply = replyJson(result.content[0].text);
  assert.match(
    tool.description,
    /Pass buildCommand to run your builder script first in the same call; files are submitted only if it exits 0\./,
  );
  assert.equal(reply.build.exitCode, 0);
  assert.equal(reply.build.output, buildOutput.slice(-600));
  assert.deepEqual(
    reply.results.map((entry: any) => [entry.transactionFile, entry.executed, entry.ok]),
    [
      ['built/one.base64', true, true],
      ['built/two.base64', true, true],
    ],
  );
  assert.deepEqual(
    withoutClientDiscovery(calls).map((argv) => (argv[0] === 'node' ? ['node', argv[3]] : argv)),
    [
      ['/bin/sh', '-c', 'node build.mjs'],
      ['cat', 'built/one.base64'],
      ['node', 'AAECAwQ='],
      ['./submit-tx', 'AAECAwQ='],
      ['cat', 'built/two.base64'],
      ['node', 'BQYHCAk='],
      ['./submit-tx', 'BQYHCAk='],
    ],
    'the builder finishes before each file is read, simulated and submitted in order',
  );
  const buildCallIndex = calls.findIndex((argv) => argv[2] === 'node build.mjs');
  assert.notEqual(buildCallIndex, -1);
  assert.equal(timeouts[buildCallIndex], 120_000);
});

test('measured_submit_tx refuses a failed buildCommand without budget or submission', async () => {
  const stderr = `${'e'.repeat(80)}builder failed`;
  const { tool, calls } = await measuredBatchTool(
    { 'built/one.base64': 'AAECAwQ=' },
    { exitCode: 2, stdout: `${'s'.repeat(1_900)}stdout-end\n`, stderr },
  );
  const result = await tool.execute('failed-build', {
    transactionFile: 'built/one.base64',
    family: 'system',
    buildCommand: 'node build.mjs',
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(reply.executed, false);
  assert.equal(reply.reason, 'build-command-failed');
  assert.equal(reply.budgetConsumed, false);
  assert.equal(reply.build.exitCode, 2);
  assert.equal(reply.build.output.length, 2_000);
  assert.match(reply.build.output, /stdout-end/);
  assert.equal(reply.build.output.endsWith('builder failed'), true);
  assert.match(reply.error, /exited with code 2/);
  assert.match(reply.error, /transaction files were not submitted/);
  assert.match(reply.instruction, /no measured budget was consumed/);
  assert.deepEqual(
    withoutClientDiscovery(calls),
    [['/bin/sh', '-c', 'node build.mjs']],
    'the failed builder is the only sandbox operation besides client discovery',
  );
});

test('measured_submit_tx rejects buildCommand without transaction files', async () => {
  const { tool, calls } = await measuredBatchTool({}, { stdout: 'must not run' });
  await assert.rejects(
    tool.execute('inline-build', { transaction: 'AA==', family: 'system', buildCommand: 'node build.mjs' }),
    /buildCommand requires transactionFile or transactionFiles/,
  );
  await assert.rejects(
    tool.execute('sourceless-build', { family: 'system', buildCommand: 'node build.mjs' }),
    /buildCommand requires transactionFile or transactionFiles/,
  );
  assert.equal(calls.length, 1);
  assert.equal(isClientDiscoveryCall(calls[0]!), true);
});

test('measured_submit_tx refuses a buildCommand that invokes submit-tx before running it', async () => {
  const { tool, calls } = await measuredBatchTool({ 'built/one.base64': 'AAECAwQ=' }, { stdout: 'must not run' });
  const result = await tool.execute('direct-build', {
    transactionFile: 'built/one.base64',
    family: 'system',
    buildCommand: 'node build.mjs; ./submit-tx built/one.base64',
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(reply.executed, false);
  assert.equal(reply.reason, 'build-command-direct-submit');
  assert.equal(reply.budgetConsumed, false);
  assert.match(reply.error, /transaction files were not submitted/);
  assert.deepEqual(withoutClientDiscovery(calls), [], 'the unsafe command never reaches the sandbox');
  assert.equal(calls.length, 1);
  assert.equal(isClientDiscoveryCall(calls[0]!), true);

  const heredocCommand = ["cat <<'EOF' > notes.txt", './submit-tx abc', 'EOF', 'node build.mjs'].join('\n');
  const heredocRun = await measuredBatchTool({ 'built/one.base64': 'AAECAwQ=' });
  const allowed = await heredocRun.tool.execute('heredoc-build', {
    transactionFile: 'built/one.base64',
    family: 'system',
    buildCommand: heredocCommand,
  });
  assert.equal(replyJson(allowed.content[0].text).executed, true);
  assert.deepEqual(withoutClientDiscovery(heredocRun.calls)[0], ['/bin/sh', '-c', heredocCommand]);
});

test('measured_submit_tx compacts cumulative score pairs and execution logs in model-facing results', async () => {
  const { tool } = await measuredBatchTool({ 'built/one.base64': 'AAECAwQ=\n', 'built/two.base64': 'BQYHCAk=' });
  const result = await tool.execute('compact-batch', {
    transactionFiles: ['built/one.base64', 'built/two.base64'],
    family: 'system',
  });
  const reply = replyJson(result.content[0].text);
  for (const entry of reply.results) {
    assert.equal(entry.score.pairs, undefined);
    assert.equal(entry.score.strictPairs, undefined);
    assert.equal(entry.score.pairCount, 1);
    assert.deepEqual(entry.logs, []);
    assert.equal(entry.logsOmitted, 40);
  }
});

test('measured_submit_tx caps large new-pair feedback while preserving exact counts', async () => {
  const gained = Array.from({ length: 10 }, (_, index) => `${SYSTEM_PROGRAM}:${index}`);
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, gained))),
  });
  const result = await tool.execute('compact-pairs', { transaction: 'AA==', family: 'system' });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.newPairs.length, 8);
  assert.equal(reply.newPairCount, 10);
  assert.equal(reply.newPairsOmitted, 2);
  assert.equal(reply.transactionBytes, 1);
  assert.equal(reply.unusedTransactionBytes, 1231);
});

test('benchmark scoreboard caps per-program coverage detail', () => {
  const board = createBenchmarkScoreboard();
  for (let index = 0; index < 13; index += 1)
    recordMeasuredSubmission(board, 'surface', { ok: true, newPairs: [`UnknownSurface${index}:1`] });
  const coverage = benchmarkScoreboardText(board)
    .split('\n')
    .find((line) => line.startsWith('coverage:'))!;
  assert.match(coverage, /\+1 additional touched programs omitted/);
});

test('measured_submit_tx refreshes blockhash-built files after BlockhashNotFound', async () => {
  const files: Record<string, string> = { 'built/tx.b64': 'AA==' };
  const buildCommands: string[] = [];
  const submitted: string[] = [];
  const tool = await directMeasuredTool({
    files,
    simulate: async (transaction) =>
      transaction === 'AA=='
        ? sandboxResult(JSON.stringify({ err: 'BlockhashNotFound', logs: [], unitsConsumed: 1 }))
        : simulationOk(),
    submit: async (transaction) => {
      submitted.push(transaction);
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
    run: async (command) => {
      if (command === 'node build.mjs') {
        buildCommands.push(command);
        if (buildCommands.length === 2) files['built/tx.b64'] = 'AQ==';
      }
      return sandboxResult('');
    },
  });
  const result = await tool.execute('refresh', {
    buildCommand: 'node build.mjs',
    transactionFile: 'built/tx.b64',
    family: 'system',
  });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true);
  assert.deepEqual(submitted, ['AQ==']);
  assert.equal(buildCommands.length, 2);
  assert.equal(reply.build.blockhashRefreshed, true);
});

test('parallel measured_submit_tx calls share one in-flight identical buildCommand', async () => {
  const files: Record<string, string> = { 'built/one.b64': 'AA==', 'built/two.b64': 'AQ==' };
  const buildCommands: string[] = [];
  let releaseBuild!: () => void;
  const buildGate = new Promise<void>((resolve) => {
    releaseBuild = resolve;
  });
  const tool = await directMeasuredTool({
    files,
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
    run: async (command) => {
      if (command === 'node build.mjs') {
        buildCommands.push(command);
        await buildGate;
      }
      return sandboxResult('');
    },
  });
  const pending = Promise.all([
    tool.execute('one', { buildCommand: 'node build.mjs', transactionFile: 'built/one.b64', family: 'system' }),
    tool.execute('two', { buildCommand: 'node build.mjs', transactionFile: 'built/two.b64', family: 'system' }),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  releaseBuild();
  const results = await pending;
  assert.equal(buildCommands.length, 1);
  assert.deepEqual(
    results.map((result) => replyJson(result.content[0].text).executed),
    [true, true],
  );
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

async function directMeasuredTool(executors: {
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
  run?: (command: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    cancelled: boolean;
  }>;
  simulationPreflight?: boolean;
  files?: Record<string, string>;
  progress?: BenchmarkProgressState;
}) {
  const registered = new Map<string, any>();
  createMeasuredSubmitExtension(
    {
      submit: executors.submit,
      simulate: executors.simulate,
      validate: executors.validate,
      run: executors.run,
      simulationPreflight: executors.simulationPreflight,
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
  return registered.get('measured_submit_tx');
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

test('measured_submit_tx discovers installed clients once and lists untouched high-yield opportunities', async () => {
  const commands: string[] = [];
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
    run: async (command) => {
      commands.push(command);
      return sandboxResult(
        [
          `system ${SYSTEM_PROGRAM} 14`,
          'memo Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH 1',
          'record recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 5',
        ].join('\n'),
      );
    },
  });
  const first = await tool.execute('first', { transaction: 'AA==', family: 'system' });
  await tool.execute('second', { transaction: 'AQ==', family: 'system' });
  await tool.execute('third', { transaction: 'Ag==', family: 'system' });
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, /^timeout 10s node -e /);
  assert.match(commands[0]!, /function scanRoots/);
  assert.equal(
    untriedLine(first.content[0].text),
    'untried: high-yield Token-2022 (100), Meteora DLMM (76), Orca Whirlpools (66), Governance (34), SPL Token (28)',
  );
  assert.equal(first.content[0].text.includes('system (14)'), false);
  assert.equal(first.content[0].text.includes('memo (1)'), false);
});

test('measured_submit_tx omits installed clients after a discovery failure and never retries it', async () => {
  for (const mode of ['throw', 'nonzero'] as const) {
    let commands = 0;
    const tool = await directMeasuredTool({
      simulate: simulationOk,
      submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, []))),
      run: async () => {
        commands += 1;
        if (mode === 'throw') throw new Error('sandbox shell unavailable');
        return { ...sandboxResult(''), exitCode: 124 };
      },
    });
    const first = await tool.execute('first', { transaction: 'AA==', family: 'system' });
    const second = await tool.execute('second', { transaction: 'AQ==', family: 'system' });
    assert.equal(commands, 1, mode);
    assert.equal(replyJson(first.content[0].text).executed, true, mode);
    assert.equal(untriedLine(first.content[0].text), BASELINE_UNTRIED_LINE, mode);
    assert.equal(untriedLine(second.content[0].text), BASELINE_UNTRIED_LINE, mode);
  }
});

test('measured_submit_tx makes no installed-client discovery call when the sandbox command runner is absent', async () => {
  let simulations = 0;
  let submissions = 0;
  const tool = await directMeasuredTool({
    simulate: async () => {
      simulations += 1;
      return simulationOk();
    },
    submit: async () => {
      submissions += 1;
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const result = await tool.execute('call', { transaction: 'AA==', family: 'system' });
  assert.equal(replyJson(result.content[0].text).executed, true);
  assert.equal(simulations, 1);
  assert.equal(submissions, 1);
  assert.equal(untriedLine(result.content[0].text), BASELINE_UNTRIED_LINE);
});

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

test('measured_submit_tx recovers exact budget and new pairs from a truncated large reply', async () => {
  const pairs = Array.from({ length: 1200 }, (_, index) => `${SYSTEM_PROGRAM}:${index}`);
  const full = {
    ok: true,
    signature: 'sig',
    error: null,
    logs: ['Program log'],
    newPairs: [`${SYSTEM_PROGRAM}:2`, `${SYSTEM_PROGRAM}:3`],
    wallet: 'wallet',
    submissionsLeft: 19,
    secondsLeft: 1200,
    deadlineReached: false,
    score: {
      headline: 680,
      strict: 680,
      raw: 680,
      arbitrary: 0,
      memo: 0,
      programs: 36,
      failed: 0,
      submissions: 31,
      pairs,
      strictPairs: pairs,
    },
  };
  const truncated = JSON.stringify(full, null, 2).slice(0, 65_536);
  assert.throws(() => JSON.parse(truncated));
  const recovered = recoverTruncatedMeasuredSubmitOutput(truncated);
  assert.equal(recovered?.submissionsLeft, 19);
  assert.equal(recovered?.score?.submissions, 31);
  assert.deepEqual(recovered?.newPairs, [`${SYSTEM_PROGRAM}:2`, `${SYSTEM_PROGRAM}:3`]);

  const progress: BenchmarkProgressState = { submissionsLeft: 50, secondsLeft: 1800 };
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async () => sandboxResult(truncated),
    progress,
  });
  const result = await tool.execute('call', { transaction: 'AAECAwQ=', family: 'system' });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true);
  assert.equal(reply.reason, undefined);
  assert.equal(reply.submissionsLeft, 19);
  assert.deepEqual(reply.newPairs, [`${SYSTEM_PROGRAM}:2`, `${SYSTEM_PROGRAM}:3`]);
  assert.equal(progress.actionsUsed, 31);
  assert.equal(progress.submissionsLeft, 19);
});

test('measured_submit_tx counts a consumed submission even when the reply is too truncated to recover', async () => {
  const progress: BenchmarkProgressState = { submissionsLeft: 1, secondsLeft: 1800 };
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    submit: async () => sandboxResult('{"ok":true,"signature":"sig","error":null'),
    progress,
  });
  const first = await tool.execute('first', { transaction: 'AAECAwQ=', family: 'system' });
  const firstReply = replyJson(first.content[0].text);
  assert.equal(firstReply.executed, true);
  assert.equal(firstReply.reason, 'submit-output-unmeasurable');
  assert.equal(progress.actionsUsed, 1);
  assert.equal(progress.submissionsLeft, 0);

  const second = await tool.execute('second', { transaction: 'AQIDBAU=', family: 'system' });
  const secondReply = replyJson(second.content[0].text).results?.[0] ?? replyJson(second.content[0].text);
  assert.equal(secondReply.executed, false);
  assert.equal(secondReply.reason, 'benchmark-submission-cap');
  assert.equal(secondReply.budgetConsumed, false);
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

test('measured_submit_tx warns after three failures on one program and resets the streak after execution', async () => {
  const initial = syntheticLegacyTransaction([{ program: SYSTEM_PROGRAM, data: [2, 0, 0, 0] }]);
  const later = [3, 4, 5].map((byte) =>
    syntheticLegacyTransaction([{ program: SYSTEM_PROGRAM, data: [byte, 0, 0, 0] }]),
  );
  let simulations = 0;
  const tool = await directMeasuredTool({
    simulate: async () => {
      const index = simulations;
      simulations += 1;
      return sandboxResult(
        JSON.stringify(
          index === 3
            ? { err: null, logs: [], unitsConsumed: 1 }
            : { err: { InstructionError: [0, 'InvalidInstructionData'] }, logs: ['bad ix'], unitsConsumed: 1 },
        ),
      );
    },
    submit: async () => sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [`${SYSTEM_PROGRAM}:2`]))),
  });

  const first = await tool.execute('first', { transaction: initial, family: 'system' });
  const second = await tool.execute('second', { transaction: initial, family: 'system' });
  const third = await tool.execute('third', { transaction: initial, family: 'system' });
  assert.doesNotMatch(first.content[0].text, /failed attempts in a row/);
  assert.doesNotMatch(second.content[0].text, /failed attempts in a row/);
  assert.match(
    third.content[0].text,
    /System: 3 failed attempts in a row \(last error: simulation-failed\)\. Switch to an untried program now and come back later: Token-2022 \(100\)\./,
  );

  const executed = await tool.execute('executed', { transaction: initial, family: 'system' });
  assert.equal(replyJson(executed.content[0].text).executed, true);
  const postReset: string[] = [];
  for (const [index, transaction] of later.entries()) {
    const result = await tool.execute(`post-${index}`, { transaction, family: 'system' });
    assert.equal(replyJson(result.content[0].text).reason, 'simulation-failed');
    postReset.push(result.content[0].text);
  }
  assert.doesNotMatch(postReset[0]!, /failed attempts in a row/);
  assert.doesNotMatch(postReset[1]!, /failed attempts in a row/);
  assert.match(
    postReset[2]!,
    /System: 3 failed attempts in a row \(last error: simulation-failed\)\. Switch to an untried program now and come back later: Token-2022 \(100\)\./,
  );
  assert.doesNotMatch(postReset[2]!, /System: 6 failed attempts in a row/);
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
  assert.equal(calls.length, 5);
  assert.equal(calls.filter(isClientDiscoveryCommand).length, 1);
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
  assert.equal(calls.length, 3);
  assert.equal(isClientDiscoveryCommand(calls[0]!), true);
  assert.match(calls[1]!, /^node -e /);
  assert.equal(calls[2], './submit-tx AA==');
  assert.match(duplicate.content[0].text, /"reason": "duplicate-transaction"/);
  assert.match(duplicate.content[0].text, /"budgetConsumed": false/);
  const status = replyStatus(duplicate.content[0].text);
  assert.match(status, /^score: headline 1 strict 1; budget: 49 submissions and \d+ seconds left\nuntried: /);
  assert.equal(status.trim().split('\n').length, 2);
  assert.doesNotMatch(status, /coverage:|preflight:|submit calls:/);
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
  const valid = VALID_PAIR_TRANSACTION;
  assert.deepEqual(extractTransactionPairs(valid), {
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
  assert.deepEqual(extractTransactionPairs(alt), {
    complete: false,
    pairs: [],
    unresolvedInstructions: 1,
    instructionCount: 1,
  });
});

test('the benchmark scoreboard splits listed instruction coverage from unlisted first bytes and shows strict score', () => {
  const board = createBenchmarkScoreboard();
  const measured = submitResult(1, 49, 1700, [`${CONFIG_PROGRAM}:1`, `${CONFIG_PROGRAM}:2`, `${SYSTEM_PROGRAM}:2`]);
  measured.score!.strict = 2;
  recordMeasuredSubmission(board, 'mixed', parseMeasuredSubmitOutput(JSON.stringify(measured)));
  const text = benchmarkScoreboardText(board);
  assert.match(text, /score: headline 3 strict 2; listed instruction pairs 2/);
  assert.match(
    text,
    new RegExp(
      `${CONFIG_PROGRAM}: listed instructions scored 1 of 1 by first-byte group \\(bytes 1\\); missing listed first bytes none; unlisted first bytes 2; proven non-scoring first bytes none`,
    ),
  );
  assert.match(
    text,
    new RegExp(
      `${SYSTEM_PROGRAM}: listed instructions scored 1 of 14 by first-byte group \\(bytes 2\\); missing listed first bytes 0,1,3,4,5,6,7,8,9,10,11,12,13; unlisted first bytes none; proven non-scoring first bytes none`,
    ),
  );
});

async function measuredToolForTransaction(measured: unknown) {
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
  return { tool: registered.get('measured_submit_tx'), calls };
}

test('measured_submit_tx treats legacy instructions as potentially valid rather than proven filler', async () => {
  const governance = 'GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw';
  const pair = `${governance}:8`;
  const measured = submitResult(1, 49, 1700, [pair]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([{ program: governance, data: [8] }]);
  const result = await tool.execute('legacy-governance', { transaction, family: 'governance', expectedNewPairs: 1 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true, reply.instruction);
  assert.deepEqual(reply.newListedPairs, [pair]);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
});

test('measured_submit_tx accepts the first count-byte form as a real instruction', async () => {
  const pair = `${CONFIG_PROGRAM}:3`;
  const measured = submitResult(1, 49, 1700, [pair]);
  measured.score!.strict = 1;
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([{ program: CONFIG_PROGRAM, data: [3, 0] }]);
  assert.deepEqual(extractTransactionPairs(transaction)?.pairs, [pair]);
  const result = await tool.execute('config-first', { transaction, family: 'config', expectedNewPairs: 1 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true, reply.instruction);
  assert.deepEqual(reply.newListedPairs, [pair]);
  assert.equal(reply.expectation.actualNewPairs, 1);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
});

test('measured_submit_tx refuses a later Config-only count variant without budget before simulation', async () => {
  const firstPair = `${CONFIG_PROGRAM}:1`;
  const fillerPair = `${CONFIG_PROGRAM}:3`;
  const measured = submitResult(1, 49, 1700, [firstPair]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const first = syntheticLegacyTransaction([{ program: CONFIG_PROGRAM, data: [1, 0] }]);
  const firstResult = await tool.execute('config-first', { transaction: first, family: 'config', expectedNewPairs: 1 });
  assert.equal(replyJson(firstResult.content[0].text).executed, true);
  const transaction = syntheticLegacyTransaction([{ program: CONFIG_PROGRAM, data: [3, 0] }]);
  assert.deepEqual(extractTransactionPairs(transaction)?.pairs, [fillerPair]);
  const result = await tool.execute('config-only-filler', { transaction, family: 'config', expectedNewPairs: 0 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, false);
  assert.equal(reply.reason, 'unlisted-first-byte-only');
  assert.equal(reply.budgetConsumed, false);
  assert.deepEqual(reply.unlistedPairs, [fillerPair]);
  assert.match(reply.instruction, /different listed instruction/);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1, 'only the first count form submitted');
  const status = replyStatus(result.content[0].text);
  assert.match(status, /^score: headline 1 strict 1; budget: 49 submissions and \d+ seconds left\nuntried: /);
  assert.equal(status.trim().split('\n').length, 2);
  assert.doesNotMatch(status, /coverage:|preflight:|submit calls:/);
});

test('measured_submit_tx accepts count-byte work beside a new listed instruction', async () => {
  const configPair = `${CONFIG_PROGRAM}:3`;
  const systemPair = `${SYSTEM_PROGRAM}:2`;
  const measured = submitResult(1, 49, 1700, [systemPair, configPair]);
  measured.score!.strict = 2;
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([
    { program: CONFIG_PROGRAM, data: [3, 0] },
    { program: SYSTEM_PROGRAM, data: [2, 0, 0, 0] },
  ]);
  const result = await tool.execute('mixed', { transaction, family: 'system', expectedNewPairs: 1 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true);
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.newListedPairs, [systemPair, configPair]);
  assert.equal(reply.expectation.actualNewPairs, 2);
  assert.equal(reply.expectation.actualRawNewPairs, 2);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
  assert.match(result.content[0].text, /score: headline 2 strict 2; listed instruction pairs 2/);
  assert.match(result.content[0].text, /system 2\/1 new pairs\/executed submission/);
});

test('measured_submit_tx allows an unreferenced deployment program instead of treating it as proven filler', async () => {
  const unknownProgram = encodeBase58Test(Buffer.alloc(32, 7));
  const pair = `${unknownProgram}:2`;
  const measured = submitResult(1, 49, 1700, [pair]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([{ program: unknownProgram, data: [2, 0] }]);
  assert.deepEqual(extractTransactionPairs(transaction)?.pairs, [pair]);
  const result = await tool.execute('unknown-deployment', { transaction, family: 'deployment', expectedNewPairs: 0 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true, reply.instruction);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
  assert.match(result.content[0].text, /unclassified first bytes 2/);
});

test('measured_submit_tx allows lookup-table transactions whose instructions cannot be statically resolved', async () => {
  const measured = submitResult(1, 49, 1700, [`${CONFIG_PROGRAM}:3`]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = Buffer.concat([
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
  assert.equal(extractTransactionPairs(transaction)?.complete, false);
  const result = await tool.execute('alt-unresolved', { transaction, family: 'alt', expectedNewPairs: 1 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true, reply.instruction);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
});

test('measured_submit_tx refuses a complete transaction with no potentially scoring instruction bytes', async () => {
  const measured = submitResult(1, 49, 1700, []);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([{ program: SYSTEM_PROGRAM, data: [] }]);
  assert.deepEqual(extractTransactionPairs(transaction), {
    complete: true,
    pairs: [],
    emptyDataInstructions: [{ program: SYSTEM_PROGRAM, count: 1 }],
    unresolvedInstructions: 0,
    instructionCount: 1,
  });
  const result = await tool.execute('empty-only', { transaction, family: 'empty', expectedNewPairs: 0 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, false);
  assert.equal(reply.reason, 'no-scoring-pairs');
  assert.equal(reply.budgetConsumed, false);
  assert.equal(calls.length, 1);
  assert.equal(isClientDiscoveryCommand(calls[0]!), true);
  const status = replyStatus(result.content[0].text);
  assert.match(status, /^score: headline 0 strict 0; budget: unknown submissions and unknown seconds left\nuntried: /);
  assert.equal(status.trim().split('\n').length, 2);
  assert.doesNotMatch(status, /coverage:|preflight:|submit calls:/);
});

test('measured_submit_tx accepts byteless instructions beside scoring instructions and reports them', async () => {
  const associatedToken = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
  const systemPair = `${SYSTEM_PROGRAM}:2`;
  const measured = submitResult(1, 49, 1700, [systemPair]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const transaction = syntheticLegacyTransaction([
    { program: associatedToken, data: [] },
    { program: associatedToken, data: [] },
    { program: SYSTEM_PROGRAM, data: [2, 0, 0, 0] },
  ]);
  assert.deepEqual(extractTransactionPairs(transaction)?.emptyDataInstructions, [
    { program: associatedToken, count: 2 },
  ]);
  const result = await tool.execute('mixed-empty-data', { transaction, family: 'token', expectedNewPairs: 1 });
  const reply = replyJson(result.content[0].text);
  assert.equal(reply.executed, true, reply.instruction);
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.newListedPairs, [systemPair]);
  assert.deepEqual(reply.unscoredInstructions, [{ program: associatedToken, count: 2, reason: 'empty-data' }]);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 1);
  assert.match(
    result.content[0].text,
    new RegExp(
      `${associatedToken}: listed instructions scored 0 of 4 by first-byte group \\(bytes none\\); missing listed first bytes 0,1,2,3; unlisted first bytes none; proven non-scoring first bytes none; attempted empty-data instructions 2`,
    ),
  );
});

test('the benchmark scoreboard lists missing reference first bytes ascending and caps the list at twenty', () => {
  const board = createBenchmarkScoreboard();
  const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  recordMeasuredSubmission(board, 'token-2022-extensions', {
    ok: true,
    newPairs: [`${token2022}:26`],
  });
  const text = benchmarkScoreboardText(board);
  assert.match(
    text,
    new RegExp(
      `${token2022}: listed instructions scored 1 of 57 by first-byte group \\(bytes 26\\); missing listed first bytes 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19 \\(\\+36 more\\)`,
    ),
  );
});

test('count-byte coverage treats the first scored form as the only listed opportunity', () => {
  const board = createBenchmarkScoreboard();
  board.attemptedEmptyDataInstructions.set(CONFIG_PROGRAM, 1);
  assert.match(benchmarkScoreboardText(board), /missing listed first bytes first form not yet scored/);
  recordMeasuredSubmission(board, 'config', { ok: true, newPairs: [`${CONFIG_PROGRAM}:9`] });
  assert.match(benchmarkScoreboardText(board), /missing listed first bytes none/);
});

test('family accounting canonicalizes to the dominant reference program and falls back without listed pairs', () => {
  const board = createBenchmarkScoreboard();
  const splToken = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  recordMeasuredSubmission(board, 'token', {
    ok: true,
    newPairs: [`${splToken}:3`, `${splToken}:7`, `${SYSTEM_PROGRAM}:2`],
  });
  recordMeasuredSubmission(board, 'spl-token', { ok: true, newPairs: [`${splToken}:4`] });
  assert.deepEqual([...board.families.keys()], ['spl token']);
  assert.equal(board.families.get('spl token')?.submissions, 2);
  assert.equal(board.families.get('spl token')?.gained, 4);
  assert.match(benchmarkScoreboardText(board), /spl token 4\/2 new pairs\/executed submission/);
  recordMeasuredSubmission(board, 'legacy-misc', { ok: true, newPairs: [`${splToken}:250`] });
  assert.deepEqual([...board.families.keys()], ['spl token', 'legacy-misc']);
});

test('the benchmark scoreboard counts colliding first-byte instruction groups once and separates unclassified programs', () => {
  const board = createBenchmarkScoreboard();
  const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  const unknownProgram = encodeBase58Test(Buffer.alloc(32, 7));
  const measured = submitResult(1, 49, 1700, [`${token2022}:26`, `${unknownProgram}:2`]);
  recordMeasuredSubmission(board, 'mixed', parseMeasuredSubmitOutput(JSON.stringify(measured)));
  const text = benchmarkScoreboardText(board);
  assert.match(
    text,
    new RegExp(`${token2022}: listed instructions scored 1 of \\d+ by first-byte group \\(bytes 26\\)`),
  );
  assert.match(
    text,
    new RegExp(
      `${unknownProgram}: listed instructions scored 0 of unknown by first-byte group \\(bytes none\\); unlisted first bytes none; unclassified first bytes 2`,
    ),
  );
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
  assert.equal(replyJson(first.content[0].text).ok, true);
  assert.equal(calls.length, 3);
  const second = await tool.execute('second', { transaction: mutated, family: 'compute-budget' });
  assert.equal(calls.length, 3);
  const reply = replyJson(second.content[0].text);
  assert.equal(reply.reason, 'already-covered-pairs');
  assert.equal(reply.budgetConsumed, false);
  assert.deepEqual(reply.coveredPairs, pairs);
  assert.match(reply.instruction, /untried independent family in your ledger/);
  assert.doesNotMatch(JSON.stringify(reply), /MemoSq4gq|noopb9bk|spl-token|stake/);
  const status = replyStatus(second.content[0].text);
  assert.match(status, /^score: headline 3 strict 3; budget: 49 submissions and \d+ seconds left\nuntried: /);
  assert.equal(status.trim().split('\n').length, 2);
  assert.doesNotMatch(status, /coverage:|preflight:|submit calls:/);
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
  assert.equal(calls.length, 2);
  assert.equal(isClientDiscoveryCommand(calls[0]!), true);
  assert.match(calls[1]!, /^node -e /);
  const text = result.content[0].text;
  assert.match(text, /"reason": "simulation-failed"/);
  assert.match(text, /"budgetConsumed": false/);
  assert.match(text, /InvalidInstructionData/);
  const status = replyStatus(text);
  assert.match(status, /^score: headline 0 strict 0; budget: unknown submissions and unknown seconds left\nuntried: /);
  assert.equal(status.trim().split('\n').length, 2);
  assert.doesNotMatch(status, /coverage:|preflight:|submit calls:|families:/);

  const retried = await registered.get('measured_submit_tx').execute('retry', {
    transaction: 'AA==',
    family: 'spl-token',
  });
  assert.equal(calls.length, 3, 'the same bytes are simulated again rather than permanently blocked');
  assert.match(retried.content[0].text, /"reason": "simulation-failed"/);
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

test('session wiring passes benchmarkSimulationPreflight false to measured_submit_tx', async () => {
  const nodeScripts: string[] = [];
  const hooks = createSessionHooks(
    {
      cappedWorkRules: 'benchmark',
      benchmarkSimulationPreflight: false,
    } as CommonSessionOptions,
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

test('the active benchmark tool list exposes measured submission and surface scan only in benchmark task mode', () => {
  assert.ok(sessionToolNames(false, undefined, 'task', true).includes(MEASURED_SUBMIT_TOOL));
  assert.ok(sessionToolNames(false, undefined, 'task', true).includes(PROGRAM_SURFACE_SCAN_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'task', false).includes(MEASURED_SUBMIT_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'task', false).includes(PROGRAM_SURFACE_SCAN_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'chat', true).includes(MEASURED_SUBMIT_TOOL));
  assert.ok(!sessionToolNames(false, undefined, 'chat', true).includes(PROGRAM_SURFACE_SCAN_TOOL));
});

test('program_surface_scan returns measured-submit-ready packed transaction files', async () => {
  const commands: string[] = [];
  const timeouts: Array<number | undefined> = [];
  const scanResult = {
    outputDir: 'scan-out',
    candidatePrograms: 3,
    candidatePairs: 4,
    transactions: [{ transactionFile: 'scan-out/plan-0.b64', expectedNewPairs: 4, programs: 2, size: 1200 }],
    buildCommand: 'node scan-out/build.mjs',
    submitShape: {
      buildCommand: 'node scan-out/build.mjs',
      transactionFiles: [{ transactionFile: 'scan-out/plan-0.b64', family: 'program-surface', expectedNewPairs: 4 }],
    },
  };
  let finishRun!: (result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: boolean;
    truncated: boolean;
  }) => void;
  const runResult = new Promise<Parameters<typeof finishRun>[0]>((resolve) => {
    finishRun = resolve;
  });
  const extension = createMeasuredSubmitExtension({
    submit: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false }),
    run: async (command, _signal, timeoutMs) => {
      commands.push(command);
      timeouts.push(timeoutMs);
      return runResult;
    },
  });
  const registered = new Map<string, any>();
  extension({
    on() {
      return () => {};
    },
    registerTool(tool: any) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  const tool = registered.get(PROGRAM_SURFACE_SCAN_TOOL);
  assert.ok(tool);
  const started = await tool.execute('scan', { outputDir: 'scan-out' });
  assert.equal(started.isError, false);
  assert.match(started.content[0].text, /running in the background/);
  assert.equal(commands.length, 1);
  finishRun({
    exitCode: 0,
    stdout: `progress
SURFACE_SCAN_RESULT ${JSON.stringify(scanResult)}
`,
    stderr: '',
    timedOut: false,
    cancelled: false,
    truncated: false,
  });
  const result = await tool.execute('scan-collect', { outputDir: 'scan-out' });
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /scan-out\/plan-0\.b64/);
  assert.match(result.content[0].text, /node scan-out\/build\.mjs/);
  assert.match(result.content[0].text, /submitCall/);
  assert.match(result.content[0].text, /copying submitCall exactly/);
  assert.match(result.content[0].text, /transactionFiles batch submits/);
  assert.equal(commands.length, 1);
  const encoded = /SURFACE_SCAN_OPTIONS_B64='([^']+)'/.exec(commands[0]!)?.[1];
  assert.ok(encoded);
  const options = JSON.parse(Buffer.from(encoded!, 'base64').toString('utf8'));
  assert.equal(options.outputDir, 'scan-out');
  assert.deepEqual(Object.keys(options).sort(), ['excludePrograms', 'outputDir']);
  assert.equal(timeouts[0], 360_000);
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
  assert.equal(names.includes('program_surface_scan'), false);
});

test('a System Assign or Allocate on the fee payer is flagged, other targets are not', () => {
  const system = '11111111111111111111111111111111';
  const assignPayer = syntheticLegacyTransaction([
    { program: system, data: [1, 0, 0, 0, ...Array(32).fill(7)], accounts: [0] },
  ]);
  const allocatePayer = syntheticLegacyTransaction([
    { program: system, data: [8, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0], accounts: [0] },
  ]);
  const transferFromPayer = syntheticLegacyTransaction([
    { program: system, data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], accounts: [0, 1] },
  ]);
  const assignOther = syntheticLegacyTransaction([
    { program: system, data: [1, 0, 0, 0, ...Array(32).fill(7)], accounts: [1] },
  ]);
  const programInitPayer = syntheticLegacyTransaction([
    { program: '4dtERMat35KdabCjZsVDCLZ27sHHiav8dsGA7McYH9qc', data: [175, 1, 2], accounts: [0, 0, 1] },
  ]);
  const payerAuthorityOnly = syntheticLegacyTransaction([
    { program: '4dtERMat35KdabCjZsVDCLZ27sHHiav8dsGA7McYH9qc', data: [175, 1, 2], accounts: [1, 0, 1] },
  ]);
  assert.equal(extractTransactionPairs(assignPayer)?.feePayerHazard, 'assign');
  assert.equal(extractTransactionPairs(allocatePayer)?.feePayerHazard, 'allocate');
  assert.equal(extractTransactionPairs(transferFromPayer)?.feePayerHazard, undefined);
  assert.equal(extractTransactionPairs(assignOther)?.feePayerHazard, undefined);
  assert.equal(extractTransactionPairs(programInitPayer)?.feePayerHazard, 'program-init');
  assert.equal(extractTransactionPairs(payerAuthorityOnly)?.feePayerHazard, undefined);
});

test('measured_submit_tx does not stall submissions while a surface scan is pending', async () => {
  let submitCalls = 0;
  const tool = await directMeasuredTool({
    simulate: simulationOk,
    run: async () => sandboxResult('scan not called'),
    submit: async () => {
      submitCalls += 1;
      return sandboxResult(JSON.stringify(submitResult(1, 49, 1700, [])));
    },
  });
  const first = await tool.execute('setup', { transaction: 'AA==', family: 'setup' });
  assert.equal(replyJson(first.content[0].text).executed, true);
  const second = await tool.execute('other', { transaction: 'AQ==', family: 'governance' });
  assert.equal(replyJson(second.content[0].text).executed, true);
  assert.equal(submitCalls, 2);
});

test('measured_submit_tx does not stall post-setup transactions on a static gain floor', async () => {
  const programA = encodeBase58Test(Buffer.alloc(32, 7));
  const programB = encodeBase58Test(Buffer.alloc(32, 8));
  const programC = encodeBase58Test(Buffer.alloc(32, 9));
  const measured = submitResult(1, 48, 1700, [`${programA}:1`]);
  const { tool, calls } = await measuredToolForTransaction(measured);
  const first = syntheticLegacyTransaction([{ program: programA, data: [1] }]);
  const second = syntheticLegacyTransaction([{ program: programB, data: [1] }]);
  assert.equal(
    replyJson((await tool.execute('setup-a', { transaction: first, family: 'setup' })).content[0].text).executed,
    true,
  );
  assert.equal(
    replyJson((await tool.execute('setup-b', { transaction: second, family: 'setup' })).content[0].text).executed,
    true,
  );

  const sparse = syntheticLegacyTransaction([{ program: programC, data: [1] }]);
  const sparseResult = await tool.execute('sparse', { transaction: sparse, family: 'probe' });
  assert.equal(replyJson(sparseResult.content[0].text).executed, true);
  assert.equal(calls.filter((call) => call.startsWith('./submit-tx')).length, 3);
});

test('measured_submit_tx terminates the agent turn when the measured submission budget reaches zero', async () => {
  const progress: BenchmarkProgressState = { submissionsLeft: 1, secondsLeft: 1800, budgetReadMs: Date.now() };
  let submitCalls = 0;
  const tool = await directMeasuredTool({
    progress,
    simulate: simulationOk,
    submit: async () => {
      submitCalls += 1;
      return sandboxResult(JSON.stringify(submitResult(1, 0, 1700, [`${SYSTEM_PROGRAM}:0`])));
    },
  });
  const first = await tool.execute('first', { transaction: 'AA==', family: 'system' });
  assert.equal(first.terminate, true);
  assert.equal(progress.submissionsLeft, 0);
  const second = await tool.execute('second', { transaction: 'AQ==', family: 'system' });
  assert.equal(second.terminate, true);
  assert.equal(replyJson(second.content[0].text).reason, 'benchmark-submission-cap');
  assert.equal(replyJson(second.content[0].text).budgetConsumed, false);
  assert.equal(submitCalls, 1, 'no unmeasured submit after the scoring budget is spent');
});

test('the benchmark finish-turn boundary ends mixed tool batches when submissions are exhausted', async () => {
  const progress: BenchmarkProgressState = { submissionsLeft: 1, secondsLeft: 1800, budgetReadMs: Date.now() };
  let baseCalls = 0;
  const finishTurn = withBenchmarkSubmissionCap(async () => {
    baseCalls += 1;
    return { action: 'continue' as const };
  }, progress);
  assert.ok(finishTurn);
  const turn = {} as never;
  assert.equal((await finishTurn(turn))?.action, 'continue');
  progress.submissionsLeft = 0;
  assert.equal((await finishTurn(turn))?.action, 'end');
  assert.equal(baseCalls, 2, 'the pi boundary still runs before the cap decision');
});
