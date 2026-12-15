import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionUpdate } from '@agentclientprotocol/sdk';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createChatSession } from '@oms/engine';
import { createChatFixture } from '../../engine/test-support/chat-fixture.ts';
import { createAcpApp, OmsAcpAgent } from '../src/acp/agent.ts';

/** Saves what the TUI's /model saves: the default provider and model in the shared agent settings file. */
function saveTuiModel(stateRoot: string, provider: string, model: string) {
  const agent = join(stateRoot, 'agent');
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: provider, defaultModel: model }), {
    mode: 0o600,
  });
}

/** A real chat session behind an in-process ACP connection; stdout of the process is never involved. */
async function acpOverRealSession(
  t: TestContext,
  f: Awaited<ReturnType<typeof createChatFixture>>,
  modelRuntime: ModelRuntime,
) {
  const updates: SessionUpdate[] = [];
  const a2c = new PassThrough();
  const c2a = new PassThrough();
  const agentStream = ndJsonStream(Writable.toWeb(a2c) as never, Readable.toWeb(c2a) as never);
  const clientStream = ndJsonStream(Writable.toWeb(c2a) as never, Readable.toWeb(a2c) as never);
  const oms = new OmsAcpAgent({
    folder: f.project,
    stateRoot: f.stateRoot,
    environment: f.options.environment,
    prepare: async () => {},
    error: () => {},
    // No model is passed: the session must resolve one itself, the way a new TUI session does.
    start: ({ model: _fixtureModel, ...options }) =>
      createChatSession({ ...options, modelRuntime, caps: f.options.caps }),
  });
  const agentConnection = createAcpApp(oms).connect(agentStream);
  const clientConnection = client()
    .onNotification(methods.client.session.update, ({ params }) => void updates.push(params.update))
    .connect(clientStream);
  t.after(async () => {
    clientConnection.close();
    agentConnection.close();
    await oms.close();
    rmSync(f.base, { recursive: true, force: true });
  });
  const cx = clientConnection.agent;
  await cx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  const created = await cx.request(methods.agent.session.new, { cwd: f.project, mcpServers: [] });
  const prompt = () =>
    cx.request(methods.agent.session.prompt, { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  return { prompt, updates };
}

const emptyRuntime = (base: string) =>
  ModelRuntime.create({ authPath: join(base, 'empty-auth.json'), modelsPath: null, refreshOnCreate: false });

test('a new acp session prompts on the model the TUI saved as its default', async (t) => {
  const f = await createChatFixture();
  saveTuiModel(f.stateRoot, 'oms-controlled', 'controlled');
  f.faux.setResponses([fauxAssistantMessage('answered by the saved model')]);
  const acp = await acpOverRealSession(t, f, f.options.modelRuntime!);
  const response = await acp.prompt();
  assert.equal(response.stopReason, 'end_turn');
  assert.ok(
    acp.updates.some(
      (u) => u.sessionUpdate === 'agent_message_chunk' && JSON.stringify(u.content).includes('saved model'),
    ),
  );
});

test('a new acp session with no model anywhere says to run oms, /connect and /model', async (t) => {
  const credentialEnv = Object.keys(process.env).filter(
    (key) =>
      /(?:API_KEY|ACCESS_KEY|SECRET|TOKEN)/i.test(key) ||
      /^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/.test(key),
  );
  const saved = new Map(credentialEnv.map((key) => [key, process.env[key]] as const));
  for (const key of credentialEnv) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  });
  const f = await createChatFixture();
  const acp = await acpOverRealSession(t, f, await emptyRuntime(f.base));
  await assert.rejects(acp.prompt(), /No model is set up\. Run .*oms.*, then \/connect and \/model\./);
});

test('a saved Claude Code default is verified at session start, so the prompt reaches the model', async (t) => {
  const f = await createChatFixture();
  const bin = mkdtempSync(join(tmpdir(), 'oms-acp-claude-'));
  writeFileSync(
    join(bin, 'claude'),
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(bin, 'calls'))}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(join(bin, 'claude'), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
  });
  saveTuiModel(f.stateRoot, 'claude-code', 'haiku');
  const acp = await acpOverRealSession(t, f, await emptyRuntime(f.base));
  // The stub cannot run a turn, so the prompt fails past the model check: anything but "No model is set up".
  await assert.rejects(acp.prompt(), (error: Error) => !/No model is set up/.test(error.message));
  assert.ok(existsSync(join(bin, 'calls')));
  assert.match(readFileSync(join(bin, 'calls'), 'utf8'), /^auth status/m);
});
