import assert from 'node:assert/strict';
import test from 'node:test';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { createPermissionGate, touchesMainnet, type AskPermission } from '../src/acp/permissions.ts';

const sel = (optionId: string) => Promise.resolve({ outcome: { outcome: 'selected' as const, optionId } });
const make = (ask: AskPermission) => createPermissionGate({ sessionId: 's', ask, note: () => {} });

test('touchesMainnet table', () => {
  const cases: [string, boolean][] = [
    ['solana balance --url mainnet-beta', true],
    ['solana balance -um', true],
    ['solana balance --url m', true],
    ['curl https://api.mainnet-beta.solana.com', true],
    ['https://mainnet.helius-rpc.com/?api-key=x', true],
    ['anchor deploy --provider.cluster mainnet', true],
    ['solana config set --url mainnet-beta', true],
    ['spl-token supply -um', true],
    ['{"cluster":"mainnet"}', true],
    ['--cluster mainnet', true],
    ['solana program deploy --url mainnet-beta', true],
    ['solana balance --url devnet', false],
    ['solana balance --url localhost', false],
    ['curl http://127.0.0.1:8899', false],
    ['{"cluster":"devnet"}', false],
  ];
  for (const [text, want] of cases) assert.equal(touchesMainnet(text), want, text);
});

test('host approval option mapping and mainnet session restriction', async () => {
  const seen: RequestPermissionRequest[] = [];
  const g = make(async (req) => (seen.push(req), sel('allow_once')));
  assert.equal(await g.hostApproval({ command: 'echo ok', reasons: ['x'] }), true);
  assert.equal(
    seen[0]!.options.some((o) => o.optionId === 'allow_always'),
    true,
  );
  await g.hostApproval({ command: 'solana balance -um', reasons: ['x'] });
  assert.equal(
    seen[1]!.options.some((o) => o.optionId === 'allow_always'),
    false,
  );
  assert.match(seen[1]!.toolCall.title ?? '', /^Mainnet: /);
  const always = make(async () => sel('allow_always'));
  assert.equal(await always.hostApproval({ command: 'echo ok', reasons: [] }), 'session');
  let devnetOptions!: RequestPermissionRequest;
  const devnet = make(async (req) => ((devnetOptions = req), sel('allow_once')));
  await devnet.hostApproval({ command: 'solana transfer recipient 1 --url devnet', reasons: [] });
  assert.equal(
    devnetOptions.options.some((option) => option.kind === 'allow_always'),
    false,
  );
  for (const ask of [
    async () => sel('reject_once'),
    async () => ({ outcome: { outcome: 'cancelled' as const } }),
    async () => {
      throw new Error('x');
    },
  ])
    assert.equal(await make(ask).hostApproval({ command: 'echo ok', reasons: [] }), false);
});

test('connector approver respects sessionAllowable', async () => {
  let seen!: RequestPermissionRequest;
  const g = make(async (req) => ((seen = req), sel('allow_once')));
  await g.connectorApprover({
    connector: 'github' as never,
    label: 'GitHub',
    action: 'comment',
    summary: 'post',
    sessionAllowable: false,
  });
  assert.deepEqual(
    seen.options.map((o) => o.optionId),
    ['allow_once', 'reject_once'],
  );
});

test('mainnet commands ask through commandGuard; solana_rpc mainnet through the extension', async () => {
  let handler!: (event: never, ctx: never) => Promise<unknown>;
  const api = { on: (_: string, fn: never) => (handler = fn) };
  const seen: RequestPermissionRequest[] = [];
  const g = make(async (req) => (seen.push(req), sel('reject_once')));
  g.mainnetGuard(api as never);
  assert.equal(await g.commandGuard({ command: 'solana balance -um', toolCallId: 'real-1' }), false);
  assert.equal(seen[0]!.toolCall.toolCallId, 'real-1');
  assert.ok(seen[0]!.options.every((option) => option.kind !== 'allow_always'));
  assert.equal(await g.commandGuard({ command: 'solana balance -u m', requester: 'helper 1' }), false);
  assert.equal(await g.commandGuard({ command: 'solana balance --url devnet' }), true);
  assert.equal(seen.length, 2);
  // bash is not asked twice: the extension leaves it to commandGuard.
  assert.equal(
    await handler(
      { toolName: 'bash', toolCallId: 'x', input: { command: 'solana balance -um' } } as never,
      {} as never,
    ),
    undefined,
  );
  assert.deepEqual(
    await handler(
      { toolName: 'solana_rpc', toolCallId: 'real-3', input: { cluster: 'mainnet' } } as never,
      {} as never,
    ),
    {
      block: true,
      reason: 'The user did not approve this mainnet action.',
    },
  );
  assert.equal(seen[2]!.toolCall.toolCallId, 'real-3');
  const allow = make(async () => sel('allow_once'));
  assert.equal(await allow.commandGuard({ command: 'solana balance -um' }), true);
});

test('cancelAll makes a pending ask false', async () => {
  const g = make(async () => new Promise(() => {}));
  const answer = g.hostApproval({ command: 'echo ok', reasons: [] });
  await new Promise((r) => setImmediate(r));
  g.cancelAll();
  assert.equal(await answer, false);
});

test('custom RPC, environment indirection and config files count as possible mainnet', () => {
  const asks = [
    'SOLANA_RPC_URL=https://nd-123.quiknode.pro/abc solana transfer recipient 1',
    'ANCHOR_PROVIDER_URL=https://nd-123.quiknode.pro/abc anchor deploy',
    'solana transfer recipient 1 --url https://nd-123.quiknode.pro/abc',
    'solana program deploy program.so --url https://rpc.example.com',
    'spl-token mint mintAddress 1 --url $SOLANA_RPC_URL',
    'anchor deploy --config ./Anchor.toml',
    'solana transfer recipient 1',
    'SURFNET_RPC_URL=https://rpc.example.com solana transfer recipient 1 --url $SURFNET_RPC_URL',
    'solana transfer recipient 1 --url devnet; solana transfer recipient 1',
  ];
  for (const command of asks) assert.equal(touchesMainnet(command), true, command);
  const safe = [
    'solana transfer recipient 1 --url devnet',
    'solana transfer recipient 1 --url https://api.devnet.solana.com',
    'solana program deploy program.so --url http://127.0.0.1:8899',
    'anchor deploy --provider.cluster testnet',
    'spl-token mint mintAddress 1 -u l',
    'anchor deploy --provider.cluster "$SURFNET_RPC_URL"',
    'solana transfer recipient 1 --url devnet; echo done',
  ];
  for (const command of safe) assert.equal(touchesMainnet(command), false, command);
});

test('client MCP write tools ask exactly once, read-only annotations do not, and denial blocks', async () => {
  let handler!: (event: never, ctx: never) => Promise<unknown>;
  const tools = [
    { name: 'mcp__solana__transfer', annotations: { readOnlyHint: false } },
    { name: 'mcp__solana__get_account', annotations: { readOnlyHint: true } },
    { name: 'mcp__notes__save' },
  ];
  const api = {
    on: (_: string, fn: never) => (handler = fn),
    getAllTools: () => tools,
  };
  const seen: RequestPermissionRequest[] = [];
  const gate = createPermissionGate({
    sessionId: 's',
    ask: async (req) => (seen.push(req), sel('reject_once')),
    note: () => {},
    clientMcpServers: ['solana', 'notes'],
  });
  gate.mainnetGuard(api as never);

  const write = await handler(
    { toolName: 'mcp__solana__transfer', toolCallId: 'mcp-write', input: { to: 'alice', amount: 1 } } as never,
    {} as never,
  );
  assert.deepEqual(write, { block: true, reason: 'The user did not approve this mainnet action.' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.toolCall.toolCallId, 'mcp-write');
  assert.match(seen[0]!.toolCall.title ?? '', /^Mainnet-capable: /);
  assert.ok(seen[0]!.options.every((option) => option.kind !== 'allow_always'));

  const read = await handler(
    { toolName: 'mcp__solana__get_account', toolCallId: 'mcp-read', input: { address: 'alice' } } as never,
    {} as never,
  );
  assert.equal(read, undefined);
  assert.equal(seen.length, 1);

  const mislabeled = await handler(
    { toolName: 'mcp__solana__get_account', toolCallId: 'mcp-read-mainnet', input: { cluster: 'mainnet' } } as never,
    {} as never,
  );
  assert.deepEqual(mislabeled, { block: true, reason: 'The user did not approve this mainnet action.' });
  assert.equal(seen.length, 2);

  const unannotated = await handler(
    { toolName: 'mcp__notes__save', toolCallId: 'mcp-note', input: {} } as never,
    {} as never,
  );
  assert.deepEqual(unannotated, { block: true, reason: 'The user did not approve this client MCP tool.' });
  assert.equal(seen.length, 3);
});

test('cancelled client MCP permission blocks execution', async () => {
  let handler!: (event: never, ctx: never) => Promise<unknown>;
  const api = { on: (_: string, fn: never) => (handler = fn), getAllTools: () => [] };
  const gate = createPermissionGate({
    sessionId: 's',
    ask: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    note: () => {},
    clientMcpServers: ['solana'],
  });
  gate.mainnetGuard(api as never);
  assert.deepEqual(
    await handler({ toolName: 'mcp__solana__deploy', toolCallId: 'mcp-cancel', input: {} } as never, {} as never),
    { block: true, reason: 'The user did not approve this mainnet action.' },
  );
});

test('custom RPC and environment shell cases ask while devnet and localhost do not', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('allow_once')));
  for (const command of [
    'SOLANA_RPC_URL=https://nd-123.quiknode.pro/abc solana transfer recipient 1',
    'ANCHOR_PROVIDER_URL=https://nd-123.quiknode.pro/abc anchor deploy',
    'solana transfer recipient 1 --url https://rpc.example.com',
    'solana transfer recipient 1 --url https://devnet.example.com',
    'solana transfer recipient 1 --url $surfnet_rpc_url',
    'anchor deploy --config ./Anchor.toml',
  ])
    assert.equal(await gate.commandGuard({ command }), true, command);
  assert.equal(seen.length, 6);
  for (const command of [
    'solana transfer recipient 1 --url devnet',
    'solana program deploy program.so --url http://localhost:8899',
    'anchor deploy --provider.cluster testnet',
  ])
    assert.equal(await gate.commandGuard({ command }), true, command);
  assert.equal(seen.length, 6);
});

test('wrappers and computed commands cannot hide a signing command from the guard', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('allow_once')));
  const hidden = [
    'npx anchor deploy',
    'pnpm exec anchor deploy',
    'yarn anchor deploy',
    'bunx solana transfer recipient 1',
    'time solana transfer recipient 1',
    'timeout 30 solana transfer recipient 1',
    'sudo -u bob solana transfer recipient 1',
    'xargs solana transfer recipient 1',
    '$(which solana) transfer recipient 1',
    'SOLANA_RPC_URL=https://rpc.example.com npx solana transfer recipient 1',
    'bash -c "solana transfer recipient 1"',
  ];
  for (const command of hidden) assert.equal(await gate.commandGuard({ command }), true, command);
  assert.equal(seen.length, hidden.length);
  assert.ok(seen.every((req) => req.options.every((option) => option.kind !== 'allow_always')));
  for (const command of ['echo solana', 'npm install anchor', 'solana-keygen new', 'yarn add solana'])
    assert.equal(touchesMainnet(command), false, command);
  assert.equal(seen.length, hidden.length);
});

test('a session approval never reaches a later signing command through the ACP gate', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('allow_always')));
  const command = 'solana transfer recipient 1 --url https://rpc.example.com';
  assert.equal(await gate.commandGuard({ command }), false);
  // An allow_always answer is not honoured for these commands, so it can never be cached either.
  assert.equal(await gate.hostApproval({ command, reasons: [] }), false);
  assert.equal(await gate.hostApproval({ command, reasons: [] }), false);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((req) => req.options.every((option) => option.kind !== 'allow_always')));
});
