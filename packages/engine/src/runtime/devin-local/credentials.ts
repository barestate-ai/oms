import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDevinBin, runDevin } from './cli.ts';
import { refreshDevinModels } from './models.ts';

export interface DevinCliStatus {
  installed: boolean;
  configured: boolean;
  checked: boolean;
  detail: string;
}

let status: DevinCliStatus = {
  installed: false,
  configured: false,
  checked: false,
  detail: 'Install the Devin CLI and run `devin auth login`, then check the local Devin connection in /connect.',
};

export function getDevinCliStatus(): DevinCliStatus {
  return { ...status };
}

/** Explicit operator inspection. Startup never spawns the CLI just to discover auth. */
export async function inspectDevinCli(signal?: AbortSignal): Promise<DevinCliStatus> {
  const bin = findDevinBin();
  if (!bin) {
    status = {
      installed: false,
      configured: false,
      checked: true,
      detail: 'Devin CLI not found. Install the official Devin CLI, run `devin auth login`, then retry.',
    };
    return getDevinCliStatus();
  }
  const dir = await mkdtemp(join(tmpdir(), 'oms-devin-auth-'));
  try {
    const result = await runDevin(['auth', 'status'], { cwd: dir, timeoutMs: 10_000, signal });
    const configured = result.code === 0;
    if (configured) await refreshDevinModels(signal, dir).catch(() => undefined);
    status = {
      installed: true,
      configured,
      checked: true,
      detail: configured
        ? 'Signed in through the local Devin CLI'
        : 'Devin CLI is not signed in. Run `devin auth login` in another terminal, then retry.',
    };
  } catch (error) {
    status = {
      installed: true,
      configured: false,
      checked: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return getDevinCliStatus();
}
