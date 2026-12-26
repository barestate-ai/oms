import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { CO_AUTHOR_TRAILER, createChatSession, type ChatSession, type ChatSessionOptions } from '@oms/engine';
import { createChatFixture } from '../../engine/test-support/chat-fixture.ts';
import { runExec, type ExecDeps } from '../src/exec.ts';

const surfpool = process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool');
const live = { skip: !existsSync(surfpool) && 'needs Surfpool', timeout: 120_000 };

async function setup(t: TestContext, fixture: Parameters<typeof createChatFixture>[0] = {}) {
  const f = await createChatFixture(fixture);
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  const out: string[] = [];
  const notes: string[] = [];
  const opened: ChatSessionOptions[] = [];
  const deps: ExecDeps = {
    folder: f.project,
    stateRoot: f.stateRoot,
    environment: f.options.environment,
    prepare: async () => {},
    readStdin: async () => assert.fail('stdin is read only for -'),
    out: (text) => out.push(text),
    note: (line) => notes.push(line),
    // The real session, with the scripted model in place of a provider.
    start: (options) => {
      opened.push(options);
      return createChatSession({ ...options, modelRuntime: f.options.modelRuntime, model: f.options.model });
    },
  };
  return { ...f, deps, out, notes, opened };
}

test('exec runs one prompt in the folder and prints only the reply', live, async (t) => {
  const f = await setup(t);
  f.faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('edit', {
        path: join(f.project, 'notes.txt'),
        edits: [{ oldText: 'draft', newText: 'final' }],
      }),
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Edited\u001b[2J the\tnotes.'),
  ]);
  assert.equal(await runExec(['Finish', 'the', 'notes.'], f.deps), 0, f.notes.join('\n'));
  assert.equal(readFileSync(join(f.project, 'notes.txt'), 'utf8'), 'final\n');
  assert.deepEqual(f.out, ['Edited the\tnotes.']);
  assert.ok(f.notes.includes('· edit'), f.notes.join('\n'));
});

test('exec commits use the workspace git identity and keep the OMS co-author trailer', live, async (t) => {
  const f = await setup(t, { git: true });
  for (const key of ['user.name', 'user.email'])
    execFileSync('git', ['-C', f.project, 'config', '--unset', key], { stdio: 'ignore' });
  writeFileSync(join(f.base, 'identity.gitconfig'), '[user]\n\tname = OMS User\n\temail = oms-user@example.test\n');
  const home = process.env.HOME;
  const configured = process.env.GIT_CONFIG_GLOBAL;
  process.env.HOME = f.base;
  process.env.GIT_CONFIG_GLOBAL = join(f.base, 'identity.gitconfig');
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (configured === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = configured;
  });
  const command = [
    'test -z "$GIT_CONFIG_GLOBAL"',
    'echo more >> notes.txt',
    'git add notes.txt',
    `git commit -qm identity -m ${JSON.stringify(CO_AUTHOR_TRAILER)}`,
  ].join(' && ');
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Committed.'),
  ]);
  const launch = process.platform === 'darwin' ? [] : ['--yolo'];
  assert.equal(await runExec([...launch, 'Commit the notes.'], f.deps), 0, f.notes.join('\n'));
  const commit = execFileSync('git', ['-C', f.project, 'show', '-s', '--format=%an%n%ae%n%cn%n%ce%n%B', 'HEAD'], {
    encoding: 'utf8',
  });
  assert.deepEqual(commit.split('\n').slice(0, 4), [
    'OMS User',
    'oms-user@example.test',
    'OMS User',
    'oms-user@example.test',
  ]);
  assert.ok(commit.includes(CO_AUTHOR_TRAILER));
});

test('exec --continue resumes the folder conversation; without it each run is separate', live, async (t) => {
  const f = await setup(t);
  f.faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two'), fauxAssistantMessage('three')]);
  const run = async (args: string[]) => {
    assert.equal(await runExec([...args, '--json'], f.deps), 0, f.notes.join('\n'));
    return JSON.parse(f.out.at(-1)!) as { ok: boolean; text: string; sessionId: string; model: string };
  };
  const first = await run(['hello']);
  assert.deepEqual([first.ok, first.text, first.model], [true, 'one', 'oms-controlled/controlled']);
  const resumed = await run(['--continue', 'again']);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.notEqual((await run(['fresh'])).sessionId, first.sessionId);
});

test('exec --continue inherits custom caps and rejects explicit mismatches before starting', live, async (t) => {
  const f = await setup(t);
  f.faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two'), fauxAssistantMessage('three')]);
  assert.equal(await runExec(['--tokens', '100000', '--spend-usd', '1', '--minutes', '2', 'hello'], f.deps), 0);
  const caps = f.opened[0]!.caps;
  for (const [flag, value] of [
    ['--tokens', '200000'],
    ['--spend-usd', '2'],
    ['--minutes', '3'],
  ]) {
    assert.equal(await runExec(['--continue', flag!, value!, 'hello'], f.deps), 2);
    assert.ok(f.notes.at(-1)?.includes(`${flag} does not match the saved budget`));
  }
  assert.equal(f.opened.length, 1);
  for (const extra of [[], ['--spend-usd', '1']]) {
    assert.equal(await runExec(['--continue', ...extra, 'again'], f.deps), 0);
    assert.deepEqual(f.opened.at(-1)?.caps, caps);
    assert.ok(f.opened.at(-1)?.sessionId);
  }
});

test('exec --continue keeps bounded conversations bounded and refuses expired ones', live, async (t) => {
  for (const expired of [false, true]) {
    const f = await setup(t);
    const start = f.deps.start!;
    const startedAt = Date.now() - (expired ? 180_000 : 0);
    f.deps.start = (options) => start({ ...options, clock: () => startedAt });
    f.faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
    assert.equal(await runExec(['--bounded', '--minutes', '2', 'hello'], f.deps), 0);
    f.deps.start = start;
    assert.equal(await runExec(['--continue', 'again'], f.deps), expired ? 1 : 0, f.notes.join('\n'));
    if (expired) {
      assert.equal(f.opened.length, 1);
      assert.match(f.notes.at(-1)!, /cannot admit more work/);
    } else {
      assert.equal(f.opened[1]!.executionMode, 'bounded');
      assert.equal(f.opened[1]!.caps.wallClockMs, 120_000);
    }
  }
});

test('exec - reads the rest of the prompt from standard input', live, async (t) => {
  const f = await setup(t);
  let asked = '';
  f.faux.setResponses([
    (context) => {
      asked = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage('ok');
    },
  ]);
  f.deps.readStdin = async () => 'error: custom program error 0xbc4\n';
  assert.equal(await runExec(['Explain this', '-'], f.deps), 0, f.notes.join('\n'));
  assert.match(asked, /Explain this\\n\\nerror: custom program error 0xbc4/);
});

test('a failed model request is an error with nothing on stdout', live, async (t) => {
  const f = await setup(t);
  f.faux.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid request: boom' })]);
  assert.equal(await runExec(['hello'], f.deps), 1);
  assert.deepEqual(f.out, []);
  assert.match(f.notes.join('\n'), /^oms: The request failed/m);
});

function fakeChat(options: ChatSessionOptions, log: string[], model: unknown) {
  return {
    folder: options.folder,
    session: {
      model,
      sessionManager: { getSessionId: () => 's' },
      subscribe: () => () => {},
      async prompt() {
        log.push('prompt');
      },
      async abort() {},
    },
    budget: { snapshot: () => ({ used: { tokens: 0, spendMicroUsd: 0 } }) },
    setHostApproval(approve: (request: { command: string; reasons: string[] }) => Promise<boolean>) {
      log.push('approval');
      void approve({ command: 'rm -rf /\u001b[2J', reasons: ['recursive removal'] }).then((answer) =>
        log.push(`answered ${answer}`),
      );
    },
    async close() {
      log.push('close');
    },
  } as unknown as ChatSession;
}

test('exec refuses commands that need approval, and --yolo reaches the session', async (t) => {
  const f = await setup(t);
  const log: string[] = [];
  f.deps.start = async (options) => {
    f.opened.push(options);
    return fakeChat(options, log, { provider: 'p', id: 'm' });
  };
  await runExec(['hi'], f.deps);
  assert.ok(log.includes('answered false'));
  assert.match(f.notes.join('\n'), /denied.*recursive removal.*--yolo/s);
  assert.equal(f.notes.join('').includes('\u001b'), false);
  assert.equal(f.opened[0]!.yolo, undefined);
  await runExec(['--yolo', '--no-web', '--spend-usd', '1', 'hi'], f.deps);
  assert.equal(f.opened[1]!.yolo, true);
  assert.equal(f.opened[1]!.web?.enabled, false);
  assert.equal(f.opened[1]!.caps.spendMicroUsd, 1_000_000);
  assert.equal(log.filter((entry) => entry === 'close').length, 2);
});

test('exec stops before prompting when no model is set up', async (t) => {
  const f = await setup(t);
  const log: string[] = [];
  f.deps.start = async (options) => fakeChat(options, log, undefined);
  assert.equal(await runExec(['hi'], f.deps), 1);
  assert.deepEqual(log, ['close']);
  assert.match(f.notes.join('\n'), /No model is set up/);
});

test('exec rejects a missing prompt, unknown options and half a model choice before starting', async (t) => {
  const f = await setup(t);
  f.deps.start = async () => assert.fail('must not start');
  f.deps.readStdin = async () => '  \n';
  for (const args of [[], ['--bogus', 'hi'], ['--provider', 'openai', 'hi'], ['hi', '--spend-usd'], ['-']]) {
    assert.equal(await runExec(args, f.deps), 2, args.join(' '));
  }
  assert.match(f.notes.join('\n'), /Usage:[\s\S]*oms exec/);
});

test('exec exits 130 on SIGINT even while stdin stays open', { timeout: 20_000 }, async (t) => {
  const f = await setup(t);
  const main = new URL('../src/main.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `process.argv = [process.execPath, 'oms', 'exec', '-'];
       process.stdin.on('newListener', (name) => {
         if (name === 'readable') process.stderr.write('reading stdin\\n');
       });
       await import(${JSON.stringify(main)});`,
    ],
    { cwd: f.project, env: { PATH: process.env.PATH, HOME: f.base } },
  );
  t.after(() => void child.kill('SIGKILL'));
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15_000) });
  let stderr = '';
  let interrupted = false;
  child.stderr.setEncoding('utf8').on('data', (line: string) => {
    stderr += line;
    if (!interrupted && stderr.includes('reading stdin')) {
      interrupted = child.kill('SIGINT');
    }
  });
  assert.deepEqual(await closed, [130, null], stderr);
  assert.match(stderr, /oms: interrupted/);
  assert.equal(existsSync(join(f.base, '.oms')), false);
});

test('exec cancellation during prerequisites stops before opening the chat or starting Surfpool', async (t) => {
  const f = await setup(t);
  const stop = new AbortController();
  f.deps.signal = stop.signal;
  f.deps.prepare = async (_environment, signal) => {
    assert.equal(signal, stop.signal);
    stop.abort();
  };
  assert.equal(await runExec(['hello'], f.deps), 130);
  assert.equal(f.opened.length, 0);
  assert.deepEqual(f.notes, ['oms: interrupted']);
});

test('exec propagates cancellation into real chat startup and cleans up before returning', async (t) => {
  const f = await setup(t);
  const stop = new AbortController();
  f.deps.signal = stop.signal;
  f.deps.start = (options) => {
    stop.abort();
    return createChatSession(options);
  };
  assert.equal(await runExec(['hello'], f.deps), 130);
  assert.equal(existsSync(join(f.stateRoot, 'folders')), false);
  assert.deepEqual(f.notes, ['oms: interrupted']);
});

test('exec stops an in-flight Surfpool startup and releases the chat lease', { timeout: 15_000 }, async (t) => {
  const f = await setup(t);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', { command: 'echo ready' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Done.'),
  ]);
  const stop = new AbortController();
  const binary = join(f.base, 'slow-surfpool');
  writeFileSync(binary, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o700 });
  f.deps.environment = { ...f.options.environment, binary };
  f.deps.signal = stop.signal;
  const state = join(f.stateRoot, 'folders', f.folder.key);
  const registry = join(state, 'runtime-processes');
  const lease = join(state, 'session.lease');
  const cancelAfterSpawn = async () => {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10_000)]);
    while (true) {
      const record = existsSync(registry) && readdirSync(registry).find((name) => name.endsWith('.json'));
      if (record) {
        assert.ok(existsSync(lease));
        const { child } = JSON.parse(readFileSync(join(registry, record), 'utf8')) as { child: { pid: number } };
        stop.abort();
        return child.pid;
      }
      await delay(10, undefined, { signal });
    }
  };
  try {
    const [code, pid] = await Promise.all([runExec(['--yolo', 'hello'], f.deps), cancelAfterSpawn()]);
    assert.equal(code, 130);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(lease), false);
    assert.deepEqual(readdirSync(registry), []);
  } finally {
    stop.abort();
  }
});
