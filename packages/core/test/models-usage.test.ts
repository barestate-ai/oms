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

test('non-cache-write models do not reserve phantom 2x long-cache writes and fail closed on cacheWrite1h', () => {
  const fireworksGlm: Model<Api> = {
    ...model,
    provider: 'fireworks',
    api: 'openai-completions',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    id: 'accounts/fireworks/models/glm-5p1',
    contextWindow: 200_000,
    maxTokens: 32_768,
    cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
  };
  // 200_000 * 0.15 + 32_768 * 0.5 = 30_000 + 16_384 = 46_384 micro-USD (NOT 76_384 with phantom 2x input)
  assert.deepEqual(modelReservationBound(fireworksGlm, 32_768), {
    tokens: 232_768,
    spendMicroUsd: 46_384,
  });
  assert.equal(
    normalizePiUsage(fireworksGlm, {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 10,
      cacheWrite1h: 10,
      totalTokens: 130,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } as Parameters<typeof normalizePiUsage>[1]),
    null,
  );
});
