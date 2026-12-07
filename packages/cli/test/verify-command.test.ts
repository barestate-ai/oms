import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatProjectVerification, runVerifyCommand } from '../src/verify-command.ts';

test('verify emits equivalent diagnostics as text and bounded JSON and uses the expected exit codes', async () => {
  const output: string[] = [];
  const error: string[] = [];
  const context = {
    folder: '/here',
    log: (line: string) => output.push(line),
    error: (line: string) => error.push(line),
  };
  assert.equal(
    await runVerifyCommand(['--project', '/program', '--minutes', '0.5', '--json'], context, async (args) => {
      assert.equal(args.project, '/program');
      assert.equal(args.timeoutMs, 30_000);
      return {
        status: 'fail',
        failingTests: ['transfer'],
        errors: ['transaction failed'],
        diagnosis: 'missing signer',
      };
    }),
    1,
  );
  assert.deepEqual(JSON.parse(output[0]!), {
    status: 'fail',
    failingTests: ['transfer'],
    errors: ['transaction failed'],
    diagnosis: 'missing signer',
  });
  assert.equal(
    await runVerifyCommand([], context, async (args) => {
      assert.equal(args.project, '/here');
      assert.equal(args.timeoutMs, 300_000);
      return { status: 'not a Solana project', failingTests: [], errors: [], diagnosis: null };
    }),
    0,
  );
  assert.equal(output[1], 'not a Solana project');
  assert.equal(await runVerifyCommand(['--minutes', '0'], context, async () => assert.fail()), 2);
  assert.match(error[0]!, /verify\s+\[--project/);
  for (const json of [true, false]) {
    const huge = '💡"'.repeat(4096);
    const text = formatProjectVerification(
      {
        status: 'fail',
        failingTests: [huge],
        errors: [huge],
        diagnosis: huge,
      },
      json,
    );
    assert.ok(Buffer.byteLength(text + '\n') <= 4096);
    if (json) assert.equal(JSON.parse(text).status, 'fail');
  }
});
