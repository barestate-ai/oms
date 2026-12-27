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

test('custom head/tail limits bound inline preview while preserving full readable host log', () => {
  const logs = new CommandLogs({ headBytes: 4 * 1024, tailBytes: 8 * 1024 });
  try {
    const log = logs.start();
    const headChunk = Buffer.alloc(4 * 1024, 65);
    const midChunk = Buffer.alloc(32 * 1024, 66);
    const tailChunk = Buffer.alloc(8 * 1024, 67);
    log.push(Buffer.concat([headChunk, midChunk, tailChunk]));
    const finished = log.finish();
    assert.equal(finished.truncated, true);
    assert.ok(finished.text.length < 13 * 1024, `expected <13 KiB preview, got ${finished.text.length}`);
    assert.match(finished.text, /^A{100}/);
    assert.match(finished.text, /C{100}$/);
    const match = /read_log id=([0-9a-f-]+)/.exec(finished.text);
    assert.ok(match);
    const page = logs.read(match[1], 4 * 1024, 16);
    assert.equal(Buffer.from(page.data, 'base64').toString(), 'B'.repeat(16));
  } finally {
    logs.dispose();
  }
});
