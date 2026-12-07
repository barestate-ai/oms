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

/**
 * Operator inspection of the CLI login. Startup never spawns the CLI just to discover auth. With
 * `refreshCatalog: false` only `devin auth status` runs: it never discovers or rewrites the catalog and
 * leaves `checked` (the explicit-inspection marker the model picker keys on) unchanged.
 */
export async function inspectDevinCli(
  signal?: AbortSignal,
  options: { refreshCatalog?: boolean } = {},
): Promise<DevinCliStatus> {
  const refreshCatalog = options.refreshCatalog ?? true;
  const checked = refreshCatalog ? true : status.checked;
  const bin = findDevinBin();
  if (!bin) {
    status = {
      installed: false,
      configured: false,
      checked,
      detail: 'Devin CLI not found. Install the official Devin CLI, run `devin auth login`, then retry.',
    };
    return getDevinCliStatus();
  }
  const dir = await mkdtemp(join(tmpdir(), 'oms-devin-auth-'));
  try {
    const result = await runDevin(['auth', 'status'], { cwd: dir, timeoutMs: 10_000, signal });
    const configured = result.code === 0;
    if (configured && refreshCatalog) await refreshDevinModels(signal, dir).catch(() => undefined);
    status = {
      installed: true,
      configured,
      checked,
      detail: configured
        ? 'Signed in through the local Devin CLI'
        : 'Devin CLI is not signed in. Run `devin auth login` in another terminal, then retry.',
    };
  } catch (error) {
    status = {
      installed: true,
      configured: false,
      checked,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return getDevinCliStatus();
}

/**
 * Verifies the existing CLI login on demand for a session that selected a Devin model, so a fresh
 * process with a signed-in CLI can send its first prompt without a prior `/connect`. Only auth is
 * checked; catalog discovery stays an explicit operator action. A signed-out result is re-probed on
 * the next call so a login completed in another terminal is picked up.
 */
export async function ensureDevinCliAuth(signal?: AbortSignal): Promise<DevinCliStatus> {
  if (status.configured) return getDevinCliStatus();
  return inspectDevinCli(signal, { refreshCatalog: false });
}
