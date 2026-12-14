// Latency and hop-count bench for the search worker: the real createApp, ContextDevGate and dohResolve over
// the test helpers' fakes, all in-process. Not a *.test.ts, so `npm test` skips it.
// Run from deploy/search-worker: node test/bench.ts [--quick] [--json out.json]
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createApp } from '../src/app.ts';
import { dohResolve } from '../src/fetch-guard.ts';
import { fakeGateway, SCRAPE, SEARCH, scrapeBody, searchBody, searchResult, setup, TOKEN } from './helpers.ts';

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const jsonAt = args.indexOf('--json');
const jsonFile = jsonAt >= 0 ? args[jsonAt + 1] : undefined;
if (jsonAt >= 0 && !jsonFile) throw new Error('--json needs a file path');
const N = quick ? 20 : 300;
const WARM = quick ? 3 : 20;

const counts = { doh: 0, doCalls: 0, kvPut: 0, bookkeeping: 0, waitUntil: 0 };

// The app's only global fetch is dohResolve's: answer DoH locally and refuse anything else, so nothing leaves the machine.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.origin !== 'https://cloudflare-dns.com') throw new Error(`bench refused a network call to ${url.origin}`);
  counts.doh++;
  const type = url.searchParams.get('type');
  return Response.json({ Answer: type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
}) as typeof fetch;

const RESULTS = Array.from({ length: 20 }, (_, i) => searchResult(`https://example.com/doc-${i}`, `Doc ${i}`, 'high'));
const PAGE_MARKDOWN = `# Page\n\n${'Lorem ipsum dolor sit amet, consectetur adipiscing. '.repeat(400)}`; // ~20 KB

// One session per iteration: the signed-in route allows 30 calls per user per minute (USER_RATE_PER_MIN).
const sessions = Array.from({ length: WARM + N }, (_, i) => `oms_session_token_${String(i).padStart(24, '0')}`);
const gateway = fakeGateway(Object.fromEntries(sessions.map((session, i) => [session, `user-${i}`])));
const { env, kv, upstream, billing } = setup(
  { [SEARCH]: () => searchBody(RESULTS), [SCRAPE]: () => scrapeBody(PAGE_MARKDOWN) },
  { RATE_PER_MIN: String(1e9), GATEWAY: gateway.gateway as unknown as Fetcher },
);

// Bookkeeping fakes start one event-loop turn later, like a real hop. Instant fakes finish within the microtasks before
// the response resolves even when nothing awaits them, so work moved to waitUntil would still read as awaited and be timed.
const hop = () => new Promise<void>((resolve) => setImmediate(resolve));

// Count gate DO calls; release and pause are bookkeeping, counted when they complete.
const namespace = env.GATE;
env.GATE = {
  idFromName: (name: string) => namespace.idFromName(name),
  get: (id: DurableObjectId) => {
    const stub = namespace.get(id);
    return {
      fetch: async (input: string, init?: RequestInit) => {
        counts.doCalls++;
        const bookkeeping = /^\/(release|pause)$/.test(new URL(input).pathname);
        if (bookkeeping) await hop();
        const response = await stub.fetch(input, init);
        if (bookkeeping) counts.bookkeeping++;
        return response;
      },
    };
  },
} as unknown as DurableObjectNamespace;

const put = kv.put.bind(kv);
kv.put = async (...rest: Parameters<typeof put>) => {
  await hop();
  await put(...rest);
  counts.kvPut++;
  counts.bookkeeping++;
};

// worker.ts's deps, with the helpers' fake upstream in place of the network.
const handle = createApp({ fetch: upstream.fn, resolve: dohResolve, now: Date.now });
const pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    counts.waitUntil++;
    pending.push(promise);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const snap = () => ({
  kvGet: kv.gets,
  kvPut: counts.kvPut,
  doCalls: counts.doCalls,
  upstream: upstream.calls.length,
  doh: counts.doh,
  apiMe: gateway.calls.length,
  billingRpc: billing.calls.length,
  waitUntil: counts.waitUntil,
  bookkeeping: counts.bookkeeping,
});
type Snap = ReturnType<typeof snap>;

interface Row {
  case: string;
  n: number;
  p50: number;
  p95: number;
  mean: number;
  extra: Record<string, number>;
}
const rows: Row[] = [];

/** Times `request(i)` through handle() for WARM + N iterations; `cached` asserts the answer's cache flag. */
async function bench(name: string, request: (i: number) => Request, cached?: boolean) {
  const times: number[] = [];
  const totals: Record<string, number> = {};
  const add = (key: string, value: number) => (totals[key] = (totals[key] ?? 0) + value);
  for (let i = 0; i < WARM + N; i++) {
    const req = request(i);
    const before = snap();
    const started = performance.now();
    const response = await handle(req, env, ctx);
    const text = await response.text();
    const ms = performance.now() - started;
    const answered = snap();
    await Promise.all(pending.splice(0));
    await hop(); // also lets un-registered (void) bookkeeping land in this iteration, not the next one's clock
    const after = snap();
    if (response.status !== 200 || (cached !== undefined && JSON.parse(text).cached !== cached))
      throw new Error(`${name} #${i}: unexpected ${response.status} ${text.slice(0, 200)}`);
    if (i < WARM) continue;
    times.push(ms);
    for (const key of Object.keys(after) as (keyof Snap)[])
      if (key !== 'bookkeeping') add(key, after[key] - before[key]);
    // Bookkeeping finished before the response resolved was awaited by it; the rest ran later under waitUntil.
    add('bkAwaited', answered.bookkeeping - before.bookkeeping);
    add('bkDeferred', after.bookkeeping - answered.bookkeeping);
    add('respBytes', Buffer.byteLength(text));
  }
  const sorted = times.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil((p * sorted.length) / 100) - 1]!;
  rows.push({
    case: name,
    n: N,
    p50: rank(50),
    p95: rank(95),
    mean: times.reduce((sum, t) => sum + t, 0) / N,
    extra: Object.fromEntries(Object.entries(totals).map(([key, total]) => [key, Math.round((total / N) * 100) / 100])),
  });
}

const post = (path: string, body: unknown, authorization = `Bearer ${TOKEN}`) =>
  new Request(`https://barestate.xyz${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const searchCall = (i: number) => post('/oms-search-api/search', { query: `bench query ${i}` });
const fetchCall = (i: number) => post('/oms-search-api/fetch', { url: `https://docs.example.com/page-${i}` });
const signedCall = (i: number) =>
  post('/oms/search/v1/search', { query: `signed query ${i}` }, `Bearer ${sessions[i]}`);

await bench('health', () => new Request('https://barestate.xyz/oms-search-api/health'));
await bench('search_miss', searchCall, false);
await bench('search_hit', searchCall, true);
await bench('fetch_miss', fetchCall, false);
await bench('fetch_hit', fetchCall, true);
await bench('signed_search_miss', signedCall, false);
await bench('signed_search_hit', signedCall, true);

const table = [
  ['case', 'n', 'p50 ms', 'p95 ms', 'mean ms', 'extra (per request, zeros omitted)'],
  ...rows.map((row) => [
    row.case,
    String(row.n),
    row.p50.toFixed(3),
    row.p95.toFixed(3),
    row.mean.toFixed(3),
    Object.entries(row.extra)
      .filter(([, value]) => value)
      .map(([key, value]) => `${key}=${value}`)
      .join(' '),
  ]),
];
const widths = table[0]!.map((_, col) => Math.max(...table.map((line) => line[col]!.length)));
for (const line of table) console.log(line.map((cell, col) => cell.padEnd(widths[col]!)).join('  '));
console.log(
  '\nkvGet/kvPut: KV ops; doCalls: gate DO RPCs; upstream: context.dev calls; doh: DoH HTTP lookups; apiMe: gateway' +
    ' session checks; billingRpc: charge/refund RPCs.\nbkAwaited/bkDeferred: gate release/pause + KV puts finished' +
    ' before / after the response resolved. Fakes are instant except one event-loop turn per bookkeeping op, so time' +
    ' is local CPU; production pays a network hop per count.',
);
if (jsonFile) writeFileSync(jsonFile, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
