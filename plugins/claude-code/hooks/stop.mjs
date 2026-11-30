import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  changedPaths,
  enabled,
  fingerprint,
  git,
  hookInput,
  readState,
  statePath,
  writeState,
} from './session-state.mjs';

const print = (data) => console.log(JSON.stringify(data));
const run = promisify(execFile);

function within(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep);
}

function projectRoot(cwd, root) {
  const hasManifest = (dir, name) => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isFile();
  let cargo;
  for (let dir = resolve(cwd); within(root, dir); dir = dirname(dir)) {
    if (hasManifest(dir, 'Anchor.toml')) return dir;
    if (hasManifest(dir, 'Cargo.toml')) cargo = dir;
    if (dir === root) break;
  }
  if (cargo) {
    const manifests = git(
      cargo,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      'Cargo.toml',
      ':(glob)**/Cargo.toml',
    );
    for (const path of new Set(['Cargo.toml', ...manifests.split('\0').filter(Boolean)])) {
      if (!fingerprint(cargo, path) || !hasManifest(cargo, path)) continue;
      const manifest = readFileSync(join(cargo, path), 'utf8').replace(/#[^\n]*/g, '');
      if (
        /(?<![\w-])(?:anchor-lang|solana-program|pinocchio)(?![\w-])|\bcrate-type\s*=\s*\[[^\]]*['"]cdylib['"]/.test(
          manifest,
        )
      )
        return cargo;
    }
  }
}

async function verify(project) {
  let output;
  try {
    ({ stdout: output } = await run('oms', ['verify', '--json'], {
      cwd: project,
      timeout: 315_000,
      maxBuffer: 64 << 10,
    }));
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    if (error.killed) return { status: 'fail', errors: ['oms verify timed out.'] };
    output = error.stdout;
  }
  try {
    const value = JSON.parse(output);
    if (['pass', 'fail', 'not a Solana project'].includes(value?.status)) return value;
  } catch {
    // An installed older CLI or an early crash may emit non-JSON.
  }
  return { status: 'fail', errors: ['oms verify did not return a valid result. Check that OMS is up to date.'] };
}

function failure(result) {
  const lines = ['OMS verification failed.'];
  const tests = Array.isArray(result.failingTests) ? result.failingTests : [];
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (tests.length) lines.push('Failing tests: ' + tests.join(', '));
  if (errors.length) lines.push(...errors);
  if (typeof result.diagnosis === 'string' && result.diagnosis) lines.push('Diagnosis: ' + result.diagnosis);
  return lines.join('\n');
}

async function stop() {
  const { session_id, cwd, stop_hook_active } = await hookInput();
  const path = statePath(session_id);
  const state = path && (await readState(path));
  if (!state) return;
  const root = git(cwd, 'rev-parse', '--show-toplevel').trimEnd();
  if (root !== state.root) return;
  const project = projectRoot(realpathSync(cwd), root);
  if (!project) return;
  const before = new Map(state.dirty);
  const paths = new Set([...changedPaths(root, state.base), ...before.keys()]);
  if (
    ![...paths].some(
      (path) =>
        within(project, join(root, path)) && (!before.has(path) || before.get(path) !== fingerprint(root, path)),
    )
  )
    return;

  // The CLI is authoritative for Cargo workspace and program-crate detection.
  const result = await verify(project);
  if (result.status === 'not a Solana project') return;
  if (result.status === 'missing') {
    if (state.hinted) return;
    await writeState(path, { ...state, hinted: true });
    print({ systemMessage: 'Install Oh My Sol to verify on stop: curl -fsSL https://barestate.xyz/oms/install | sh' });
    return;
  }
  if (result.status === 'pass') {
    print({ systemMessage: 'Verified on a fresh local Solana chain.' });
    return;
  }

  const reason = failure(result);
  if (stop_hook_active || state.blocks >= 2) {
    print({ systemMessage: reason });
    return;
  }
  const brief =
    state.blocks === 0
      ? '\n\n' + JSON.parse(readFileSync(new URL('./edge-check-brief.json', import.meta.url), 'utf8'))
      : '';
  await writeState(path, { ...state, blocks: state.blocks + 1 });
  print({ decision: 'block', reason: reason + brief });
}

if (enabled) {
  try {
    await stop();
  } catch {
    // A missing or unusable session baseline cannot establish a session change.
  }
}
