import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(new URL('../bin/oms-mcp', import.meta.url));
const hook = fileURLToPath(new URL('../hooks/bash-diagnosis.mjs', import.meta.url));
const pin = readFileSync(new URL('../bin/oms-pin', import.meta.url), 'utf8').trim();
const log = 'AnchorError: missing signer';
const stubOms = `#!/bin/sh
[ "$1 $2" = 'diagnose -' ] || exit 2
[ -f ./oms ] || exit 3
read -r header
read -r log
printf 'Diagnosis: %s' "${'$'}{log:-$header}"
`;

function fixture(t) {
  const bin = mkdtempSync(join(tmpdir(), 'oms-plugin-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  return {
    bin,
    add(name, source) {
      writeFileSync(join(bin, name), source, { mode: 0o755 });
    },
    run(command, args = [], input) {
      return spawnSync(command, args, { encoding: 'utf8', env: { PATH: bin, OMS_CLIENT: 'codex-plugin' }, input });
    },
  };
}

function event(f, overrides = {}) {
  const result = f.run(
    process.execPath,
    [hook],
    JSON.stringify({
      cwd: f.bin,
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'anchor test' },
      error: 'Exit code 1\n' + log,
      ...overrides,
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('Bash failures use installed OMS in the hook working directory and return event-specific context', (t) => {
  const f = fixture(t);
  f.add('oms', stubOms);
  for (const [name, target] of [
    ['PostToolUseFailure', { error: 'Exit code 1\n' + log }],
    ['PostToolUse', { tool_response: 'Exit code 1\n' + log }],
  ]) {
    for (const command of [
      'anchor test',
      'cargo build-sbf --arch v3',
      '/tools/solana program deploy',
      'surfpool start',
    ]) {
      const actual = event(f, { hook_event_name: name, tool_input: { command }, ...target });
      assert.deepEqual(JSON.parse(actual), {
        hookSpecificOutput: { hookEventName: name, additionalContext: 'Diagnosis: ' + log },
      });
    }
  }
});

test('successful, interrupted, or unrelated Bash results are silent', (t) => {
  const f = fixture(t);
  f.add('oms', stubOms);
  assert.equal(event(f, { hook_event_name: 'PostToolUse', tool_response: { stdout: '', stderr: log } }), '');
  assert.equal(event(f, { is_interrupt: true }), '');
  assert.equal(event(f, { error: 'Could not start Bash' }), '');
  for (const command of ['cargo test', 'echo "anchor test"', 'anchor-ls']) {
    assert.equal(event(f, { tool_input: { command } }), '');
  }
});

test('missing OMS or empty diagnosis is silent', (t) => {
  const f = fixture(t);
  assert.equal(event(f), '');
  f.add('oms', '#!/bin/sh\nexit 0\n');
  assert.equal(event(f), '');
});

test('Bash diagnosis context is capped at 2 KiB without splitting a character', (t) => {
  const f = fixture(t);
  f.add('oms', '#!/bin/sh\nprintf "%s" "x' + '🌊'.repeat(800) + '"\n');
  const { additionalContext } = JSON.parse(event(f)).hookSpecificOutput;
  assert.equal(additionalContext, 'x' + '🌊'.repeat(511));
  assert(Buffer.byteLength(additionalContext) <= 2048);
});

function installed(f, version) {
  f.add(
    'oms',
    `#!/bin/sh
if [ "$1" = --version ]; then printf '%s\\n' '${version}'; exit 0; fi
printf '%s %s\\n' "$OMS_CLIENT" "$*"
`,
  );
}

test('MCP wrapper chooses OMS at the pin or a newer version without requiring npx', (t) => {
  const f = fixture(t);
  installed(f, pin);
  assert.equal(f.run(wrapper).stdout, 'claude-plugin mcp\n');
  installed(f, '10.0.0');
  assert.equal(f.run(wrapper).stdout, 'claude-plugin mcp\n');
});

test('MCP wrapper uses only the pinned npm package for an old or same-version prerelease CLI', (t) => {
  const f = fixture(t);
  symlinkSync(process.execPath, join(f.bin, 'node'));
  f.add('npx', '#!/bin/sh\nprintf "%s %s\\n" "$OMS_CLIENT" "$*"\n');
  for (const version of ['0.0.1', pin + '-rc.1']) {
    installed(f, version);
    const result = f.run(wrapper);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `claude-plugin -y @barestate/oms@${pin} mcp\n`);
  }
});

test('MCP wrapper prints the installer and Node requirement only to stderr when unavailable', (t) => {
  const f = fixture(t);
  const absent = f.run(wrapper);
  assert.equal(absent.status, 1);
  assert.equal(absent.stdout, '');
  assert.match(absent.stderr, /Node >= 22\.19/);
  assert.match(absent.stderr, /curl -fsSL https:\/\/barestate\.xyz\/oms\/install \| sh/);
  symlinkSync(process.execPath, join(f.bin, 'node'));
  f.add('npx', '#!/bin/sh\nexit 7\n');
  const failed = f.run(wrapper);
  assert.equal(failed.status, 7);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr, absent.stderr);
});
