import { execFileSync, spawn } from 'node:child_process';
import { statSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function insideWorkspace(path: string, workspace: string): boolean {
  const child = canonical(path);
  const root = canonical(workspace);
  return child === root || child.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function fixedCandidates(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local');
  if (process.platform === 'win32')
    return [
      join(localAppData, 'devin/cli/bin/devin.exe'),
      join(localAppData, 'Programs/Devin/resources/app/extensions/windsurf/devin/bin/devin.exe'),
      join(homedir(), '.devin-cli/devin.exe'),
    ];
  return [
    join(homedir(), '.local/bin/devin'),
    join(homedir(), '.devin/bin/devin'),
    '/opt/homebrew/bin/devin',
    '/usr/local/bin/devin',
    '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin',
  ];
}

let cached: string | null | undefined;

/** Resolve the operator-installed CLI. Repository/PATH shim discovery never trusts binaries inside the workspace. */
export function findDevinBin(workspace = process.cwd()): string | null {
  const explicit = process.env.DEVIN_CLI;
  if (explicit) return isAbsolute(explicit) && isFile(explicit) ? explicit : null;
  if (cached !== undefined) return cached;
  for (const candidate of fixedCandidates()) {
    if (isFile(candidate) && !insideWorkspace(candidate, workspace)) {
      cached = candidate;
      return candidate;
    }
  }
  const locator = process.platform === 'win32' ? 'where.exe' : '/usr/bin/which';
  const names = process.platform === 'win32' ? ['devin.exe', 'devin.cmd', 'devin'] : ['devin'];
  return lookupPath(names, locator, workspace);
}

function lookupPath(names: string[], locator: string, workspace: string): string | null {
  // Kept synchronous out of the resolution path; execution itself is async. `which` is a trusted system binary.
  for (const name of names) {
    try {
      const result = execFileSync(locator, [name], {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }) as string;
      for (const line of result.split(/\r?\n/)) {
        const path = line.trim();
        if (path && isFile(path) && !insideWorkspace(path, workspace)) {
          cached = path;
          return path;
        }
      }
    } catch {}
  }
  return null;
}

export function clearDevinBinCache(): void {
  cached = undefined;
}

export interface DevinRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

function cleanEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'SystemRoot',
    'APPDATA',
    'LOCALAPPDATA',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'https_proxy',
    'http_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
  ])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

export async function runDevin(
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;
    maxOutputBytes?: number;
  },
): Promise<DevinRunResult> {
  const bin = findDevinBin();
  if (!bin) throw new Error('Devin CLI not found. Install it and run `devin auth login`.');
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: cleanEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const max = options.maxOutputBytes ?? 8 * 1024 * 1024;
    const timer = setTimeout(() => child.kill('SIGTERM'), options.timeoutMs);
    const abort = () => child.kill('SIGTERM');
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < max) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < max) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      rejectPromise(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted) rejectPromise(new Error('Devin request cancelled'));
      else resolvePromise({ stdout, stderr, code: code ?? 1 });
    });
  });
}
