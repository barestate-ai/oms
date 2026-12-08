import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, Model } from '@earendil-works/pi-ai';
import { createBudgetLedger } from '@oms/core';
import { createCoreApi } from '../src/runtime/session-api.ts';
import { measuredInputBound, modelReadiness } from '../src/runtime/usage.ts';

const MAX_OUTPUT = 8_192;
const priced = (id: string): Model<Api> => ({
  id,
  name: id,
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 32_000,
});
const devin: Model<Api> = {
  ...priced('swe-2-high'),
  api: 'devin-local',
  provider: 'devin',
  baseUrl: 'devin-cli://local',
  contextWindow: 262_000,
  maxTokens: 128_000,
};

test('model readiness measures the transcript once per transcript change, not once per model', () => {
  const models = [...Array.from({ length: 6 }, (_, i) => priced(`model-${i}`)), devin];
  const ledger = createBudgetLedger({
    caps: { tokens: 200_000, spendMicroUsd: 1_000_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist: () => {},
    executionMode: 'interactive',
  });
  let measured = 0;
  // measuredInputBound spreads every message, so this getter counts transcript measurements.
  const system = Object.defineProperty({ role: 'system' }, 'content', {
    enumerable: true,
    get: () => (measured++, 'You are OMS.'),
  });
  const state = { messages: [system] as unknown[] };
  const session = { agent: { state }, settingsManager: {} };
  const core = createCoreApi({
    options: { maxOutputTokens: MAX_OUTPUT, environment: {} },
    life: {
      controller: new AbortController(),
      withUserOperation: (action: () => Promise<unknown>) => action(),
      surf: { mode: 'offline' },
      releaseResources: async () => {},
    },
    env: { budget: ledger, executionMode: 'interactive', root: { codeRoot: '/work', agentRoot: '/agent' } },
    tools: { sandboxTools: {} },
    model: {
      session,
      modelRuntime: {
        getModels: () => models,
        hasConfiguredAuth: () => true,
        isUsingSubscription: () => false,
      },
      settingsManager: {},
      created: {},
      checkAuthFile: () => {},
    },
    account: {},
    owner: 'readiness test',
  } as never);

  const expected = () => {
    const before = measured;
    const result = models.map((m) => {
      const r = modelReadiness(
        m,
        ledger,
        MAX_OUTPUT,
        'interactive',
        undefined,
        undefined,
        false,
        false,
        undefined,
        measuredInputBound(m, { messages: state.messages }),
      );
      return { provider: m.provider, id: m.id, selectable: r.ready, detail: r.detail };
    });
    measured = before;
    return result;
  };
  const listed = () =>
    core.listModels().map(({ provider, id, selectable, detail }) => ({ provider, id, selectable, detail }));

  assert.deepEqual(listed(), expected());
  assert.equal(measured, 1);
  listed();
  listed();
  assert.equal(measured, 1, 'unchanged transcript is not re-measured');
  assert.equal(listed().filter((m) => m.provider === 'openai' && m.selectable).length, 6);

  // message_end pushes in place: a large message must invalidate the bound and flip readiness.
  state.messages.push({ role: 'user', content: 'x'.repeat(300_000) });
  assert.deepEqual(listed(), expected());
  assert.equal(measured, 2);
  assert.equal(listed().filter((m) => m.selectable).length, 0);

  // The state.messages setter installs a new array of the same length.
  state.messages = [system, { role: 'user', content: 'hi' }];
  assert.deepEqual(listed(), expected());
  assert.equal(measured, 3);
  assert.equal(listed().filter((m) => m.provider === 'openai' && m.selectable).length, 6);
});
