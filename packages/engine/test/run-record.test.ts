import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRunRecord } from '../src/runtime/run-record.ts';

const digest = 'a'.repeat(64);
const commit = 'c'.repeat(40);
const base = {
  schema: 'oms.run/1',
  taskId: 'task',
  contender: 'provider:model',
  runId: 'run',
  runIndex: 0,
  status: 'blocked',
  reason: 'ownership',
  cap: null,
  items: [],
  visibleVerdict: null,
  privateVerdict: null,
  dispatches: [],
  accounting: 'known',
  settledMicroUsd: 0,
  heldMicroUsd: 0,
  funding: 'api',
  wallMs: 0,
  transcriptPath: null,
  firstVisiblePass: null,
  identities: { task: digest, harness: digest, prompt: digest, image: 'image', forwarderImage: 'forwarder' },
  caps: { tokens: 1, spendMicroUsd: 1, wallClockMs: 1 },
};

test('run records round-trip exact benchmark comparability configuration', () => {
  const prompt = 'system prompt with hook additions';
  const configuration = {
    engineCommit: commit,
    systemPrompt: prompt,
    systemPromptSha256: 'b'.repeat(64),
    systemPromptBytes: Buffer.byteLength(prompt),
    knowledge: { mode: 'service+inject', staticReference: true, serviceConfigured: true, hint: true, inject: true },
    guards: {
      repetitionThreshold: 3,
      repetitionWindow: 12,
      exemptSubmissions: true,
      benchmarkStallWindow: 0,
      simulationPreflight: true,
      simulationPassRequired: true,
      maxNoProgressTurns: 'unlimited',
    },
    pace: {
      cappedWorkRules: 'benchmark',
      tokens: 40000000,
      inputTokens: 816000,
      outputTokens: 32768,
      subscriptionSpendExempt: true,
      wallClockCompletionGraceMs: 120000,
    },
  };
  const record = parseRunRecord({ ...base, configuration });
  assert.deepEqual(record.configuration, configuration);
  const legacyGuards = { ...configuration.guards } as Record<string, unknown>;
  delete legacyGuards.simulationPreflight;
  delete legacyGuards.simulationPassRequired;
  assert.doesNotThrow(() => parseRunRecord({ ...base, configuration: { ...configuration, guards: legacyGuards } }));
  assert.throws(() => parseRunRecord({ ...base, configuration: { ...configuration, unexpected: true } }));
  assert.throws(() =>
    parseRunRecord({
      ...base,
      configuration: { ...configuration, knowledge: { ...configuration.knowledge, mode: 'unknown' } },
    }),
  );
});
