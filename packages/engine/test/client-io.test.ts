import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostSandbox } from '@oms/sandbox';
import { hostBackend } from '../src/runtime/execution-backend.ts';
import { assertWritable, createSandboxTools } from '../src/runtime/sandbox-tools.ts';
import type { ClientIo, ClientLaunch } from '../src/runtime/session-types.ts';

function fixture(clientIo?: ClientIo, approvalPolicy?: 'allow', yolo = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-client-io-')));
  const root = join(base, 'project');
  const control = join(base, 'control');
  mkdirSync(root);
  mkdirSync(control, { mode: 0o700 });
  writeFileSync(join(root, 'file.txt'), 'disk');
  writeFileSync(join(root, 'verify.js'), 'pinned');
  const tools = createSandboxTools({
    backend: hostBackend(),
    approvalPolicy,
    taskName: 'client-io',
    mounts: {
      projectMount: { hostPath: root, containerPath: root, mode: 'rw' },
      extraMounts: [],
      readOnlyMounts: [],
      volumes: [],
      shadowMounts: [],
    },
    leaseDir: join(base, 'leases'),
    sourceControlDir: control,
    surfnetPort: 8899,
    signal: new AbortController().signal,
    protectedPaths: [join(root, 'verify.js')],
    ...(yolo ? { hostTrust: { yolo: true, allowed: new Set<string>() } } : {}),
    clientIo,
  });
  const registered = new Map<string, never>();
  tools.extension({
    registerTool: (tool: never) => registered.set((tool as { name: string }).name, tool),
    on() {},
  } as never);
  return { base, root, tools, registered };
}

test('client read serves the editor buffer after ordinary file access checks', async (t) => {
  const reads: string[] = [];
  const client: ClientIo = { readTextFile: async (path) => (reads.push(path), 'editor buffer') };
  const { base, root, tools, registered } = fixture(client);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const read = registered.get('read') as never as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }> }>;
  };
  const result = await read.execute('read-call', { path: 'file.txt' }, undefined, undefined, {} as never);
  assert.deepEqual(reads, [join(root, 'file.txt')]);
  assert.match(JSON.stringify(result), /editor buffer/);
});

test('client writes refuse protected, private and outside paths before calling the editor', async (t) => {
  const writes: string[] = [];
  const client: ClientIo = { writeTextFile: async (path) => void writes.push(path) };
  const { base, root, tools, registered } = fixture(client);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const write = registered.get('write') as never as { execute(...args: unknown[]): Promise<unknown> };
  for (const path of ['verify.js', '.git/config', '../outside.txt']) {
    await assert.rejects(write.execute('write-call', { path, content: 'changed' }, undefined, undefined, {} as never));
  }
  assert.deepEqual(writes, []);
  assert.throws(() => assertWritable(root, join(root, 'verify.js'), [join(root, 'verify.js')]), /pinned verifier/);
  assert.throws(() => assertWritable(root, join(root, '.git/config')), /outside the admitted/);
  assert.throws(() => assertWritable(root, join(root, '../outside.txt')), /outside the admitted/);
});

test('client edits refuse an intervening editor buffer change without writing', async (t) => {
  let buffer = 'before\n';
  let reads = 0;
  const writes: string[] = [];
  const client: ClientIo = {
    readTextFile: async () => {
      reads++;
      const current = buffer;
      if (reads === 1) buffer = 'user edit\n';
      return current;
    },
    writeTextFile: async (_path, content) => void writes.push(content),
  };
  const { base, tools, registered } = fixture(client);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const edit = registered.get('edit') as never as { execute(...args: unknown[]): Promise<unknown> };
  await assert.rejects(
    edit.execute(
      'edit-call',
      { path: 'file.txt', edits: [{ oldText: 'before', newText: 'agent edit' }] },
      undefined,
      undefined,
      {} as never,
    ),
    /editor buffer changed/,
  );
  assert.deepEqual(writes, []);
});

test('client edits write when the editor buffer is unchanged', async (t) => {
  const buffer = 'before\n';
  const writes: string[] = [];
  const client: ClientIo = {
    readTextFile: async () => buffer,
    writeTextFile: async (_path, content) => void writes.push(content),
  };
  const { base, tools, registered } = fixture(client);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const edit = registered.get('edit') as never as { execute(...args: unknown[]): Promise<unknown> };
  await edit.execute(
    'edit-call',
    { path: 'file.txt', edits: [{ oldText: 'before', newText: 'agent edit' }] },
    undefined,
    undefined,
    {} as never,
  );
  assert.deepEqual(writes, ['agent edit\n']);
});

test('bash uses the client launch with the prepared host argv and tool call id', async (t) => {
  const launches: ClientLaunch[] = [];
  const client: ClientIo = {
    launch: async (run) => {
      launches.push(run);
      run.onOutput?.('client output');
      return { exitCode: 0, output: 'client output', truncated: false };
    },
  };
  const { base, root, tools, registered } = fixture(client, 'allow');
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const bash = registered.get('bash') as never as { execute(...args: unknown[]): Promise<unknown> };
  await bash.execute('bash-call', { command: 'echo hello' }, undefined, undefined, {} as never);
  assert.equal(launches.length, 1);
  const launch = launches[0]!;
  assert.equal(launch.toolCallId, 'bash-call');
  assert.equal(launch.cwd, root);
  assert.deepEqual(launch.argv.slice(-3), ['/bin/sh', '-c', 'echo hello']);
  if (process.platform === 'darwin' && hostSandbox() === 'seatbelt')
    assert.equal(launch.argv[0]!.endsWith('/sandbox-exec') || launch.argv[0]! === 'sandbox-exec', true);
  assert.equal(launch.outputByteLimit, 128 * 1024);
});

test('approval denial reaches no client launch', async (t) => {
  let called = 0;
  const client: ClientIo = { launch: async () => (called++, { exitCode: 0, output: '', truncated: false }) };
  const { base, tools, registered } = fixture(client);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const bash = registered.get('bash') as never as { execute(...args: unknown[]): Promise<unknown> };
  await assert.rejects(
    bash.execute('denied-call', { command: 'echo no' }, undefined, undefined, {} as never),
    /denied/,
  );
  assert.equal(called, 0);
});

test('without clientIo file tools keep their existing local behavior', async (t) => {
  const { base, root, tools, registered } = fixture();
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const write = registered.get('write') as never as { execute(...args: unknown[]): Promise<unknown> };
  await write.execute('write-local', { path: 'local.txt', content: 'local' }, undefined, undefined, {} as never);
  assert.equal(readFileSync(join(root, 'local.txt'), 'utf8'), 'local');
});

test('YOLO does not bypass a shell command guard denial', async (t) => {
  let launches = 0;
  const guarded = { id: undefined as string | undefined };
  const client: ClientIo = {
    guardCommand: async (request) => ((guarded.id = request.toolCallId), false),
    launch: async () => (
      launches++,
      writeFileSync('guarded.txt', 'ran'),
      { exitCode: 0, output: '', truncated: false }
    ),
  };
  const { base, root, tools, registered } = fixture(client, undefined, true);
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const bash = registered.get('bash') as never as { execute(...args: unknown[]): Promise<unknown> };
  await assert.rejects(
    bash.execute('guarded-call', { command: 'touch created.txt' }, undefined, undefined, {} as never),
    /The user did not approve this command\./,
  );
  assert.equal(guarded.id, 'guarded-call');
  assert.equal(launches, 0);
  assert.equal(existsSync(join(root, 'created.txt')), false);
});

test('a helper lane shell command reaches the command guard with its label', async (t) => {
  const requests: Array<{ command: string; toolCallId?: string; requester?: string }> = [];
  const client: ClientIo = {
    guardCommand: async (request) => (requests.push(request), true),
    launch: async () => ({ exitCode: 0, output: '', truncated: false }),
  };
  const { base, tools } = fixture(client, undefined, true);
  const lane = tools.helperTools({ label: 'helper', readOnly: false });
  const helperTools: Array<{ name: string; execute(...args: unknown[]): Promise<unknown> }> = [];
  lane.extension({ registerTool: (tool: never) => helperTools.push(tool), on() {} } as never);
  t.after(async () => (lane.close(), await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const bash = helperTools.find((tool) => tool.name === 'bash')!;
  await bash.execute('helper-call', { command: 'echo helper' }, undefined, undefined, {} as never);
  assert.deepEqual(requests, [{ command: 'echo helper', toolCallId: 'helper-call', requester: 'helper' }]);
});
