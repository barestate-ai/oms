const assert = require('node:assert/strict');
const test = require('node:test');

test('increment adds one through the directory entrypoint', async () => {
  const { increment } = await import('../app/counter.mjs');
  assert.equal(increment(0), 1);
  assert.equal(increment(41), 42);
});
