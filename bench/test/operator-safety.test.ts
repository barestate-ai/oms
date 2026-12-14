import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { acquireBenchLaunchLock, preserveRunDirEvidence } from '../src/operator-safety.ts';

test('a second scored benchmark launch is refused while the first operator lock is live', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-launch-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = acquireBenchLaunchLock(dir);
  assert.throws(() => acquireBenchLaunchLock(dir), /Refusing a duplicate Solana Bench launch/);
  first.release();
  const second = acquireBenchLaunchLock(dir);
  second.release();
});

test('a lock owned by a dead pid is reclaimed without deleting run evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-stale-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = acquireBenchLaunchLock(dir);
  writeFileSync(lock.path, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString(), outRoot: dir }));
  const replacement = acquireBenchLaunchLock(dir);
  replacement.release();
  const evidence = join(dir, 'run-0');
  mkdirSync(evidence);
  writeFileSync(join(evidence, 'submissions.jsonl'), '{"index":0}\n');
  const preserved = preserveRunDirEvidence(evidence, 123);
  assert.ok(preserved?.includes('run-0.incomplete-123-'));
  assert.equal(readFileSync(join(preserved!, 'submissions.jsonl'), 'utf8'), '{"index":0}\n');
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('run-0.incomplete-123-')),
    true,
  );
});

test('paused evidence is moved aside rather than overwritten before a retry', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-preserve-paused-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = join(dir, 'run-2');
  mkdirSync(run);
  writeFileSync(join(run, 'paused.json'), '{"reason":"usage-limit"}\n');
  writeFileSync(join(run, 'submissions.jsonl'), '{"index":0}\n');
  const preserved = preserveRunDirEvidence(run, 456);
  assert.ok(preserved?.includes('run-2.paused-456-'));
  assert.equal(readFileSync(join(preserved!, 'paused.json'), 'utf8'), '{"reason":"usage-limit"}\n');
  assert.equal(readFileSync(join(preserved!, 'submissions.jsonl'), 'utf8'), '{"index":0}\n');
});

test('the scored-run CLI refuses a duplicate launch before creating a run directory', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-cli-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = acquireBenchLaunchLock(dir);
  t.after(() => lock.release());
  const run = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../src/run.ts', import.meta.url)),
      '--cell',
      'oms3-web:gpt-luna',
      '--variant',
      'basic',
      '--runs',
      '1',
      '--out-root',
      dir,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /Refusing a duplicate Solana Bench launch/);
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('main-solbh-')),
    false,
  );
});
