import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EDGE_CHECK_BRIEF } from '../packages/engine/src/runtime/edge-check.ts';
import { releaseVersion } from './release.ts';

const check = process.argv.includes('--check');
const root = new URL('../', import.meta.url);
const plugins = new URL('plugins/', root);
const sources = new URL('skills/', plugins);
const version = releaseVersion(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')));

function sync(path, content, mode) {
  const file = new URL(path, plugins);
  if (check) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
      console.error(`plugins/${path} is missing or out of date. Run node scripts/build-plugins.mjs.`);
      process.exitCode = 1;
    }
  } else {
    mkdirSync(new URL('.', file), { recursive: true });
    writeFileSync(file, content);
    if (mode !== undefined && process.platform !== 'win32') chmodSync(file, mode);
  }
}

sync('claude-code/hooks/edge-check-brief.json', JSON.stringify(EDGE_CHECK_BRIEF) + '\n');
const wrapper = readFileSync(new URL('bin/oms-mcp', plugins), 'utf8');
const license = readFileSync(new URL('LICENSE', root), 'utf8');
for (const [plugin, client] of [
  ['claude-code', 'claude-plugin'],
  ['codex', 'codex-plugin'],
]) {
  sync(`${plugin}/bin/oms-mcp`, wrapper.replace('#!/bin/sh\n', `#!/bin/sh\nexport OMS_CLIENT=${client}\n`), 0o755);
  sync(`${plugin}/bin/oms-pin`, version + '\n');
  sync(`${plugin}/LICENSE`, license);
  for (const skill of readdirSync(sources, { withFileTypes: true })) {
    if (!skill.isDirectory()) continue;
    const path = `${skill.name}/SKILL.md`;
    const variant = new URL(`${skill.name}/${plugin}.md`, sources);
    const content = readFileSync(existsSync(variant) ? variant : new URL(path, sources), 'utf8');
    sync(`${plugin}/skills/${path}`, content);
  }
}
