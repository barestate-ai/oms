import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { BENCHMARK_KNOWLEDGE_TOOL_NAMES, type HarnessSession, type HarnessSessionOptions } from '@oms/engine';
import { StartupPreflightError, verifyBenchmarkStartup } from '../src/headless.ts';

function fakeHarness(opts: {
  tools: string[];
  rpcExit?: number;
  rpcOutput?: string;
  knowledge?: { endpoint: string; token: string };
}): HarnessSession {
  return {
    session: {
      getActiveToolNames: () => opts.tools,
    },
    runCommand: async () => ({
      exitCode: opts.rpcExit ?? 0,
      output: opts.rpcOutput ?? '',
      truncated: false,
      signal: null,
    }),
    knowledge: {
      config: () => opts.knowledge,
    },
  } as unknown as HarnessSession;
}

function baseOptions(overrides: Partial<HarnessSessionOptions> = {}): HarnessSessionOptions {
  return {
    cappedWorkRules: 'benchmark',
    failClosedStartup: true,
    environment: {
      backend: 'docker',
      binary: '/bin/surfpool',
      image: 'sha256:test',
      forwarderImage: 'sha256:test',
    },
    web: { enabled: true },
    ...overrides,
  } as unknown as HarnessSessionOptions;
}

const ALL_TOOLS = [
  'read',
  'edit',
  'write',
  'bash',
  'measured_submit_tx',
  'program_reference',
  'read_log',
  'web_search',
  'web_fetch',
  'source_fetch',
  ...BENCHMARK_KNOWLEDGE_TOOL_NAMES,
];

test('verifyBenchmarkStartup fails closed when measured_submit_tx is missing', async () => {
  const harness = fakeHarness({ tools: ALL_TOOLS.filter((t) => t !== 'measured_submit_tx') });
  await assert.rejects(
    () => verifyBenchmarkStartup(harness, baseOptions(), {}),
    (err: unknown) => err instanceof StartupPreflightError && /measured_submit_tx/.test(err.message),
  );
});

test('verifyBenchmarkStartup fails closed when benchmark RPC solbench_status fails', async () => {
  const harness = fakeHarness({ tools: ALL_TOOLS, rpcExit: 1, rpcOutput: 'ECONNREFUSED' });
  await assert.rejects(
    () => verifyBenchmarkStartup(harness, baseOptions(), {}),
    (err: unknown) => err instanceof StartupPreflightError && /solbench_status/.test(err.message),
  );
});

test('verifyBenchmarkStartup fails closed when Docker egress env vars are missing for online benchmark', async () => {
  const harness = fakeHarness({ tools: ALL_TOOLS });
  await assert.rejects(
    () => verifyBenchmarkStartup(harness, baseOptions(), {}),
    (err: unknown) => err instanceof StartupPreflightError && /OMS_BENCH_EGRESS_NETWORK/.test(err.message),
  );
});

test('verifyBenchmarkStartup fails closed when knowledge MCP is missing or unreachable, and passes when all live services respond', async (t) => {
  let knowledgeFail = false;
  let searchFail = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (req.url === '/search') {
        if (searchFail) {
          res.writeHead(503);
          res.end('down');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [{ title: 'ok', url: 'https://solana.com', snippet: 'ok' }] }));
        return;
      }
      if (req.url === '/mcp') {
        if (knowledgeFail) {
          res.writeHead(503);
          res.end('down');
          return;
        }
        const rpc = JSON.parse(body || '{}') as { id?: unknown };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: { content: [{ type: 'text', text: 'Built 2026-12-26\nsolana-docs 1.0' }] },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const env = {
    OMS_BENCH_EGRESS_NETWORK: 'oms-online',
    OMS_BENCH_EGRESS_PROXY: 'http://172.31.0.1:3171',
    OMS_SEARCH_URL: `http://127.0.0.1:${port}`,
    OMS_SEARCH_TOKEN: 'test-search-token',
    OMS_KNOWLEDGE_URL: `http://127.0.0.1:${port}/mcp`,
    OMS_KNOWLEDGE_TOKEN: 'test-knowledge-token',
  };
  const knowledge = { endpoint: env.OMS_KNOWLEDGE_URL, token: env.OMS_KNOWLEDGE_TOKEN };

  // Missing knowledge config fails closed
  await assert.rejects(
    () => verifyBenchmarkStartup(fakeHarness({ tools: ALL_TOOLS }), baseOptions(), env),
    (err: unknown) => err instanceof StartupPreflightError && /knowledge MCP is required/.test(err.message),
  );

  // Unreachable search fails closed
  searchFail = true;
  await assert.rejects(
    () => verifyBenchmarkStartup(fakeHarness({ tools: ALL_TOOLS, knowledge }), baseOptions(), env),
    (err: unknown) => err instanceof StartupPreflightError && /web search backend returned HTTP 503/.test(err.message),
  );
  searchFail = false;

  // Unreachable knowledge MCP fails closed
  knowledgeFail = true;
  await assert.rejects(
    () => verifyBenchmarkStartup(fakeHarness({ tools: ALL_TOOLS, knowledge }), baseOptions(), env),
    (err: unknown) => err instanceof StartupPreflightError && /knowledge MCP/.test(err.message),
  );
  knowledgeFail = false;

  // Full live services pass
  await verifyBenchmarkStartup(fakeHarness({ tools: ALL_TOOLS, knowledge }), baseOptions(), env);
});
