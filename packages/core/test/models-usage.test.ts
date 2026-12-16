import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, Model, Usage } from '@earendil-works/pi-ai';
import { MODEL_CATALOG } from '../src/models/catalog.ts';
import { normalizePiUsage, enforceCachePolicy, modelReservationBound, isClaudeCodeModel } from '../src/models/usage.ts';
const spec = MODEL_CATALOG['mimo-flash'];
const model: Model<Api> = {
  id: spec.modelId,
  name: 'MiMo',
  provider: spec.provider,
  api: spec.api,
  baseUrl: spec.baseUrl,
  contextWindow: spec.effectiveContextWindow,
  maxTokens: spec.maxOutputTokens,
  reasoning: true,
  input: ['text'],
  cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
};
const usage: Usage = {
  input: 10,
  output: 5,
  cacheRead: 3,
  cacheWrite: 2,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
test('documented Xiaomi free writes settle only at the pinned model/provider/endpoint', () => {
  assert.equal(normalizePiUsage(model, usage)?.spendMicroUsd, 3);
  assert.equal(normalizePiUsage({ ...model, baseUrl: 'https://untrusted.invalid' }, usage), null);
  assert.equal(normalizePiUsage({ ...model, id: 'arbitrary-free' }, usage), null);
  assert.equal(normalizePiUsage(model, { ...usage, cacheWrite1h: 1 }), null);
});

test('documented zero-price Zen workers have known zero reservations and settle reported usage', () => {
  const free = MODEL_CATALOG['muse-ember-free'];
  const freeModel: Model<Api> = {
    ...model,
    id: free.modelId,
    provider: free.provider,
    api: free.api,
    baseUrl: free.baseUrl,
    contextWindow: free.effectiveContextWindow,
    maxTokens: free.maxOutputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const freeUsage: Usage = {
    input: 10,
    output: 5,
    cacheRead: 3,
    cacheWrite: 0,
    totalTokens: 18,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  assert.deepEqual(normalizePiUsage(freeModel, freeUsage), { tokens: 18, spendMicroUsd: 0 });
  assert.equal(
    normalizePiUsage(freeModel, { ...freeUsage, cost: { ...freeUsage.cost, total: 0.000001 } })?.spendMicroUsd,
    1,
  );
  assert.deepEqual(modelReservationBound(freeModel, 128), {
    tokens: free.effectiveContextWindow + 128,
    spendMicroUsd: 0,
  });
  assert.equal(modelReservationBound({ ...freeModel, provider: 'untrusted-free' }, 128), null);
});

test('trusted exact managed totals override control-shell estimates without breaking token partitioning', () => {
  const exact = { ...usage } as Usage & { exactTokens: number; exactSpendMicroUsd: number };
  exact.exactTokens = 20;
  exact.exactSpendMicroUsd = 137;
  assert.deepEqual(normalizePiUsage(model, exact), { tokens: 20, spendMicroUsd: 137 });
  exact.exactSpendMicroUsd = 1.5;
  assert.equal(normalizePiUsage(model, exact), null);

  const uncached = {
    ...model,
    provider: 'opencode',
    api: 'openai-completions',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    id: MODEL_CATALOG['deepseek-pro'].modelId,
  };
  assert.equal(normalizePiUsage(uncached, { ...usage, cacheWrite: 2 }), null);
  const exactUncached = { ...usage, cacheWrite: 2 } as Usage & { exactSpendMicroUsd: number };
  exactUncached.exactSpendMicroUsd = 137;
  assert.deepEqual(normalizePiUsage(uncached, exactUncached), { tokens: 20, spendMicroUsd: 137 });
});

test('OpenAI cache policy rejects post-hook lifetimes including nested breakpoints', () => {
  const openai = {
    ...model,
    provider: 'openai',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    id: 'gpt-6.1-sol',
  };
  const payload: Record<string, unknown> = { model: openai.id, input: [] };
  enforceCachePolicy(openai, payload);
  assert.deepEqual(payload.prompt_cache_options, { ttl: '30m' });
  for (const override of [
    { prompt_cache_options: { ttl: '12h' } },
    { input: [{ content: [{ type: 'text', text: 'x', prompt_cache_breakpoint: { ttl: '12h' } }] }] },
  ]) {
    assert.throws(() => enforceCachePolicy(openai, { model: openai.id, ...override }), /cache/i);
  }
});

test('native Claude Code reserves its full output capacity only for the installed connector identity', () => {
  const native: Model<Api> = {
    ...model,
    provider: 'claude-code',
    api: 'claude-code',
    baseUrl: 'claude-code://local',
    id: 'sonnet',
    contextWindow: 1_000,
    maxTokens: 100,
    cost: { input: 2, output: 6, cacheRead: 1, cacheWrite: 3 },
  };
  assert.deepEqual(modelReservationBound(native, 5), { tokens: 1_100, spendMicroUsd: 4_600 });
  for (const alias of ['sonnet', 'opus', 'haiku']) assert.equal(isClaudeCodeModel({ ...native, id: alias }), true);
  for (const candidate of [
    { ...native, provider: 'custom' },
    { ...native, api: 'custom' },
    { ...native, baseUrl: 'https://example.test' },
    { ...native, id: 'unrecognized' },
    { ...native, contextWindow: 99 },
  ])
    assert.equal(modelReservationBound(candidate, 5), null);
  assert.equal(
    modelReservationBound({ ...native, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, 5),
    null,
  );
});
