import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ContentBlock,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { Writable, Readable } from 'node:stream';
import type { ChatSession } from '@oms/engine';
import { createAcpApp, OmsAcpAgent, promptText, toolKind } from '../src/acp/agent.ts';
import { cleanOutput } from '../src/acp/clean.ts';

test('acp promptText keeps text, links, embedded resources and image placeholders', () => {
  const prompt = promptText([
    { type: 'text', text: 'fix this' },
    { type: 'resource_link', uri: 'file:///tmp/a.ts', name: 'a.ts' },
    { type: 'resource', resource: { uri: 'file:///tmp/b.ts', text: 'export const x = 1' } },
    { type: 'image', data: 'aa', mimeType: 'image/png' },
  ] as ContentBlock[]);
  assert.match(prompt, /fix this/);
  assert.match(prompt, /a\.ts: file:\/\/\/tmp\/a\.ts/);
  assert.match(prompt, /export const x = 1/);
  assert.match(prompt, /\[image image\/png\]/);
});

test('acp tool kinds classify file, search, chain and command operations', () => {
  assert.equal(toolKind('read'), 'read');
  assert.equal(toolKind('edit'), 'edit');
  assert.equal(toolKind('grep'), 'search');
  assert.equal(toolKind('bash'), 'execute');
  assert.equal(toolKind('solana_rpc'), 'execute');
  assert.equal(toolKind('web_fetch'), 'fetch');
  assert.equal(toolKind('custom'), 'other');
});

test('acp cleanOutput removes terminal control sequences and knowledge blocks', () => {
  assert.equal(cleanOutput('done\u001b[2J\n'), 'done\n');
  assert.equal(cleanOutput('a\r\nb'), 'a\nb');
});

function fakeChat(
  folder: string,
  script?: (emit: (event: unknown) => void) => void,
  model = { provider: 'fake', id: 'model' },
) {
  const listeners: Array<(event: unknown) => void> = [];
  let aborts = 0;
  let cancels = 0;
  let rejectPrompt: ((error: Error) => void) | undefined;
  const emit = (event: unknown) => listeners.forEach((listener) => listener(event));
  const chat = {
    root: folder,
    session: {
      sessionManager: { getSessionId: () => 'session-test' },
      model,
      messages: [],
      subscribe(listener: (event: unknown) => void) {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      prompt: async () => {
        if (!script)
          return new Promise((_resolve, reject) => {
            rejectPrompt = reject;
          });
        script(emit);
      },
      abort: async () => {
        aborts++;
        rejectPrompt?.(new Error('aborted'));
      },
    },
    budget: { snapshot: () => ({ used: {}, remaining: { tokens: 1000, spendMicroUsd: 1000, wallClockMs: 1000 } }) },
    helpers: { cancel: () => cancels++ },
    setHostApproval: () => {},
    close: async () => {},
  } as unknown as ChatSession;
  return { chat, emit, counts: () => ({ aborts, cancels }) };
}

async function setup(
  t: TestContext,
  script?: (emit: (event: unknown) => void) => void,
  model?: { provider: string; id: string },
) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-acp-test-')));
  const folder = join(base, 'folder');
  const stateRoot = join(base, 'state');
  mkdirSync(folder, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fake = fakeChat(folder, script, model as never);
  const updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
  const a2c = new PassThrough();
  const c2a = new PassThrough();
  const agentStream = ndJsonStream(Writable.toWeb(a2c) as never, Readable.toWeb(c2a) as never);
  const clientStream = ndJsonStream(Writable.toWeb(c2a) as never, Readable.toWeb(a2c) as never);
  let starts = 0;
  const oms = new OmsAcpAgent({
    folder,
    stateRoot,
    prepare: async () => {},
    start: async () => {
      starts++;
      await delay(5);
      return fake.chat as never;
    },
  });
  const agentConnection = createAcpApp(oms).connect(agentStream);
  const clientConnection = client()
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params);
    })
    .connect(clientStream);
  t.after(() => {
    clientConnection.close();
    agentConnection.close();
  });
  const cx = clientConnection.agent;
  const initialized = await cx.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  return { cx, updates, fake, folder, initialized, starts: () => starts };
}

test('acp in-process initialize, session/new, prompt, cancel and auth error', async (t) => {
  const script = (emit: (event: unknown) => void) => {
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } });
    emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'bash', args: { command: 'echo hi' } });
    emit({
      type: 'tool_execution_end',
      toolCallId: 'tc1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi' }] },
      isError: false,
    });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  };
  const first = await setup(t, script);
  assert.equal(first.initialized.agentCapabilities!.loadSession, true);
  assert.equal(first.initialized.agentCapabilities!.promptCapabilities!.embeddedContext, true);
  assert.equal(first.initialized.agentCapabilities!.promptCapabilities!.image, false);
  assert.equal(first.initialized.agentCapabilities!.mcpCapabilities!.http, true);
  assert.equal(first.initialized.agentCapabilities!.mcpCapabilities!.sse, false);
  const created = await first.cx.request(methods.agent.session.new, { cwd: first.folder, mcpServers: [] });
  assert.equal(created.sessionId, 'session-test');
  await delay(10);
  assert.ok(first.updates.some((u) => u.update.sessionUpdate === 'available_commands_update'));
  const before = first.updates.length;
  const response = await first.cx.request(methods.agent.session.prompt, {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'say hi' }],
  });
  assert.equal(response.stopReason, 'end_turn');
  const got = first.updates.slice(before).map((u) => u.update);
  assert.ok(
    got.some(
      (u) => u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' && u.content.text.includes('hello'),
    ),
  );
  assert.ok(got.some((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tc1'));
  assert.ok(
    got.some((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc1' && u.status === 'completed'),
  );

  const hanging = await setup(t, undefined);
  const created2 = await hanging.cx.request(methods.agent.session.new, { cwd: hanging.folder, mcpServers: [] });
  const pending = hanging.cx.request(methods.agent.session.prompt, {
    sessionId: created2.sessionId,
    prompt: [{ type: 'text', text: 'wait' }],
  });
  await delay(5);
  await hanging.cx.notify(methods.agent.session.cancel, { sessionId: created2.sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  assert.equal(hanging.fake.counts().aborts, 1);
  assert.equal(hanging.fake.counts().cancels, 1);

  const noModel = await setup(t, script, { provider: 'unknown', id: '' });
  const created3 = await noModel.cx.request(methods.agent.session.new, { cwd: noModel.folder, mcpServers: [] });
  await assert.rejects(
    noModel.cx.request(methods.agent.session.prompt, {
      sessionId: created3.sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
    }),
    /No model is set up.*\/connect/,
  );
});

test('acp maps a model refusal stop reason to ACP refusal', async (t) => {
  const script = (emit: (event: unknown) => void) => {
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'refusal' } });
  };
  const h = await setup(t, script);
  const created = await h.cx.request(methods.agent.session.new, { cwd: h.folder, mcpServers: [] });
  const response = await h.cx.request(methods.agent.session.prompt, {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'do something refused' }],
  });
  assert.equal(response.stopReason, 'refusal');
});

test('acp reuses a live conversation on a duplicate load, even mid-turn or while starting', async (t) => {
  const h = await setup(t, undefined);
  const created = await h.cx.request(methods.agent.session.new, { cwd: h.folder, mcpServers: [] });
  const pending = h.cx.request(methods.agent.session.prompt, {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'wait' }],
  });
  await delay(5);
  await h.cx.request(methods.agent.session.load, { sessionId: created.sessionId, cwd: h.folder, mcpServers: [] });
  assert.equal(h.starts(), 1, 'a reload must not start a second runtime for the same conversation');
  await h.cx.notify(methods.agent.session.cancel, { sessionId: created.sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  assert.equal(h.fake.counts().aborts, 1);

  const racing = await setup(t, undefined);
  await Promise.all([
    racing.cx.request(methods.agent.session.load, { sessionId: 'session-test', cwd: racing.folder, mcpServers: [] }),
    racing.cx.request(methods.agent.session.load, { sessionId: 'session-test', cwd: racing.folder, mcpServers: [] }),
  ]);
  assert.equal(racing.starts(), 1, 'concurrent loads of one conversation share one startup');
});
