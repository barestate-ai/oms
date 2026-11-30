import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const failure = {
  status: 'fail',
  failingTests: ['initializes'],
  errors: ['AssertionError: wrong counter'],
  diagnosis: 'The counter does not match.',
};
const brief = JSON.parse(readFileSync(new URL('../hooks/edge-check-brief.json', import.meta.url), 'utf8'));
const gitBinary = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

function setup(t, { manifest = 'Anchor.toml', installed = true, disabled = false, result = failure } = {}) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'oms-hook-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  const bin = join(home, 'bin');
  const log = join(home, 'invocations.jsonl');
  mkdirSync(cwd);
  mkdirSync(bin);
  symlinkSync(gitBinary, join(bin, 'git'));
  symlinkSync(process.execPath, join(bin, 'node'));
  if (installed) {
    writeFileSync(
      join(bin, 'oms'),
      `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.OMS_LOG, JSON.stringify([process.cwd(), ...process.argv.slice(2)]) + '\\n');
console.log(process.env.OMS_RESULT);
if (JSON.parse(process.env.OMS_RESULT).status === 'fail') process.exitCode = 1;
`,
      { mode: 0o755 },
    );
  }
  const env = {
    ...process.env,
    PATH: bin,
    CLAUDE_PLUGIN_DATA: join(home, 'plugin-data'),
    CLAUDE_PLUGIN_OPTION_VERIFY_ON_STOP: disabled ? 'false' : 'true',
    OMS_LOG: log,
    OMS_RESULT: JSON.stringify(result),
  };
  const git = (...args) => execFileSync(gitBinary, ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
  const edit = (name, content) => writeFileSync(join(cwd, name), content);
  git('init', '-q');
  git('config', 'user.name', 'OMS Test');
  git('config', 'user.email', 'test@example.invalid');
  if (manifest) edit(manifest, '');
  mkdirSync(join(cwd, 'tests'));
  edit('tests/main.ts', 'original');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const hook = (name, input) =>
    execFileSync(process.execPath, [fileURLToPath(new URL(`../hooks/${name}.mjs`, import.meta.url))], {
      cwd,
      env,
      input: JSON.stringify({ session_id: 'test-session', cwd, ...input }),
      encoding: 'utf8',
    });
  return {
    cwd,
    edit,
    git,
    start: (input) => hook('session-start', input),
    stop: (input) => hook('stop', input),
    invocations: () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse),
  };
}

test('the first block includes the brief; the second does not; the third reports and allows', (t) => {
  const project = setup(t);
  project.start();
  project.edit('tests/main.ts', 'change');
  const first = JSON.parse(project.stop());
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /initializes.*\nAssertionError: wrong counter\nDiagnosis: The counter does not match\./);
  assert(first.reason.endsWith(brief));
  const second = JSON.parse(project.stop());
  assert.equal(second.decision, 'block');
  assert(!second.reason.includes(brief));
  assert.deepEqual(JSON.parse(project.stop()), { systemMessage: second.reason });
  assert.deepEqual(
    project.invocations(),
    Array.from({ length: 3 }, () => [project.cwd, 'verify', '--json']),
  );
});

test('an active Stop hook allows without spending a block', (t) => {
  const project = setup(t);
  project.start();
  project.edit('tests/main.ts', 'change');
  assert.match(JSON.parse(project.stop({ stop_hook_active: true })).systemMessage, /wrong counter/);
  assert(JSON.parse(project.stop()).reason.endsWith(brief));
});

test('a non-Solana directory is silent even without OMS', (t) => {
  const project = setup(t, { manifest: null, installed: false });
  project.start();
  project.edit('tests/main.ts', 'change');
  assert.equal(project.stop(), '');
});

test('an ordinary Cargo workspace is silent when the CLI reports it is not Solana', (t) => {
  const project = setup(t, { manifest: 'Cargo.toml', result: { status: 'not a Solana project' } });
  project.start();
  project.edit('Cargo.toml', '[workspace]');
  assert.equal(project.stop(), '');
});

test('without OMS, ordinary Rust is silent but a Solana workspace member gets the hint', (t) => {
  const plain = setup(t, { manifest: 'Cargo.toml', installed: false });
  plain.start();
  plain.edit('Cargo.toml', '[dependencies]\nsolana-program-test = "1" # anchor-lang\n');
  assert.equal(plain.stop(), '');
  for (const marker of ['[dependencies]\nsolana-program = "1"', '[lib]\ncrate-type = ["cdylib"]']) {
    const solana = setup(t, { manifest: 'Cargo.toml', installed: false });
    solana.edit('Cargo.toml', '[workspace]\nmembers = ["program"]');
    mkdirSync(join(solana.cwd, 'program'));
    solana.edit('program/Cargo.toml', marker);
    solana.start();
    solana.edit('tests/main.ts', 'change');
    assert.match(JSON.parse(solana.stop()).systemMessage, /Install Oh My Sol/);
  }
});

test('unchanged pre-session edits and unrelated changes are silent; editing a dirty file counts', (t) => {
  const project = setup(t);
  project.edit('tests/main.ts', 'pre-existing');
  project.edit('tests/untracked.ts', 'pre-existing');
  project.start();
  project.edit('README.md', 'unrelated');
  assert.equal(project.stop(), '');
  project.edit('tests/untracked.ts', 'session edit');
  assert.equal(JSON.parse(project.stop()).decision, 'block');
});

test('a session commit and reverting a pre-existing edit each count as changes', (t) => {
  const project = setup(t);
  project.edit('tests/main.ts', 'pre-existing');
  project.start();
  project.edit('tests/main.ts', 'original');
  assert.equal(JSON.parse(project.stop()).decision, 'block');
  project.edit('tests/main.ts', 'committed change');
  project.git('add', '.');
  project.git('commit', '-qm', 'session change');
  assert.equal(JSON.parse(project.stop()).decision, 'block');
});

test('missing OMS gives an install hint only once per session', (t) => {
  const project = setup(t, { installed: false });
  project.start();
  project.edit('tests/main.ts', 'change');
  assert.match(JSON.parse(project.stop()).systemMessage, /https:\/\/barestate\.xyz\/oms\/install/);
  assert.equal(project.stop(), '');
});

test('the disabled toggle gives no output', (t) => {
  const project = setup(t, { disabled: true, installed: false });
  project.start();
  project.edit('tests/main.ts', 'change');
  assert.equal(project.stop(), '');
});

test('pass reports verification even on a Stop-hook continuation', (t) => {
  const project = setup(t, { result: { status: 'pass' } });
  project.start();
  project.edit('tests/main.ts', 'change');
  assert.deepEqual(JSON.parse(project.stop({ stop_hook_active: true, cwd: join(project.cwd, 'tests') })), {
    systemMessage: 'Verified on a fresh local Solana chain.',
  });
});
