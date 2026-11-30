import { readFileSync, writeFileSync } from 'node:fs';
import { EDGE_CHECK_BRIEF } from '../packages/engine/src/runtime/edge-check.ts';

const file = new URL('../plugins/claude-code/hooks/edge-check-brief.json', import.meta.url);
const content = JSON.stringify(EDGE_CHECK_BRIEF) + '\n';
if (process.argv.includes('--check')) {
  if (readFileSync(file, 'utf8') !== content) {
    console.error('The plugin edge-check brief is out of date. Run node scripts/build-plugins.mjs.');
    process.exitCode = 1;
  }
} else {
  writeFileSync(file, content);
}
