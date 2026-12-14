import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

export interface BenchLaunchLock {
  path: string;
  release(): void;
}

interface LockOwner {
  pid: number;
  startedAt: string;
  outRoot: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readOwner(path: string): LockOwner | undefined {
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>;
    return typeof owner.pid === 'number' && typeof owner.startedAt === 'string' && typeof owner.outRoot === 'string'
      ? (owner as LockOwner)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One scored benchmark runner per output root. The atomic create is the concurrency guard; the owner pid only lets a
 * later operator reclaim a lock whose process died before release. No run setup or model spend may happen before this.
 */
export function acquireBenchLaunchLock(outRoot: string): BenchLaunchLock {
  const root = resolve(outRoot);
  mkdirSync(root, { recursive: true });
  const path = join(root, '.bench-operator-lock');
  const owner: LockOwner = { pid: process.pid, startedAt: new Date().toISOString(), outRoot: root };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify(owner) + '\n');
      closeSync(fd);
      let released = false;
      return {
        path,
        release() {
          if (released) return;
          released = true;
          rmSync(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = readOwner(path);
      if (existing?.pid && pidAlive(existing.pid))
        throw new Error(
          `Refusing a duplicate Solana Bench launch for ${root}: operator lock ${path} is held by live pid ${existing.pid} since ${existing.startedAt}`,
        );
      if (existing?.pid && !pidAlive(existing.pid)) {
        rmSync(path, { force: true });
        continue;
      }
      throw new Error(
        `Refusing a duplicate Solana Bench launch for ${root}: operator lock ${path} exists; move it away only after confirming no runner is active`,
      );
    }
  }
  throw new Error(`Refusing a duplicate Solana Bench launch for ${root}: operator lock ${path} is contended`);
}

export interface OperatorEngineIdentity {
  engineEntry: string;
  head: string;
}

/**
 * The scored runner imports @oms/engine before run.ts can inspect anything, so the launcher must prove module
 * resolution in a separate process before spawning it. Resolution must be this checkout's workspace source at the
 * exact clean candidate commit; a symlink into another worktree or a dirty tracked tree is a hard refusal.
 */
export function assertOperatorEngineMatch(repo: string, expectedCommit: string): OperatorEngineIdentity {
  const root = resolve(repo);
  let resolved: string;
  try {
    resolved = createRequire(join(root, 'package.json')).resolve('@oms/engine');
  } catch (error) {
    throw new Error(
      `Refusing Solana Bench launch: @oms/engine does not resolve from ${root}: ${(error as Error).message}`,
    );
  }
  const engineEntry = realpathSync(resolved);
  const expectedEntry = realpathSync(join(root, 'packages/engine/src/index.ts'));
  if (engineEntry !== expectedEntry)
    throw new Error(
      `Refusing Solana Bench launch: @oms/engine resolves to ${engineEntry}, not the candidate checkout source ${expectedEntry}`,
    );
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let expected: string;
  try {
    expected = execFileSync('git', ['-C', root, 'rev-parse', '--verify', `${expectedCommit}^{commit}`], {
      encoding: 'utf8',
    }).trim();
  } catch {
    throw new Error(`Refusing Solana Bench launch: candidate commit ${expectedCommit} is not present in ${root}`);
  }
  if (head !== expected)
    throw new Error(`Refusing Solana Bench launch: checkout HEAD ${head} is not candidate commit ${expected}`);
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
  }).trim();
  if (dirty)
    throw new Error(`Refusing Solana Bench launch: tracked candidate tree is dirty in ${root}:
${dirty}`);
  return { engineEntry, head };
}

/**
 * Never delete evidence from a prior attempt. A paused or incomplete run directory is moved aside before a fresh retry;
 * an empty directory is the only reusable one. Callers still skip directories with result.json before reaching this.
 */
export function preserveRunDirEvidence(runDir: string, nowMs = Date.now()): string | undefined {
  if (!existsSync(runDir)) return undefined;
  if (readdirSync(runDir).length === 0) {
    rmSync(runDir, { recursive: true, force: true });
    return undefined;
  }
  const kind = existsSync(join(runDir, 'paused.json')) ? 'paused' : 'incomplete';
  const preserved = `${runDir}.${kind}-${nowMs}-${process.pid}`;
  renameSync(runDir, preserved);
  return preserved;
}
