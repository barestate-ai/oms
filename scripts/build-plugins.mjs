import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EDGE_CHECK_BRIEF } from '../packages/engine/src/runtime/edge-check.ts';
import { releaseVersion } from './release.ts';

const check = process.argv.includes('--check');
const root = new URL('../', import.meta.url);
const plugins = new URL('plugins/', root);
const sources = new URL('skills/', plugins);
const version = releaseVersion(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')));

function sync(path, content) {
  const file = new URL(path, plugins);
  if (check) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
      console.error(`plugins/${path} is missing or out of date. Run node scripts/build-plugins.mjs.`);
      process.exitCode = 1;
    }
  } else {
    mkdirSync(new URL('.', file), { recursive: true });
    writeFileSync(file, content);
  }
}

sync('claude-code/hooks/edge-check-brief.json', JSON.stringify(EDGE_CHECK_BRIEF) + '\n');
sync('claude-code/bin/oms-pin', version + '\n');
sync('claude-code/LICENSE', readFileSync(new URL('LICENSE', root), 'utf8'));
for (const skill of readdirSync(sources, { withFileTypes: true })) {
  if (!skill.isDirectory()) continue;
  const path = `${skill.name}/SKILL.md`;
  const content = readFileSync(new URL(path, sources), 'utf8');
  for (const plugin of ['claude-code', 'codex']) sync(`${plugin}/skills/${path}`, content);
}
