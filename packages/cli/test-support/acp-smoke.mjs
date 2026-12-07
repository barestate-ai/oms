import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const child = spawn(process.execPath, ['packages/cli/src/bin.ts', 'acp'], {
  cwd: new URL('../../../', import.meta.url).pathname,
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stdout = '';
let stderr = '';
child.stdout.on('data', (chunk) => (stdout += chunk));
child.stderr.on('data', (chunk) => (stderr += chunk));
const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
try {
  const response = await client().connectWith(stream, (agent) =>
    agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: 'oms-acp-smoke', version: '0' },
    }),
  );
  if (!response?.agentInfo || response.agentInfo.name !== 'oms') throw new Error('invalid initialize response');
  const frames = stdout.trim().split('\n').filter(Boolean);
  if (!frames.length) throw new Error('no stdout frames');
  for (const line of frames) {
    const frame = JSON.parse(line);
    if (frame.jsonrpc !== '2.0' || (!('id' in frame) && !frame.method))
      throw new Error('stdout contains a non-JSON-RPC frame');
  }
  console.log(
    JSON.stringify({
      ok: true,
      protocolVersion: response.protocolVersion,
      agent: response.agentInfo,
      stdoutFrames: frames.length,
      stderrBytes: stderr.length,
    }),
  );
} finally {
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 500).unref();
}
