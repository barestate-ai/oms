import { randomUUID } from 'node:crypto';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { KnowledgeConfig } from './knowledge-service.ts';
import { BYTES_PER_TOKEN, CONTEXT_FIXED_OVERHEAD, createContextTrimmer } from './context-trim.ts';
import type { SessionLifecycle } from './session-lifecycle.ts';
import type { RuntimeEnvironment } from './session-environment.ts';
import type { SessionTools } from './session-tools.ts';
import type { CommonSessionOptions } from './session-types.ts';
import {
  BENCH_CAPPED_WORK,
  STANDARD_CAPPED_WORK,
  SOLANA_DEPLOYMENT_KNOWLEDGE,
  coAuthorTrailerHint,
  knowledgeHint,
  omsChatPrompt,
  omsSystemPrompt,
  sharedCommitAttributionHint,
  WEB_PROMPT,
  WEB_PROMPT_NO_KNOWLEDGE,
} from './system-prompt.ts';
import { elideOldFetches } from './web.ts';
import { omsCommand } from './cli-command.ts';
import { createMeasuredSubmitExtension } from './benchmark-action.ts';

/** Dependency-free wire-format validation for the transaction bytes inside the benchmark workspace. */
export const VALIDATE_TRANSACTION_WIRE_SCRIPT = `
function validateTransactionWire(raw) {
  if (!raw.length) return 'empty transaction';
  let offset = 0;
  const readByte = (what) => {
    if (offset >= raw.length) throw new Error('truncated transaction while reading ' + what);
    return raw[offset++];
  };
  const readBytes = (count, what) => {
    if (offset + count > raw.length) throw new Error('truncated transaction while reading ' + what);
    offset += count;
  };
  const readShortvec = (what) => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = readByte(what);
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
      if (shift > 28) throw new Error('invalid shortvec while reading ' + what);
    }
  };
  try {
    const signatureCount = readShortvec('signature count');
    readBytes(signatureCount * 64, 'signatures');
    if (offset >= raw.length) throw new Error('truncated transaction while reading message');
    const versioned = (raw[offset] & 0x80) !== 0;
    if (versioned) {
      const version = readByte('transaction version') & 0x7f;
      if (version !== 0) throw new Error('unsupported transaction version ' + version);
    }
    readBytes(3, 'message header');
    const staticKeys = readShortvec('static account key count');
    readBytes(staticKeys * 32, 'static account keys');
    readBytes(32, 'recent blockhash');
    const instructionCount = readShortvec('instruction count');
    const instructions = [];
    for (let index = 0; index < instructionCount; index++) {
      const programIdIndex = readByte('instruction ' + index + ' program id index');
      const accountCount = readShortvec('instruction ' + index + ' account count');
      const accountStart = offset;
      readBytes(accountCount, 'instruction ' + index + ' account indexes');
      const accountIndexes = Array.from(raw.subarray(accountStart, accountStart + accountCount));
      const dataLength = readShortvec('instruction ' + index + ' data length');
      readBytes(dataLength, 'instruction ' + index + ' data');
      instructions.push({ programIdIndex, accountIndexes });
    }
    let lookupKeys = 0;
    if (versioned) {
      const lookupCount = readShortvec('address table lookup count');
      for (let index = 0; index < lookupCount; index++) {
        readBytes(32, 'address table lookup ' + index + ' key');
        const writable = readShortvec('address table lookup ' + index + ' writable index count');
        readBytes(writable, 'address table lookup ' + index + ' writable indexes');
        const readonly = readShortvec('address table lookup ' + index + ' readonly index count');
        readBytes(readonly, 'address table lookup ' + index + ' readonly indexes');
        lookupKeys += writable + readonly;
      }
    }
    const totalKeys = staticKeys + lookupKeys;
    for (const [index, instruction] of instructions.entries()) {
      if (instruction.programIdIndex >= totalKeys)
        throw new Error(
          'instruction ' + index + ' program id index ' + instruction.programIdIndex + ' is out of range for ' + totalKeys + ' account keys',
        );
      for (const accountIndex of instruction.accountIndexes)
        if (accountIndex >= totalKeys)
          throw new Error(
            'instruction ' + index + ' account index ' + accountIndex + ' is out of range for ' + totalKeys + ' account keys',
          );
    }
    if (offset !== raw.length) return 'trailing bytes after the transaction';
    return null;
  } catch (error) {
    return error.message;
  }
}
`;

/** Strict wire validation without an RPC simulation; used only by the benchmark diagnostic no-preflight mode. */
export const VALIDATE_TRANSACTION_SCRIPT = `
${VALIDATE_TRANSACTION_WIRE_SCRIPT}
const transaction = process.argv[1];
const raw = Buffer.from(transaction, 'base64');
const wireError = validateTransactionWire(raw);
console.log(JSON.stringify({ err: wireError ? { local: wireError } : null, logs: wireError ? ['transaction rejected by strict wire validation'] : [] }));
`;

/** Runs inside the benchmark workspace, where SOLANA_RPC_URL points at its local Surfpool fork. */
export const SIMULATE_TRANSACTION_SCRIPT = `
${VALIDATE_TRANSACTION_WIRE_SCRIPT}
const transaction = process.argv[1];
const rpc = process.env.SOLANA_RPC_URL || process.env.SURFNET_RPC_URL;
if (!rpc) throw new Error('SOLANA_RPC_URL is not set');
const raw = Buffer.from(transaction, 'base64');
const wireError = validateTransactionWire(raw);
if (wireError) {
  console.log(JSON.stringify({ err: { local: wireError }, logs: ['transaction rejected by strict wire validation before RPC simulation'] }));
} else {
  const response = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: [
        transaction,
        {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: false,
          commitment: 'processed',
        },
      ],
    }),
  });
  if (!response.ok) throw new Error('simulation RPC returned HTTP ' + response.status);
  const body = await response.json();
  if (body.error) {
    console.log(JSON.stringify({ err: { rpc: body.error }, logs: [] }));
  } else {
    if (!body.result || typeof body.result.value !== 'object') throw new Error('simulation RPC result is missing value');
    console.log(JSON.stringify(body.result.value));
  }
}
`;

/** The prompt text and the per-turn context hooks of one session. */
export interface SessionHooks {
  /** The id shared by every model call of one user request; budget accounting groups calls by it. */
  turn: { id: string };
  /** Keeps what is sent to the model inside the context window; the session transcript keeps everything. */
  trim: ReturnType<typeof createContextTrimmer>;
  /** The system prompt for each state of the knowledge credential; the turn start picks the one that matches. */
  promptFor(config: KnowledgeConfig | undefined): string;
  /** The exact leading prompt after before_agent_start additions; undefined until the first model turn starts. */
  effectiveSystemPrompt(): string | undefined;
  /** The hook-augmented leading prompt the first turn would use now, for records of runs capped before dispatch. */
  plannedSystemPrompt(): string;
  /** The extension that applies the prompt and context hooks, blocks session surgery and registers the status tools. */
  policy: ExtensionFactory;
}

export function createSessionHooks(
  options: CommonSessionOptions,
  life: SessionLifecycle,
  env: RuntimeEnvironment,
  tools: SessionTools,
): SessionHooks {
  const { taskRoot, web } = tools;
  const turn = { id: randomUUID() };
  // The context hook sees no system messages, so the rendered prompt bytes are measured at turn
  // start; the trimmer reserves them plus the tool-schema and envelope allowance under the cap.
  let promptBytes = 0;
  let effectivePrompt: string | undefined;
  // A local input cap is enforced on serialized bytes (one byte can be one token), so it is
  // converted back to the trimmer's tokens-bytes estimate; the model window stays an estimate.
  const trim = createContextTrimmer(
    () =>
      options.maxInputTokens === undefined
        ? life.liveSession?.model?.contextWindow
        : Math.ceil(options.maxInputTokens / BYTES_PER_TOKEN),
    () =>
      // The absolute overhead budget guards the byte-provable local cap; the window path keeps the
      // proportional margin (the measured-bound payload hook is the hard gate there).
      options.maxInputTokens === undefined ? 0 : promptBytes + CONTEXT_FIXED_OVERHEAD,
    // A result a native tool batch is still owed reaches its MCP socket verbatim; a stub makes the
    // model re-issue the call and stubs the next result too. Read per call so an in-flight batch is seen.
    () => life.nativeSession?.pendingCallIds(),
    options.cappedWorkRules === 'benchmark',
  );
  const promptFor = (config: KnowledgeConfig | undefined) => {
    const webPrompt = web ? (config ? WEB_PROMPT : WEB_PROMPT_NO_KNOWLEDGE) : '';
    const tail = `${knowledgeHint(options, config)}${webPrompt}${coAuthorTrailerHint(options)}`;
    return env.contract
      ? omsSystemPrompt(taskRoot, tools.toolchainSummary, tail, options.cappedWorkRules)
      : omsChatPrompt(taskRoot, tools.toolchainSummary, tail);
  };
  const withHookAdditions = (base: string): string => {
    const additions: string[] = [];
    if (env.contract)
      additions.push(
        ...[
          options.cappedWorkRules === 'benchmark' ? BENCH_CAPPED_WORK : STANDARD_CAPPED_WORK,
          SOLANA_DEPLOYMENT_KNOWLEDGE,
        ].filter((text) => !base.includes(text)),
      );
    const attribution = options.commitAttribution?.();
    const attributionHint = attribution ? sharedCommitAttributionHint(attribution) : '';
    if (attributionHint) additions.push(attributionHint);
    return additions.length ? [base, ...additions].join('\n\n') : base;
  };
  const policy: ExtensionFactory = (pi) => {
    pi.on('before_agent_start', (event, ctx) => {
      // Keep volatile absolute paths out of the leading cached system item; tools already execute in the task cwd.
      event.systemPromptOptions.cwd = '.';
      promptBytes = Buffer.byteLength(event.systemPrompt);
      if (env.executionMode === 'bounded' && event.messageType === 'user') turn.id = randomUUID();
      const systemPrompt = withHookAdditions(event.systemPrompt);
      effectivePrompt = systemPrompt;
      if (systemPrompt !== event.systemPrompt) {
        promptBytes = Buffer.byteLength(systemPrompt);
        return { systemPrompt };
      }
    });
    pi.on('context', (event) => {
      const fetched = web ? elideOldFetches(event.messages) : event.messages;
      const messages = trim(fetched);
      return messages === event.messages ? undefined : { messages };
    });
    pi.on('cache_warming_decision', () => ({ action: 'stop' }));
    pi.on('session_before_compact', () => ({ cancel: true }));
    pi.on('session_before_tree', () => ({ cancel: true }));
    pi.on('session_before_fork', () => ({ cancel: true }));
    pi.on('session_before_switch', (_event, ctx) => {
      ctx.ui.notify(
        env.contract
          ? 'Use the OMS launcher to select/resume a task session; this preview keeps its task owner fixed.'
          : `Run ${omsCommand()} again in this folder to resume a conversation. This chat keeps its folder fixed.`,
        'warning',
      );
      return { cancel: true };
    });
    if (options.cappedWorkRules !== 'benchmark')
      pi.registerTool({
        name: 'toolchain_check',
        label: 'Toolchain check',
        description:
          'Read-only sourced compatibility report for the selected task. Findings are untrusted project data; a clean report is not build verification.',
        parameters: Type.Object({}),
        async execute() {
          return {
            content: [{ type: 'text', text: JSON.stringify(tools.toolchainReadiness(), null, 2) }],
            details: undefined,
          };
        },
      });
    if (env.contract) {
      const { evaluator } = env.contract;
      if (options.cappedWorkRules !== 'benchmark')
        pi.registerTool({
          name: 'task_status',
          label: 'Task status',
          description:
            'Read the current trusted task requirements, item states and offline verification evidence. This tool cannot change requirements or close an item.',
          parameters: Type.Object({}),
          async execute() {
            const state = evaluator.read();
            if (!state.ok) throw new Error('Task state is unreadable; verification is blocked');
            return { content: [{ type: 'text', text: JSON.stringify(state.value, null, 2) }], details: undefined };
          },
        });
      if (options.cappedWorkRules === 'benchmark') {
        const scanHelper = tools.sandboxTools?.helperTools?.({ label: 'program surface scan', readOnly: false });
        createMeasuredSubmitExtension(
          {
            submit: (transaction, signal) => tools.sandboxTools.execute(['./submit-tx', transaction], signal, 45_000),
            simulate: (transaction, signal) =>
              tools.sandboxTools.execute(['node', '-e', SIMULATE_TRANSACTION_SCRIPT, transaction], signal, 20_000),
            validate: (transaction, signal) =>
              tools.sandboxTools.execute(['node', '-e', VALIDATE_TRANSACTION_SCRIPT, transaction], signal, 5_000),
            simulationPreflight: options.benchmarkSimulationPreflight !== false,
            run: (command, signal, timeoutMs) =>
              tools.sandboxTools.execute(['/bin/sh', '-c', command], signal, timeoutMs ?? 120_000),
            readFile: (path, signal) => tools.sandboxTools.execute(['cat', path], signal, 5_000),
            scanRun: scanHelper
              ? (command, signal, timeoutMs) =>
                  scanHelper.execute(['/bin/sh', '-c', command], signal, timeoutMs ?? 360_000)
              : undefined,
          },
          options.benchmarkProgress,
        )(pi);
      }
    }
  };
  return {
    turn,
    trim,
    promptFor,
    effectiveSystemPrompt: () => effectivePrompt,
    plannedSystemPrompt: () => withHookAdditions(promptFor(tools.knowledgeSource())),
    policy,
  };
}
