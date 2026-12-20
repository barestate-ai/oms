import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBudgetLedger, type BudgetLedger } from '@oms/core';
import { reconcileManagedBudget } from '../src/runtime/managed-reconciliation.ts';

const dispatchId = 'budget-dispatch-1';
const recoveryOptions = { reservationTimes: new Map([[dispatchId, 0]]), now: () => 1 };

function fixture() {
  const ledger = createBudgetLedger({
    caps: { tokens: 10_000, spendMicroUsd: 10_000, wallClockMs: 60_000 },
    clock: () => 0,
    persist() {},
  });
  assert.equal(
    ledger.reserve({
      dispatchId,
      logicalTurnId: 'local-turn',
      attempt: 1,
      tokens: 1_000,
      spendMicroUsd: 1_000,
      provenance: {
        role: 'worker',
        provider: 'openai',
        modelId: 'shell-model',
        endpointId: 'managed',
        policyVersion: 'test-policy',
        reconciliation: 'managed-v1',
      },
    }).ok,
    true,
  );
  assert.equal(
    ledger.settle({ dispatchId, receiptId: 'crash', outcome: 'uncertain', tokens: null, spendMicroUsd: null }).ok,
    true,
  );
  return ledger;
}

function receipt(
  role: 'router' | 'planner' | 'worker',
  outcome: 'known' | 'unknown' | 'not_dispatched',
  tokens: number | null,
  spendMicroUsd: number | null,
  usage: Record<string, number> = {},
) {
  return {
    version: 1,
    durable: true,
    dispatchId: `${dispatchId}:${role}`,
    sessionId: 'managed-session',
    logicalTurnId: `${dispatchId}:turn`,
    attempt: role === 'router' ? 1 : role === 'planner' ? 2 : 3,
    role,
    provider: 'provider',
    modelId: 'model',
    endpointId: 'endpoint',
    policyVersion: 'test-policy',
    outcome,
    tokens,
    spendMicroUsd,
    ...usage,
  };
}

function transportFor(statuses: Record<string, unknown>, calls: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const id = decodeURIComponent(url.pathname.split('/api/managed/dispatches/')[1] ?? '');
    calls.push(id);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer task-token');
    const value = statuses[id];
    if (value === 'missing')
      return Response.json({ error: { code: 'NOT_FOUND', message: 'Managed dispatch not found.' } }, { status: 404 });
    return Response.json(value);
  };
}

test('confirmed managed receipts reconcile exact aggregate usage and preserve router and zero-use accounting', async () => {
  const ledger = fixture();
  const ids = {
    router: `${dispatchId}:router`,
    planner: `${dispatchId}:planner`,
    worker: `${dispatchId}:worker`,
  };
  const calls: string[] = [];
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor(
        {
          [ids.router]: {
            status: 'settled',
            receipt: receipt('router', 'known', 0, 30, { inputTokens: 3, outputTokens: 0 }),
          },
          [ids.planner]: {
            status: 'settled',
            receipt: receipt('planner', 'known', 10, 100, { inputTokens: 4, outputTokens: 4, cacheWriteTokens: 2 }),
          },
          // A provider rejection with authoritative zero usage remains known zero rather than unknown.
          [ids.worker]: { status: 'settled', receipt: receipt('worker', 'known', 0, 0) },
        },
        calls,
      ),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, [dispatchId]);
  assert.deepEqual(recovery.blocked, []);
  assert.deepEqual(calls.sort(), [ids.planner, ids.router, ids.worker].sort());
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 13);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 130);
  const final = ledger.receipts().find((entry) => entry.receiptId === `managed-reconcile:${dispatchId}`);
  assert.equal(final?.outcome, 'known');
  assert.equal(final?.usage?.inputTokens, 7);
  assert.equal(final?.usage?.outputTokens, 4);
  assert.equal(final?.usage?.cacheWriteTokens, 2);
  const receiptCount = ledger.receipts().length;
  const callCount = calls.length;
  const again = await reconcileManagedBudget(
    { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transportFor({}, calls) },
    ledger,
    undefined,
    recoveryOptions,
  );
  assert.deepEqual(again, { confirmed: [], blocked: [] });
  assert.equal(ledger.receipts().length, receiptCount);
  assert.equal(calls.length, callCount);

  assert.equal(
    ledger.reserve({ dispatchId: 'next', logicalTurnId: 'next-turn', attempt: 1, tokens: 1, spendMicroUsd: 1 }).ok,
    true,
  );
});

test('authoritative zero-use receipts reconcile as known zero rather than not dispatched', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: { status: 'settled', receipt: receipt('router', 'known', 0, 0) },
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: { status: 'settled', receipt: receipt('worker', 'known', 0, 0) },
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, [dispatchId]);
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(
    ledger.receipts().find((entry) => entry.receiptId === `managed-reconcile:${dispatchId}`)?.outcome,
    'known',
  );
  assert.equal(ledger.snapshot().used.tokens, 0);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 0);
});

test('missing dispatch records remain unresolved because admission may still be in flight', async () => {
  const ledger = fixture();
  const missing = Object.fromEntries(
    ['router', 'planner', 'worker'].map((role) => [`${dispatchId}:${role}`, 'missing']),
  );
  const recovery = await reconcileManagedBudget(
    { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transportFor(missing) },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'restore-gateway-access');
  assert.match(recovery.blocked[0]?.detail ?? '', /admission may still be in flight/i);
  assert.match(recovery.blocked[0]?.detail ?? '', /wrong gateway/i);
  assert.match(recovery.blocked[0]?.detail ?? '', /will not guess or clear/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
  assert.equal(ledger.snapshot().used.tokens, 1_000);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 1_000);
});

test('a missing worker after settled router and planner usage remains unresolved', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: { status: 'settled', receipt: receipt('router', 'known', 0, 30, { inputTokens: 3 }) },
        [`${dispatchId}:planner`]: {
          status: 'settled',
          receipt: receipt('planner', 'known', 6, 60, { inputTokens: 4, outputTokens: 2 }),
        },
        [`${dispatchId}:worker`]: 'missing',
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'restore-gateway-access');
  assert.match(recovery.blocked[0]?.detail ?? '', /admission may still be in flight/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
  assert.equal(ledger.snapshot().used.tokens, 1_000);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 1_000);
});

test('expired reserved dispatches reconcile through their authoritative not-dispatched receipts', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: {
          status: 'expired_not_dispatched',
          receipt: receipt('router', 'not_dispatched', 0, 0),
        },
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: 'missing',
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, [dispatchId]);
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(
    ledger.receipts().find((entry) => entry.receiptId === `managed-reconcile:${dispatchId}`)?.outcome,
    'not_dispatched',
  );
});

test('old missing planner history is not confused with an unused planner', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: { status: 'settled', receipt: receipt('router', 'known', 0, 30, { inputTokens: 3 }) },
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: {
          status: 'settled',
          receipt: receipt('worker', 'known', 10, 100, { inputTokens: 6, outputTokens: 4 }),
        },
      }),
    },
    ledger,
    undefined,
    { reservationTimes: new Map([[dispatchId, 0]]), now: () => 30 * 86_400_000 },
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'start-new-task');
  assert.match(recovery.blocked[0]?.detail ?? '', /unused planner from purged gateway history/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
  assert.equal(ledger.snapshot().used.spendMicroUsd, 1_000);
});

test('a generic 404 is not mistaken for authoritative dispatch absence', async () => {
  const ledger = fixture();
  const transport: typeof fetch = async () =>
    Response.json({ error: { code: 'NOT_FOUND', message: 'Managed operation not found.' } }, { status: 404 });
  const recovery = await reconcileManagedBudget(
    { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'restore-gateway-access');
  assert.match(recovery.blocked[0]?.detail ?? '', /did not expose dispatch reconciliation/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
});

test('downstream usage without its router receipt remains unresolved rather than dropping the router charge', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: {
          status: 'expired_not_dispatched',
          receipt: receipt('router', 'not_dispatched', 0, 0),
        },
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: {
          status: 'settled',
          receipt: receipt('worker', 'known', 10, 100, { inputTokens: 6, outputTokens: 4 }),
        },
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'start-new-task');
  assert.match(recovery.blocked[0]?.detail ?? '', /phase history is inconsistent/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
  assert.equal(ledger.snapshot().used.spendMicroUsd, 1_000);
});

test('unknown managed usage stays uncertain, keeps its conservative charge, and blocks admission honestly', async () => {
  const ledger = fixture();
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: { status: 'settled', receipt: receipt('router', 'known', 0, 30, { inputTokens: 3 }) },
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: { status: 'unknown', receipt: receipt('worker', 'unknown', null, null) },
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'start-new-task');
  assert.match(recovery.blocked[0]?.detail ?? '', /will not guess or clear/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
  assert.equal(ledger.snapshot().used.tokens, 1_000);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 1_000);
  assert.equal(
    ledger.reserve({ dispatchId: 'next', logicalTurnId: 'next-turn', attempt: 1, tokens: 1, spendMicroUsd: 1 }).ok,
    false,
  );
});

test('active managed usage blocks with a wait-and-retry next action without changing the ledger', async () => {
  const ledger = fixture();
  const before = ledger.receipts().length;
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: transportFor({
        [`${dispatchId}:router`]: 'missing',
        [`${dispatchId}:planner`]: 'missing',
        [`${dispatchId}:worker`]: { status: 'dispatched' },
      }),
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.deepEqual(recovery.confirmed, []);
  assert.equal(recovery.blocked[0]?.action, 'retry-later');
  assert.match(recovery.blocked[0]?.detail ?? '', /wait for it to finish/i);
  assert.equal(ledger.receipts().length, before);
  assert.equal(ledger.snapshot().accounting, 'unknown');
});

test('legacy uncertainty is honestly unrecoverable rather than mistaken for a managed zero', async () => {
  const ledger = createBudgetLedger({
    caps: { tokens: 10_000, spendMicroUsd: 10_000, wallClockMs: 60_000 },
    clock: () => 0,
    persist() {},
  });
  ledger.reserve({ dispatchId, logicalTurnId: 'legacy-turn', attempt: 1, tokens: 10, spendMicroUsd: 20 });
  ledger.settle({ dispatchId, receiptId: 'crash', outcome: 'uncertain', tokens: null, spendMicroUsd: null });
  let fetched = false;
  const recovery = await reconcileManagedBudget(
    {
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: (async () => {
        fetched = true;
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    },
    ledger,
    undefined,
    recoveryOptions,
  );

  assert.equal(fetched, false);
  assert.equal(recovery.blocked[0]?.action, 'start-new-task');
  assert.match(recovery.blocked[0]?.detail ?? '', /before managed dispatch identities were durable/i);
  assert.equal(ledger.snapshot().accounting, 'unknown');
});
