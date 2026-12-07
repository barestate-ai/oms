import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { ChatSession } from '@oms/engine';
import { availableCommands, runSlashCommand } from '../src/acp/commands.ts';
import type { AskPermission } from '../src/acp/permissions.ts';

const yes: AskPermission = async () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
const no: AskPermission = async () => ({ outcome: { outcome: 'selected', optionId: 'reject_once' } });

async function fixture() {
  let hits = 0;
  const server = createServer((_q, r) => (hits++, r.end('{}')));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const calls: string[] = [];
  let rewinds = 0;
  const chain = {
    rpcUrl: () => `http://127.0.0.1:${port}`,
    health: async () => ({ ok: true }),
    uptimeMs: () => 1,
    call: async (method: string) => (
      calls.push(method),
      method === 'getSlot' ? 7 : method === 'getVersion' ? {} : null
    ),
    rewind: async () => void rewinds++,
  };
  const chat = {
    chain,
    root: process.cwd(),
    budget: {
      snapshot: () => ({
        used: { tokens: 1200, spendMicroUsd: 30_000 },
        remaining: { tokens: 98_800, spendMicroUsd: 4_970_000, wallClockMs: 600_000 },
      }),
    },
    session: { model: { provider: 'openai', id: 'gpt-x' } },
    web: { enabled: () => false, set: () => {}, usage: () => ({}), search: {} },
    knowledge: { decodeError: async () => '', config: () => undefined },
  } as unknown as ChatSession;
  const updates: SessionUpdate[] = [];
  return {
    updates,
    calls,
    hits: () => hits,
    rewinds: () => rewinds,
    close: () => new Promise((r) => server.close(r)),
    ctx: (ask: AskPermission = yes) => ({ chat, sessionId: 's', emit: (u: SessionUpdate) => updates.push(u), ask }),
  };
}

test('availableCommands advertises exactly the supported commands', () => {
  const list = availableCommands();
  assert.deepEqual(
    list.map((c) => c.name),
    ['chain', 'rewind', 'airdrop', 'account', 'tx', 'program', 'error', 'web', 'status', 'usage'],
  );
  assert.equal(list.find((c) => c.name === 'tx')?.input?.hint, '<signature> [--cluster devnet|mainnet]');
});

test('/chain emits execute call and completed update', async (t) => {
  const f = await fixture();
  t.after(f.close);
  assert.equal(await runSlashCommand('/chain', f.ctx()), 'handled');
  assert.equal(f.updates.find((u) => u.sessionUpdate === 'tool_call')?.kind, 'execute');
  assert.equal(f.updates.find((u) => u.sessionUpdate === 'tool_call_update')?.status, 'completed');
  assert.equal(f.calls.includes('getSlot'), true);
});

test('denied rewind does not call rewind', async (t) => {
  const f = await fixture();
  t.after(f.close);
  assert.equal(await runSlashCommand('/rewind', f.ctx(no)), 'handled');
  assert.equal(f.rewinds(), 0);
  assert.equal(
    f.updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'failed'),
    true,
  );
});

test('denied mainnet transaction makes no RPC call', async (t) => {
  const f = await fixture();
  t.after(f.close);
  assert.equal(await runSlashCommand(`/tx ${'1'.repeat(64)} --cluster mainnet`, f.ctx(no)), 'handled');
  assert.equal(f.calls.length, 0);
  assert.equal(f.hits(), 0);
});

test('web, status, unknown and non-command routing', async (t) => {
  const f = await fixture();
  t.after(f.close);
  assert.equal(await runSlashCommand('/web on', f.ctx()), 'handled');
  assert.equal(await runSlashCommand('/status', f.ctx()), 'handled');
  assert.equal(await runSlashCommand('/mystery', f.ctx()), 'pass-to-model');
  assert.equal(await runSlashCommand('hello', f.ctx()), 'not-a-command');
  const chunks = f.updates.filter((u) => u.sessionUpdate === 'agent_message_chunk') as Array<{
    content: { text: string };
  }>;
  assert.equal(chunks.length, 2);
  assert.match(
    chunks[1]!.content.text,
    /Model: openai\/gpt-x\nUsed: 1,200 tokens, \$0\.03\nLeft: 98,800 tokens, \$4\.97, 10 min/,
  );
});
