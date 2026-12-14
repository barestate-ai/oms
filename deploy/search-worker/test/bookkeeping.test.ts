import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Env } from '../src/app.ts';
import type { ContextDevGate } from '../src/gate.ts';
import { SCRAPE, SEARCH, TOKEN, scrapeBody, searchBody, searchResult, setup, sleep } from './helpers.ts';

const PAGE = 'https://docs.example.com';
const routes = {
  [SEARCH]: () => searchBody([searchResult('https://example.com/a', 'A')], 2),
  [SCRAPE]: () => scrapeBody('# Page', `${PAGE}/p`, 'Docs'),
  [PAGE]: () =>
    new Response('<html><head><title>Plain</title></head><body><main><p>plain body</p></main></body></html>', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
};

/** Routes env.GATE through `hook`, which may throw (a failed RPC) or wait (a slow one) before the real gate answers. */
function hookGate(env: Env, gate: ContextDevGate, hook: (path: string) => void | Promise<void>) {
  env.GATE = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (input: string, init?: RequestInit) => {
        await hook(new URL(input).pathname);
        return gate.fetch(new Request(input, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
}

const failOn = (failing: string) => (path: string) => {
  if (path === failing) throw new Error(`gate ${path} failed`);
};

test('a failed gate release does not turn a served answer into a 500 or a refund', async () => {
  const { env, gate, call, userCall, billing, kv } = setup(routes);
  hookGate(env, gate, failOn('/release'));
  assert.equal((await call('/search', { query: 'bench' })).status, 200);
  const page = await call('/fetch', { url: `${PAGE}/p` });
  assert.equal(page.status, 200);
  assert.equal((await page.json<any>()).backend, 'contextdev');
  assert.equal((await userCall('/v1/search', { query: 'signed-in' })).status, 200);
  assert.deepEqual(
    billing.calls.map((c) => c.method),
    ['charge'],
  );
  assert.equal(kv.data.size, 3, 'the answers were cached');
});

test('a failed gate pause still releases the slot and keeps the 503', async () => {
  const { env, gate, call } = setup({
    [SEARCH]: () => new Response('slow down', { status: 429, headers: { 'retry-after': '5' } }),
  });
  hookGate(env, gate, failOn('/pause'));
  const response = await call('/search', { query: 'q' });
  assert.equal(response.status, 503);
  assert.equal(gate.semaphore.inFlight, 0, 'the slot was released');
});

test('an unreachable gate on acquire is the busy refusal: /search 503, /fetch falls back to plain', async () => {
  const { env, gate, call, upstream } = setup(routes);
  hookGate(env, gate, failOn('/acquire'));
  const search = await call('/search', { query: 'q' });
  assert.equal(search.status, 503);
  assert.equal(search.headers.get('retry-after'), '2');
  assert.equal((await search.json<any>()).error, 'every search backend is cooling down');
  const page = await call('/fetch', { url: `${PAGE}/p` });
  assert.equal(page.status, 200);
  const body = await page.json<any>();
  assert.equal(body.backend, 'plain');
  assert.deepEqual(body.attempts, { contextdev: 'cooling down 2 s' });
  assert.ok(!upstream.calls.some((c) => c.url.startsWith('https://api.context.dev/')), 'no lease, no context.dev call');
});

test('an unreachable rate limiter refuses signed-in calls with 503 before any charge', async () => {
  const { env, gate, userCall, billing } = setup(routes);
  hookGate(env, gate, failOn('/limit'));
  const response = await userCall('/v1/search', { query: 'q' });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal((await response.json<any>()).error.code, 'SEARCH_UNAVAILABLE');
  assert.deepEqual(billing.calls, []);
});

test('with a ctx, a miss answers before the gate release and KV put land; both still land under waitUntil', async () => {
  const { env, gate, kv, handle } = setup(routes);
  let open!: () => void;
  const held = new Promise<void>((resolve) => (open = resolve));
  hookGate(env, gate, (path) => (path === '/release' ? held : undefined));
  const put = kv.put.bind(kv);
  kv.put = async (...args: Parameters<typeof put>) => {
    await held;
    return put(...args);
  };
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p) } as unknown as ExecutionContext;
  for (const [path, body] of [
    ['/search', { query: 'q' }],
    ['/fetch', { url: `${PAGE}/p` }],
  ] as const) {
    const request = new Request(`https://barestate.xyz/oms-search-api${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const response = await Promise.race([handle(request, env, ctx), sleep(500).then(() => undefined)]);
    assert.equal(response?.status, 200, `${path} answered while its release and KV put were still pending`);
  }
  assert.equal(kv.data.size, 0);
  assert.equal(gate.semaphore.inFlight, 2);
  open();
  await Promise.all(waited);
  assert.equal(waited.length, 4, 'one release and one KV put per miss');
  assert.equal(kv.data.size, 2);
  assert.equal(gate.semaphore.inFlight, 0, 'both releases reached the gate');
});

test('search and page reads use an hour of edge cacheTtl; the session refusal read keeps the default', async () => {
  const { call, userCall, kv } = setup(routes);
  await call('/search', { query: 'q' });
  await call('/fetch', { url: `${PAGE}/p` });
  assert.equal((await userCall('/v1/search', { query: 'q' }, 'Bearer bogus_token_0123456789abcdef')).status, 401);
  assert.deepEqual(kv.getOptions, [
    { prefix: 'search:v2', options: { type: 'json', cacheTtl: 60 * 60 } },
    { prefix: 'page:v2', options: { type: 'json', cacheTtl: 60 * 60 } },
    { prefix: 'session', options: 'json' },
  ]);
});
