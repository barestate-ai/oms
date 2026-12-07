import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, accessSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const repo = new URL('../../../', import.meta.url);
const read = (file) => readFileSync(new URL(file, repo), 'utf8');
const json = (file) => JSON.parse(read(file));

test('the repo marketplace exposes the Codex plugin and its versioned stdio server', () => {
  const marketplace = json('.agents/plugins/marketplace.json');
  const entry = marketplace.plugins.find(({ name }) => name === 'oh-my-sol');
  assert.ok(entry);
  assert.deepEqual(entry.source, { source: 'local', path: './plugins/codex' });
  assert.equal(entry.policy.installation, 'AVAILABLE');
  const manifest = json('plugins/codex/plugin.json');
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, entry.name);
  assert.equal(manifest.version, json('package.json').releaseVersion);
  assert.equal(read('plugins/codex/bin/oms-pin').trim(), manifest.version);
  assert.equal(manifest.license, 'MIT');
  assert.equal(read('plugins/codex/LICENSE'), read('LICENSE'));
  const mcp = json('plugins/codex/mcp.json');
  assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.deepEqual(mcp.mcpServers.oms, { type: 'stdio', command: './bin/oms-mcp' });
  const wrapper = new URL('plugins/codex/bin/oms-mcp', repo);
  accessSync(wrapper, constants.X_OK);
  assert.equal(spawnSync('sh', ['-n', wrapper.pathname]).status, 0);
  assert.match(read('plugins/codex/bin/oms-mcp'), /^export OMS_CLIENT=codex-plugin$/m);
});

test('Codex packages all five skills and prove-it declares and requires OMS MCP', () => {
  const skills = readdirSync(new URL('plugins/codex/skills/', repo)).sort();
  assert.deepEqual(skills, ['oms-handoff', 'prove-it', 'solana-docs', 'solana-errors', 'solana-toolchain']);
  for (const skill of skills) {
    assert.match(read(`plugins/codex/skills/${skill}/SKILL.md`), new RegExp(`^---\\nname: ${skill}\\ndescription: .+`));
  }
  assert.match(
    read('plugins/codex/skills/prove-it/agents/openai.yaml'),
    /^dependencies:\n  tools:\n    - type: "mcp"\n      value: "oms"$/m,
  );
  const proveIt = read('plugins/codex/skills/prove-it/SKILL.md');
  assert.match(proveIt, /call the Oh My Sol `verify` MCP tool/);
  assert.match(proveIt, /at most two fix-and-rerun attempts/);
  assert.match(proveIt, /report that plainly/);
});
