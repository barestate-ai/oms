import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { omsChatPrompt } from '../src/runtime/system-prompt.ts';

// The chat prompt shares the reference prefix and program index with the pinned prompt and adds its own paragraph.
// Any change here, including whitespace, must be a deliberate decision: re-measure, then update these hashes.
const locked: Record<string, { bytes: number; sha256: string; text: () => string }> = {
  chat_plain: {
    bytes: 23307,
    sha256: '22b46b4975d7ce9b6dc16ede72609e42949e0355ab3e9ab52b7718786214cd05',
    text: () => omsChatPrompt('/work', 'ok'),
  },
  chat_tail: {
    bytes: 23334,
    sha256: 'ebe420db0630a93f8688735b46b18067279bd30bbd80bd358a472df48fa8bac1',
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
