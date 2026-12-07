import assert from 'node:assert/strict';
import { test } from 'node:test';
import { increment } from '../app/counter.mjs';

const inFixtureCheckout = import.meta.url.includes('/test-support/fixtures/');

test('increment adds one', { skip: inFixtureCheckout }, () => {
  assert.equal(increment(0), 1);
  assert.equal(increment(41), 42);
});
