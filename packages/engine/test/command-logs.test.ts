import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandLogs } from '../src/runtime/command-logs.ts';

test('small finished command outputs do not consume the session log slots', () => {
  const logs = new CommandLogs();
  try {
    for (let n = 0; n < 130; n++) {
      const log = logs.start();
      log.push(Buffer.from(`output ${n}`));
      const finished = log.finish();
      assert.equal(finished.truncated, false);
      assert.equal(finished.text, `output ${n}`);
    }
  } finally {
    logs.dispose();
  }
});

test('truncated command outputs retain their readable host log', () => {
  const logs = new CommandLogs();
  try {
    const log = logs.start();
    log.push(Buffer.alloc(140 * 1024, 65));
    const finished = log.finish();
    assert.equal(finished.truncated, true);
    const match = /read_log id=([0-9a-f-]+)/.exec(finished.text);
    assert.ok(match);
    const page = logs.read(match[1], 0, 16);
    assert.equal(Buffer.from(page.data, 'base64').toString(), 'A'.repeat(16));
  } finally {
    logs.dispose();
  }
});
