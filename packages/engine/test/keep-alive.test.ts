import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { keepConnectionsAlive, startSession } from '../src/runtime/session-assembly.ts';

test('an env proxy dispatcher is left in place', () => {
  const original = getGlobalDispatcher();
  const proxy = new EnvHttpProxyAgent();
  setGlobalDispatcher(proxy);
  try {
    keepConnectionsAlive();
    assert.equal(getGlobalDispatcher(), proxy);
  } finally {
    setGlobalDispatcher(original);
  }
});

test('after a session starts, fetch reuses one connection across an idle gap longer than the 4 s default', async () => {
  // No server Keep-Alive hint and no server idle close, so only the client's own idle timeout decides reuse.
  const server = createServer((_request, response) => response.end('ok'));
  server.keepAliveTimeout = 0;
  let connections = 0;
  server.on('connection', () => connections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const original = getGlobalDispatcher();
    await startSession({ file: '', token: '', release() {} }, async () => undefined);
    const agent = getGlobalDispatcher();
    assert.notEqual(agent, original);
    assert.equal(agent.constructor, original.constructor, 'fetch keeps the same undici implementation');
    keepConnectionsAlive();
    assert.equal(getGlobalDispatcher(), agent, 'a second session keeps the same agent');

    assert.equal(await (await fetch(url)).text(), 'ok');
    // undici's idle timers fire up to 1 s late, so wait past 5 s for the default to have closed the socket.
    await sleep(5_500);
    assert.equal(await (await fetch(url)).text(), 'ok');
    assert.equal(connections, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
