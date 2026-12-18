import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { omsChatPrompt } from '../src/runtime/system-prompt.ts';

// The chat prompt shares the reference prefix and program index with the pinned prompt and adds its own paragraph.
// Any change here, including whitespace, must be a deliberate decision: re-measure, then update these hashes.
const locked: Record<string, { bytes: number; sha256: string; text: () => string }> = {
  chat_plain: {
    bytes: 23456,
    sha256: 'da315e7119a0d80f867cc968430249f42e8c3b3b1d30585e96ee891e5ac69077',
    text: () => omsChatPrompt('/work', 'ok'),
  },
  chat_tail: {
    bytes: 23483,
    sha256: '74484fd1ecbfefa365820d1e15fc2400470bf6b4aa4ccaf798fa601c6ca69845',
    text: () => omsChatPrompt('/home/dev/app', 'toolchain: anchor 0.32.1', '\nTAIL'),
  },
};

for (const [name, expected] of Object.entries(locked)) {
  test(`chat prompt lock: ${name} is byte-identical to the tuned text`, () => {
    const text = expected.text();
    assert.equal(Buffer.byteLength(text), expected.bytes);
    assert.equal(createHash('sha256').update(text).digest('hex'), expected.sha256);
  });
}
