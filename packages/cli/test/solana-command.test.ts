import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const run = (args: string[], input?: string) =>
  spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', input });

test('diagnose reads stdin offline, stays silent for unrelated output and rejects bad usage', () => {
  const failure = run(
    ['diagnose', '-'],
    'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1',
  );
  assert.equal(failure.status, 0, failure.stderr);
  assert.match(failure.stdout, /failed: program Tokenkeg/);
  assert(Buffer.byteLength(failure.stdout) <= 2048);
  const unrelated = run(['diagnose', '-'], 'Nothing to report');
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.equal(unrelated.stdout, '');
  const invalid = run(['diagnose']);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /diagnose -/);
});

test('program shows the human-readable reference, instruction details and usage', () => {
  const token = run(['program', 'token']);
  assert.equal(token.status, 0, token.stderr);
  assert.match(token.stdout, /TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA/);
  assert.match(token.stdout, /Instruction +Tag +Accounts/);
  const instruction = run(['program', 'token', 'transfer']);
  assert.equal(instruction.status, 0, instruction.stderr);
  assert.match(instruction.stdout, /transfer/i);
  assert.match(instruction.stdout, /signer/i);
  assert.equal(run(['program']).status, 2);
});
