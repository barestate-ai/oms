import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).releaseVersion;
const names = [
  'account_status',
  'api_lookup',
  'decode_error',
  'diagnose',
  'get_topic',
  'idl_lookup',
  'program_reference',
  'search_docs',
  'sign_in',
  'toolchain_check',
  'verify',
];
const program = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'oms-mcp-'));
  const calls: Array<{ path?: string; client?: string; authorization?: string; body: any }> = [];
  let origin: string;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    calls.push({
      path: request.url,
      client: request.headers['x-oms-client'] as string,
      authorization: request.headers.authorization,
      body: raw ? JSON.parse(raw) : undefined,
    });
    const reply = (value: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    switch (request.url) {
      case '/api/knowledge/mcp':
        return reply({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Synthetic docs' }] } });
      case '/api/auth/device/code':
        return reply({
          device_code: 'test-device',
          user_code: 'ABCD-EFGH',
          verification_uri: origin + '/device',
          expires_in: 60,
          interval: 1,
        });
      case '/api/auth/device/token':
        return reply({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 60 });
      case '/api/me':
        return reply({ user: { id: 'synthetic-user', email: 'synthetic@example.test' } });
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  const agent = join(home, '.oms', 'agent');
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(agent, 'inference.json'),
    JSON.stringify({ version: 1, gatewayOrigin: origin, mimoProvider: null }),
    { mode: 0o600 },
  );
  mkdirSync(join(home, 'target', 'idl'), { recursive: true });
  writeFileSync(
    join(home, 'target', 'idl', 'test.json'),
    JSON.stringify({
      address: program,
      name: 'local_test',
      errors: [{ code: 6789, name: 'LocalCounterMismatch', msg: 'The local counter did not match' }],
    }),
  );
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  return {
    calls,
    origin,
    async connect(env: Record<string, string> = {}) {
      const client = new Client({ name: 'test', version: '1.0.0' });
      clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [bin, 'mcp'],
          cwd: home,
          env: { HOME: home, OMS_CLIENT: '', OMS_KNOWLEDGE_URL: '', OMS_KNOWLEDGE_TOKEN: '', ...env },
        }),
      );
      return client;
    },
  };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert(Array.isArray(result.content));
  const part = result.content[0];
  assert(part?.type === 'text');
  return { text: part.text as string, isError: result.isError };
}

test('a real stdio spawn lists exactly the v1 tools and uses local IDLs without network', async (t) => {
  const fixture = await setup(t);
  const client = await fixture.connect();
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(({ name }) => name).sort(), names);
  assert.equal(tools.find(({ name }) => name === 'verify')?.annotations?.readOnlyHint, false);
  assert.match((await call(client, 'decode_error', { code: '6789', program })).text, /LocalCounterMismatch/);
  assert.match(
    (await call(client, 'diagnose', { output: `Program ${program} failed: custom program error: 0x1a85` })).text,
    /LocalCounterMismatch/,
  );
  assert.equal((await call(client, 'decode_error', { code: 'invalid' })).isError, true);
  assert.equal((await call(client, 'diagnose', { output: 'Nothing to report' })).text, '');
  assert.equal((await call(client, 'search_docs', { query: 'anchor' })).isError, true);
  assert.deepEqual(fixture.calls, []);
});

test('hosted calls send only allowlisted labels, otherwise the release version', async (t) => {
  const fixture = await setup(t);
  const configs = [
    ['claude-plugin', 'claude-plugin'],
    ['codex-plugin', 'codex-plugin'],
    ['unknown', `oms/${version}`],
  ];
  for (const [clientLabel, expected] of configs) {
    const client = await fixture.connect({
      OMS_CLIENT: clientLabel!,
      OMS_KNOWLEDGE_URL: fixture.origin + '/api/knowledge/mcp',
      OMS_KNOWLEDGE_TOKEN: 'synthetic-env-token',
    });
    assert.match((await call(client, 'search_docs', { query: 'anchor' })).text, /Synthetic docs/);
    assert.equal(fixture.calls.at(-1)?.client, expected);
    assert.equal(fixture.calls.at(-1)?.authorization, 'Bearer synthetic-env-token');
    await client.close();
  }
});

test('sign_in returns the device grant before polling finishes, then hosted calls use the account session', async (t) => {
  const fixture = await setup(t);
  const client = await fixture.connect();
  assert.deepEqual(JSON.parse((await call(client, 'account_status')).text), { state: 'signed-out' });
  const grant = JSON.parse((await call(client, 'sign_in')).text);
  assert.equal(grant.verificationUri, fixture.origin + '/device');
  assert.equal(grant.userCode, 'ABCD-EFGH');
  assert.deepEqual(
    fixture.calls.map(({ path }) => path),
    ['/api/auth/device/code'],
  );
  assert.deepEqual(JSON.parse((await call(client, 'account_status')).text), { state: 'sign-in-pending' });
  let account;
  for (let i = 0; i < 40; i++) {
    await setTimeout(50);
    account = JSON.parse((await call(client, 'account_status')).text);
    if (account.state !== 'sign-in-pending') break;
  }
  assert.deepEqual(account, { state: 'signed-in', email: 'synthetic@example.test' });
  assert.deepEqual(
    fixture.calls.filter(({ path }) => path?.includes('/device/')).map(({ body, client }) => [body.client_id, client]),
    [
      ['oms-mcp', `oms/${version}`],
      ['oms-mcp', `oms/${version}`],
    ],
  );
  assert.match((await call(client, 'api_lookup', { name: 'Instruction' })).text, /Synthetic docs/);
  assert.equal(fixture.calls.at(-1)?.authorization, 'Bearer synthetic-token');
});
