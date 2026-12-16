import { createPublicKey, verify } from 'node:crypto';
import { Type } from 'typebox';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { SandboxResult } from '@oms/sandbox';
import type { BenchmarkProgressState } from './session-types.ts';
import { programReference } from './program-reference.ts';

export const MEASURED_SUBMIT_TOOL = 'measured_submit_tx';
export const SIMULATE_TX_TOOL = 'simulate_tx';

/** Exact measured-action reply shape emitted by the benchmark workspace's submit-tx helper. */
export interface MeasuredSubmitResult {
  ok: boolean;
  signature?: string | null;
  error?: string | null;
  logs?: string[];
  newPairs?: string[];
  score?: { submissions?: number; headline?: number; programs?: number; failed?: number };
  submissionsLeft?: number;
  secondsLeft?: number;
}

interface FamilyScore {
  family: string;
  submissions: number;
  successful: number;
  gained: number;
  recentGains: number[];
  programs: Set<string>;
}

export interface BenchmarkScoreboard {
  startedMs: number;
  totalActions?: number;
  actionsUsed: number;
  simulationFailures: number;
  signerVerificationFailures: number;
  simulationRequiredBlocks: number;
  duplicateTransactions: number;
  coveredPairBlocks: number;
  coveredPairs: Set<string>;
  scoredPairs: Set<string>;
  attemptedSubmitCalls: number;
  executedSubmitCalls: number;
  attemptedTransactions: number;
  executedTransactions: number;
  executedInstructions: number;
  submissionsLeft?: number;
  secondsLeft?: number;
  budgetReadMs?: number;
  lastSubmissionMs?: number;
  families: Map<string, FamilyScore>;
}

export const createBenchmarkScoreboard = (startedMs = Date.now()): BenchmarkScoreboard => ({
  startedMs,
  actionsUsed: 0,
  simulationFailures: 0,
  signerVerificationFailures: 0,
  simulationRequiredBlocks: 0,
  duplicateTransactions: 0,
  coveredPairBlocks: 0,
  coveredPairs: new Set(),
  scoredPairs: new Set(),
  attemptedSubmitCalls: 0,
  executedSubmitCalls: 0,
  attemptedTransactions: 0,
  executedTransactions: 0,
  executedInstructions: 0,
  families: new Map(),
});

const pairProgram = (pair: string) => pair.slice(0, pair.lastIndexOf(':'));

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes += 1;
  const digits: number[] = [];
  for (let byteIndex = zeroes; byteIndex < bytes.length; byteIndex += 1) {
    let carry = bytes[byteIndex]!;
    for (let index = 0; index < digits.length; index += 1) {
      carry += digits[index]! << 8;
      digits[index] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return (
    '1'.repeat(zeroes) +
    digits
      .reverse()
      .map((digit) => BASE58_ALPHABET[digit])
      .join('')
  );
}

export interface TransactionPairExtraction {
  /** False when any program id is loaded through an address lookup table and therefore cannot be resolved statically. */
  complete: boolean;
  /** Unique nonempty-instruction `program:first-byte` pairs whose program ids were statically resolved. */
  pairs: string[];
  unresolvedInstructions: number;
  instructionCount: number;
  signatureCount: number;
  requiredSignatures: number;
  signatures: Uint8Array[];
  signerKeys: Uint8Array[];
  message: Uint8Array;
}

/** Conservative wire-format pair extraction used only for zero-score duplicate detection; malformed or unresolved transactions are never blocked. */
export function extractTransactionPairs(transaction: string): TransactionPairExtraction | undefined {
  try {
    const raw = Buffer.from(transaction, 'base64');
    if (!raw.length) return undefined;
    let offset = 0;
    const readByte = () => {
      if (offset >= raw.length) throw new Error('truncated');
      return raw[offset++]!;
    };
    const skip = (count: number) => {
      if (offset + count > raw.length) throw new Error('truncated');
      offset += count;
    };
    const readShortvec = () => {
      let value = 0;
      let shift = 0;
      for (;;) {
        const byte = readByte();
        value |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return value;
        shift += 7;
        if (shift > 28) throw new Error('invalid shortvec');
      }
    };
    const signatureCount = readShortvec();
    const signatures: Uint8Array[] = [];
    for (let index = 0; index < signatureCount; index += 1) {
      signatures.push(raw.subarray(offset, offset + 64));
      skip(64);
    }
    const messageOffset = offset;
    const firstMessageByte = readByte();
    let requiredSignatures: number;
    if (firstMessageByte & 0x80) {
      if ((firstMessageByte & 0x7f) !== 0) return undefined;
      requiredSignatures = readByte();
      skip(2);
    } else {
      requiredSignatures = firstMessageByte;
      skip(2);
    }
    const accountCount = readShortvec();
    if (accountCount > raw.length / 32) return undefined;
    const accountKeys: Uint8Array[] = [];
    for (let index = 0; index < accountCount; index += 1) {
      accountKeys.push(raw.subarray(offset, offset + 32));
      skip(32);
    }
    skip(32);
    const instructionCount = readShortvec();
    const pairs = new Set<string>();
    let unresolvedInstructions = 0;
    for (let instructionIndex = 0; instructionIndex < instructionCount; instructionIndex += 1) {
      const programIndex = readByte();
      skip(readShortvec());
      const dataLength = readShortvec();
      if (offset + dataLength > raw.length) return undefined;
      const firstByte = dataLength ? raw[offset] : undefined;
      skip(dataLength);
      if (firstByte === undefined) continue;
      if (programIndex < accountKeys.length) {
        pairs.add(`${encodeBase58(accountKeys[programIndex]!)}:${firstByte}`);
      } else {
        unresolvedInstructions += 1;
      }
    }
    return {
      complete: unresolvedInstructions === 0,
      pairs: [...pairs].sort(),
      unresolvedInstructions,
      instructionCount,
      signatureCount,
      requiredSignatures,
      signatures,
      signerKeys: accountKeys.slice(0, requiredSignatures),
      message: raw.subarray(messageOffset),
    };
  } catch {
    return undefined;
  }
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Static exact-message signature check for signers the benchmark harness will not fill. Slot zero is the fee-payer/wallet slot. */
export function nonFeePayerSignatureProblems(transaction: string): string[] {
  const parsed = extractTransactionPairs(transaction);
  if (!parsed) return [];
  if (parsed.signatureCount !== parsed.requiredSignatures || parsed.signerKeys.length !== parsed.requiredSignatures)
    return [
      `transaction requires ${parsed.requiredSignatures} signatures but carries ${parsed.signatureCount} signature slots`,
    ];
  const problems: string[] = [];
  for (let index = 1; index < parsed.requiredSignatures; index += 1) {
    const signature = parsed.signatures[index];
    const keyBytes = parsed.signerKeys[index];
    const signer = keyBytes ? encodeBase58(keyBytes) : `index ${index}`;
    if (!signature || signature.length !== 64 || signature.every((byte) => byte === 0)) {
      problems.push(`signer ${index} (${signer}) is missing its signature`);
      continue;
    }
    try {
      const publicKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(keyBytes!)]),
        format: 'der',
        type: 'spki',
      });
      if (!verify(null, Buffer.from(parsed.message), publicKey, Buffer.from(signature)))
        problems.push(`signer ${index} (${signer}) has an invalid signature for the exact transaction message`);
    } catch (error) {
      problems.push(`signer ${index} (${signer}) could not be signature-checked: ${(error as Error).message}`);
    }
  }
  return problems;
}

export interface CoveredPairBlock {
  coveredPairs: string[];
}

/** Return a block only when static resolution proves every potentially scoring pair is already proven non-scoring in this session. */
export function provablyCoveredTransaction(
  scoreboard: BenchmarkScoreboard,
  transaction: string,
): CoveredPairBlock | undefined {
  const extraction = extractTransactionPairs(transaction);
  if (!extraction?.complete || !extraction.pairs.length) return undefined;
  const coveredPairs: string[] = [];
  for (const pair of extraction.pairs) {
    if (scoreboard.coveredPairs.has(pair)) coveredPairs.push(pair);
    else return undefined;
  }
  return { coveredPairs };
}

export function parseMeasuredSubmitOutput(stdout: string): MeasuredSubmitResult {
  const parsed = JSON.parse(stdout) as MeasuredSubmitResult;
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean')
    throw new Error('submit-tx did not return its measured-action JSON');
  return parsed;
}

/** Fold one exact submit-tx reply into the benchmark scoreboard. */
export function recordMeasuredSubmission(
  scoreboard: BenchmarkScoreboard,
  family: string,
  result: MeasuredSubmitResult,
  nowMs = Date.now(),
): void {
  const newPairs = Array.isArray(result.newPairs) ? result.newPairs.filter((pair) => typeof pair === 'string') : [];
  const actionsUsed = result.score?.submissions;
  scoreboard.actionsUsed = typeof actionsUsed === 'number' ? actionsUsed : scoreboard.actionsUsed + 1;
  if (typeof result.submissionsLeft === 'number') {
    scoreboard.submissionsLeft = result.submissionsLeft;
    scoreboard.totalActions = scoreboard.actionsUsed + result.submissionsLeft;
  }
  if (typeof result.secondsLeft === 'number') {
    scoreboard.secondsLeft = result.secondsLeft;
    scoreboard.budgetReadMs = nowMs;
  }
  scoreboard.lastSubmissionMs = nowMs;
  const current = scoreboard.families.get(family) ?? {
    family,
    submissions: 0,
    successful: 0,
    gained: 0,
    recentGains: [],
    programs: new Set<string>(),
  };
  current.submissions += 1;
  if (result.ok) current.successful += 1;
  current.gained += newPairs.length;
  current.recentGains.push(newPairs.length);
  if (current.recentGains.length > 3) current.recentGains.splice(0, current.recentGains.length - 3);
  for (const pair of newPairs) {
    current.programs.add(pairProgram(pair));
    scoreboard.coveredPairs.add(pair);
    scoreboard.scoredPairs.add(pair);
  }
  scoreboard.families.set(family, current);
}

function effectiveSecondsLeft(scoreboard: BenchmarkScoreboard, nowMs: number): number | undefined {
  if (scoreboard.secondsLeft === undefined) return undefined;
  const readMs = scoreboard.budgetReadMs ?? scoreboard.startedMs;
  return Math.max(0, scoreboard.secondsLeft - (nowMs - readMs) / 1000);
}

const rounded = (value: number) => Math.round(value * 10) / 10;

function rankedFamilies(scoreboard: BenchmarkScoreboard) {
  return [...scoreboard.families.values()]
    .map((family) => ({
      family: family.family,
      submissions: family.submissions,
      successful: family.successful,
      gained: family.gained,
      recentGains: [...family.recentGains],
      programs: family.programs.size,
      gainPerSubmission: family.submissions ? family.gained / family.submissions : 0,
    }))
    .sort(
      (a, b) => b.gainPerSubmission - a.gainPerSubmission || b.gained - a.gained || a.family.localeCompare(b.family),
    );
}

let referenceInstructionCounts: Map<string, number> | undefined;
function bundledReferenceInstructionCount(programId: string): number | undefined {
  referenceInstructionCounts ??= new Map(
    programReference().programs.map((program) => [program.id, program.instructions.length] as const),
  );
  return referenceInstructionCounts.get(programId);
}

function firstByteList(programId: string, pairs: Set<string>): number[] {
  return [...pairs]
    .filter((pair) => pairProgram(pair) === programId)
    .map((pair) => Number(pair.slice(pair.lastIndexOf(':') + 1)))
    .filter((byte) => Number.isInteger(byte))
    .sort((a, b) => a - b);
}

/** Factual benchmark coverage and execution volume; no allocation, pace or strategy advice. */
export function benchmarkScoreboardText(scoreboard: BenchmarkScoreboard, nowMs = Date.now()): string {
  const ranked = rankedFamilies(scoreboard);
  const submissionsLeft = scoreboard.submissionsLeft;
  const secondsLeft = effectiveSecondsLeft(scoreboard, nowMs);
  const budgetFacts =
    submissionsLeft !== undefined || secondsLeft !== undefined
      ? `budget: ${submissionsLeft ?? 'unknown'} submissions and ${secondsLeft === undefined ? 'unknown' : Math.floor(secondsLeft)} seconds left`
      : undefined;
  const preflightText = `preflight: ${scoreboard.simulationFailures} failing simulations blocked without budget; ${scoreboard.signerVerificationFailures} bad extra-signer signatures blocked without budget; ${scoreboard.simulationRequiredBlocks} unsimulated transactions blocked without budget; ${scoreboard.duplicateTransactions} duplicate transactions blocked without budget; ${scoreboard.coveredPairBlocks} already-covered transactions blocked without budget`;
  const instructionsPerExecuted = scoreboard.executedTransactions
    ? rounded(scoreboard.executedInstructions / scoreboard.executedTransactions).toFixed(1)
    : 'unknown';
  const volumeText = `submit calls: ${scoreboard.executedSubmitCalls}/${scoreboard.attemptedSubmitCalls} executed; transaction entries: ${scoreboard.executedTransactions}/${scoreboard.attemptedTransactions} executed; instructions per executed transaction: ${instructionsPerExecuted}`;
  const families = ranked.length
    ? `families: ${ranked
        .map(
          (family) =>
            `${family.family} ${family.gained}/${family.submissions} new pairs/executed submission, ${family.programs} programs, ${family.successful} ok`,
        )
        .join('; ')}`
    : 'families: none measured';
  const programs = new Set([...scoreboard.coveredPairs, ...scoreboard.scoredPairs].map(pairProgram));
  const coverage = programs.size
    ? `coverage: ${[...programs]
        .sort()
        .map((program) => {
          const scored = firstByteList(program, scoreboard.scoredPairs);
          const scoredSet = new Set(scored);
          const nonScoring = firstByteList(program, scoreboard.coveredPairs).filter((byte) => !scoredSet.has(byte));
          const referenceCount = bundledReferenceInstructionCount(program);
          return `${program}: scored first bytes ${scored.length ? scored.join(',') : 'none'}; proven non-scoring first bytes ${nonScoring.length ? nonScoring.join(',') : 'none'}; bundled reference ${referenceCount === undefined ? 'instruction count unknown' : `${referenceCount} instructions`}`;
        })
        .join('; ')}`
    : 'coverage: none scored or disproven yet';
  return [
    'Measured-action scoreboard:',
    ...(budgetFacts ? [budgetFacts] : []),
    volumeText,
    families,
    coverage,
    preflightText,
  ].join('\n');
}

/** The trusted executor is the session sandbox, so Docker benches execute inside the task container. */
export type MeasuredSubmitExecutor = (transaction: string, signal?: AbortSignal) => Promise<SandboxResult>;

export interface MeasuredSubmitExecutors {
  submit: MeasuredSubmitExecutor;
  /** Uncapped local simulation of the exact transaction; a failing simulation must never consume a measured action. */
  simulate?: MeasuredSubmitExecutor;
  /** Strict wire validation without RPC simulation, used when the benchmark-only diagnostic disables preflight. */
  validate?: MeasuredSubmitExecutor;
  /** Benchmark-only diagnostic switch; default true. Wire validation is independent of this setting. */
  simulationPreflight?: boolean;
  /** Require a successful simulate_tx pass for the exact bytes before measured submission; benchmark runs set this. */
  requireSimulationPass?: boolean;
  /** Reads a workspace-relative transaction file inside the session sandbox. */
  readFile?: (path: string, signal?: AbortSignal) => Promise<SandboxResult>;
}

function validateTransactionFilePath(path: string): void {
  if (path.length === 0 || path.includes('\u0000'))
    throw new Error('transactionFile must be a workspace-relative path');
  if (path.startsWith('/')) throw new Error('transactionFile must be workspace-relative and must not be absolute');
  if (path.split(/[\\/]+/).includes('..'))
    throw new Error('transactionFile must be workspace-relative and must not contain ".."');
}

export interface TransactionSimulationResult {
  err?: unknown;
  logs?: string[] | null;
  unitsConsumed?: number;
}

export function parseTransactionSimulationOutput(stdout: string): TransactionSimulationResult {
  const parsed = JSON.parse(stdout) as TransactionSimulationResult;
  if (typeof parsed !== 'object' || parsed === null || !('err' in parsed))
    throw new Error('simulation did not return the RPC value JSON');
  return parsed;
}

const simulationFailureText = (value: TransactionSimulationResult): string => {
  const error =
    value.err === undefined || value.err === null ? 'unknown simulation failure' : JSON.stringify(value.err);
  const logs = Array.isArray(value.logs) && value.logs.length ? `\nlogs:\n${value.logs.join('\n')}` : '';
  return `${error}${logs}`;
};

const freshBlockhashInstruction = (value: TransactionSimulationResult): string =>
  simulationFailureText(value).match(/lookup table|blockhash/i)
    ? ' For lookup-table or blockhash failures, wait a few seconds, then rebuild with a fresh blockhash against the current fork state before retrying.'
    : '';

export function createMeasuredSubmitExtension(
  executors: MeasuredSubmitExecutor | MeasuredSubmitExecutors,
  progress?: BenchmarkProgressState,
): ExtensionFactory {
  const execute = typeof executors === 'function' ? { submit: executors } : executors;
  const scoreboard = createBenchmarkScoreboard();
  if (progress) {
    if (progress.startedMs !== undefined) scoreboard.startedMs = progress.startedMs;
    else progress.startedMs = scoreboard.startedMs;
    scoreboard.submissionsLeft = progress.submissionsLeft;
    scoreboard.secondsLeft = progress.secondsLeft;
    scoreboard.budgetReadMs = progress.budgetReadMs;
  }
  const publishProgress = () => {
    if (!progress) return;
    progress.actionsUsed = scoreboard.actionsUsed;
    progress.submissionsLeft = scoreboard.submissionsLeft;
    progress.secondsLeft = scoreboard.secondsLeft;
    progress.budgetReadMs = scoreboard.budgetReadMs;
    progress.lastSubmissionMs = scoreboard.lastSubmissionMs;
  };
  const inFlightTransactions = new Set<string>();
  const completedTransactions = new Set<string>();
  const simulationPassedTransactions = new Set<string>();

  type TransactionSource = { transaction?: string; transactionFile?: string };
  type ToolFailure = { reply: Record<string, unknown>; isError?: boolean };

  const unavailableFile = (transactionFile: string, detail: string, toolName: string): ToolFailure => ({
    reply: {
      executed: false,
      reason: 'transaction-file-unavailable',
      budgetConsumed: false,
      transactionFile,
      error: detail,
      instruction: `The transaction file could not be read inside the workspace sandbox, so nothing was simulated or submitted and no measured budget was consumed. Have the build script write the signed base64 transaction to the file before calling ${toolName}.`,
    },
    isError: true,
  });

  const readTransaction = async (
    source: TransactionSource,
    signal: AbortSignal | undefined,
    toolName: string,
  ): Promise<{ transaction?: string; failure?: ToolFailure }> => {
    if (source.transaction !== undefined) return { transaction: source.transaction };
    const transactionFile = source.transactionFile!;
    let fileRun: SandboxResult;
    try {
      fileRun = await execute.readFile!(transactionFile, signal);
    } catch (error) {
      fileRun = {
        exitCode: 1,
        stdout: '',
        stderr: (error as Error).message,
        truncated: false,
        timedOut: false,
        cancelled: false,
      };
    }
    if (fileRun.exitCode !== 0 || fileRun.timedOut || fileRun.cancelled || fileRun.truncated) {
      const detail = (fileRun.stderr || fileRun.stdout).trim() || `cat exited with ${fileRun.exitCode}`;
      return { failure: unavailableFile(transactionFile, detail, toolName) };
    }
    return { transaction: fileRun.stdout.replace(/\s+/g, '') };
  };

  return (pi) => {
    if (execute.simulate)
      pi.registerTool({
        name: SIMULATE_TX_TOOL,
        label: 'Simulate transaction',
        description:
          'Benchmark-only uncapped local simulation of one exact base64 transaction. Use this to iterate on construction before measured_submit_tx: pass the same workspace transactionFile bytes you intend to submit. It never invokes ./submit-tx, never consumes measured budget, and is never a measured submit call. A pass authorizes one measured_submit_tx attempt for the same exact bytes; measured_submit_tx still re-simulates immediately before submission as a safety check. Simulation uses sigVerify false, so extra-signer signature problems are reported separately when statically detectable.',
        parameters: Type.Object({
          transaction: Type.Optional(Type.String({ description: 'Base64 transaction to simulate unchanged' })),
          transactionFile: Type.Optional(
            Type.String({
              description:
                'Workspace-relative path to a file containing the base64 transaction; no absolute paths or ..',
            }),
          ),
        }),
        async execute(_id, params, signal) {
          const sourceCount =
            (params.transaction !== undefined ? 1 : 0) + (params.transactionFile !== undefined ? 1 : 0);
          if (sourceCount !== 1) throw new Error('provide exactly one of transaction or transactionFile');
          if (params.transactionFile !== undefined) {
            validateTransactionFilePath(params.transactionFile);
            if (!execute.readFile) throw new Error('transactionFile requires a sandbox file reader');
          }
          const loaded = await readTransaction(
            {
              ...(params.transaction === undefined ? {} : { transaction: params.transaction }),
              ...(params.transactionFile === undefined ? {} : { transactionFile: params.transactionFile }),
            },
            signal,
            SIMULATE_TX_TOOL,
          );
          const failure = loaded.failure
            ? {
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify({ ...loaded.failure.reply, passed: false }, null, 2),
                  },
                ],
                details: undefined,
                isError: true,
              }
            : undefined;
          if (failure) return failure;
          const transaction = loaded.transaction!;
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(transaction) || transaction.length > 32_768)
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      passed: false,
                      budgetConsumed: false,
                      error: 'transaction must be one base64 transaction',
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: undefined,
              isError: true,
            };
          let simulationRun: SandboxResult;
          try {
            simulationRun = await execute.simulate!(transaction, signal);
          } catch (error) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      passed: false,
                      budgetConsumed: false,
                      error: `simulation unavailable: ${(error as Error).message}`,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: undefined,
              isError: true,
            };
          }
          try {
            const simulation = parseTransactionSimulationOutput(simulationRun.stdout);
            const simulationPassed = simulation.err === null || simulation.err === undefined;
            const signatureProblems = nonFeePayerSignatureProblems(transaction);
            const passed = simulationPassed && signatureProblems.length === 0;
            if (passed) simulationPassedTransactions.add(transaction);
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      passed,
                      budgetConsumed: false,
                      error: passed
                        ? null
                        : simulationPassed
                          ? signatureProblems.join('\n')
                          : simulationFailureText(simulation),
                      logs: simulation.logs ?? [],
                      unitsConsumed: simulation.unitsConsumed,
                      ...(signatureProblems.length ? { signatureProblems } : {}),
                      instruction: passed
                        ? 'Simulation passed for these exact bytes. If construction is finished, submit this same file with measured_submit_tx.'
                        : simulationPassed
                          ? 'Simulation passed, but the listed extra-signer signatures will fail submission. Re-sign the exact final message and simulate the rebuilt bytes before measured_submit_tx.'
                          : `Simulation failed without consuming measured budget. Fix construction and simulate the rebuilt exact bytes again before measured_submit_tx.${freshBlockhashInstruction(simulation)}`,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: undefined,
            };
          } catch (error) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      passed: false,
                      budgetConsumed: false,
                      error: `simulation unavailable: ${(error as Error).message}`,
                      output: `${simulationRun.stdout}${simulationRun.stderr ? `\nstderr:\n${simulationRun.stderr}` : ''}`,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: undefined,
              isError: true,
            };
          }
        },
      });
    pi.registerTool({
      name: MEASURED_SUBMIT_TOOL,
      label: 'Measured transaction submit',
      description:
        'Benchmark measured-action submission wrapper. Use this for every capped transaction submission instead of invoking ./submit-tx directly: iterate with simulate_tx until the exact bytes pass, have the build script write the signed base64 transaction to a workspace file and pass that path as transactionFile rather than retyping base64; when several verified transactions are ready, pass their paths together as transactionFiles so they submit in order in one call. It rejects bytes without a successful exact-byte simulate_tx pass, duplicate transaction bytes, bad extra-signer signatures and failing safety re-simulation without budget; it submits immediately only when the safety re-simulation succeeds, records exact newPairs/score/budget results by stable family label, and returns exact coverage and execution facts. Simulation uses sigVerify false, so static signer preflight also checks exact-message extra-signer signatures.',
      parameters: Type.Object({
        transaction: Type.Optional(Type.String({ description: 'Base64 transaction to pass unchanged to ./submit-tx' })),
        transactionFile: Type.Optional(
          Type.String({
            description: 'Workspace-relative path to a file containing the base64 transaction; no absolute paths or ..',
          }),
        ),
        transactionFiles: Type.Optional(
          Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                transactionFile: Type.String(),
                family: Type.Optional(Type.String()),
                expectedNewPairs: Type.Optional(Type.Integer({ minimum: 0 })),
              }),
            ]),
            {
              minItems: 1,
              maxItems: 50,
              description:
                'Workspace-relative transaction files to submit in order in this one call; each entry may be a path string or an object with transactionFile, family and expectedNewPairs',
            },
          ),
        ),
        family: Type.Optional(
          Type.String({
            description:
              'Stable lowercase ledger family label for this work, such as spl-token, governance, ore-mine, or precompile; reuse the exact label across submissions',
          }),
        ),
        expectedNewPairs: Type.Optional(
          Type.Integer({ minimum: 0, description: 'The new headline pairs this transaction is expected to add' }),
        ),
      }),
      async execute(_id, params, signal) {
        const normalizeFamily = (value: unknown): string => {
          if (typeof value !== 'string')
            throw new Error('family is required on the call or on every transactionFiles object');
          const family = value.trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9._/-]{0,79}$/.test(family))
            throw new Error('family must be a stable lowercase label of at most 80 characters');
          return family;
        };
        const sourceCount =
          (params.transaction !== undefined ? 1 : 0) +
          (params.transactionFile !== undefined ? 1 : 0) +
          (params.transactionFiles !== undefined ? 1 : 0);
        if (sourceCount !== 1)
          throw new Error('provide exactly one of transaction, transactionFile, or transactionFiles');
        scoreboard.attemptedSubmitCalls += 1;
        const batch = params.transactionFiles !== undefined;
        type Source = { transaction?: string; transactionFile?: string; family: string; expectedNewPairs?: number };
        const sources: Source[] = batch
          ? params.transactionFiles!.map((entry) =>
              typeof entry === 'string'
                ? {
                    transactionFile: entry,
                    family: normalizeFamily(params.family),
                    ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                  }
                : {
                    transactionFile: entry.transactionFile,
                    family: normalizeFamily(entry.family ?? params.family),
                    ...(entry.expectedNewPairs === undefined && params.expectedNewPairs === undefined
                      ? {}
                      : { expectedNewPairs: entry.expectedNewPairs ?? params.expectedNewPairs }),
                  },
            )
          : params.transactionFile !== undefined
            ? [
                {
                  transactionFile: params.transactionFile,
                  family: normalizeFamily(params.family),
                  ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                },
              ]
            : [
                {
                  transaction: params.transaction!,
                  family: normalizeFamily(params.family),
                  ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                },
              ];
        if (batch && sources.length === 0) throw new Error('transactionFiles must contain at least one path');
        if (!batch && params.transactionFile !== undefined) validateTransactionFilePath(params.transactionFile);
        if ((params.transactionFile !== undefined || batch) && !execute.readFile)
          throw new Error('transactionFile requires a sandbox file reader');

        const processOne = async (source: Source) => {
          scoreboard.attemptedTransactions += 1;
          if (source.transactionFile !== undefined)
            try {
              validateTransactionFilePath(source.transactionFile);
            } catch (error) {
              return {
                reply: {
                  executed: false,
                  reason: 'invalid-transaction-file',
                  budgetConsumed: false,
                  transactionFile: source.transactionFile,
                  error: (error as Error).message,
                },
                isError: true,
              };
            }
          const loaded = await readTransaction(source, signal, MEASURED_SUBMIT_TOOL);
          if (loaded.failure) return loaded.failure;
          const transaction = loaded.transaction!;
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(transaction) || transaction.length > 32_768)
            return {
              reply: {
                executed: false,
                reason: 'invalid-transaction',
                budgetConsumed: false,
                error: 'transaction must be one base64 transaction',
              },
              isError: true,
            };
          if (inFlightTransactions.has(transaction) || completedTransactions.has(transaction)) {
            scoreboard.duplicateTransactions += 1;
            return {
              reply: {
                executed: false,
                reason: 'duplicate-transaction',
                budgetConsumed: false,
                instruction:
                  'These exact transaction bytes were already submitted or are already in flight, so this retry was not sent and no measured budget was consumed. Build a different transaction instead of retrying duplicate bytes.',
              },
            };
          }
          const coveredBlock = provablyCoveredTransaction(scoreboard, transaction);
          if (coveredBlock) {
            scoreboard.coveredPairBlocks += 1;
            return {
              reply: {
                executed: false,
                reason: 'already-covered-pairs',
                budgetConsumed: false,
                coveredPairs: coveredBlock.coveredPairs,
                instruction:
                  'Every statically resolvable scoring instruction in this transaction is already proven non-scoring in this session, so changing only accounts, amounts, signatures, or blockhash cannot add score. Do not retry this shape. Pivot to an untried independent family in your ledger or include at least one instruction whose (program id, first byte) pair is not already covered. Transactions with unresolved lookup-table instructions are never blocked for this reason.',
              },
            };
          }
          const signatureProblems = nonFeePayerSignatureProblems(transaction);
          if (signatureProblems.length) {
            scoreboard.signerVerificationFailures += 1;
            return {
              reply: {
                executed: false,
                reason: 'signer-verification-failed',
                budgetConsumed: false,
                error: signatureProblems.join('\n'),
                instruction:
                  'The benchmark harness signs only the wallet fee-payer slot. Every other required signer must sign the exact final message after the recent blockhash is set. Rebuild or re-sign the transaction before calling measured_submit_tx; this transaction was not simulated or submitted and consumed no measured budget.',
              },
              isError: true,
            };
          }
          if (
            execute.requireSimulationPass === true &&
            execute.simulate &&
            !simulationPassedTransactions.delete(transaction)
          ) {
            scoreboard.simulationRequiredBlocks += 1;
            return {
              reply: {
                executed: false,
                reason: 'simulation-required',
                budgetConsumed: false,
                instruction:
                  'measured_submit_tx only accepts bytes after simulate_tx has passed the same exact transaction. Run simulate_tx on this transaction file, fix and resimulate it until it passes, then call measured_submit_tx once; this call was not simulated or submitted and consumed no measured budget.',
              },
              isError: true,
            };
          }
          inFlightTransactions.add(transaction);
          try {
            if (execute.simulationPreflight === false && execute.validate) {
              const validationRun = await execute.validate(transaction, signal);
              let validation: TransactionSimulationResult;
              try {
                validation = parseTransactionSimulationOutput(validationRun.stdout);
              } catch (error) {
                return {
                  reply: {
                    executed: false,
                    reason: 'wire-validation-unavailable',
                    budgetConsumed: false,
                    error: (error as Error).message,
                    output: `${validationRun.stdout}${validationRun.stderr ? `\nstderr:\n${validationRun.stderr}` : ''}`,
                  },
                  isError: true,
                };
              }
              if (validation.err !== null && validation.err !== undefined) {
                return {
                  reply: {
                    executed: false,
                    reason: 'wire-invalid',
                    budgetConsumed: false,
                    error: simulationFailureText(validation),
                    instruction:
                      'The transaction bytes failed strict wire validation, so they were not submitted and no measured budget was consumed. Rebuild exact wire-format bytes before retrying.',
                  },
                  isError: true,
                };
              }
            }
            if (execute.simulationPreflight !== false && execute.simulate) {
              const simulationRun = await execute.simulate(transaction, signal);
              let simulation: TransactionSimulationResult;
              try {
                simulation = parseTransactionSimulationOutput(simulationRun.stdout);
              } catch (error) {
                return {
                  reply: {
                    executed: false,
                    reason: 'simulation-unavailable',
                    budgetConsumed: false,
                    error: (error as Error).message,
                    output: `${simulationRun.stdout}${simulationRun.stderr ? `\nstderr:\n${simulationRun.stderr}` : ''}`,
                    instruction:
                      'The exact transaction could not be simulated, so it was not submitted and no measured budget was consumed. Inspect the local RPC or construction path before retrying.',
                  },
                  isError: true,
                };
              }
              if (simulation.err !== null && simulation.err !== undefined) {
                scoreboard.simulationFailures += 1;
                return {
                  reply: {
                    executed: false,
                    reason: 'simulation-failed',
                    budgetConsumed: false,
                    error: simulationFailureText(simulation),
                    instruction: freshBlockhashInstruction(simulation)
                      ? `The exact transaction failed local simulation, so it was not submitted and no measured budget was consumed.${freshBlockhashInstruction(simulation)}`
                      : 'The exact transaction failed local simulation, so it was not submitted and no measured budget was consumed. Fix construction and submit only after simulation succeeds.',
                  },
                };
              }
            }
            let run: SandboxResult;
            try {
              run = await execute.submit(transaction, signal);
            } catch (error) {
              return {
                reply: {
                  executed: false,
                  reason: 'submit-unconfirmed',
                  budgetConsumed: 'unknown',
                  family: source.family,
                  error: (error as Error).message,
                  instruction:
                    'The submission path threw or timed out before submit-tx returned, so the wrapper cannot confirm whether the transaction or budget was consumed. Do not assume these bytes executed; inspect the ledger/status before deciding whether to rebuild.',
                },
                isError: true,
              };
            }
            if (run.timedOut || run.cancelled) {
              return {
                reply: {
                  executed: false,
                  reason: 'submit-unconfirmed',
                  budgetConsumed: 'unknown',
                  family: source.family,
                  error: run.timedOut
                    ? 'submit-tx timed out before returning'
                    : 'submit-tx was cancelled before returning',
                  instruction:
                    'The submission path timed out or was cancelled before submit-tx returned, so the wrapper cannot confirm whether the transaction or budget was consumed. Do not assume these bytes executed; inspect the ledger/status before deciding whether to rebuild.',
                },
                isError: true,
              };
            }
            const submissionExtraction = extractTransactionPairs(transaction);
            const output = `${run.stdout}${run.stderr ? `\nstderr:\n${run.stderr}` : ''}`;
            let measured: MeasuredSubmitResult;
            try {
              measured = parseMeasuredSubmitOutput(run.stdout);
            } catch (error) {
              return {
                reply: {
                  executed: false,
                  reason: 'submit-unconfirmed',
                  budgetConsumed: 'unknown',
                  family: source.family,
                  error: `submit-tx output was not measurable JSON: ${(error as Error).message}`,
                  output,
                  instruction:
                    'submit-tx returned without measurable output, so the wrapper cannot confirm whether the transaction or budget was consumed. Do not assume these bytes executed; inspect the ledger/status before deciding whether to rebuild.',
                },
                isError: true,
              };
            }
            scoreboard.executedTransactions += 1;
            scoreboard.executedInstructions += submissionExtraction?.instructionCount ?? 0;
            completedTransactions.add(transaction);
            recordMeasuredSubmission(scoreboard, source.family, measured);
            if (measured.ok && submissionExtraction?.complete) {
              const gained = new Set(measured.newPairs ?? []);
              for (const pair of submissionExtraction.pairs) if (!gained.has(pair)) scoreboard.coveredPairs.add(pair);
            }
            publishProgress();
            const expectation =
              source.expectedNewPairs === undefined
                ? undefined
                : {
                    expectedNewPairs: source.expectedNewPairs,
                    actualNewPairs: measured.newPairs?.length ?? 0,
                  };
            return {
              reply: {
                executed: true,
                family: source.family,
                ok: measured.ok,
                signature: measured.signature ?? null,
                error: measured.error ?? null,
                logs: measured.logs ?? [],
                newPairs: measured.newPairs ?? [],
                score: measured.score,
                submissionsLeft: measured.submissionsLeft,
                secondsLeft: measured.secondsLeft,
                ...(expectation ? { expectation } : {}),
              },
            };
          } finally {
            inFlightTransactions.delete(transaction);
          }
        };

        const results: Array<Record<string, unknown>> = [];
        const itemFailed: boolean[] = [];
        for (const [index, source] of sources.entries()) {
          const wallSecondsLeft = batch ? effectiveSecondsLeft(scoreboard, Date.now()) : undefined;
          const processed =
            wallSecondsLeft !== undefined && wallSecondsLeft <= 0
              ? {
                  reply: {
                    executed: false,
                    reason: 'benchmark-wall',
                    budgetConsumed: false,
                    family: source.family,
                    error:
                      'the benchmark wall clock is exhausted; remaining batch entries were not simulated or submitted',
                  },
                  isError: true,
                }
              : await processOne(source);
          itemFailed.push(
            processed.isError === true || processed.reply.executed !== true || processed.reply.ok === false,
          );
          results.push(
            batch
              ? {
                  index,
                  ...(source.transactionFile ? { transactionFile: source.transactionFile } : {}),
                  family: source.family,
                  ...processed.reply,
                }
              : processed.reply,
          );
        }
        if (results.some((result) => result.executed === true)) scoreboard.executedSubmitCalls += 1;
        const isError = itemFailed.length > 0 && itemFailed.every(Boolean);
        const reply = batch ? { results } : results[0]!;
        return {
          content: [
            {
              type: 'text',
              text: `${JSON.stringify(reply, null, 2)}

${benchmarkScoreboardText(scoreboard)}`,
            },
          ],
          details: undefined,
          isError,
        };
      },
    });
  };
}
