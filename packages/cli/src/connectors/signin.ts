import { spawn as nodeSpawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';

/** What a command-line tool's browser sign-in asks the person to do. Only values that pass the checks below are ever kept. */
export interface DeviceInfo {
  /** The https page to open. */
  url?: string;
  /** The one-time code to enter there, like ABCD-1234. */
  code?: string;
}

const CODE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const URL_TEXT = /https:\/\/[^\s'"<>)]+/g;
const COMPLETE_URL_TEXT = /https:\/\/[^\s'"<>)]+(?=[\s'"<>)])/g;

/** The code and the address from what the tool printed. The address must be https on the expected host; nothing else is kept. */
export function parseDeviceInfo(output: string, host: string, streaming = false): DeviceInfo {
  const info: DeviceInfo = {};
  const code = CODE.exec(output)?.[1];
  if (code) info.code = code;
  for (const candidate of output.match(streaming ? COMPLETE_URL_TEXT : URL_TEXT) ?? []) {
    try {
      const url = new URL(candidate);
      if (url.username || url.password) continue;
      if (url.hostname === host || url.hostname.endsWith(`.${host}`)) {
        info.url = url.href;
        break;
      }
    } catch {
      // Not an address.
    }
  }
  return info;
}

export interface ChildLike {
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  stdin: { write(data: string): unknown; on(event: 'error', listener: () => void): unknown } | null;
  kill(signal?: NodeJS.Signals): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: () => void): unknown;
}
export type SpawnLike = (
  file: string,
  args: string[],
  options: { cwd?: string; stdio: ['pipe', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv },
) => ChildLike;

/**
 * done: signed in. cancelled: the person stopped it. manual: it did not print a code or address in time, so the
 * person runs the command themselves. missing: the program is not installed. failed: it exited without signing in.
 */
export type SignInOutcome = 'done' | 'cancelled' | 'manual' | 'missing' | 'failed' | 'timeout';

const WAIT_FOR_CODE_MS = 20_000;
const WAIT_FOR_PERSON_MS = 5 * 60_000;

/**
 * Run `<program> auth login --web` on the host and hand its code and address to `show`. Its stdio is pipes, not a
 * terminal, so gh only prints the address and never opens a browser: the caller opens it (glab --web opens its own).
 * The credentials go to the tool's own store, never to OMS. Escape (the signal) stops it.
 */
export function signInWithCli(options: {
  program: string;
  args: string[];
  host: string;
  cwd: string;
  signal: AbortSignal;
  show(info: DeviceInfo): void;
  spawn?: SpawnLike;
  env?: NodeJS.ProcessEnv;
  waitForCodeMs?: number;
  waitForPersonMs?: number;
}): Promise<SignInOutcome> {
  return new Promise((resolve) => {
    if (options.signal.aborted) return resolve('cancelled');
    const child = (options.spawn ?? (nodeSpawn as unknown as SpawnLike))(options.program, options.args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...(options.env ?? process.env), NO_COLOR: '1', GH_PROMPT_DISABLED: '' },
    });
    const info: DeviceInfo = {};
    let continued = false;
    let finished = false;
    const finish = (outcome: SignInOutcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(noCode);
      clearTimeout(overall);
      options.signal.removeEventListener('abort', onAbort);
      if (outcome !== 'done' && outcome !== 'failed') child.kill('SIGTERM');
      resolve(outcome);
    };
    const onAbort = () => finish('cancelled');
    const noCode = setTimeout(() => finish('manual'), options.waitForCodeMs ?? WAIT_FOR_CODE_MS);
    const overall = setTimeout(() => finish('timeout'), options.waitForPersonMs ?? WAIT_FOR_PERSON_MS);
    options.signal.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    const readStream = (stream: EventEmitter | null) => {
      let seen = '';
      stream?.on('data', (chunk: unknown) => {
        if (finished) return;
        seen = (seen + String(chunk)).slice(-4000);
        const next = parseDeviceInfo(seen, options.host, true);
        const code = info.code ?? next.code;
        const url = info.url ?? next.url;
        if (code !== info.code || url !== info.url) {
          if (code) info.code = code;
          if (url) info.url = url;
          clearTimeout(noCode);
          options.show({ ...info });
        }
        // gh on a terminal waits for Enter here; without one it does not, and the extra line is harmless.
        if (info.code && !continued) {
          continued = true;
          child.stdin?.write('\n');
        }
      });
    };
    readStream(child.stdout);
    readStream(child.stderr);
    child.on('error', () => finish('missing'));
    child.on('close', (code) => finish(code === 0 ? 'done' : info.code || info.url ? 'failed' : 'manual'));
  });
}
