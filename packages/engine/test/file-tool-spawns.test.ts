import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostBackend } from '../src/runtime/execution-backend.ts';
import { createSandboxTools } from '../src/runtime/sandbox-tools.ts';
import type { ClientIo } from '../src/runtime/session-types.ts';
import type { BashOperations } from '@earendil-works/pi-coding-agent';

type Tool = { execute(...args: unknown[]): Promise<{ content: Array<{ text: string }> }> };

function fixture(clientIo?: ClientIo, outputMode?: 'head-tail') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-file-tool-spawns-')));
  const root = join(base, 'project');
  const control = join(base, 'control');
  mkdirSync(root);
  mkdirSync(control, { mode: 0o700 });
  let spawns = 0;
  const tools = createSandboxTools({
    backend: hostBackend(),
    approvalPolicy: 'allow',
    taskName: 'file-tool-spawns',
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
    onSpawn: () => void spawns++,
    clientIo,
    outputMode,
  });
  const registered = new Map<string, Tool>();
  let userBash: (() => { operations: BashOperations }) | undefined;
  tools.extension({
    registerTool: (tool: never) => registered.set((tool as { name: string }).name, tool),
    on: (_event: string, handler: typeof userBash) => void (userBash = handler),
  } as never);
  /** Runs a `!command` the way pi's user_bash does and returns what reaches the transcript. */
  const runUserBash = async (command: string) => {
    const chunks: Buffer[] = [];
    await userBash!().operations.exec(command, root, { onData: (data) => void chunks.push(data) });
    return Buffer.concat(chunks).toString('utf8');
  };
  const call = (name: string, input: unknown) =>
    registered.get(name)!.execute(`${name}-call`, input, undefined, undefined, {} as never);
  /** Runs one tool call and returns how many sandboxed processes it spawned. */
  const counted = async (name: string, input: unknown) => {
    const before = spawns;
    await call(name, input);
    return spawns - before;
  };
  const refused = async (name: string, input: unknown, error: RegExp) => {
    const before = spawns;
    await assert.rejects(call(name, input), error);
    return spawns - before;
  };
  return { base, root, tools, call, counted, refused, runUserBash };
}

test('a read spawns one helper and still refuses every file the access pre-check refused', async (t) => {
  const { base, root, tools, counted, refused } = fixture();
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  writeFileSync(join(root, 'file.txt'), 'hello\n');
  mkdirSync(join(root, 'folder'));
  symlinkSync('file.txt', join(root, 'link.txt'));
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(64 * 1024 + 1));
  writeFileSync(join(root, '.env.agent'), 'SECRET=1');
  assert.equal(await counted('read', { path: 'file.txt' }), 1);
  assert.equal(await refused('read', { path: 'missing.txt' }, /ENOENT/), 1);
  assert.equal(await refused('read', { path: 'folder' }, /regular file/), 1);
  assert.equal(await refused('read', { path: 'link.txt' }, /ELOOP/), 1);
  assert.equal(await refused('read', { path: 'big.txt' }, /regular file no larger than 64 KiB/), 1);
  assert.equal(await refused('read', { path: '.env.agent' }, /outside the admitted task files/), 1);
  assert.equal(await refused('read', { path: '../outside.txt' }, /limited to the selected task/), 0);
  if (process.getuid?.() !== 0) {
    writeFileSync(join(root, 'denied.txt'), 'private');
    chmodSync(join(root, 'denied.txt'), 0);
    assert.equal(await refused('read', { path: 'denied.txt' }, /EACCES/), 1);
  }
});

test('an edit spawns one read and one write, and a missing file is refused after one', async (t) => {
  const { base, root, tools, counted, refused } = fixture();
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  writeFileSync(join(root, 'file.txt'), 'before\n');
  assert.equal(await counted('edit', { path: 'file.txt', edits: [{ oldText: 'before', newText: 'after' }] }), 2);
  assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'after\n');
  const missing = { path: 'missing.txt', edits: [{ oldText: 'a', newText: 'b' }] };
  assert.equal(await refused('edit', missing, /ENOENT/), 1);
});

test('a client-buffer read keeps its one access check', async (t) => {
  const { base, root, tools, counted } = fixture({ readTextFile: async () => 'editor buffer' });
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  writeFileSync(join(root, 'file.txt'), 'disk');
  assert.equal(await counted('read', { path: 'file.txt' }), 1);
});

test('bash output over the task limit shows the model its last line; command evidence keeps the head', async (t) => {
  const { base, tools, call } = fixture();
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  for (const command of ['seq 1 200000 >&2; echo FINAL_MARKER >&2', 'seq 1 200000; echo FINAL_MARKER']) {
    const { text } = (await call('bash', { command })).content[0]!;
    assert.match(text, /199999\n200000\nFINAL_MARKER\n/);
    assert.match(text, /\[output truncated at the task limit; earlier output omitted, the end is shown\]/);
  }
  const evidence = await tools.execute(['/bin/sh', '-c', 'seq 1 200000; echo FINAL_MARKER']);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.stdout.length, 128 * 1024);
  assert.ok(evidence.stdout.startsWith('1\n2\n3\n'));
  assert.equal(evidence.stdout.includes('FINAL_MARKER'), false);
});

test('a client launch that never streams still shows its own truncated output', async (t) => {
  const { base, tools, call } = fixture({
    launch: async () => ({ exitCode: 0, output: 'client end\n', truncated: true }),
  });
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const { text } = (await call('bash', { command: 'seq 1 200000' })).content[0]!;
  assert.equal(text, 'client end\n\n[output truncated at the task limit]\n');
});

test('a head-tail user command keeps its preview and read_log id', async (t) => {
  const { base, tools, runUserBash } = fixture(undefined, 'head-tail');
  t.after(async () => (await tools.dispose(), rmSync(base, { recursive: true, force: true })));
  const text = await runUserBash('seq 1 200000; echo FINAL_MARKER');
  assert.ok(text.startsWith('1\n2\n3\n'));
  assert.match(text, /read_log id=[0-9a-f-]{36}/);
  assert.match(text, /FINAL_MARKER\n\n\[output truncated at the task limit\]\n$/);
});
