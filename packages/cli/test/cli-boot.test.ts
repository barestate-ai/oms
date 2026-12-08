import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completionScript } from '../src/completion.ts';
import { commandHelp } from '../src/help.ts';

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

// Records every file the CLI loads and prints the list as the last line of stderr.
const counter = `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({ load(url, context, next) { if (url.startsWith('file:')) loaded.push(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('\\n' + JSON.stringify(loaded) + '\\n'));`;

const withHooks = (hooks: string, args: string[]) =>
  spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, bin, ...args], {
    encoding: 'utf8',
  });

function run(args: string[]) {
  const result = withHooks(counter, args);
  const lines = result.stderr.trimEnd().split('\n');
  return { ...result, loaded: JSON.parse(lines.pop()!) as string[], stderr: lines.join('\n').trim() };
}

test('version, help and completion print their text without loading the agent', () => {
  const help = run(['--help']).stdout;
  assert.match(help, /^oms · Solana coding agent\n/);
  const cases: [string[], string, number][] = [
    [['--version'], `${version}\n`, 0],
    [['-v'], `${version}\n`, 0],
    [['version'], `${version}\n`, 0],
    [['-h'], help, 0],
    [['help'], help, 0],
    [['help', 'exec'], `${commandHelp('exec')}\n`, 0],
    [['exec', '--help'], `${commandHelp('exec')}\n`, 0],
    [['completion', 'bash'], `${completionScript('bash')}\n`, 0],
    [['help', 'advanced'], '', 0],
    [['exc'], '', 2],
  ];
  for (const [args, stdout, status] of cases) {
    const result = run(args);
    assert.equal(result.status, status, args.join(' '));
    if (stdout) assert.equal(result.stdout, stdout, args.join(' '));
    assert.ok(
      result.loaded.length <= 10,
      `${args.join(' ')} loaded ${result.loaded.length}:\n${result.loaded.join('\n')}`,
    );
    assert.ok(!result.loaded.some((url) => url.includes('/node_modules/') || url.endsWith('/engine/src/index.ts')));
  }
  assert.match(run(['help', 'advanced']).stdout, /^oms advanced commands\n/);
  assert.equal(run(['exc']).stderr, 'oms: unknown command "exc" · did you mean "oms exec"? · see oms --help');
});

test('a command file missing from the install still gets the repair hint, now that commands load lazily', () => {
  const missing = `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) { return next(specifier === './review.ts' ? './review-gone.ts' : specifier, context); } });`;
  const result = withHooks(missing, ['review']);
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `oms: this installation is incomplete; ${join('packages', 'cli', 'src', 'review-gone.ts')} is missing.\n` +
      'Reinstall the dependencies: npm ci --ignore-scripts\n',
  );
});
