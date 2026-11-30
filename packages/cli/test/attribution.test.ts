import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommitAttribution } from '../src/remote/attribution.ts';
import type { Person } from '../src/remote/server.ts';

const person = (id: string, name: string, gitIdentity?: { name?: string; email?: string }): Person => ({
  id,
  name,
  role: 'guest',
  kind: 'oms',
  ...(gitIdentity ? { gitIdentity } : {}),
  live: true,
});

test('shared-session attribution follows the sender and co-authors other speakers', () => {
  const attribution = createCommitAttribution({ name: 'Host User', email: 'host@example.test' });
  const anne = person('aaaaaaaaaaaa', 'Anne', { name: 'Anne Example', email: 'anne@example.test' });
  const ben = person('bbbbbbbbbbbb', 'Ben', { name: 'Ben Example', email: 'ben@example.test' });

  assert.deepEqual(attribution.source(), {
    identity: { name: 'Host User', email: 'host@example.test' },
    coAuthors: [],
  });
  attribution.sent(anne);
  attribution.sent(ben);
  assert.deepEqual(attribution.source(), {
    identity: { name: 'Ben Example', email: 'ben@example.test' },
    coAuthors: [{ name: 'Anne Example', email: 'anne@example.test' }],
  });
});

test('synced user messages co-author without taking authorship, and unknown identity falls back with notice', () => {
  const attribution = createCommitAttribution({ name: 'Host User', email: 'host@example.test' });
  const anne = person('aaaaaaaaaaaa', 'Anne', { name: 'Anne Example', email: 'anne@example.test' });
  const guest = person('cccccccccccc', 'Browser Guest');

  attribution.synced(anne, [{ who: 'user', text: 'please commit this' }]);
  assert.deepEqual(attribution.source().identity, { name: 'Host User', email: 'host@example.test' });
  assert.deepEqual(attribution.source().coAuthors, [{ name: 'Anne Example', email: 'anne@example.test' }]);

  attribution.sent(guest);
  assert.deepEqual(attribution.source(), {
    identity: { name: 'Host User', email: 'host@example.test' },
    coAuthors: [{ name: 'Anne Example', email: 'anne@example.test' }],
    fallbackNotice: "Browser Guest did not send a complete git identity, so commits use the session host's identity",
  });
});
