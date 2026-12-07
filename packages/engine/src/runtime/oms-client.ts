import { readFileSync } from 'node:fs';

export function omsReleaseVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
  return manifest.releaseVersion ?? manifest.version;
}

export function omsClientHeader(): string {
  const client = process.env.OMS_CLIENT;
  return client === 'claude-plugin' || client === 'codex-plugin' ? client : `oms/${omsReleaseVersion()}`;
}
