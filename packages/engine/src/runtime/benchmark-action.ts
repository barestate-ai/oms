import { Type } from 'typebox';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { SandboxResult } from '@oms/sandbox';
import type { BenchmarkProgressState } from './session-types.ts';

export const MEASURED_SUBMIT_TOOL = 'measured_submit_tx';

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
  duplicateTransactions: number;
  coveredPairBlocks: number;
  zeroGainStreak: number;
  coveredPairs: Set<string>;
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
  duplicateTransactions: 0,
  coveredPairBlocks: 0,
  zeroGainStreak: 0,
  coveredPairs: new Set(),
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
    skip(readShortvec() * 64);
    const firstMessageByte = readByte();
    if (firstMessageByte & 0x80) {
      if ((firstMessageByte & 0x7f) !== 0) return undefined;
      skip(3);
    } else {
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
    return { complete: unresolvedInstructions === 0, pairs: [...pairs].sort(), unresolvedInstructions };
  } catch {
    return undefined;
  }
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
  scoreboard.zeroGainStreak = newPairs.length === 0 ? scoreboard.zeroGainStreak + 1 : 0;
  for (const pair of newPairs) {
    current.programs.add(pairProgram(pair));
    scoreboard.coveredPairs.add(pair);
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

/** The benchmark-only adaptive allocation and clock-pace reading of the current scoreboard. */
export function benchmarkScoreboardText(scoreboard: BenchmarkScoreboard, nowMs = Date.now()): string {
  const ranked = rankedFamilies(scoreboard);
  const best = ranked[0];
  const totalActions = scoreboard.totalActions ?? 0;
  const actionsUsed = scoreboard.actionsUsed;
  const elapsedMinutes = Math.max((nowMs - scoreboard.startedMs) / 60_000, 1 / 60);
  const actionFraction = totalActions ? actionsUsed / totalActions : 0;
  const historicalRate = actionsUsed / elapsedMinutes;
  const submissionsLeft = scoreboard.submissionsLeft;
  const secondsLeft = effectiveSecondsLeft(scoreboard, nowMs);
  const requiredRate =
    submissionsLeft !== undefined && secondsLeft !== undefined && secondsLeft > 0
      ? submissionsLeft / (secondsLeft / 60)
      : undefined;
  const ahead =
    submissionsLeft !== undefined && submissionsLeft > 0 && requiredRate !== undefined && historicalRate > requiredRate;
  const pace = ahead
    ? `pace: actions are ahead of the clock (${rounded(historicalRate)} vs ${rounded(requiredRate!)} submissions/minute needed)`
    : requiredRate !== undefined
      ? `pace: actions are not ahead of the clock (${rounded(historicalRate)} vs ${rounded(requiredRate)} submissions/minute needed)`
      : 'pace: waiting for the first measured action budget reading';
  const budgetFacts =
    submissionsLeft !== undefined || secondsLeft !== undefined
      ? `budget: ${submissionsLeft ?? 'unknown'} submissions and ${secondsLeft === undefined ? 'unknown' : Math.floor(secondsLeft)} seconds left`
      : undefined;
  const preflightText = `preflight: ${scoreboard.simulationFailures} failing simulations blocked without budget; ${scoreboard.duplicateTransactions} duplicate transactions blocked without budget; ${scoreboard.coveredPairBlocks} already-covered transactions blocked without budget`;
  const zeroGain =
    scoreboard.zeroGainStreak >= 2
      ? `breadth pressure: the last ${scoreboard.zeroGainStreak} measured submissions added 0 new pairs; switch the next probe to an untried independent ledger family unless the transaction already contains a proven new pair`
      : undefined;
  const recentGainPerSubmission =
    best && best.recentGains.length === 3
      ? best.recentGains.reduce((sum, gain) => sum + gain, 0) / best.recentGains.length
      : undefined;
  const exploit = best && recentGainPerSubmission !== undefined && recentGainPerSubmission >= 2;
  const breadth = best && !exploit && ranked.length < 5 && actionFraction < 0.5;
  const measuredRate =
    best && recentGainPerSubmission !== undefined
      ? `${best.family} measured at ${rounded(recentGainPerSubmission)} new pairs/action over its last 3 submissions`
      : best
        ? `${best.family} measured at ${rounded(best.gainPerSubmission)} new pairs/action overall with only ${best.submissions} measured submissions`
        : '';
  const allocation = !best
    ? 'allocation: no family measured yet; probe the best independent ledger family first'
    : exploit
      ? `allocation: exploit ${best.family}, the best measured family at ${rounded(recentGainPerSubmission!)} new pairs/action over its last 3 submissions; put remaining work there while it keeps scoring, packed across independent deployments when the task permits`
      : breadth
        ? `allocation: breadth phase with ${ranked.length} measured families; ${measuredRate}; probe an untried independent ledger family for the next action instead of repeating a zero-gain family`
        : `allocation: ${measuredRate}; probe an untried independent ledger family`;
  const families = ranked.length
    ? `families: ${ranked
        .map(
          (family) =>
            `${family.family} ${family.gained}/${family.submissions} new-pairs/action, ${family.programs} programs, ${family.successful} ok`,
        )
        .join('; ')}`
    : 'families: none measured';
  return [
    'Measured-action scoreboard:',
    pace,
    ...(budgetFacts ? [budgetFacts] : []),
    allocation,
    ...(zeroGain ? [zeroGain] : []),
    families,
    preflightText,
  ].join('\n');
}

/** The trusted executor is the session sandbox, so Docker benches execute inside the task container. */
export type MeasuredSubmitExecutor = (transaction: string, signal?: AbortSignal) => Promise<SandboxResult>;

export interface MeasuredSubmitExecutors {
  submit: MeasuredSubmitExecutor;
  /** Uncapped local simulation of the exact transaction; a failing simulation must never consume a measured action. */
  simulate?: MeasuredSubmitExecutor;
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

export function createMeasuredSubmitExtension(
  executors: MeasuredSubmitExecutor | MeasuredSubmitExecutors,
  progress?: BenchmarkProgressState,
): ExtensionFactory {
  const execute = typeof executors === 'function' ? { submit: executors } : executors;
  const scoreboard = createBenchmarkScoreboard();
  if (progress) progress.startedMs = scoreboard.startedMs;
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
  const invalidTransactions = new Set<string>();
  return (pi) => {
    pi.registerTool({
      name: MEASURED_SUBMIT_TOOL,
      label: 'Measured transaction submit',
      description:
        'Benchmark measured-action submission wrapper. Use this for every capped transaction submission instead of invoking ./submit-tx directly: have the build script write the signed base64 transaction to a workspace file and pass that path as transactionFile rather than retyping base64; when several verified transactions are ready, pass their paths together as transactionFiles so they submit in order in one call; it rejects duplicate transaction bytes without budget, simulates the exact transaction locally first, submits immediately only when simulation succeeds, records exact newPairs/score/budget results by stable family label, and returns the adaptive breadth-versus-exploit reading.',
      parameters: Type.Object({
        transaction: Type.Optional(Type.String({ description: 'Base64 transaction to pass unchanged to ./submit-tx' })),
        transactionFile: Type.Optional(
          Type.String({
            description: 'Workspace-relative path to a file containing the base64 transaction; no absolute paths or ..',
          }),
        ),
        transactionFiles: Type.Optional(
          Type.Array(Type.String(), {
            minItems: 1,
            maxItems: 50,
            description: 'Workspace-relative transaction files to submit in order in this one call',
          }),
        ),
        family: Type.String({
          description:
            'Stable lowercase ledger family label for this work, such as spl-token, governance, ore-mine, or precompile; reuse the exact label across submissions',
        }),
        expectedNewPairs: Type.Optional(
          Type.Integer({ minimum: 0, description: 'The new headline pairs this transaction is expected to add' }),
        ),
      }),
      async execute(_id, params, signal) {
        const family = params.family.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._/-]{0,79}$/.test(family))
          throw new Error('family must be a stable lowercase label of at most 80 characters');
        const sourceCount =
          (params.transaction !== undefined ? 1 : 0) +
          (params.transactionFile !== undefined ? 1 : 0) +
          (params.transactionFiles !== undefined ? 1 : 0);
        if (sourceCount !== 1)
          throw new Error('provide exactly one of transaction, transactionFile, or transactionFiles');
        const batch = params.transactionFiles !== undefined;
        const sources: Array<{ transaction?: string; transactionFile?: string }> = batch
          ? params.transactionFiles!.map((transactionFile) => ({ transactionFile }))
          : params.transactionFile !== undefined
            ? [{ transactionFile: params.transactionFile }]
            : [{ transaction: params.transaction! }];
        if (batch && sources.length === 0) throw new Error('transactionFiles must contain at least one path');
        if (!batch && params.transactionFile !== undefined) validateTransactionFilePath(params.transactionFile);
        if ((params.transactionFile !== undefined || batch) && !execute.readFile)
          throw new Error('transactionFile requires a sandbox file reader');

        const unavailableFile = (transactionFile: string, detail: string) => ({
          reply: {
            executed: false,
            reason: 'transaction-file-unavailable',
            budgetConsumed: false,
            transactionFile,
            error: detail,
            instruction:
              'The transaction file could not be read inside the workspace sandbox, so nothing was simulated or submitted and no measured budget was consumed. Have the build script write the signed base64 transaction to the file before calling measured_submit_tx.',
          },
          isError: true,
        });

        const readTransaction = async (source: {
          transaction?: string;
          transactionFile?: string;
        }): Promise<{ transaction?: string; failure?: { reply: Record<string, unknown>; isError?: boolean } }> => {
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
            return { failure: unavailableFile(transactionFile, detail) };
          }
          return { transaction: fileRun.stdout.trim() };
        };

        const processOne = async (source: { transaction?: string; transactionFile?: string }) => {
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
          const loaded = await readTransaction(source);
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
          if (
            inFlightTransactions.has(transaction) ||
            completedTransactions.has(transaction) ||
            invalidTransactions.has(transaction)
          ) {
            scoreboard.duplicateTransactions += 1;
            return {
              reply: {
                executed: false,
                reason: 'duplicate-transaction',
                budgetConsumed: false,
                instruction:
                  'These exact transaction bytes were already submitted, are already in flight, or already failed simulation, so this retry was not sent and no measured budget was consumed. Build a different transaction instead of retrying duplicate bytes.',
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
          inFlightTransactions.add(transaction);
          try {
            if (execute.simulate) {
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
                invalidTransactions.add(transaction);
                scoreboard.simulationFailures += 1;
                return {
                  reply: {
                    executed: false,
                    reason: 'simulation-failed',
                    budgetConsumed: false,
                    error: simulationFailureText(simulation),
                    instruction:
                      'The exact transaction failed local simulation, so it was not submitted and no measured budget was consumed. Fix construction and submit only after simulation succeeds.',
                  },
                };
              }
            }
            completedTransactions.add(transaction);
            const run = await execute.submit(transaction, signal);
            const output = `${run.stdout}${run.stderr ? `\nstderr:\n${run.stderr}` : ''}`;
            let measured: MeasuredSubmitResult;
            try {
              measured = parseMeasuredSubmitOutput(run.stdout);
            } catch (error) {
              return {
                reply: {
                  executed: true,
                  reason: 'submit-output-unmeasurable',
                  budgetConsumed: true,
                  error: `submit-tx output was not measurable JSON: ${(error as Error).message}`,
                  output,
                },
                isError: true,
              };
            }
            recordMeasuredSubmission(scoreboard, family, measured);
            if (measured.ok) {
              const extraction = extractTransactionPairs(transaction);
              if (extraction?.complete) {
                const gained = new Set(measured.newPairs ?? []);
                for (const pair of extraction.pairs) if (!gained.has(pair)) scoreboard.coveredPairs.add(pair);
              }
            }
            publishProgress();
            const expectation =
              params.expectedNewPairs === undefined
                ? undefined
                : {
                    expectedNewPairs: params.expectedNewPairs,
                    actualNewPairs: measured.newPairs?.length ?? 0,
                  };
            return {
              reply: {
                executed: true,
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
        let isError = false;
        for (const [index, source] of sources.entries()) {
          const processed = await processOne(source);
          isError ||= processed.isError === true;
          results.push(
            batch
              ? {
                  index,
                  ...(source.transactionFile ? { transactionFile: source.transactionFile } : {}),
                  ...processed.reply,
                }
              : processed.reply,
          );
        }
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
          ...(isError ? { isError: true } : {}),
        };
      },
    });
  };
}
