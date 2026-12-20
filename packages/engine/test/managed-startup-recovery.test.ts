import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { ManagedCheckpointRecoveryBlockedError } from '../src/runtime/managed-reconciliation.ts';
import { openConversation } from '../src/runtime/session-environment.ts';
import { createSessionLifecycle } from '../src/runtime/session-lifecycle.ts';
import { openBudgetJournal } from '../src/runtime/usage.ts';
import { privateDirectory } from '../src/workspace/storage.ts';

function receipt(
  role: 'router' | 'planner' | 'worker',
  dispatchId: string,
  tokens: number,
  spendMicroUsd: number,
  usage: Record<string, number>,
) {
  return {
    version: 1,
    durable: true,
    dispatchId: `${dispatchId}:${role}`,
    sessionId: 'managed-session',
    logicalTurnId: `${dispatchId}:turn`,
    attempt: role === 'router' ? 1 : role === 'planner' ? 2 : 3,
    role,
    provider: 'provider',
    modelId: 'model',
    endpointId: 'endpoint',
    policyVersion: 'test-policy',
    outcome: 'known',
    tokens,
    spendMicroUsd,
    ...usage,
  };
}

test('conversation startup reconciles confirmed managed usage before bounded resume opens', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-managed-recovery-')));
  let server: Server | undefined;
  t.after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(base, { recursive: true, force: true });
  });
  const codeRoot = join(base, 'code');
  const sessionsDir = join(base, 'state', 'sessions');
  privateDirectory(codeRoot);
  privateDirectory(join(base, 'state'));
  privateDirectory(sessionsDir);
  const manager = SessionManager.create(codeRoot, sessionsDir);
  manager.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
  const sessionId = manager.getSessionId();
  const caps = { tokens: 10_000, spendMicroUsd: 10_000, wallClockMs: 60_000 };
  const journalPath = join(sessionsDir, `${sessionId}.budget.jsonl`);
  const crashed = openBudgetJournal({ path: journalPath, caps, clock: Date.now, executionMode: 'bounded' });
  assert.equal(
    crashed.ledger.reserve({
      dispatchId: 'crashed-managed',
      logicalTurnId: 'crashed-turn',
      attempt: 1,
      tokens: 1_000,
      spendMicroUsd: 1_000,
      provenance: {
        role: 'worker',
        provider: 'openai',
        modelId: 'shell-model',
        endpointId: 'managed',
        policyVersion: 'test-policy',
        reconciliation: 'managed-v1',
      },
    }).ok,
    true,
  );
  crashed.close();

  const requested: string[] = [];
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    assert.equal(request.headers.authorization, 'Bearer task-token');
    const id = decodeURIComponent(url.pathname.split('/api/managed/dispatches/')[1] ?? '');
    requested.push(id);
    if (id === 'crashed-managed:worker') {
      response.end(
        JSON.stringify({
          status: 'expired_not_dispatched',
          receipt: {
            ...receipt('worker', 'crashed-managed', 0, 0, {}),
            outcome: 'not_dispatched',
            tokens: 0,
            spendMicroUsd: 0,
          },
        }),
      );
      return;
    }
    const router = id.endsWith(':router');
    response.end(
      JSON.stringify({
        status: 'settled',
        receipt: receipt(
          router ? 'router' : 'planner',
          'crashed-managed',
          router ? 0 : 10,
          router ? 30 : 100,
          router ? { inputTokens: 3, outputTokens: 0 } : { inputTokens: 4, outputTokens: 4, cacheWriteTokens: 2 },
        ),
      }),
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const root = {
    codeRoot,
    leaseFile: join(base, 'state', 'session.lease'),
    stateDir: join(base, 'state'),
    workDir: join(base, 'state', 'runtime'),
    leaseDir: join(base, 'state', 'sandbox-leases'),
    sourceControlDir: join(base, 'state', 'source-control'),
    taskName: 'test-task',
    sessionsDir,
    agentRoot: join(base, 'state', 'agent'),
    ownedRoots: [codeRoot],
    forbidden: { signerDir: join(base, 'state', '.keys'), stateDir: join(base, 'state'), extra: [] },
    sharedCodeRoot: true,
  };
  const life = createSessionLifecycle({ file: root.leaseFile, token: 'test', release() {} }, new AbortController());
  const conversation = await openConversation(
    {
      environment: {
        binary: '/bin/true',
        image: 'sha256:' + '0'.repeat(64),
        forwarderImage: 'sha256:' + '0'.repeat(64),
      },
      caps,
      maxOutputTokens: 128,
      executionMode: 'bounded',
      sessionId,
      modelProxy: { baseUrl: `http://127.0.0.1:${port}/oms`, token: 'task-token' },
    },
    root,
    life,
  );

  assert.deepEqual(
    requested.sort(),
    ['crashed-managed:planner', 'crashed-managed:router', 'crashed-managed:worker'].sort(),
  );
  assert.equal(conversation.budget.snapshot().accounting, 'known');
  const reconciled = conversation.budget
    .receipts()
    .find((entry) => entry.receiptId === 'managed-reconcile:crashed-managed');
  assert.equal(reconciled?.outcome, 'known');
  assert.equal(reconciled?.tokens, 13);
  assert.equal(reconciled?.spendMicroUsd, 130);
  life.budgetJournal?.close();
});

test('conversation startup reports legacy unresolved usage with a start-new-task next action', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-managed-legacy-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const codeRoot = join(base, 'code');
  const sessionsDir = join(base, 'state', 'sessions');
  privateDirectory(codeRoot);
  privateDirectory(join(base, 'state'));
  privateDirectory(sessionsDir);
  const manager = SessionManager.create(codeRoot, sessionsDir);
  manager.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
  const sessionId = manager.getSessionId();
  const caps = { tokens: 10_000, spendMicroUsd: 10_000, wallClockMs: 60_000 };
  const journalPath = join(sessionsDir, `${sessionId}.budget.jsonl`);
  const crashed = openBudgetJournal({ path: journalPath, caps, clock: Date.now, executionMode: 'bounded' });
  crashed.ledger.reserve({
    dispatchId: 'legacy-managed',
    logicalTurnId: 'legacy-turn',
    attempt: 1,
    tokens: 10,
    spendMicroUsd: 20,
  });
  crashed.close();
  const root = {
    codeRoot,
    leaseFile: join(base, 'state', 'session.lease'),
    stateDir: join(base, 'state'),
    workDir: join(base, 'state', 'runtime'),
    leaseDir: join(base, 'state', 'sandbox-leases'),
    sourceControlDir: join(base, 'state', 'source-control'),
    taskName: 'test-task',
    sessionsDir,
    agentRoot: join(base, 'state', 'agent'),
    ownedRoots: [codeRoot],
    forbidden: { signerDir: join(base, 'state', '.keys'), stateDir: join(base, 'state'), extra: [] },
    sharedCodeRoot: true,
  };
  const life = createSessionLifecycle({ file: root.leaseFile, token: 'test', release() {} }, new AbortController());
  await assert.rejects(
    openConversation(
      {
        environment: {
          binary: '/bin/true',
          image: 'sha256:' + '0'.repeat(64),
          forwarderImage: 'sha256:' + '0'.repeat(64),
        },
        caps,
        maxOutputTokens: 128,
        executionMode: 'bounded',
        sessionId,
        modelProxy: { baseUrl: 'http://127.0.0.1:1/oms', token: 'task-token' },
      },
      root,
      life,
    ),
    (error) => {
      assert.ok(error instanceof ManagedCheckpointRecoveryBlockedError);
      assert.equal(error.kind, 'managed_checkpoint_recovery_blocked');
      assert.equal(error.action, 'start-new-task');
      assert.match(error.detail, /Start a new task; OMS will not guess or clear it/);
      assert.match(error.message, /checkpoint recovery is blocked/);
      return true;
    },
  );
  life.budgetJournal?.close();
});
