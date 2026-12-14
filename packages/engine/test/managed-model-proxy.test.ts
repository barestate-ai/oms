import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fauxAssistantMessage, type Api, type Model } from '@earendil-works/pi-ai';
import { managedProxyStream } from '../src/runtime/managed-model-proxy.ts';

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
  const result = await stream(
    model,
    {
      messages: [{ role: 'user', content: 'Migrate the tests.', timestamp: 0 }],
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
  assert.deepEqual(
    calls.slice(3).map((call) => [call.body.role, call.body.modelKey, call.body.attempt]),
    [
      ['planner', 'sol', 2],
      ['worker', 'mimo-pro', 3],
    ],
  );
  assert.equal(calls[3]?.body.outputCap, 512);
  assert.equal(calls[3]?.body.context.tools, undefined);
  assert.equal(calls[4]?.body.context.tools.length, 1);
  const workerMessages = calls[4]?.body.context.messages;
  assert.equal(workerMessages.at(-1).role, 'system');
  assert.match(workerMessages.at(-1).content, /small migration plan/);
});

type Call = { url: string; body: any; signal: AbortSignal | null | undefined };

/** A gateway fake whose worker answers follow `stops`; the planner always plans. */
function gateway(stops: Array<'toolUse' | 'stop' | 'length' | 'conflict'>) {
  const calls: Call[] = [];
  let routes = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url, body, signal: init?.signal });
    if (url.endsWith('/api/models')) return Response.json({ policyVersion: 'test-policy', profiles: ['oms-auto'] });
    if (url.endsWith('/api/managed/sessions')) return Response.json({ sessionId: 'managed-session' });
    if (url.endsWith('/api/managed/routes')) {
      routes += 1;
      return Response.json({
        routeId: `route-${routes}`,
        decision: { workerKey: 'mimo-pro', plannerKey: 'sol' },
        routerReceipt: { tokens: 3, spendMicroUsd: 30 },
      });
    }
    if (body.role === 'planner') {
      const planner = fauxAssistantMessage('Use the small migration plan.');
      planner.usage = { ...planner.usage, input: 10, output: 0, totalTokens: 10 };
      return sse([
        { version: 1, type: 'receipt', receipt: { tokens: 10, spendMicroUsd: 100 } },
        { version: 1, type: 'event', event: { type: 'done', reason: 'stop', message: planner } },
      ]);
    }
    const stop = stops.shift() ?? 'stop';
    if (stop === 'conflict') {
      return Response.json(
        { error: { code: 'PHASE_CONFLICT', message: 'Dispatch is not the next authorized route phase.' } },
        { status: 409 },
      );
    }
    const worker = fauxAssistantMessage('Step done.', { stopReason: stop });
    worker.usage = { ...worker.usage, input: 20, output: 0, totalTokens: 20 };
    return sse([
      { version: 1, type: 'receipt', receipt: { tokens: 20, spendMicroUsd: 200 } },
      { version: 1, type: 'event', event: { type: 'done', reason: stop, message: worker } },
    ]);
  };
  const paths = () => calls.map((call) => new URL(call.url).pathname.replace('/oms/api/', ''));
  return { calls, transport, paths };
}

const task = { role: 'user' as const, content: 'Migrate the tests.', timestamp: 1 };
const toolStep = (id: string) => [
  fauxAssistantMessage({ type: 'toolCall', id, name: 'bash', arguments: {} }, { stopReason: 'toolUse' }),
  { role: 'toolResult' as const, toolCallId: id, toolName: 'bash', content: [], isError: false, timestamp: 2 },
];

test('managed model proxy routes and plans once per user turn and continues the tool loop on that route', async () => {
  const fake = gateway(['toolUse', 'toolUse', 'stop']);
  const stream = managedProxyStream({
    baseUrl: 'https://gateway.test/oms',
    token: 'task-token',
    fetch: fake.transport,
  });
  const results = [];
  for (const messages of [[task], [task, ...toolStep('a')], [task, ...toolStep('a'), ...toolStep('b')]]) {
    results.push(await stream(model, { messages }).result());
  }

  assert.deepEqual(fake.paths(), [
    'models',
    'managed/sessions',
    'managed/routes',
    'managed/dispatches',
    'managed/dispatches',
    'managed/dispatches',
    'managed/dispatches',
  ]);
  const dispatches = fake.calls.filter((call) => call.url.endsWith('/dispatches'));
  assert.deepEqual(
    dispatches.map((call) => [call.body.role, call.body.attempt, call.body.routeId]),
    [
      ['planner', 2, 'route-1'],
      ['worker', 3, 'route-1'],
      ['worker', 4, 'route-1'],
      ['worker', 5, 'route-1'],
    ],
  );
  const turnIds = new Set(fake.calls.slice(2).map((call) => call.body.logicalTurnId));
  assert.equal(turnIds.size, 1);
  // Router (3) and planner (10) usage is charged on the first worker step only.
  assert.deepEqual(
    results.map((result) => [
      result.usage.totalTokens,
      (result.usage as { exactSpendMicroUsd?: number }).exactSpendMicroUsd,
    ]),
    [
      [33, 330],
      [20, 200],
      [20, 200],
    ],
  );
  // Later steps keep the turn's plan.
  for (const call of dispatches.slice(2)) {
    assert.match(call.body.context.messages.at(-1).content, /small migration plan/);
  }
});

test('managed model proxy routes again after an incomplete step, a gateway conflict or a new user message', async () => {
  // A leading 'toolUse' makes the failing step a cached continuation on the first route.
  for (const [stops, next] of [
    [['length'], [task]],
    [['conflict'], [task]],
    [['toolUse', 'length'], [task]],
    [['toolUse', 'conflict'], [task]],
    [['toolUse'], [{ ...task, content: 'Now fix the docs.', timestamp: 3 }]],
  ] as const) {
    const fake = gateway([...stops]);
    const stream = managedProxyStream({
      baseUrl: 'https://gateway.test/oms',
      token: 'task-token',
      fetch: fake.transport,
    });
    for (let call = 0; call < stops.length; call++) await stream(model, { messages: [task] }).result();
    const second = await stream(model, { messages: [...next] }).result();
    assert.equal(second.stopReason, 'stop', String(stops));
    assert.equal(fake.paths().filter((path) => path === 'managed/routes').length, 2, String(stops));
    const routed = fake.calls.filter((call) => call.url.endsWith('/routes'));
    assert.notEqual(routed[0]?.body.logicalTurnId, routed[1]?.body.logicalTurnId);
    const last = fake.calls.at(-1)!;
    assert.deepEqual([last.body.role, last.body.attempt, last.body.routeId], ['worker', 3, 'route-2']);
  }
});

test(
  'managed model proxy fails a stalled gateway JSON call at its timeout instead of hanging',
  { timeout: 10_000 },
  async (t) => {
    const timeouts: number[] = [];
    // shortcut: fire the request timeout on the next timer tick so the test does not wait 30 s.
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      timeouts.push(ms);
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
        1,
      );
      return controller.signal;
    });
    const caller = new AbortController();
    const fake = gateway([]);
    const transport: typeof fetch = (input, init) => {
      if (!String(input).endsWith('/api/managed/routes')) return fake.transport(input, init);
      fake.calls.push({ url: String(input), body: {}, signal: init?.signal });
      return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    };
    const stream = managedProxyStream({ baseUrl: 'https://gateway.test/oms', token: 'task-token', fetch: transport });
    const result = await stream(model, { messages: [task] }, { signal: caller.signal }).result();

    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage ?? '', /timeout/);
    assert.equal(caller.signal.aborted, false);
    assert.deepEqual(timeouts, [30_000, 30_000, 30_000]);
    assert.deepEqual(fake.paths(), ['models', 'managed/sessions', 'managed/routes']);
    assert.ok(fake.calls.every((call) => call.signal && call.signal !== caller.signal));
  },
);
