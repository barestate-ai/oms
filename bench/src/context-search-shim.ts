/** Local oms-search-compatible shim for benchmark cells, backed by the benchmark Context.dev key. */
import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? 8790);
const token = process.env.OMS_SEARCH_TOKEN;
const contextKey = process.env.CONTEXT_DEV_BENCH_API_KEY;
if (!token || token.length < 16) throw new Error('OMS_SEARCH_TOKEN must be a random token of at least 16 characters');
if (!contextKey) throw new Error('CONTEXT_DEV_BENCH_API_KEY is required');

const readJson = async (request: import('node:http').IncomingMessage) => {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 16_384) throw new Error('request too large');
  }
  return JSON.parse(text || '{}') as Record<string, unknown>;
};

const post = async (path: string, body: unknown) => {
  const response = await fetch(`https://api.context.dev/v1/web${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${contextKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json } as const;
};

const send = (response: import('node:http').ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

createServer(async (request, response) => {
  try {
    if (request.headers.authorization !== `Bearer ${token}`) return send(response, 401, { error: 'unauthorized' });
    const body = await readJson(request);
    if (request.method === 'POST' && request.url === '/search') {
      const query = typeof body.query === 'string' ? body.query : '';
      const count = typeof body.count === 'number' ? Math.max(1, Math.min(10, Math.floor(body.count))) : 5;
      if (!query) return send(response, 400, { error: 'query required' });
      const upstream = await post('/search', { query, numResults: count });
      const results = Array.isArray((upstream.json as any).results) ? (upstream.json as any).results : [];
      return send(response, upstream.status, {
        results: results.slice(0, count).map((result: any) => ({
          title: result.title ?? '',
          url: result.url ?? '',
          snippet:
            (Array.isArray(result.highlights?.highlights) ? result.highlights.highlights.join(' … ') : '') ||
            result.description ||
            '',
        })),
        answered: ['contextdev'],
      });
    }
    if (request.method === 'POST' && request.url === '/fetch') {
      const url = typeof body.url === 'string' ? body.url : '';
      if (!/^https:\/\//.test(url)) return send(response, 400, { error: 'https url required' });
      const upstream = await post('/scrape', { url, formats: { markdown: true } });
      const markdown = (upstream.json as any).markdown;
      if (typeof markdown?.data !== 'string') return send(response, upstream.status, { error: 'fetch failed' });
      return send(response, upstream.status, {
        title: (upstream.json as any).metadata?.title ?? '',
        text: markdown.data,
        answered: ['contextdev'],
      });
    }
    send(response, 404, { error: 'not found' });
  } catch {
    if (!response.headersSent) send(response, 500, { error: 'shim error' });
    else response.end();
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`context search shim listening on http://127.0.0.1:${port}`);
});
