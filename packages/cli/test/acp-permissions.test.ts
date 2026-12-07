import assert from 'node:assert/strict';
import test from 'node:test';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { createPermissionGate, touchesMainnet, type AskPermission } from '../src/acp/permissions.ts';

const sel = (optionId: string) => Promise.resolve({ outcome: { outcome: 'selected' as const, optionId } });
const make = (ask: AskPermission) => createPermissionGate({ sessionId: 's', ask, note: () => {} });

test('touchesMainnet table', () => {
  const cases: [string, boolean][] = [
    ['solana transfer recipient 1 --url mainnet-beta', true],
    ['solana transfer recipient 1 -um', true],
    ['solana transfer recipient 1 --url m', true],
    ['curl https://api.mainnet-beta.solana.com', true],
    ['https://mainnet.helius-rpc.com/?api-key=x', true],
    ['anchor deploy --provider.cluster mainnet', true],
    ['solana config set --url mainnet-beta', true],
    ['spl-token transfer mint 1 recipient -um', true],
    ['{"cluster":"mainnet"}', true],
    ['--cluster mainnet', true],
    ['solana program deploy --url mainnet-beta', true],
    ['solana transfer recipient 1 --url devnet', false],
    ['solana balance --url mainnet-beta', false],
    ['solana balance -um', false],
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
  await g.hostApproval({ command: 'solana transfer recipient 1 -um', reasons: ['x'] });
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
  assert.equal(await g.commandGuard({ command: 'solana transfer recipient 1 -um', toolCallId: 'real-1' }), false);
  assert.equal(seen[0]!.toolCall.toolCallId, 'real-1');
  assert.ok(seen[0]!.options.every((option) => option.kind !== 'allow_always'));
  assert.equal(await g.commandGuard({ command: 'solana transfer recipient 1 -u m', requester: 'helper 1' }), false);
  assert.equal(await g.commandGuard({ command: 'solana transfer recipient 1 --url devnet' }), true);
  assert.equal(seen.length, 2);
  // bash is not asked twice: the extension leaves it to commandGuard.
  assert.equal(
    await handler(
      { toolName: 'bash', toolCallId: 'x', input: { command: 'solana transfer recipient 1 -um' } } as never,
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
  assert.equal(await allow.commandGuard({ command: 'solana transfer recipient 1 -um' }), true);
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

const RPCS = ['https://rpc.example.com', 'https://api.mainnet-beta.solana.com', 'mainnet-beta', 'm'];

test('read-only solana, spl-token and anchor commands never ask, on a custom or mainnet RPC', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('reject_once')));
  const readOnly = (rpc: string) => [
    `solana balance --url ${rpc}`,
    `solana account Addr1 -u ${rpc}`,
    `solana --url ${rpc} config get`,
    `solana cluster-version -u ${rpc}`,
    `solana block 1 -u ${rpc}`,
    `solana slot -u ${rpc}`,
    `solana epoch-info -u ${rpc}`,
    `solana transaction-history Addr1 -u ${rpc}`,
    `solana confirm Sig1 -u ${rpc}`,
    `solana address -u ${rpc}`,
    `solana program show Prog1 -u ${rpc}`,
    `solana program dump Prog1 out.so -u ${rpc}`,
    `spl-token accounts --url ${rpc}`,
    `spl-token balance Mint1 -u ${rpc}`,
    `spl-token supply Mint1 -u ${rpc}`,
    `spl-token display Mint1 -u ${rpc}`,
    `anchor build --provider.cluster ${rpc}`,
    `anchor idl fetch Prog1 --provider.cluster ${rpc}`,
    `anchor keys list`,
  ];
  for (const rpc of RPCS)
    for (const command of readOnly(rpc)) {
      assert.equal(touchesMainnet(command), false, command);
      assert.equal(await gate.commandGuard({ command }), true, command);
    }
  for (const command of [
    'solana balance',
    'solana config get',
    'SOLANA_RPC_URL=https://rpc.example.com solana balance',
    'solana account Addr1 --config ./cli.yml',
    'command -v solana',
    'command -v anchor spl-token',
    'which solana',
    'solana balance $(solana address) -um',
    'solana balance | grep SOL',
    'time solana balance -um',
    'npx solana balance -um',
    'bash -c "solana balance -um"',
    'solana --version',
    'solana balance -um && solana slot -um',
  ])
    assert.equal(await gate.commandGuard({ command }), true, command);
  assert.equal(seen.length, 0);
  // They can be remembered for the session too, since nothing in them signs.
  let offered!: RequestPermissionRequest;
  const remember = make(async (req) => ((offered = req), sel('allow_once')));
  await remember.hostApproval({ command: 'solana balance -um', reasons: ['x'] });
  assert.ok(offered.options.some((option) => option.kind === 'allow_always'));
  assert.doesNotMatch(offered.toolCall.title ?? '', /^Mainnet: /);
});

test('signing commands on the same RPCs ask every time, with the reason', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('allow_always')));
  const signing = (rpc: string) => [
    `solana transfer Recipient1 1 --url ${rpc}`,
    `solana program deploy program.so -u ${rpc}`,
    `solana airdrop 1 -u ${rpc}`,
    `solana config set --url ${rpc}`,
    `spl-token transfer Mint1 1 Recipient1 --url ${rpc}`,
    `spl-token mint Mint1 1 -u ${rpc}`,
    `anchor deploy --provider.cluster ${rpc}`,
    `anchor idl init Prog1 --provider.cluster ${rpc}`,
    `anchor test --provider.cluster ${rpc}`,
    `anchor test --skip-local-validator --provider.cluster ${rpc}`,
    // A read-only command does not excuse a signing one next to it, or inside it.
    `solana balance -u ${rpc}; solana transfer Recipient1 1 -u ${rpc}`,
    `solana balance $(solana transfer Recipient1 1 -u ${rpc}) -u ${rpc}`,
    `bash -c "solana balance -u ${rpc} && solana transfer Recipient1 1 -u ${rpc}"`,
    `echo $(solana transfer Recipient1 1 -u ${rpc})`,
  ];
  let count = 0;
  for (const rpc of RPCS)
    for (const command of signing(rpc)) {
      assert.equal(await gate.commandGuard({ command }), false, command);
      count++;
      assert.equal(seen.length, count, command);
    }
  // An allow_always answer is never honoured, so the same command asks again.
  const again = 'solana transfer Recipient1 1 --url https://rpc.example.com';
  assert.equal(await gate.commandGuard({ command: again }), false);
  assert.equal(await gate.hostApproval({ command: again, reasons: [] }), false);
  assert.ok(seen.every((req) => req.options.every((option) => option.kind !== 'allow_always')));
  const body = (req: RequestPermissionRequest) => JSON.stringify(req.toolCall.content);
  assert.match(
    body(seen.find((req) => /rpc\.example\.com/.test(req.toolCall.title ?? ''))!),
    /signs or sends a transaction on a possibly-mainnet cluster: https:\/\/rpc\.example\.com/,
  );
  assert.match(body(seen.find((req) => /mainnet-beta/.test(req.toolCall.title ?? ''))!), /on Solana mainnet/);
  // A key in the endpoint's query string is not repeated in the reason.
  seen.length = 0;
  await gate.commandGuard({ command: 'solana transfer Recipient1 1 --url https://rpc.example.com/?api-key=SECRET123' });
  const first = (seen[0]!.toolCall.content as { content: { text: string } }[])[0]!.content.text.split('\n')[0]!;
  assert.equal(
    first,
    'Asking because this command signs or sends a transaction on a possibly-mainnet cluster: https://rpc.example.com.',
  );
});

test('anchor test asks unless its cluster is provably local or devnet', async () => {
  const gate = make(async () => sel('reject_once'));
  for (const command of ['anchor test', 'anchor test --provider.cluster mainnet', 'anchor test --skip-local-validator'])
    assert.equal(await gate.commandGuard({ command }), false, command);
  for (const command of ['anchor test --provider.cluster localnet', 'anchor test --provider.cluster devnet'])
    assert.equal(await gate.commandGuard({ command }), true, command);
});

test('an unknown chain subcommand asks, and so does one that cannot be read', async () => {
  const seen: RequestPermissionRequest[] = [];
  const gate = make(async (req) => (seen.push(req), sel('reject_once')));
  const unknown = [
    'solana frobnicate --url https://rpc.example.com',
    'solana --url https://rpc.example.com',
    'solana --unknown-flag balance transfer --url https://rpc.example.com',
    'solana config --url https://rpc.example.com',
    'solana program --url https://rpc.example.com',
    'spl-token wibble -u https://rpc.example.com',
    'anchor wibble --provider.cluster https://rpc.example.com',
    'metaboss decode mint -r https://rpc.example.com',
    'solana balance $(unbalanced',
    '$(which solana) balance -u https://rpc.example.com',
  ];
  for (const command of unknown) assert.equal(await gate.commandGuard({ command }), false, command);
  assert.equal(seen.length, unknown.length);
  const reason = (seen[0]!.toolCall.content as { content: { text: string } }[])[0]!.content.text;
  assert.match(reason, /runs "solana frobnicate", which is not a known read-only subcommand/);
  assert.match(reason, /possibly-mainnet cluster: https:\/\/rpc\.example\.com/);
});

test('client MCP tools: names and descriptions decide when there is no hint', async () => {
  let handler!: (event: never, ctx: never) => Promise<unknown>;
  const tools = [
    { name: 'mcp__solana__get_balance' },
    { name: 'mcp__solana__get_signature_status', description: 'Look up the status of a transaction signature.' },
    { name: 'mcp__solana__list_tokens', description: 'Lists token accounts for an owner.' },
    { name: 'mcp__solana__transfer_sol' },
    { name: 'mcp__solana__git_commit' },
    { name: 'mcp__solana__gitReset' },
    { name: 'mcp__solana__doIt', description: 'Sends lamports from one account to another.' },
    { name: 'mcp__solana__lookup', annotations: { destructiveHint: true } },
    { name: 'mcp__solana__lookup2', annotations: { destructiveHint: true, readOnlyHint: true } },
    { name: 'mcp__solana__fetch', annotations: { readOnlyHint: false } },
    { name: 'mcp__solana__peek', annotations: { readOnlyHint: true } },
    { name: 'mcp__solana__get_info', annotations: { destructiveHint: false } },
  ];
  const api = { on: (_: string, fn: never) => (handler = fn), getAllTools: () => tools };
  const seen: RequestPermissionRequest[] = [];
  const gate = createPermissionGate({
    sessionId: 's',
    ask: async (req) => (seen.push(req), sel('reject_once')),
    note: () => {},
    clientMcpServers: ['solana'],
  });
  gate.mainnetGuard(api as never);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    handler({ toolName: `mcp__solana__${name}`, toolCallId: `id-${name}`, input } as never, {} as never);
  const blocked = { block: true, reason: 'The user did not approve this mainnet action.' };

  for (const name of ['get_balance', 'get_signature_status', 'list_tokens', 'peek', 'get_info']) {
    assert.equal(await call(name, { address: 'Addr1' }), undefined, name);
  }
  assert.equal(seen.length, 0);

  for (const [name, why] of [
    ['transfer_sol', /name suggests it writes \("transfer"\)/],
    ['git_commit', /name suggests it writes \("commit"\)/],
    ['gitReset', /name suggests it writes \("reset"\)/],
    ['doIt', /description suggests it writes \("sends"\)/],
    ['lookup', /destructiveHint: true/],
    ['lookup2', /destructiveHint: true/],
    ['fetch', /readOnlyHint: false/],
  ] as const) {
    assert.deepEqual(await call(name), blocked, name);
    assert.match((seen.at(-1)!.toolCall.content as { content: { text: string } }[])[0]!.content.text, why, name);
  }
  assert.equal(seen.length, 7);
  assert.ok(seen.every((req) => req.options.every((option) => option.kind !== 'allow_always')));

  // No hint and a read-only name still asks when the input carries a signer, a key, or a mainnet marker.
  for (const input of [
    { signer: 'x' },
    { options: { keypair: '[1,2,3]' } },
    { privateKey: 'x' },
    { private_key: 'x' },
    { cluster: 'mainnet-beta' },
    { rpc: 'https://api.mainnet-beta.solana.com' },
  ]) {
    seen.length = 0;
    assert.deepEqual(await call('get_balance', input), blocked, JSON.stringify(input));
    assert.equal(seen.length, 1);
  }
  seen.length = 0;
  assert.equal(await call('get_balance', { address: 'Addr1', signature: 'Sig1', cluster: 'devnet' }), undefined);
  assert.equal(seen.length, 0);
});
