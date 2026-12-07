import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writePrivateJson } from '../workspace/storage.ts';

/** The explicitly configured part of the user's git identity; missing fields keep git's fallback behaviour. */
export interface WorkspaceGitIdentity {
  name?: string;
  email?: string;
}

/** The author for the turn, plus the other people whose sent messages belong in commit trailers. */
export interface CommitAttribution {
  identity: WorkspaceGitIdentity;
  coAuthors: Required<WorkspaceGitIdentity>[];
  /** Why the author is not the prompting participant's own identity. */
  fallbackNotice?: string;
}
export type CommitAttributionSource = () => CommitAttribution;

export const staticCommitAttribution =
  (identity: WorkspaceGitIdentity): CommitAttributionSource =>
  () => ({ identity, coAuthors: [] });

function configured(root: string, key: 'user.name' | 'user.email', inherited: NodeJS.ProcessEnv): string | undefined {
  try {
    const environment: NodeJS.ProcessEnv = { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
    const canonical = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return resolve(path);
      }
    };
    const workspace = canonical(root);
    environment.PATH = (inherited.PATH ?? '')
      .split(delimiter)
      .filter((entry) => {
        if (!entry || !isAbsolute(entry)) return false;
        const rel = relative(workspace, canonical(entry));
        return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
      })
      .join(delimiter);
    if (!environment.PATH) environment.PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
      if (inherited[name] !== undefined) environment[name] = inherited[name];
    }
    const output = execFileSync('git', ['-C', root, 'config', '--get', key], {
      env: environment,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const value = output.replace(/\r?\n$/, '');
    return value && !value.includes('\0') ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the effective identity exactly as git config resolves it for this workspace: repo, then includes/global/system. */
export function workspaceGitIdentity(root: string, inherited: NodeJS.ProcessEnv = process.env): WorkspaceGitIdentity {
  return {
    name: configured(root, 'user.name', inherited),
    email: configured(root, 'user.email', inherited),
  };
}

export function gitIdentityEnvironment(identity: WorkspaceGitIdentity): Record<string, string> {
  return {
    ...(identity.name ? { GIT_AUTHOR_NAME: identity.name, GIT_COMMITTER_NAME: identity.name } : {}),
    ...(identity.email ? { GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_EMAIL: identity.email } : {}),
  };
}

/** Startup says this once per workspace; commands themselves never re-read or repeat it. */
export function warnGitIdentityFallback(
  identity: WorkspaceGitIdentity,
  stateDir: string,
  write: (text: string) => void = (text) => process.stderr.write(text),
): void {
  if (identity.name && identity.email) return;
  const record = join(stateDir, 'git-identity-warning.json');
  if (existsSync(record)) return;
  write(
    "OMS: git user.name or user.email is not configured; agent commits use git's default identity for missing values.\n",
  );
  writePrivateJson(record, { warnedAt: new Date().toISOString() });
}
