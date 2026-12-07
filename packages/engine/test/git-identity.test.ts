import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative as relativePath } from 'node:path';
import { test } from 'node:test';
import { gitIdentityEnvironment, warnGitIdentityFallback, workspaceGitIdentity } from '../src/runtime/git-identity.ts';
import { dockerBackend, hostBackend } from '../src/runtime/execution-backend.ts';

test('workspace git identity follows repo, global and includeIf configuration', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oms-git-identity-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const project = join(base, 'project');
  mkdirSync(home);
  mkdirSync(project);
  const environment = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['-C', project, 'init', '-q'], { env: environment });
  writeFileSync(
    join(home, '.gitconfig'),
    `[user]\n\tname = Global User\n\temail = global@example.test\n[includeIf "gitdir:${project}/"]\n\tpath = ${join(base, 'included')}\n`,
  );
  writeFileSync(join(base, 'included'), '[user]\n\tname = Included User\n\temail = included@example.test\n');
  assert.deepEqual(workspaceGitIdentity(project, environment), {
    name: 'Included User',
    email: 'included@example.test',
  });
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  symlinkSync(realpathSync(git), join(bin, 'git'));
  assert.deepEqual(workspaceGitIdentity(project, { ...environment, PATH: bin }), {
    name: 'Included User',
    email: 'included@example.test',
  });
  assert.deepEqual(workspaceGitIdentity(project, { ...environment, PATH: relativePath(process.cwd(), bin) }), {
    name: 'Included User',
    email: 'included@example.test',
  });
  assert.deepEqual(workspaceGitIdentity(project, { ...environment, PATH: '' }), {
    name: 'Included User',
    email: 'included@example.test',
  });
  execFileSync('git', ['-C', project, 'config', 'user.email', 'repo@example.test'], { env: environment });
  assert.deepEqual(workspaceGitIdentity(project, environment), {
    name: 'Included User',
    email: 'repo@example.test',
  });
  assert.deepEqual(gitIdentityEnvironment({ name: 'Included User', email: 'repo@example.test' }), {
    GIT_AUTHOR_NAME: 'Included User',
    GIT_AUTHOR_EMAIL: 'repo@example.test',
    GIT_COMMITTER_NAME: 'Included User',
    GIT_COMMITTER_EMAIL: 'repo@example.test',
  });
  for (const backend of [hostBackend(), dockerBackend()]) {
    const environment = backend.commandEnv({
      rpcUrl: 'http://localhost:8899',
      gitIdentity: { name: 'Included User', email: 'repo@example.test' },
    });
    assert.equal(environment.GIT_AUTHOR_NAME, 'Included User');
    assert.equal(environment.GIT_AUTHOR_EMAIL, 'repo@example.test');
    assert.equal(environment.GIT_COMMITTER_NAME, 'Included User');
    assert.equal(environment.GIT_COMMITTER_EMAIL, 'repo@example.test');
  }
  const unconfigured = join(base, 'unconfigured');
  const emptyHome = join(base, 'empty-home');
  mkdirSync(unconfigured);
  mkdirSync(emptyHome);
  const emptyEnvironment = { ...environment, HOME: emptyHome };
  execFileSync('git', ['-C', unconfigured, 'init', '-q'], { env: emptyEnvironment });
  assert.deepEqual(workspaceGitIdentity(unconfigured, emptyEnvironment), { name: undefined, email: undefined });
});

test('the fallback notice is once for a workspace and only for a missing part', (t) => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'oms-git-warning-')));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const silent: string[] = [];
  warnGitIdentityFallback({ name: 'Configured', email: 'configured@example.test' }, state, (line) => silent.push(line));
  assert.deepEqual(silent, []);
  assert.equal(existsSync(join(state, 'git-identity-warning.json')), false);
  const lines: string[] = [];
  for (let count = 0; count < 2; count++)
    warnGitIdentityFallback({ name: 'Configured' }, state, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /user\.name or user\.email is not configured/);
  assert.match(lines[0]!, /git's default identity/);
  assert.equal(existsSync(join(state, 'git-identity-warning.json')), true);
});
