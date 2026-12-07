import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const enabled = process.env.CLAUDE_PLUGIN_OPTION_VERIFY_ON_STOP !== 'false';

export async function hookInput() {
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  return JSON.parse(body);
}

export function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    maxBuffer: 16 << 20,
  });
}

export function relevant(path) {
  if (/(^|\/)(target|node_modules|vendor|\.oms-cargo)(\/|$)/.test(path)) return false;
  return /(?:^|\/)(?:Anchor|Cargo)\.toml$|(?:^|\/)tests\/|\.(?:test|spec)\.ts$|\.rs$/.test(path);
}

export function changedPaths(root, base) {
  const tracked = base
    ? git(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, '--')
    : git(root, 'ls-files', '--cached', '-z');
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z');
  return new Set((tracked + untracked).split('\0').filter((path) => path && relevant(path)));
}

export function fingerprint(root, path) {
  const full = join(root, path);
  try {
    // Do not follow symlinks, including directory symlinks introduced by a session.
    for (let parent = dirname(full); parent !== root; parent = dirname(parent)) {
      if (!lstatSync(parent).isDirectory()) return null;
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return 'link:' + readlinkSync(full);
    if (stat.isFile()) return createHash('sha256').update(readFileSync(full)).digest('hex');
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
  return null;
}

export function statePath(sessionId) {
  if (!process.env.CLAUDE_PLUGIN_DATA || typeof sessionId !== 'string' || !sessionId) return undefined;
  const key = createHash('sha256').update(sessionId).digest('hex');
  return join(process.env.CLAUDE_PLUGIN_DATA, 'verify-sessions', key + '.json');
}

export async function readState(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + process.pid;
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
  await rename(temp, path);
}
