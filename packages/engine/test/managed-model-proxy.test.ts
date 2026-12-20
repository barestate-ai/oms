import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fauxAssistantMessage,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
} from '@earendil-works/pi-ai';
import { managedProxyStream } from '../src/runtime/managed-model-proxy.ts';
import { createMeteredStream } from '../src/runtime/usage.ts';
import { createBudgetLedger } from '@oms/core';
import { createDispatchAllocator } from '@oms/core/dispatch';
import { normalizeContext } from '@earendil-works/pi-ai';

const model = {
  api: 'openai-responses',
  provider: 'openai',
  id: 'gpt-6.1-sol',
  maxTokens: 4096,
} as Model<Api>;

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('managed model proxy uses the gateway session, route and phased dispatch protocol', async () => {
  const calls: Array<{ url: string; authorization: string | null; body: any }> = [];
  const planner = fauxAssistantMessage('Use the small migration plan.');
  planner.usage = { ...planner.usage, input: 4, output: 4, cacheWrite: 2, totalTokens: 10 };
  const worker = fauxAssistantMessage('Implemented the task.');
  worker.usage = { ...worker.usage, input: 12, output: 8, totalTokens: 20 };
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url, authorization: new Headers(init?.headers).get('authorization'), body });
    if (url.endsWith('/api/models')) {
      return Response.json({ policyVersion: 'test-policy', profiles: ['oms-pro', 'oms-flash', 'oms-auto'] });
    }
    if (url.endsWith('/api/managed/sessions')) {
      return Response.json({
        sessionId: 'managed-session',
        expiresAt: Date.now() + 60_000,
        sessionCaps: body.sessionCaps,
        policyVersion: body.policyVersion,
      });
    }
    if (url.endsWith('/api/managed/routes')) {
      return Response.json({
        routeId: 'route-1',
        decision: {
          pool: 'pro',
          taskKind: 'execution',
          workerKey: 'mimo-pro',
          plannerKey: 'sol',
          confidence: 1,
          provisional: false,
        },
        routerReceipt: { tokens: 0, spendMicroUsd: 30, inputTokens: 3, outputTokens: 0, role: 'router' },
      });
    }
    if (url.endsWith('/api/managed/dispatches')) {
      const plannerPhase = body.role === 'planner';
      const message = plannerPhase ? planner : worker;
      return sse([
        {
          version: 1,
          type: 'receipt',
          receipt: { tokens: plannerPhase ? 10 : 20, spendMicroUsd: plannerPhase ? 100 : 200 },
        },
        { version: 1, type: 'event', event: { type: 'done', reason: 'stop', message } },
        { version: 1, type: 'done' },
      ]);
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const stream = managedProxyStream(
    { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport },
    1234,
  );
  const prior = fauxAssistantMessage('Prior managed answer.');
  prior.usage = { ...prior.usage, input: 2, output: 2, cacheWrite1h: 1, totalTokens: 4 };
  Object.assign(prior.usage, { exactTokens: 4, exactSpendMicroUsd: 40 });
  Object.assign(prior, { managedDispatchOutcome: 'known', managedDispatchRole: 'worker', observedUsage: prior.usage });
  const result = await stream(
    model,
    {
      messages: [prior, { role: 'user', content: 'Migrate the tests.', timestamp: 0 }],
      tools: [{ name: 'bash', description: 'Run commands', parameters: { type: 'object' } }],
    },
    { maxTokens: 512 },
  ).result();

  assert.equal(result.content[0]?.type, 'text');
  assert.equal((result.usage as typeof result.usage & { exactTokens?: number }).exactTokens, 33);
  assert.equal((result.usage as typeof result.usage & { exactSpendMicroUsd?: number }).exactSpendMicroUsd, 330);
  assert.equal(result.usage.totalTokens, 33);
  assert.equal(result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite, 33);
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    [
      '/oms/api/models',
      '/oms/api/managed/sessions',
      '/oms/api/managed/routes',
      '/oms/api/managed/dispatches',
      '/oms/api/managed/dispatches',
    ],
  );
  assert.ok(calls.every((call) => call.authorization === 'Bearer task-token'));
  assert.equal(calls[1]?.body.sessionCaps.wallClockMs, 1234);
  assert.equal(calls[2]?.body.state.request, 'Migrate the tests.');
  assert.equal(calls[2]?.body.policyVersion, 'test-policy');
  assert.equal(calls[2]?.body.profile, 'oms-auto');
  assert.equal(calls[2]?.body.outputCap, 512);
  assert.deepEqual(
    calls.slice(3).map((call) => [call.body.role, call.body.modelKey, call.body.attempt]),
    [
      ['planner', 'sol', 2],
      ['worker', 'mimo-pro', 3],
    ],
  );
  assert.equal(calls[3]?.body.outputCap, 512);
  assert.equal(calls[3]?.body.context.tools, undefined);
  const sentPrior = calls[3]?.body.context.messages[0];
  assert.equal(sentPrior.role, 'assistant');
  assert.equal(sentPrior.usage.input, 2);
  assert.equal(sentPrior.usage.cacheWrite1h, 1);
  assert.equal(sentPrior.usage.exactTokens, undefined);
  assert.equal(sentPrior.usage.exactSpendMicroUsd, undefined);
  assert.equal(sentPrior.managedDispatchOutcome, undefined);
  assert.equal(sentPrior.managedDispatchRole, undefined);
  assert.equal(sentPrior.observedUsage, undefined);
  assert.equal(
    (prior.usage as typeof prior.usage & { exactTokens?: number }).exactTokens,
    4,
    'wire cleaning never mutates local accounting',
  );
  assert.equal(calls[4]?.body.context.tools.length, 1);
  const workerMessages = calls[4]?.body.context.messages;
  assert.equal(workerMessages.at(-1).role, 'system');
  assert.match(workerMessages.at(-1).content, /small migration plan/);
});

test('managed zero-use rejection carries control-plane usage into local budget accounting', async () => {
  const meteredModel = {
    ...model,
    name: 'GPT-6.1 Sol',
    baseUrl: 'https://api.openai.com/v1',
    input: ['text'],
    reasoning: false,
    contextWindow: 272_000,
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  } as Model<Api>;
  const calls: Array<{ url: string; body: any }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url, body });
    if (url.endsWith('/api/models')) {
      return Response.json({ policyVersion: 'test-policy', profiles: ['oms-auto'] });
    }
    if (url.endsWith('/api/managed/sessions')) {
      return Response.json({
        sessionId: 'managed-session',
        expiresAt: Date.now() + 60_000,
        sessionCaps: body.sessionCaps,
        policyVersion: body.policyVersion,
      });
    }
    if (url.endsWith('/api/managed/routes')) {
      return Response.json({
        routeId: 'route-1',
        decision: {
          pool: 'flash',
          taskKind: 'execution',
          workerKey: 'deepseek-flash',
          plannerKey: 'none',
          confidence: 1,
          provisional: false,
        },
        routerReceipt: { role: 'router', tokens: 0, spendMicroUsd: 30, inputTokens: 3, outputTokens: 0 },
      });
    }
    if (url.endsWith('/api/managed/dispatches')) {
      const providerError = fauxAssistantMessage('');
      return sse([
        { version: 1, type: 'receipt', receipt: { outcome: 'known', tokens: 0, spendMicroUsd: 0 } },
        {
          version: 1,
          type: 'event',
          event: {
            type: 'error',
            reason: 'error',
            error: {
              ...providerError,
              content: [],
              stopReason: 'error',
              errorMessage: 'Provider reported zero usage for this rejected request.',
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
          },
        },
        { version: 1, type: 'done' },
      ]);
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const ledger = createBudgetLedger({
    caps: { tokens: 100_000, spendMicroUsd: 1_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist() {},
  });
  const stream = createMeteredStream({
    ledger,
    allocate: createDispatchAllocator(),
    maxOutputTokens: 128,
    logicalTurnId: () => 'managed-zero-turn',
    managedReconciliation: true,
    streamFunction: managedProxyStream(
      { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport },
      1234,
    ),
  });
  const source = await stream(
    meteredModel,
    normalizeContext({ messages: [{ role: 'user', content: 'Work', timestamp: 0 }] }),
    { maxTokens: 128 },
  );
  const result = await source.result();

  assert.equal(result.stopReason, 'error');
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 3);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 30);
  const admission = ledger.reservations()[0]!;
  assert.equal(admission.provenance?.reconciliation, 'managed-v1');
  const route = calls.find((call) => call.url.endsWith('/api/managed/routes'))?.body;
  const worker = calls.find((call) => call.url.endsWith('/api/managed/dispatches'))?.body;
  assert.equal(route.logicalTurnId, `${admission.dispatchId}:turn`);
  assert.equal(route.dispatchId, `${admission.dispatchId}:router`);
  assert.equal(worker.logicalTurnId, `${admission.dispatchId}:turn`);
  assert.equal(worker.dispatchId, `${admission.dispatchId}:worker`);
});

test('planner rejection preserves prior router and planner usage for local accounting', async () => {
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith('/api/models')) {
      return Response.json({ policyVersion: 'test-policy', profiles: ['oms-auto'] });
    }
    if (url.endsWith('/api/managed/sessions')) {
      return Response.json({
        sessionId: 'managed-session',
        expiresAt: Date.now() + 60_000,
        sessionCaps: body.sessionCaps,
        policyVersion: body.policyVersion,
      });
    }
    if (url.endsWith('/api/managed/routes')) {
      return Response.json({
        routeId: 'route-1',
        decision: {
          pool: 'flash',
          taskKind: 'execution',
          workerKey: 'deepseek-flash',
          plannerKey: 'sol',
          confidence: 1,
          provisional: false,
        },
        routerReceipt: { role: 'router', tokens: 0, spendMicroUsd: 30, inputTokens: 3, outputTokens: 0 },
      });
    }
    if (url.endsWith('/api/managed/dispatches')) {
      assert.equal(body.role, 'planner');
      const providerError = fauxAssistantMessage('');
      return sse([
        {
          version: 1,
          type: 'receipt',
          receipt: { outcome: 'known', tokens: 2, spendMicroUsd: 20, inputTokens: 2, outputTokens: 0 },
        },
        {
          version: 1,
          type: 'event',
          event: {
            type: 'error',
            reason: 'error',
            error: {
              ...providerError,
              content: [],
              stopReason: 'error',
              errorMessage: 'Provider reported zero usage for this rejected request.',
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
          },
        },
        { version: 1, type: 'done' },
      ]);
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const streamFunction = managedProxyStream(
    { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport },
    1234,
  );
  const source = await streamFunction(
    model,
    normalizeContext({ messages: [{ role: 'user', content: 'Work', timestamp: 0 }] }),
    {
      maxTokens: 128,
    },
  );
  const events = [];
  for await (const event of source) events.push(event);

  assert.equal(events.length, 1);
  const first = events[0]!;
  assert.equal(first.type, 'error');
  const failureEvent = first as Extract<AssistantMessageEvent, { type: 'error' }>;
  const observed = (
    failureEvent.error as AssistantMessage & {
      observedUsage?: { input: number; totalTokens: number; exactTokens?: number; exactSpendMicroUsd?: number };
    }
  ).observedUsage;
  assert.equal(observed?.input, 5);
  assert.equal(observed?.totalTokens, 5);
  assert.equal(observed?.exactTokens, 5);
  assert.equal(observed?.exactSpendMicroUsd, 50);
});

async function runManagedWorkerFailure(
  dispatch: (body: any) => Promise<Response> | Response,
  routerReceipt: Record<string, unknown> = {
    role: 'router',
    tokens: 0,
    spendMicroUsd: 30,
    inputTokens: 3,
    outputTokens: 0,
  },
) {
  const meteredModel = {
    ...model,
    name: 'GPT-6.1 Sol',
    baseUrl: 'https://api.openai.com/v1',
    input: ['text'],
    reasoning: false,
    contextWindow: 272_000,
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  } as Model<Api>;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith('/api/models')) return Response.json({ policyVersion: 'test-policy', profiles: ['oms-auto'] });
    if (url.endsWith('/api/managed/sessions')) {
      return Response.json({
        sessionId: 'managed-session',
        expiresAt: Date.now() + 60_000,
        sessionCaps: body.sessionCaps,
        policyVersion: body.policyVersion,
      });
    }
    if (url.endsWith('/api/managed/routes')) {
      return Response.json({
        routeId: 'route-1',
        decision: {
          pool: 'flash',
          taskKind: 'execution',
          workerKey: 'deepseek-flash',
          plannerKey: 'none',
          confidence: 1,
          provisional: false,
        },
        routerReceipt,
      });
    }
    if (url.endsWith('/api/managed/dispatches')) return dispatch(body);
    throw new Error(`unexpected URL ${url}`);
  };
  const ledger = createBudgetLedger({
    caps: { tokens: 100_000, spendMicroUsd: 1_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist() {},
  });
  const stream = createMeteredStream({
    ledger,
    allocate: createDispatchAllocator(),
    maxOutputTokens: 128,
    logicalTurnId: () => 'managed-outcome-turn',
    streamFunction: managedProxyStream(
      { baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport },
      1234,
    ),
  });
  const source = await stream(
    meteredModel,
    normalizeContext({ messages: [{ role: 'user', content: 'Work', timestamp: 0 }] }),
    { maxTokens: 128 },
  );
  return { result: await source.result(), ledger };
}

function managedFailureEvent(message: string): unknown {
  const providerError = fauxAssistantMessage('');
  return {
    version: 1,
    type: 'event',
    event: {
      type: 'error',
      reason: 'error',
      error: {
        ...providerError,
        content: [],
        stopReason: 'error',
        errorMessage: message,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    },
  };
}

test('managed measured receipt settles exactly when the stream ends before its terminal event', async () => {
  const { result, ledger } = await runManagedWorkerFailure(() =>
    sse([
      {
        version: 1,
        type: 'receipt',
        receipt: { outcome: 'known', tokens: 7, spendMicroUsd: 70, inputTokens: 4, outputTokens: 3 },
      },
    ]),
  );

  assert.equal(
    result.errorMessage,
    'Managed worker dispatch outcome: known. Managed inference ended without a terminal event',
  );
  assert.equal((result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome, 'known');
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 10);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 100);
});

test('managed zero-token exact spend is not dropped on a pre-dispatch rejection', async () => {
  const gatewayError = 'Managed request stopped before provider dispatch. No tool completion is authorized.';
  const { result, ledger } = await runManagedWorkerFailure(
    () =>
      sse([
        { version: 1, type: 'receipt', receipt: { outcome: 'not_dispatched', tokens: 0, spendMicroUsd: 0 } },
        managedFailureEvent(gatewayError),
        { version: 1, type: 'done' },
      ]),
    { role: 'router', tokens: 0, spendMicroUsd: 30, inputTokens: 0, outputTokens: 0 },
  );

  assert.equal(result.errorMessage, `Managed worker dispatch outcome: not_dispatched. ${gatewayError}`);
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 0);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 30);
});

test('managed unknown worker outcome is recorded, preserved and retained as unknown usage', async () => {
  const gatewayError =
    'Managed usage is unknown; reconcile this dispatch before continuing. No tool completion is authorized.';
  const { result, ledger } = await runManagedWorkerFailure(() =>
    sse([
      { version: 1, type: 'receipt', receipt: { outcome: 'unknown', tokens: null, spendMicroUsd: null } },
      managedFailureEvent(gatewayError),
      { version: 1, type: 'done' },
    ]),
  );

  assert.equal(result.stopReason, 'error');
  assert.equal(result.errorMessage, `Managed worker dispatch outcome: unknown. ${gatewayError}`);
  assert.equal((result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome, 'unknown');
  assert.equal((result as AssistantMessage & { managedDispatchRole?: string }).managedDispatchRole, 'worker');
  assert.equal(ledger.snapshot().accounting, 'unknown');
});

test('managed not-dispatched worker outcome is recorded without dropping control-plane usage', async () => {
  const gatewayError = 'Managed request stopped before provider dispatch. No tool completion is authorized.';
  const { result, ledger } = await runManagedWorkerFailure(() =>
    sse([
      { version: 1, type: 'receipt', receipt: { outcome: 'not_dispatched', tokens: 0, spendMicroUsd: 0 } },
      managedFailureEvent(gatewayError),
      { version: 1, type: 'done' },
    ]),
  );

  assert.equal(result.errorMessage, `Managed worker dispatch outcome: not_dispatched. ${gatewayError}`);
  assert.equal(
    (result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome,
    'not_dispatched',
  );
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 3);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 30);
});

test('managed pre-reservation worker rejection is recorded without dropping control-plane usage', async () => {
  const gatewayError = 'Model credentials, pricing or output settings are unavailable. No provider request was sent.';
  const { result, ledger } = await runManagedWorkerFailure(() =>
    Response.json(
      { error: { code: 'MODEL_UNAVAILABLE', message: gatewayError, providerBody: 'raw-provider-body' } },
      { status: 503 },
    ),
  );

  assert.equal(
    result.errorMessage,
    `Managed worker dispatch outcome: no_reservation. Managed inference failed: ${gatewayError}`,
  );
  assert.equal(
    (result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome,
    'no_reservation',
  );
  assert.equal(ledger.snapshot().accounting, 'known');
  assert.equal(ledger.snapshot().used.tokens, 3);
  assert.equal(ledger.snapshot().used.spendMicroUsd, 30);
});

test('managed non-gateway edge failure stays unknown rather than claiming no reservation', async () => {
  const { result, ledger } = await runManagedWorkerFailure(
    () => new Response('<html>bad gateway</html>', { status: 502 }),
  );

  assert.equal(result.errorMessage, 'Managed worker dispatch outcome: unknown. Managed inference failed: HTTP 502');
  assert.equal((result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome, 'unknown');
  assert.equal(ledger.snapshot().accounting, 'unknown');
});

test('managed transport failure stays unknown rather than claiming no reservation', async () => {
  const { result, ledger } = await runManagedWorkerFailure(() => {
    throw new TypeError('fetch failed');
  });

  assert.equal(result.errorMessage, 'Managed worker dispatch outcome: unknown. fetch failed');
  assert.equal((result as AssistantMessage & { managedDispatchOutcome?: string }).managedDispatchOutcome, 'unknown');
  assert.equal(ledger.snapshot().accounting, 'unknown');
});
