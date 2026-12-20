import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createChatSession, ManagedCheckpointRecoveryBlockedError, type ChatSession } from '@oms/engine';
import { createChatFixture } from '../../engine/test-support/chat-fixture.ts';
import { readHeadlessTaskFile, runHeadlessTask, type HeadlessTaskOptions } from '../src/headless.ts';

const surfpool = process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool');
const live = { skip: !existsSync(surfpool) && 'needs Surfpool', timeout: 120_000 };

async function fixture(t: TestContext) {
  const f = await createChatFixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  const lines: string[] = [];
  const input = new PassThrough();
  input.end();
  const taskFile = join(f.base, 'task.md');
  writeFileSync(taskFile, 'Finish the notes. TOKEN="example"\n');
  const options: HeadlessTaskOptions = {
    folder: f.project,
    stateRoot: f.stateRoot,
    environment: f.options.environment,
    caps: { tokens: 100_000, spendMicroUsd: 1_000_000, wallClockMs: 120_000 },
    maxOutputTokens: 128,
    taskFile,
    hostApproval: 'allow',
    taskId: 't_test',
    runtimeDir: join(f.base, 'run'),
    input,
    output: (line) => lines.push(line),
    start: (options) => createChatSession({ ...options, modelRuntime: f.options.modelRuntime, model: f.options.model }),
  };
  return { ...f, lines, input, taskFile, options };
}

const events = (lines: string[]) =>
  lines.map((line) => JSON.parse(line) as { type: string; seq: number; task_id: string });

test('headless task emits contract events and exactly one done without a TTY', live, async (t) => {
  const f = await fixture(t);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', { command: 'printf shell > command.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path: join(f.project, 'result.txt'), content: 'done\n' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('Finished the notes.'),
  ]);
  const code = await runHeadlessTask(f.options);
  assert.equal(code, 0);
  assert.equal(readFileSync(join(f.project, 'result.txt'), 'utf8'), 'done\n');
  assert.equal(readFileSync(join(f.project, 'command.txt'), 'utf8'), 'shell');
  const seen = events(f.lines);
  assert.equal(seen.filter((event) => event.type === 'done' || event.type === 'error').length, 1);
  assert.equal(seen.at(-1)?.type, 'done');
  assert.deepEqual(
    seen.map((event) => event.seq),
    seen.map((_, index) => index + 1),
  );
  assert.ok(seen.every((event) => event.task_id === 't_test'));
  assert.deepEqual(
    seen.slice(0, 5).map((event) => event.type),
    ['state', 'message', 'state', 'plan', 'step'],
  );
  assert.ok(seen.some((event) => event.type === 'file_change'));
  assert.equal(readFileSync(join(f.base, 'run', 'events.jsonl'), 'utf8'), f.lines.join(''));
});

test('headless task uses OMS_CHAIN_RPC_URL and falls back to local Surfpool', live, async (t) => {
  const original = process.env.OMS_CHAIN_RPC_URL;
  t.after(() => {
    if (original === undefined) delete process.env.OMS_CHAIN_RPC_URL;
    else process.env.OMS_CHAIN_RPC_URL = original;
  });
  for (const external of ['http://chain.example/rpc', undefined] as const) {
    const f = await fixture(t);
    if (external === undefined) delete process.env.OMS_CHAIN_RPC_URL;
    else process.env.OMS_CHAIN_RPC_URL = external;
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'printf %s "$SOLANA_RPC_URL" > rpc.txt' }), {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('Done.'),
    ]);
    assert.equal(await runHeadlessTask(f.options), 0);
    const rpc = readFileSync(join(f.project, 'rpc.txt'), 'utf8');
    if (external) assert.equal(rpc, external);
    else assert.match(rpc, /^http:\/\/127\.0\.0\.1:\d+$/);
  }
});

test('headless task stop produces a terminal state and one clean done event', async (t) => {
  const f = await fixture(t);
  let releasePrompt: (error?: Error) => void = () => {};
  let steered: string[] = [];
  let aborted = false;
  const session = {
    model: { provider: 'fixture', id: 'fixture' },
    isStreaming: true,
    sessionManager: { getSessionId: () => 'session' },
    subscribe: () => () => {},
    async prompt() {
      return new Promise<void>((resolve, reject) => {
        releasePrompt = (error) => (error ? reject(error) : resolve());
      });
    },
    async steer(text: string) {
      steered.push(text);
      return 'queued';
    },
    async abort() {
      aborted = true;
      releasePrompt(new Error('aborted'));
    },
  };
  const chat = {
    session,
    budget: {
      snapshot: () => ({
        used: { spendMicroUsd: 0 },
        caps: { spendMicroUsd: 1_000_000 },
        remaining: { wallClockMs: 1 },
        exhausted: false,
      }),
    },
    setHostApproval() {},
    async close() {},
  } as unknown as ChatSession;
  f.options.start = async () => chat;
  f.input = new PassThrough();
  f.options.input = f.input;
  const running = runHeadlessTask(f.options);
  await new Promise((resolve) => setImmediate(resolve));
  const command = (id: string, type: string, data: object) =>
    `${JSON.stringify({ v: 1, id, task_id: 't_test', ts: new Date().toISOString(), type, data })}\n`;
  f.input.write('{bad json\n');
  f.input.write(command('cmd_unknown', 'unknown', { author: 'maria' }));
  f.input.write(command('cmd_wrong_task', 'stop', { author: 'maria' }).replace('"t_test"', '"t_other"'));
  f.input.write(command('cmd_steer', 'steer', { author: 'maria', text: 'Prioritize the deposit path.' }));
  f.input.write(command('cmd_stop', 'stop', { author: 'maria' }));
  assert.equal(await running, 0);
  assert.equal(aborted, true);
  const seen = events(f.lines);
  assert.ok(seen.some((event) => event.type === 'state' && (event as any).data.state === 'stopped_by_person'));
  assert.equal(seen.filter((event) => event.type === 'done' || event.type === 'error').length, 1);
  assert.equal(seen.at(-1)?.type, 'done');
  assert.deepEqual(steered, ['Prioritize the deposit path.']);
  assert.ok(
    seen.some(
      (event) =>
        event.type === 'message' && (event as any).data.ref === 'cmd_steer' && (event as any).data.delivery === 'read',
    ),
  );
});

test('headless task files accept JSON metadata and plain text', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.taskFile, JSON.stringify({ id: 't_json', author: 'maria', text: 'Migrate the program.' }));
  assert.deepEqual(readHeadlessTaskFile(f.taskFile), {
    taskId: 't_json',
    author: 'maria',
    text: 'Migrate the program.',
    title: 'Migrate the program.',
  });
  writeFileSync(f.taskFile, 'Plain task text.\n');
  assert.equal(readHeadlessTaskFile(f.taskFile, 't_plain').taskId, 't_plain');
});

test('headless task queues steering while paused until resume', async (t) => {
  const f = await fixture(t);
  let promptCalls = 0;
  let releaseFirst: (error?: Error) => void = () => {};
  let aborted = false;
  const session = {
    model: { provider: 'fixture', id: 'fixture' },
    isStreaming: true,
    sessionManager: { getSessionId: () => 'session' },
    subscribe: () => () => {},
    async prompt() {
      promptCalls += 1;
      if (promptCalls > 1) return;
      return new Promise<void>((resolve, reject) => {
        releaseFirst = (error) => (error ? reject(error) : resolve());
      });
    },
    async steer() {
      return 'queued';
    },
    async abort() {
      aborted = true;
      releaseFirst(new Error('aborted'));
    },
  };
  const chat = {
    session,
    budget: {
      snapshot: () => ({
        used: { spendMicroUsd: 0 },
        caps: { spendMicroUsd: 1_000_000 },
        remaining: { wallClockMs: 10_000 },
        exhausted: false,
      }),
    },
    async close() {},
  } as unknown as ChatSession;
  f.options.start = async () => chat;
  f.input = new PassThrough();
  f.options.input = f.input;
  const running = runHeadlessTask(f.options);
  await new Promise((resolve) => setImmediate(resolve));
  const command = (id: string, type: string, data: object) =>
    `${JSON.stringify({ v: 1, id, task_id: 't_test', ts: new Date().toISOString(), type, data })}\n`;
  f.input.write(command('cmd_pause', 'pause', { author: 'maria' }));
  for (let i = 0; i < 20 && !aborted; i++) await new Promise((resolve) => setImmediate(resolve));
  f.input.write(command('cmd_paused_steer', 'steer', { author: 'maria', text: 'Wait for the migration.' }));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(promptCalls, 1);
  f.input.write(command('cmd_resume', 'resume', { author: 'maria' }));
  assert.equal(await running, 0);
  assert.ok(promptCalls >= 2);
  const seen = events(f.lines);
  assert.ok(
    seen.some(
      (event) =>
        event.type === 'message' &&
        (event as any).data.ref === 'cmd_paused_steer' &&
        (event as any).data.delivery === 'read',
    ),
  );
});

test('headless task stops waiting and reports cap while paused', async (t) => {
  const f = await fixture(t);
  const started = Date.now();
  let releasePrompt: (error?: Error) => void = () => {};
  const session = {
    model: { provider: 'fixture', id: 'fixture' },
    isStreaming: true,
    sessionManager: { getSessionId: () => 'session' },
    subscribe: () => () => {},
    async prompt() {
      return new Promise<void>((_resolve, reject) => {
        releasePrompt = (error) => reject(error);
      });
    },
    async abort() {
      releasePrompt(new Error('aborted'));
    },
  };
  const remaining = () => Math.max(0, 20 - (Date.now() - started));
  const chat = {
    session,
    budget: {
      snapshot: () => ({
        used: { spendMicroUsd: 0 },
        caps: { spendMicroUsd: 1_000_000 },
        remaining: { wallClockMs: remaining() },
        exhausted: remaining() <= 0,
      }),
    },
    async close() {},
  } as unknown as ChatSession;
  f.options.start = async () => chat;
  f.input = new PassThrough();
  f.options.input = f.input;
  const running = runHeadlessTask(f.options);
  await new Promise((resolve) => setImmediate(resolve));
  f.input.write(
    `${JSON.stringify({ v: 1, id: 'cmd_pause', task_id: 't_test', ts: new Date().toISOString(), type: 'pause', data: { author: 'maria' } })}\n`,
  );
  assert.equal(await running, 2);
  const seen = events(f.lines);
  assert.equal((seen.at(-1) as any).data.code, 'CAP_REACHED');
});

test('headless task fails a model response cut off by length', async (t) => {
  const f = await fixture(t);
  const session = {
    model: { provider: 'fixture', id: 'fixture' },
    isStreaming: false,
    sessionManager: { getSessionId: () => 'session' },
    subscribe(listener: (event: any) => void) {
      queueMicrotask(() =>
        listener({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'truncated' }], stopReason: 'length' },
        }),
      );
      return () => {};
    },
    async prompt() {},
  };
  const chat = {
    session,
    budget: {
      snapshot: () => ({
        used: { spendMicroUsd: 0 },
        caps: { spendMicroUsd: 1_000_000 },
        remaining: { wallClockMs: 10_000 },
        exhausted: false,
      }),
    },
    async close() {},
  } as unknown as ChatSession;
  f.options.start = async () => chat;
  assert.equal(await runHeadlessTask(f.options), 1);
  const seen = events(f.lines);
  assert.equal(seen.at(-1)?.type, 'error');
  assert.match((seen.at(-1) as any).data.message, /output token limit/);
});

test('headless task reports an exhausted cap as CAP_REACHED and exits nonzero', async (t) => {
  const f = await fixture(t);
  const session = {
    model: { provider: 'fixture', id: 'fixture' },
    isStreaming: false,
    sessionManager: { getSessionId: () => 'session' },
    subscribe: () => () => {},
    async prompt() {},
  };
  const chat = {
    session,
    budget: {
      snapshot: () => ({
        used: { spendMicroUsd: 1_000_000 },
        caps: { spendMicroUsd: 1_000_000 },
        remaining: { wallClockMs: 1 },
        exhausted: true,
      }),
    },
    async close() {},
  } as unknown as ChatSession;
  f.options.start = async () => chat;
  assert.equal(await runHeadlessTask(f.options), 2);
  const seen = events(f.lines);
  assert.ok(seen.some((event) => event.type === 'state' && (event as any).data.state === 'stopped_at_cap'));
  assert.equal(seen.at(-1)?.type, 'error');
  assert.equal((seen.at(-1) as any).data.code, 'CAP_REACHED');
});

test('managed checkpoint recovery failure emits a typed structured action without changing legacy fields', async (t) => {
  const f = await fixture(t);
  const detail =
    'The managed gateway reports worker usage as unknown. Start a new task; OMS will not guess or clear it.';
  f.options.start = async () => {
    throw new ManagedCheckpointRecoveryBlockedError(detail, 'start-new-task');
  };

  assert.equal(await runHeadlessTask(f.options), 1);
  const seen = events(f.lines);
  const terminal = seen.at(-1) as any;
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.data.code, 'OMS_FAILED');
  assert.equal(terminal.data.retryable, false);
  assert.equal(terminal.data.kind, 'managed_checkpoint_recovery_blocked');
  assert.equal(terminal.data.detail, detail);
  assert.equal(terminal.data.action, 'start-new-task');
  assert.match(terminal.data.message, /^Saved usage is unresolved; checkpoint recovery is blocked\./);
  assert.ok(seen.some((event) => event.type === 'state' && (event as any).data.state === 'crashed'));
});

test('managed inference defaults to a priced OpenAI control model without exposing its token to provider auth', async (t) => {
  const f = await fixture(t);
  const oldUrl = process.env.OMS_MODEL_PROXY_URL;
  const oldToken = process.env.OMS_MODEL_PROXY_TOKEN;
  process.env.OMS_MODEL_PROXY_URL = 'https://gateway.test/oms';
  process.env.OMS_MODEL_PROXY_TOKEN = 'gateway-secret';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.OMS_MODEL_PROXY_URL;
    else process.env.OMS_MODEL_PROXY_URL = oldUrl;
    if (oldToken === undefined) delete process.env.OMS_MODEL_PROXY_TOKEN;
    else process.env.OMS_MODEL_PROXY_TOKEN = oldToken;
  });
  let captured: Parameters<NonNullable<HeadlessTaskOptions['start']>>[0] | undefined;
  f.options.start = async (options) => {
    captured = options;
    throw new Error('capture only');
  };
  assert.equal(await runHeadlessTask(f.options), 1);
  assert.deepEqual(captured?.modelSelection, { provider: 'openai', id: 'gpt-6.1-sol' });
  assert.equal(captured?.modelProxy?.token, 'gateway-secret');
});

test('headless task refuses host commands unless --host-approval allow', live, async (t) => {
  for (const hostApproval of ['deny', undefined] as const) {
    const f = await fixture(t);
    f.options.hostApproval = hostApproval;
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'printf shell > command.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Could not run it.'),
    ]);
    await runHeadlessTask(f.options);
    assert.equal(existsSync(join(f.project, 'command.txt')), false, `hostApproval ${hostApproval}`);
    assert.match(f.lines.join(''), /Host command denied/);
  }
});
