import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
