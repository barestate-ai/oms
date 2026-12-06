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
