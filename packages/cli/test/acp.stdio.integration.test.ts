import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { client, methods, ndJsonStream, type ClientConnection } from '@agentclientprotocol/sdk';
import { skipUnavailable } from '../../sandbox/test-support/infrastructure.ts';

const launcher = resolve(new URL('../test-support/acp-fixture-agent.ts', import.meta.url).pathname);
const fixtureRoot = resolve(new URL('../test-support/fixtures/solana-counter', import.meta.url).pathname);
const echoServer = resolve(new URL('../test-support/mcp-echo.mjs', import.meta.url).pathname);
const bin = resolve(new URL('../src/bin.ts', import.meta.url).pathname);
const surfpool = process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool');
const live = { timeout: 60_000 };
const rawStdout: string[] = [];

type PermissionMode = 'allow' | 'reject' | 'cancel' | 'never';

type Harness = Awaited<ReturnType<typeof startHarness>>;

async function infrastructure(t: TestContext) {
  return await skipUnavailable(t, { surfpool });
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`);
    await delay(25);
  }
}

function copyProject(t: TestContext, base: string) {
  const project = join(base, 'project');
  cpSync(fixtureRoot, project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return project;
}

function happyScript(project: string) {
  const plan = (status: string) => [
    { content: 'Inspect the counter implementation', status: status === 'start' ? 'in_progress' : 'completed' },
    { content: 'Fix the off-by-one in Rust and JavaScript', status: status === 'start' ? 'pending' : 'completed' },
    { content: 'Run the fast tests', status: status === 'start' ? 'pending' : 'completed' },
  ];
  return [
    { type: 'tool', name: 'update_plan', args: { entries: plan('start') } },
    { type: 'tool', name: 'read', args: { path: join(project, 'programs/counter/src/lib.rs') } },
    {
      type: 'tool',
      name: 'edit',
      args: {
        path: join(project, 'programs/counter/src/lib.rs'),
        edits: [{ oldText: 'counter.count += 2;', newText: 'counter.count += 1;' }],
      },
    },
    {
      type: 'tool',
      name: 'edit',
      args: {
        path: join(project, 'app/counter.mjs'),
        edits: [{ oldText: 'return count + 2;', newText: 'return count + 1;' }],
      },
    },
    { type: 'tool', name: 'update_plan', args: { entries: plan('done') } },
    { type: 'tool', name: 'bash', args: { command: 'node --test tests/', timeout: 10 } },
    { type: 'text', text: 'Fixed the counter and verified the tests pass.' },
  ];
}

async function startHarness(
  t: TestContext,
  responses: unknown[] | ((project: string) => unknown[]),
  options: {
    terminal?: boolean;
    permission?: PermissionMode;
    project?: boolean;
    mcp?: boolean;
    projectPath?: string;
    stateRoot?: string;
  } = {},
) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-acp-test-')));
  const project = options.projectPath ?? (options.project === false ? join(base, 'empty') : copyProject(t, base));
  if (options.project === false) {
    execFileSync('mkdir', ['-p', project]);
    t.after(() => rmSync(base, { recursive: true, force: true }));
  }
  const script = join(base, 'script.json');
  const stateRoot = options.stateRoot ?? join(base, 'state');
  writeFileSync(
    script,
    JSON.stringify({ stateRoot, responses: typeof responses === 'function' ? responses(project) : responses }),
  );
  const child = spawn(process.execPath, [launcher, script, stateRoot], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SURFPOOL_BINARY: surfpool },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    rawStdout.push(chunk.toString());
  });
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const tap = new PassThrough();
  child.stdout.pipe(tap);
  const updates: any[] = [];
  const permissions: any[] = [];
  const fsWrites: Array<{ path: string; content: string }> = [];
  const terminalEvents: string[] = [];
  const terminals = new Map<string, any>();
  let terminalSerial = 0;
  const app = client()
    .onNotification(methods.client.session.update, ({ params }: any) => {
      updates.push(params.update);
    })
    .onRequest(methods.client.session.requestPermission, async ({ params }: any) => {
      permissions.push(params);
      const mode = options.permission ?? 'allow';
      if (mode === 'never') await new Promise(() => {});
      if (mode === 'cancel') return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: mode === 'reject' ? 'reject_once' : 'allow_once' } };
    })
    .onRequest(methods.client.fs.readTextFile, async ({ params }: any) => ({
      content: readFileSync(params.path, 'utf8'),
    }))
    .onRequest(methods.client.fs.writeTextFile, async ({ params }: any) => {
      fsWrites.push({ path: params.path, content: params.content });
      writeFileSync(params.path, params.content);
      return {};
    })
    .onRequest(methods.client.terminal.create, async ({ params }: any) => {
      terminalEvents.push('create');
      const env = Object.fromEntries((params.env ?? []).map((entry: any) => [entry.name, entry.value]));
      const proc = spawn(params.command, params.args ?? [], {
        cwd: params.cwd ?? project,
        env: { ...process.env, ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      proc.stdout.on('data', (chunk) => (output += chunk));
      proc.stderr.on('data', (chunk) => (output += chunk));
      const terminalId = `term-${++terminalSerial}`;
      const terminal: any = {
        proc,
        output: () => output,
        exitStatus: null,
        exited: new Promise((resolveExit) => {
          proc.on('exit', (exitCode, signal) => {
            terminal.exitStatus = { exitCode, signal };
            resolveExit(terminal.exitStatus);
          });
        }),
      };
      terminals.set(terminalId, terminal);
      return { terminalId };
    })
    .onRequest(methods.client.terminal.output, async ({ params }: any) => {
      const terminal = terminals.get(params.terminalId);
      return { output: terminal?.output() ?? '', truncated: false, exitStatus: terminal?.exitStatus ?? null };
    })
    .onRequest(methods.client.terminal.waitForExit, async ({ params }: any) => {
      const terminal = terminals.get(params.terminalId);
      return (await terminal?.exited) ?? { exitCode: null, signal: null };
    })
    .onRequest(methods.client.terminal.kill, async ({ params }: any) => {
      terminalEvents.push('kill');
      const terminal = terminals.get(params.terminalId);
      if (terminal && terminal.exitStatus == null) {
        try {
          process.kill(-terminal.proc.pid!, 'SIGKILL');
        } catch {
          try {
            terminal.proc.kill('SIGKILL');
          } catch {}
        }
      }
      return {};
    })
    .onRequest(methods.client.terminal.release, async ({ params }: any) => {
      terminalEvents.push('release');
      return {};
    });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(tap) as ReadableStream<Uint8Array>,
  );
  const connection: ClientConnection = app.connect(stream);
  const stop = async () => {
    connection.close();
    if (child.exitCode == null && !child.killed) child.kill('SIGKILL');
    for (const terminal of terminals.values()) {
      if (terminal.exitStatus == null) {
        try {
          process.kill(-terminal.proc.pid!, 'SIGKILL');
        } catch {}
      }
    }
    await delay(10);
  };
  t.after(stop);
  const agent = connection.agent;
  const initialize: any = await agent.request(methods.agent.initialize, {
    protocolVersion: 1,
    clientInfo: { name: 'acp-stdio-test', version: '0' },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: options.terminal === true,
    },
  } as any);
  return {
    base,
    project,
    script,
    stateRoot,
    child,
    connection,
    agent,
    initialize,
    updates,
    permissions,
    fsWrites,
    terminalEvents,
    stop,
    stderr: () => stderr,
    stdout: () => stdout,
  };
}

async function newSession(h: Harness, extra: Record<string, unknown> = {}) {
  try {
    return (await h.agent.request(methods.agent.session.new, {
      cwd: h.project,
      mcpServers: [],
      ...extra,
    } as any)) as any;
  } catch (error) {
    console.error('child stderr:', h.stderr());
    throw error;
  }
}

async function prompt(h: Harness, sessionId: string, text: string) {
  return (await h.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }],
  } as any)) as any;
}

function toolCalls(h: Harness) {
  return h.updates.filter((update) => update.sessionUpdate === 'tool_call');
}
function toolUpdates(h: Harness) {
  return h.updates.filter((update) => update.sessionUpdate === 'tool_call_update');
}
function textOf(update: any): string {
  return update?.content?.text ?? '';
}
function assertCleanStdout(lines: string) {
  for (const line of lines.split('\n').filter(Boolean)) {
    const parsed = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(parsed.jsonrpc, '2.0', `non-JSON-RPC stdout line: ${line}`);
  }
}

test('acp stdio happy path maps plans, files, edits, shell output and text', live, async (t) => {
  for (const terminal of [false, true]) {
    if (await infrastructure(t)) return;
    const h = await startHarness(t, (project) => happyScript(project), { terminal, permission: 'allow' });
    assert.equal(typeof h.initialize.protocolVersion, 'number');
    assert.equal(h.initialize.agentCapabilities.loadSession, true);
    assert.ok(Array.isArray(h.initialize.authMethods));
    const created = await newSession(h);
    assert.ok(created.sessionId);
    const result = await prompt(h, created.sessionId, 'Fix the counter and run the tests');
    assert.equal(result.stopReason, 'end_turn');
    await waitFor(() => h.updates.some((u) => u.sessionUpdate === 'available_commands_update'), 'slash command update');
    const commands = h.updates
      .find((u) => u.sessionUpdate === 'available_commands_update')
      .availableCommands.map((c: any) => c.name);
    assert.ok(commands.includes('chain') && commands.includes('tx'), commands.join(','));
    const plans = h.updates.filter((u) => u.sessionUpdate === 'plan');
    assert.ok(
      plans.some((u) => u.entries.some((entry: any) => entry.status === 'in_progress')),
      'plan in_progress',
    );
    assert.ok(
      plans.at(-1).entries.every((entry: any) => entry.status === 'completed'),
      'plan completed',
    );
    const calls = toolCalls(h);
    const read = calls.find((u) => u.name === 'read');
    assert.equal(read.kind, 'read');
    assert.ok(read.locations?.[0]?.path.endsWith('programs/counter/src/lib.rs'));
    const edits = calls.filter((u) => u.name === 'edit');
    assert.equal(edits.length, 2);
    assert.ok(edits.every((u) => u.kind === 'edit'));
    const diffs = toolUpdates(h)
      .flatMap((u) => u.content ?? [])
      .filter((content) => content.type === 'diff');
    assert.ok(
      diffs.some((diff) => diff.oldText?.includes('+= 2') && diff.newText.includes('+= 1')),
      JSON.stringify(diffs),
    );
    const bash = calls.find((u) => u.name === 'bash');
    assert.equal(bash.kind, 'execute');
    const bashDone = toolUpdates(h).find((u) => u.toolCallId === bash.toolCallId && u.status === 'completed');
    assert.ok(bashDone, JSON.stringify(toolUpdates(h)));
    if (terminal) {
      assert.ok(
        toolUpdates(h).some(
          (u) =>
            u.toolCallId === bash.toolCallId &&
            (u.content ?? []).some((c: any) => c.type === 'terminal' && c.terminalId),
        ),
        'terminal tool update',
      );
      assert.ok(h.terminalEvents.includes('create'));
    } else {
      assert.ok(
        (bashDone.content ?? []).some((c: any) => c.type === 'content' && c.content.text.includes('pass')),
        JSON.stringify(bashDone.content),
      );
    }
    assert.ok(
      h.updates
        .filter((u) => u.sessionUpdate === 'agent_message_chunk')
        .map(textOf)
        .join('')
        .includes('Fixed the counter'),
    );
    assert.ok(h.fsWrites.length >= 2, 'editor filesystem writes used');
    assert.match(readFileSync(join(h.project, 'app/counter.mjs'), 'utf8'), /count \+ 1/);
    assertCleanStdout(h.stdout());
  }
});

test('acp cancel leaves no sleeping orphan', live, async (t) => {
  for (const terminal of [false, true]) {
    if (await infrastructure(t)) return;
    const h = await startHarness(
      t,
      [
        { type: 'tool', name: 'bash', args: { command: 'sleep 300 & echo $! > sleep.pid; wait' } },
        { type: 'text', text: 'unreachable' },
      ],
      { terminal, permission: 'allow' },
    );
    const created = await newSession(h);
    const pending = prompt(h, created.sessionId, 'sleep');
    await waitFor(() => toolCalls(h).some((u) => u.name === 'bash'), 'bash tool call');
    await waitFor(() => existsSync(join(h.project, 'sleep.pid')), 'sleep.pid');
    const pid = Number(readFileSync(join(h.project, 'sleep.pid'), 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    await h.agent.notify(methods.agent.session.cancel, { sessionId: created.sessionId } as any);
    const result = await Promise.race([pending, delay(10_000).then(() => ({ stopReason: 'timeout' }))]);
    assert.equal(result.stopReason, 'cancelled');
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 'sleep process exit');
    if (terminal)
      await waitFor(
        () => h.terminalEvents.includes('kill') && h.terminalEvents.includes('release'),
        'terminal kill and release',
      );
    assertCleanStdout(h.stdout());
  }
});

test('acp mainnet shell command is never always-allowable and denial blocks it', live, async (t) => {
  for (const mode of ['reject', 'cancel', 'never'] as const) {
    if (await infrastructure(t)) return;
    const h = await startHarness(
      t,
      [
        {
          type: 'tool',
          name: 'bash',
          args: { command: `node -e "require('fs').writeFileSync('SENT','x')" https://api.mainnet-beta.solana.com` },
        },
        { type: 'text', text: 'after mainnet attempt' },
      ],
      { permission: mode },
    );
    const created = await newSession(h);
    const pending = prompt(h, created.sessionId, 'try mainnet');
    await waitFor(() => h.permissions.length > 0, 'permission request');
    assert.ok(
      !h.permissions[0].options.some((option: any) => option.kind === 'allow_always'),
      JSON.stringify(h.permissions[0].options),
    );
    assert.ok(
      !h.permissions[0].options.every((option: any) => option.kind === 'reject_always'),
      'not a reject-only trick',
    );
    if (mode === 'never') await h.agent.notify(methods.agent.session.cancel, { sessionId: created.sessionId } as any);
    const result = await Promise.race([pending, delay(10_000).then(() => ({ stopReason: 'timeout' }))]);
    assert.notEqual(result.stopReason, 'timeout');
    await waitFor(() => toolUpdates(h).some((u) => u.status === 'failed'), 'failed mainnet tool call').catch(() => {
      if (mode === 'never') throw new Error('mainnet tool call never failed after cancel');
    });
    assert.equal(existsSync(join(h.project, 'SENT')), false, 'mainnet-side-effect file exists');
    assertCleanStdout(h.stdout());
  }
});

test('acp opening another thread in the same project share the folder lease', live, async (t) => {
  if (await infrastructure(t)) return;
  const h = await startHarness(
    t,
    [
      { type: 'text', text: 'idle' },
      { type: 'text', text: 'idle again' },
    ],
    { permission: 'allow' },
  );
  const first = await newSession(h);
  const second = await newSession(h);
  assert.notEqual(second.sessionId, first.sessionId);
  const firstResult = await prompt(h, first.sessionId, 'reply');
  const result = await prompt(h, second.sessionId, 'reply');
  assert.equal(firstResult.stopReason, 'end_turn');
  assert.equal(result.stopReason, 'end_turn');
  assertCleanStdout(h.stdout());
});

test('acp adds client MCP servers beside OMS tools', live, async (t) => {
  if (await infrastructure(t)) return;
  const capture = 'captured-tools.json';
  const h = await startHarness(
    t,
    [
      {
        type: 'captureTools',
        path: capture,
        then: { type: 'tool', name: 'mcp__echo__echo', args: { text: 'hello acp' } },
      },
      { type: 'text', text: 'echoed' },
    ],
    { permission: 'allow' },
  );
  const created = await newSession(h, {
    mcpServers: [{ name: 'echo', command: process.execPath, args: [echoServer], env: [] }],
  });
  const result = await prompt(h, created.sessionId, 'use echo');
  assert.equal(result.stopReason, 'end_turn');
  const captured = JSON.parse(readFileSync(join(h.base, capture), 'utf8')) as { tools: string[] };
  assert.ok(
    captured.tools.some((name) => /echo/.test(name)),
    captured.tools.join(','),
  );
  assert.ok(captured.tools.includes('read') && captured.tools.includes('bash'), captured.tools.join(','));
  const done = toolUpdates(h).find(
    (u) => u.status === 'completed' && JSON.stringify(u.content ?? []).includes('echo: hello acp'),
  );
  assert.ok(done, JSON.stringify(toolUpdates(h)));
  assertCleanStdout(h.stdout());
});

test('real oms acp keeps stdout reserved for JSON-RPC frames', live, async (t) => {
  if (await infrastructure(t)) return;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-acp-real-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, 'empty');
  execFileSync('mkdir', ['-p', project]);
  const child = spawn(process.execPath, [bin, 'acp'], {
    cwd: project,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: join(base, 'home'), SURFPOOL_BINARY: surfpool },
  });
  t.after(() => {
    if (child.exitCode == null) child.kill('SIGKILL');
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const tap = new PassThrough();
  child.stdout.pipe(tap);
  const connection = client().connect(ndJsonStream(Writable.toWeb(child.stdin) as never, Readable.toWeb(tap) as never));
  t.after(() => connection.close());
  const init: any = await connection.agent.request(methods.agent.initialize, {
    protocolVersion: 1,
    clientCapabilities: {},
  } as any);
  assert.equal(typeof init.protocolVersion, 'number');
  const created: any = await connection.agent.request(methods.agent.session.new, {
    cwd: project,
    mcpServers: [],
  } as any);
  assert.ok(created.sessionId);
  assertCleanStdout(stdout);
});

test('acp session/load replays user and agent messages', live, async (t) => {
  if (await infrastructure(t)) return;
  const first = await startHarness(t, (project) => happyScript(project), { permission: 'allow' });
  if (!first.initialize.agentCapabilities.loadSession) return t.skip('agent does not advertise session loading');
  const created = await newSession(first);
  assert.equal((await prompt(first, created.sessionId, 'Fix the counter and run the tests')).stopReason, 'end_turn');
  await first.stop();
  const second = await startHarness(t, [{ type: 'text', text: 'unused' }], {
    permission: 'allow',
    projectPath: first.project,
    stateRoot: first.stateRoot,
  });
  await second.agent.request(methods.agent.session.load, {
    sessionId: created.sessionId,
    cwd: first.project,
    mcpServers: [],
  } as any);
  await waitFor(() => second.updates.some((u) => u.sessionUpdate === 'agent_message_chunk'), 'replayed agent chunk');
  const userIndex = second.updates.findIndex((u) => u.sessionUpdate === 'user_message_chunk');
  const agentIndex = second.updates.findIndex((u) => u.sessionUpdate === 'agent_message_chunk');
  assert.ok(userIndex >= 0 && agentIndex > userIndex, JSON.stringify(second.updates));
});
