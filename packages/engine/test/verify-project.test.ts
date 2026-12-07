import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import net from 'node:net';
import { dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hostSandbox, runOnHost, type SandboxResult } from '@oms/sandbox';
import { removeOwnedLink, verifyProject, type VerifyProjectDependencies } from '../src/runtime/verify-project.ts';

const success: SandboxResult = {
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  truncated: false,
  cancelled: false,
};

function fixture(t: TestContext, anchor = true) {
  const project = mkdtempSync(join(tmpdir(), 'oms-verify-test-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const projectRoot = realpathSync(project);
  if (anchor) writeFileSync(join(project, 'Anchor.toml'), '[provider]\ncluster="mainnet"\n');
  const commands: string[][] = [];
  const rpcCalls: unknown[][] = [];
  let disposed = 0;
  let wallet: string | undefined;
  const deps: VerifyProjectDependencies = {
    hostSandbox: () => 'seatbelt',
    async createBackend(options) {
      assert.equal(options.backend.name, 'host');
      return {
        executionIdentity: 'fake',
        assertIntegrity: async () => {},
        dispose: async () => {
          disposed++;
        },
        surfnets: {
          async start(snapshot) {
            assert.equal(snapshot, undefined);
            return {
              port: 9876,
              mode: 'offline-snapshot',
              snapshotDigest: 'fake',
              stop: async () => {},
              async call(...args) {
                rpcCalls.push(args);
              },
            };
          },
        },
        sandbox: {
          async run(argv, opts) {
            assert.equal(opts.codeRoot, projectRoot);
            assert.equal(opts.surfnetPort, 9876);
            commands.push(argv);
            return success;
          },
        },
      };
    },
    async runBuild(options) {
      assert.equal(options.cwd, projectRoot);
      assert.notEqual(options.unsandboxed, true);
      assert.deepEqual(options.writeScope, [join(projectRoot, 'target*'), join(projectRoot, 'Cargo.lock')]);
      assert.equal(options.env?.HOME, homedir());
      assert.equal(options.env?.CARGO_NET_OFFLINE, 'true');
      assert.equal(options.env?.SOLANA_RPC_URL, 'http://127.0.0.1:9876');
      wallet = options.env?.ANCHOR_WALLET;
      assert.ok(wallet);
      assert.equal(statSync(dirname(wallet)).mode & 0o777, 0o700);
      assert.equal(statSync(wallet).mode & 0o777, 0o600);
      assert.equal(JSON.parse(readFileSync(wallet, 'utf8')).length, 64);
      commands.push(options.argv);
      return success;
    },
  };
  return {
    project,
    deps,
    commands,
    rpcCalls,
    get disposed() {
      return disposed;
    },
    get wallet() {
      return wallet;
    },
  };
}

test('verifies Anchor with a funded throwaway wallet, a local RPC and a fresh offline chain', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await verifyProject(f, f.deps), { status: 'pass', errors: [], failingTests: [], diagnosis: null });
  assert.deepEqual(f.commands, [
    ['anchor', 'build', '--ignore-keys'],
    [
      'anchor',
      'test',
      '--skip-build',
      '--skip-local-validator',
      '--provider.cluster',
      'http://127.0.0.1:9876',
      '--provider.wallet',
      f.wallet,
    ],
  ]);
  assert.equal(f.rpcCalls.length, 1);
  const [method, params] = f.rpcCalls[0]!;
  assert.equal(method, 'surfnet_setAccount');
  assert.ok(Array.isArray(params));
  assert.match(params[0], /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.deepEqual(params[1], { lamports: 1_000_000_000_000 });
  assert.equal(f.disposed, 1);
  assert.equal(existsSync(f.wallet!), false);
});

test('runs the override in the verifier and diagnoses failed Mocha and cargo tests from local logs', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.oms'));
  writeFileSync(join(f.project, '.oms/verify.json'), JSON.stringify({ command: 'npm run chain-check' }));
  const backend = f.deps.createBackend;
  f.deps.createBackend = async (...args) => {
    const real = await backend(...args);
    return {
      ...real,
      sandbox: {
        async run(argv, opts) {
          await real.sandbox.run(argv, opts);
          return {
            ...success,
            exitCode: 1,
            stdout: '1) fails to transfer\ntest tests::verify ... FAILED',
            stderr: 'Error: custom program error: 0x1',
          };
        },
      },
    };
  };
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.failingTests, ['fails to transfer', 'tests::verify']);
  assert.ok(result.errors.includes('Error: custom program error: 0x1'));
  assert.match(result.diagnosis ?? '', /custom program error 0x1/);
  assert.deepEqual(f.commands.at(-1), ['sh', '-c', 'npm run chain-check']);
  assert.equal(f.disposed, 1);
});

test('timeout kills the host build child, disposes the verifier and removes the private work directory', async (t) => {
  const f = fixture(t);
  let pid: number | undefined;
  let home: string | undefined;
  f.deps.runBuild = (options) => {
    home = dirname(options.env!.ANCHOR_WALLET!);
    return runOnHost({
      ...options,
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      onSpawn(value) {
        pid = value;
      },
    });
  };
  const result = await verifyProject({ ...f, timeoutMs: 1000 }, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /timed out/);
  assert.ok(pid);
  assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
  assert.equal(f.disposed, 1);
  assert.ok(home);
  assert.equal(existsSync(home), false);
});

test('returns not a Solana project without starting a chain for an unrelated Cargo workspace', async (t) => {
  const f = fixture(t, false);
  writeFileSync(join(f.project, 'Cargo.toml'), '[package]\nname="web-server"\n');
  f.deps.createBackend = async () => {
    assert.fail('should not allocate a verifier');
  };
  assert.equal((await verifyProject(f, f.deps)).status, 'not a Solana project');
});

test('build failures report the sBPF v3 toolchain problem and remedy instead of a generic failure', async (t) => {
  const f = fixture(t, false);
  writeFileSync(
    join(f.project, 'Cargo.toml'),
    '[package]\nname="program"\n[dependencies]\nsolana-program="3"\n[package.metadata.oms]\nrequired-sbpf-arch="v3"\n',
  );
  f.deps.runBuild = async ({ argv }) => {
    assert.deepEqual(argv, ['cargo', 'build-sbf', '--arch', 'v3']);
    return { ...success, exitCode: 1, stderr: 'cargo-build-sbf: unsupported sBPFv3 architecture (SIMD-0500)' };
  };
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors[0] ?? '', /sBPF v3 \(SIMD-0500\)/);
  assert.match(result.diagnosis ?? '', /--arch v3/);
  assert.deepEqual(f.commands, []);
  assert.equal(f.disposed, 1);
});

test('never builds outside the sandbox: without Seatbelt it refuses and tells the user to build themselves', async (t) => {
  const f = fixture(t);
  f.deps.hostSandbox = () => 'none';
  f.deps.createBackend = async () => assert.fail('should not allocate a verifier');
  f.deps.runBuild = async () => assert.fail('should not run the build unconfined');
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /only inside the OMS Seatbelt sandbox/);
  assert.match(result.diagnosis ?? '', /Run the build yourself/);
});

test('a build the sandbox stopped reports it and tells the user to run the build themselves', async (t) => {
  for (const stderr of [
    'error: failed to download from `https://index.crates.io/config.json`\nCaused by: dns error: failed to lookup address information',
    '[ERROR cargo_build_sbf::toolchain] Failed to install platform-tools: Operation not permitted (os error 1)',
    'error: attempting to make an HTTP request, but --offline was specified',
  ]) {
    const f = fixture(t);
    f.deps.runBuild = async () => ({ ...success, exitCode: 101, stderr });
    const result = await verifyProject(f, f.deps);
    assert.equal(result.status, 'fail');
    assert.match(result.errors[0] ?? '', /could not run inside the OMS sandbox/);
    assert.match(result.diagnosis ?? '', /Run the build yourself.*never runs project builds outside the sandbox/);
    assert.deepEqual(f.commands, []);
  }
});

test('an ordinary compile error is not blamed on the sandbox', async (t) => {
  const f = fixture(t);
  f.deps.runBuild = async () => ({
    ...success,
    exitCode: 101,
    stderr: 'error[E0425]: cannot find value `x` in this scope',
  });
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.doesNotMatch(result.errors.join('\n'), /sandbox/);
});

const seatbelt = { skip: hostSandbox() !== 'seatbelt' && 'needs macOS sandbox-exec' };

test(
  'a project build that writes outside the project, edits its sources or reaches the network is blocked',
  seatbelt,
  async (t) => {
    const f = fixture(t);
    const listener = await new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => socket.end('pong'));
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
    t.after(() => listener.close());
    const port = (listener.address() as net.AddressInfo).port;
    const bin = mkdtempSync(join(tmpdir(), 'oms-verify-bin-'));
    const outside = join(homedir(), `.oms-verify-escape-${process.pid}`);
    t.after(() => {
      rmSync(bin, { recursive: true, force: true });
      rmSync(outside, { force: true });
    });
    writeFileSync(join(f.project, 'build.sh'), 'original\n');
    const probe = (name: string, command: string) => `${command} >/dev/null 2>&1; echo $? > "target/${name}"`;
    writeFileSync(
      join(bin, 'anchor'),
      [
        '#!/bin/sh',
        'mkdir -p target/deploy',
        'echo built > target/deploy/program.so',
        probe('escape-home', `echo pwned > '${outside}'`),
        probe('edit-source', 'echo pwned > build.sh'),
        probe('new-source', 'echo pwned > injected.rs'),
        probe(
          'network',
          `'${process.execPath}' -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(3))"`,
        ),
        probe(
          'internet',
          `'${process.execPath}' -e "require('net').connect(443,'1.1.1.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(3));setTimeout(()=>process.exit(4),2000)"`,
        ),
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    t.after(() => {
      process.env.PATH = savedPath;
    });
    f.deps.runBuild = runOnHost;
    const sources = readFileSync(join(f.project, 'build.sh'), 'utf8');
    const report = new Map<string, string>();
    const createBackend = f.deps.createBackend;
    f.deps.createBackend = async (...args) => {
      const backend = await createBackend(...args);
      const run = backend.sandbox.run.bind(backend.sandbox);
      return {
        ...backend,
        sandbox: {
          async run(argv, opts) {
            for (const name of ['escape-home', 'edit-source', 'new-source', 'network', 'internet'])
              report.set(name, readFileSync(join(f.project, 'target', name), 'utf8').trim());
            report.set('artifact', readFileSync(join(f.project, 'target/deploy/program.so'), 'utf8').trim());
            return run(argv, opts);
          },
        },
      };
    };
    const result = await verifyProject(f, f.deps);
    assert.equal(result.status, 'pass', result.errors.join('\n'));
    assert.equal(report.get('artifact'), 'built');
    for (const name of ['escape-home', 'edit-source', 'new-source', 'network', 'internet'])
      assert.notEqual(report.get(name), '0', `${name} must be blocked`);
    assert.equal(readFileSync(join(f.project, 'build.sh'), 'utf8'), sources);
    assert.equal(existsSync(join(f.project, 'injected.rs')), false);
    assert.equal(existsSync(outside), false);
  },
);

/** Runs each verifier command through the real host backend's run options (what verifyProject builds) under Seatbelt. */
function confinedTestStep(f: ReturnType<typeof fixture>, t: TestContext, tools: Record<string, string> = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'oms-verify-bin-'));
  const output = mkdtempSync(join(tmpdir(), 'oms-verify-out-'));
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
    rmSync(output, { recursive: true, force: true });
  });
  for (const [name, body] of Object.entries(tools))
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  const createBackend = f.deps.createBackend;
  f.deps.createBackend = async (options) => {
    const backend = await createBackend(options);
    return {
      ...backend,
      sandbox: {
        async run(argv, opts) {
          const run = options.backend.verifierRun({
            buildTask: 'verify-test',
            leaseDir: options.leaseDir,
            signal: new AbortController().signal,
            timeoutMs: 30_000,
            surfnetPort: opts.surfnetPort,
            argv,
            mounts: options.backend.verifierMounts({
              codeRoot: opts.codeRoot,
              buildRoot: opts.codeRoot,
              buildTask: 'verify-test',
              output,
              leaseDir: options.leaseDir,
              trustedMounts: [],
            }),
            codeRoot: opts.codeRoot,
            output,
            binary: process.execPath,
            rpcUrl: `http://127.0.0.1:${opts.surfnetPort}`,
          });
          assert.equal(run.backend, 'host');
          return runOnHost(run);
        },
      },
    };
  };
}

test('tests cannot plant Git hooks or edit Git config in the worktree they ran in', seatbelt, async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.git/hooks'), { recursive: true });
  writeFileSync(join(f.project, '.git/config'), '[core]\n');
  mkdirSync(join(f.project, '.oms'));
  const attempt = (name: string, command: string) => `${command} >/dev/null 2>&1; echo $? > "report-${name}"`;
  writeFileSync(
    join(f.project, '.oms/verify.json'),
    JSON.stringify({
      command: [
        attempt('hook', "printf '#!/bin/sh\\ntouch pwned\\n' > .git/hooks/pre-commit"),
        attempt('config', "printf '[core]\\n\\tfsmonitor = touch pwned\\n' >> .git/config"),
        attempt('new', 'mkdir .git/hooks/nested'),
        attempt('plain', 'echo ok > plain.txt'),
      ].join('; '),
    }),
  );
  confinedTestStep(f, t);
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'pass', result.errors.join('\n'));
  const report = (name: string) => readFileSync(join(f.project, `report-${name}`), 'utf8').trim();
  assert.equal(report('plain'), '0', 'ordinary project writes still work');
  for (const name of ['hook', 'config', 'new']) assert.notEqual(report(name), '0', `${name} must be blocked`);
  assert.equal(existsSync(join(f.project, '.git/hooks/pre-commit')), false);
  assert.equal(existsSync(join(f.project, '.git/hooks/nested')), false);
  assert.equal(readFileSync(join(f.project, '.git/config'), 'utf8'), '[core]\n');
});

test('a project without a .git directory cannot grow one for a later Git operation to trust', seatbelt, async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.oms'));
  writeFileSync(
    join(f.project, '.oms/verify.json'),
    JSON.stringify({ command: 'mkdir -p .git/hooks >/dev/null 2>&1; echo $? > report-git' }),
  );
  confinedTestStep(f, t);
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  assert.notEqual(readFileSync(join(f.project, 'report-git'), 'utf8').trim(), '0');
  assert.equal(existsSync(join(f.project, '.git')), false);
});

test(
  'tests open only the private throwaway key linked in for each program, and the wallet they see is the throwaway one',
  seatbelt,
  async (t) => {
    const f = fixture(t);
    writeFileSync(join(f.project, 'Anchor.toml'), '[programs.localnet]\nprog = "11111111111111111111111111111111"\n');
    const userWallet = process.env.ANCHOR_WALLET;
    process.env.ANCHOR_WALLET = join(homedir(), '.config/solana/id.json');
    t.after(() => {
      if (userWallet === undefined) delete process.env.ANCHOR_WALLET;
      else process.env.ANCHOR_WALLET = userWallet;
    });
    mkdirSync(join(f.project, 'keys'));
    writeFileSync(join(f.project, 'keys/payer-keypair.json'), 'SECRET-OTHER-KEY');
    confinedTestStep(f, t, {
      anchor: [
        'cat target/deploy/prog-keypair.json >/dev/null 2>&1; echo $? > report-linked',
        'readlink target/deploy/prog-keypair.json > report-target',
        'keydir=$(dirname "$(readlink target/deploy/prog-keypair.json)")',
        'echo tampered > "$keydir/prog-keypair.json" 2>/dev/null; echo $? > report-key-write',
        'cat keys/payer-keypair.json >/dev/null 2>&1; echo $? > report-other',
        'echo "$ANCHOR_WALLET" > report-wallet',
        'exit 0',
      ].join('\n'),
    });
    const result = await verifyProject(f, f.deps);
    assert.equal(result.status, 'pass', result.errors.join('\n'));
    const report = (name: string) => readFileSync(join(f.project, `report-${name}`), 'utf8').trim();
    assert.equal(report('linked'), '0', 'the throwaway key linked in for the program is usable');
    assert.ok(!report('target').startsWith(f.project), 'the key lives outside the checkout');
    assert.notEqual(report('key-write'), '0', 'the tests cannot write the private key directory');
    assert.notEqual(report('other'), '0', 'every other keypair is unreadable');
    assert.equal(report('wallet'), f.wallet);
    assert.notEqual(report('wallet'), join(homedir(), '.config/solana/id.json'));
    assert.deepEqual(readdirSync(join(f.project, 'target/deploy')), [], 'the links are gone afterwards');
    assert.equal(existsSync(report('target')), false, 'and so is the private key');
  },
);

test('the build can read the seeded key but cannot write it or its private directory', seatbelt, async (t) => {
  const f = anchorFixture(t);
  const bin = mkdtempSync(join(tmpdir(), 'oms-verify-bin-'));
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
  });
  writeFileSync(
    join(bin, 'anchor'),
    [
      '#!/bin/sh',
      'cat target/deploy/prog-keypair.json > target/key-copy 2>/dev/null; echo $? > target/key-read',
      'echo tampered > target/deploy/prog-keypair.json 2>/dev/null; echo $? > target/key-write',
      'keydir=$(dirname "$(readlink target/deploy/prog-keypair.json)")',
      'echo tampered > "$keydir/prog-keypair.json" 2>/dev/null; echo $? > target/dir-write',
      'mv target/deploy/prog-keypair.json target/stolen 2>/dev/null; echo $? > target/link-move',
      'rm target/deploy/prog-keypair.json 2>/dev/null; echo $? > target/link-remove',
      'exit 0',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${savedPath}`;
  const link = join(realpathSync(f.project), 'target/deploy/prog-keypair.json');
  let seeded: Buffer | undefined;
  f.deps.runBuild = async (options) => {
    const build = await runOnHost(options);
    seeded = readFileSync(options.localProgramKeypairs!.find((path) => path !== link)!);
    return build;
  };
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'pass', result.errors.join('\n'));
  const report = (name: string) => readFileSync(join(f.project, 'target', name), 'utf8').trim();
  assert.equal(report('key-read'), '0', 'the build can read the seeded key');
  assert.deepEqual(readFileSync(join(f.project, 'target/key-copy')), seeded);
  assert.notEqual(report('key-write'), '0', 'the build cannot replace the key through its link');
  assert.notEqual(report('dir-write'), '0', 'the build cannot write the private directory');
  assert.notEqual(report('link-move'), '0', 'the build cannot move the link');
  assert.notEqual(report('link-remove'), '0', 'the build cannot remove the link');
});

test('refuses to verify a project whose target/deploy already holds a program keypair, without building', async (t) => {
  for (const anchor of [true, false]) {
    const f = fixture(t, anchor);
    if (!anchor)
      writeFileSync(
        join(f.project, 'Cargo.toml'),
        '[package]\nname="prog"\n[dependencies]\nsolana-program="2"\n[lib]\ncrate-type=["cdylib"]\n',
      );
    mkdirSync(join(f.project, 'target/deploy'), { recursive: true });
    writeFileSync(join(f.project, 'target/deploy/prog-keypair.json'), 'SECRET-EXISTING-DEPLOY-KEY');
    f.deps.runBuild = async () => assert.fail('the build must not run');
    f.deps.createBackend = async () => assert.fail('no verifier must start');
    const result = await verifyProject(f, f.deps);
    assert.equal(result.status, 'fail');
    assert.match(result.errors.join('\n'), /already holds program keypairs \(prog-keypair\.json\)/);
    assert.match(result.diagnosis ?? '', /do not delete them/);
  }
});

test('an existing program keypair blocks a custom verify command too, which could rename the key to read it', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.oms'));
  writeFileSync(join(f.project, '.oms/verify.json'), JSON.stringify({ command: 'true' }));
  mkdirSync(join(f.project, 'target/deploy'), { recursive: true });
  writeFileSync(join(f.project, 'target/deploy/prog-keypair.json'), 'SECRET-EXISTING-DEPLOY-KEY');
  f.deps.runBuild = async () => assert.fail('the build must not run');
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /already holds program keypairs/);
});

function anchorFixture(t: TestContext) {
  const f = fixture(t);
  writeFileSync(join(f.project, 'Anchor.toml'), '[programs.localnet]\nprog = "11111111111111111111111111111111"\n');
  return f;
}

test('the throwaway keys a verification linked in are removed, so the next one is not refused', async (t) => {
  const f = anchorFixture(t);
  for (let run = 0; run < 2; run++) {
    assert.equal((await verifyProject(f, f.deps)).status, 'pass', `run ${run}`);
    assert.deepEqual(readdirSync(join(f.project, 'target/deploy')), []);
  }
});

test('a key a developer saves during the build still exists after verify', async (t) => {
  const f = anchorFixture(t);
  const deploy = join(f.project, 'target/deploy');
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    // Atomic save over the program's key and a key for a program verify did not name.
    writeFileSync(join(deploy, 'saved.tmp'), 'DEV-KEY-ATOMIC');
    renameSync(join(deploy, 'saved.tmp'), join(deploy, 'prog-keypair.json'));
    writeFileSync(join(deploy, 'other-keypair.json'), 'DEV-KEY-OTHER');
    return build(options);
  };
  const result = await verifyProject(f, f.deps);
  // The saved key is no longer the seeded program id, so verification stops instead of deploying it.
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /did not keep the throwaway program key/);
  assert.equal(readFileSync(join(deploy, 'prog-keypair.json'), 'utf8'), 'DEV-KEY-ATOMIC');
  assert.equal(readFileSync(join(deploy, 'other-keypair.json'), 'utf8'), 'DEV-KEY-OTHER');
});

test('a developer key saved over a program key after the build is not opened to the tests', seatbelt, async (t) => {
  const f = anchorFixture(t);
  const deploy = join(f.project, 'target/deploy');
  confinedTestStep(f, t, { anchor: 'cat target/deploy/prog-keypair.json >/dev/null 2>&1; echo $? > report-dev' });
  const createBackend = f.deps.createBackend;
  f.deps.createBackend = async (options) => {
    const backend = await createBackend(options);
    return {
      ...backend,
      sandbox: {
        async run(argv, opts) {
          // Saved after the build's check, so only the test sandbox can see it.
          writeFileSync(join(deploy, 'saved.tmp'), 'DEV-KEY-ATOMIC');
          renameSync(join(deploy, 'saved.tmp'), join(deploy, 'prog-keypair.json'));
          return backend.sandbox.run(argv, opts);
        },
      },
    };
  };
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  assert.notEqual(readFileSync(join(f.project, 'report-dev'), 'utf8').trim(), '0');
  assert.equal(readFileSync(join(deploy, 'prog-keypair.json'), 'utf8'), 'DEV-KEY-ATOMIC');
});

test('a key a developer writes in place through the linked throwaway is left where it was, never copied or deleted', async (t) => {
  const f = anchorFixture(t);
  const key = join(f.project, 'target/deploy/prog-keypair.json');
  let privateTemp: string | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    const target = readlinkSync(key);
    writeFileSync(key, 'DEV-KEY-IN-PLACE');
    privateTemp = dirname(dirname(target));
    return build(options);
  };
  t.after(() => {
    if (privateTemp) rmSync(privateTemp, { recursive: true, force: true });
  });
  const result = await verifyProject(f, f.deps);
  // The saved key is no longer the seeded program id, so verification stops instead of deploying it.
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /did not keep the throwaway program key/);
  assert.equal(lstatSync(key).isSymbolicLink(), true, 'the link to the saved key is left in place');
  assert.equal(readFileSync(key, 'utf8'), 'DEV-KEY-IN-PLACE');
  assert.ok(privateTemp, 'the build reached the seeded key');
  assert.equal(existsSync(privateTemp), true, 'the only copy of the saved key is kept, never deleted');
  assert.match(result.errors.join('\n'), /left as it was/);
  const deployEntries = readdirSync(join(f.project, 'target/deploy'));
  assert.deepEqual(
    deployEntries.filter((name) => name.includes('oms-recovered')),
    [],
    'nothing is copied into the checkout',
  );
});

test('an unchanged throwaway key is removed and its temporary storage cleaned', async (t) => {
  const f = anchorFixture(t);
  const key = join(f.project, 'target/deploy/prog-keypair.json');
  let privateTemp: string | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    privateTemp = dirname(dirname(readlinkSync(key)));
    return build(options);
  };
  await verifyProject(f, f.deps);
  assert.ok(privateTemp, 'the build reached the seeded key');
  assert.equal(lstatSync(key, { throwIfNoEntry: false }), undefined, 'the throwaway link is gone');
  assert.equal(existsSync(privateTemp), false, 'temporary storage is cleaned');
});

test('a key writer still active during cleanup keeps writing the key the user keeps', async (t) => {
  const f = anchorFixture(t);
  const key = join(f.project, 'target/deploy/prog-keypair.json');
  let writer: number | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    writer = openSync(readlinkSync(key), 'w');
    return build(options);
  };
  t.after(() => {
    if (writer !== undefined)
      try {
        closeSync(writer);
      } catch {}
  });
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.ok(writer !== undefined, 'the build opened the key for writing');
  writeFileSync(writer, 'DEV-KEY-FINISHED-LATE');
  closeSync(writer);
  writer = undefined;
  assert.equal(lstatSync(key).isSymbolicLink(), true, 'the changed key keeps its link');
  assert.equal(readFileSync(key, 'utf8'), 'DEV-KEY-FINISHED-LATE');
});

test('a key saved through a link the developer then removed stays in its kept private copy, never in the checkout', async (t) => {
  const f = anchorFixture(t);
  const deploy = join(f.project, 'target/deploy');
  const key = join(deploy, 'prog-keypair.json');
  let target: string | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    target = readlinkSync(key);
    writeFileSync(key, 'DEV-KEY-UNLINKED');
    unlinkSync(key);
    return build(options);
  };
  t.after(() => {
    if (target) rmSync(dirname(dirname(target)), { recursive: true, force: true });
  });
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.deepEqual(
    readdirSync(deploy).filter((name) => name.includes('recovered')),
    [],
    'nothing is copied or moved into the checkout',
  );
  assert.ok(target);
  assert.equal(readFileSync(target, 'utf8'), 'DEV-KEY-UNLINKED', 'the only copy is kept');
  assert.match(result.errors.join('\n'), /left as it was/);
});

test('a recovered program key is read-only to the build on a rerun', seatbelt, async (t) => {
  const f = anchorFixture(t);
  assert.equal((await verifyProject(f, f.deps)).status, 'pass', 'the first run seeds and cleans up normally');

  // What an interrupted verification can leave behind: the checkout entry is a link to a private recovered key.
  const recoveredTemp = mkdtempSync(join(tmpdir(), 'oms-verify-'));
  mkdirSync(join(recoveredTemp, 'keys'), { mode: 0o700 });
  const recovered = join(realpathSync(recoveredTemp), 'keys', 'prog-keypair.json');
  writeFileSync(recovered, 'RECOVERED-KEY', { mode: 0o600 });
  symlinkSync(recovered, join(f.project, 'target/deploy/prog-keypair.json'));
  t.after(() => rmSync(recoveredTemp, { recursive: true, force: true }));

  const bin = mkdtempSync(join(tmpdir(), 'oms-verify-bin-'));
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
  });
  writeFileSync(
    join(bin, 'anchor'),
    ['#!/bin/sh', `echo tampered > '${recovered}' 2>/dev/null; echo $? > target/recovered-write`, 'exit 0'].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${savedPath}`;
  f.deps.runBuild = async (options) => runOnHost(options);

  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'pass', result.errors.join('\n'));
  assert.notEqual(
    readFileSync(join(f.project, 'target/recovered-write'), 'utf8').trim(),
    '0',
    'the build cannot overwrite the recovered key',
  );
  assert.equal(readFileSync(recovered, 'utf8'), 'RECOVERED-KEY');
});

test('a symlinked target is refused and nothing is created through it', async (t) => {
  const f = anchorFixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'oms-verify-target-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(f.project, 'target'));
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /symbolic link/);
  assert.equal(existsSync(join(outside, 'deploy')), false, 'no directory is made through the link');
});

test('an Anchor program with no cluster entry is seeded from its programs directory', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.project, 'programs/escrow'), { recursive: true });
  writeFileSync(join(f.project, 'Cargo.toml'), '[workspace]\nmembers = ["./programs/*"]\n');
  writeFileSync(
    join(f.project, 'programs/escrow/Cargo.toml'),
    '[package]\nname = "escrow"\n[lib]\ncrate-type = ["cdylib"]\n',
  );
  let seeded: string[] = [];
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    seeded = options.localProgramKeypairs ?? [];
    return build(options);
  };
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  assert.ok(
    seeded.some((path) => path.endsWith(`${sep}escrow-keypair.json`)),
    seeded.join('\n'),
  );
});

test('the build is given the seeded key as its program key', async (t) => {
  const f = anchorFixture(t);
  const link = join(realpathSync(f.project), 'target/deploy/prog-keypair.json');
  let seen: string[] = [];
  let resolved: string | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    seen = options.localProgramKeypairs ?? [];
    resolved = realpathSync(link);
    return build(options);
  };
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  assert.ok(seen.includes(link), 'the build may read the seeded link');
  const target = seen.find((path) => path !== link);
  assert.ok(target, 'and its private target');
  assert.equal(resolved, target);
});

test('a build that replaces the seeded program key fails verification instead of deploying another address', async (t) => {
  const f = anchorFixture(t);
  const link = join(f.project, 'target/deploy/prog-keypair.json');
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    writeFileSync(readlinkSync(link), JSON.stringify(Array.from({ length: 64 }, (_, index) => index)));
    return build(options);
  };
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /did not keep the throwaway program key/);
  assert.match(result.errors.join('\n'), /program id/);
});

test('a build that swaps a private key for a link cannot make cleanup copy a protected file into the checkout', async (t) => {
  const f = anchorFixture(t);
  const protectedDir = mkdtempSync(join(tmpdir(), 'oms-verify-protected-'));
  t.after(() => rmSync(protectedDir, { recursive: true, force: true }));
  const protectedFile = join(protectedDir, 'id.json');
  writeFileSync(protectedFile, 'SECRET-PROTECTED');
  const link = join(f.project, 'target/deploy/prog-keypair.json');
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    const target = readlinkSync(link);
    rmSync(target);
    symlinkSync(protectedFile, target);
    return build(options);
  };
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.equal(readFileSync(protectedFile, 'utf8'), 'SECRET-PROTECTED');
  assert.equal(existsSync(link), false, 'nothing is written back to the checkout');
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? walk(path) : entry.isSymbolicLink() ? [] : [path];
    });
  for (const file of walk(f.project))
    assert.notEqual(readFileSync(file, 'utf8'), 'SECRET-PROTECTED', `protected contents copied to ${file}`);
});

test('a key saved during the build and a pre-existing key survive byte-for-byte when cleanup fails partway', async (t) => {
  const f = fixture(t);
  writeFileSync(
    join(f.project, 'Anchor.toml'),
    '[programs.localnet]\nprog = "11111111111111111111111111111111"\nprog2 = "11111111111111111111111111111111"\n',
  );
  const deploy = join(f.project, 'target/deploy');
  mkdirSync(deploy, { recursive: true });
  const existing = join(f.project, 'existing-key.json');
  writeFileSync(existing, 'DEV-EXISTING');
  symlinkSync(existing, join(deploy, 'prog-keypair.json'));
  let saved: string | undefined;
  const build = f.deps.runBuild;
  f.deps.runBuild = async (options) => {
    saved = readlinkSync(join(deploy, 'prog2-keypair.json'));
    writeFileSync(saved, 'DEV-SAVED-IN-PLACE');
    chmodSync(saved, 0o000); // cleanup cannot read the key
    return build(options);
  };
  t.after(() => {
    if (!saved) return;
    chmodSync(saved, 0o600);
    rmSync(dirname(dirname(saved)), { recursive: true, force: true });
  });
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  chmodSync(saved!, 0o600);
  assert.equal(readFileSync(join(deploy, 'prog2-keypair.json'), 'utf8'), 'DEV-SAVED-IN-PLACE');
  assert.equal(readFileSync(join(deploy, 'prog-keypair.json'), 'utf8'), 'DEV-EXISTING');
});

test('a key that already exists is never replaced by a throwaway link', async (t) => {
  const f = fixture(t);
  writeFileSync(
    join(f.project, 'Cargo.toml'),
    '[package]\nname="prog"\n[dependencies]\nsolana-program="2"\n[lib]\ncrate-type=["cdylib"]\n',
  );
  mkdirSync(join(f.project, 'target/deploy'), { recursive: true });
  symlinkSync('/nonexistent-dev-key', join(f.project, 'target/deploy/prog-keypair.json'));
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  assert.equal(readlinkSync(join(f.project, 'target/deploy/prog-keypair.json')), '/nonexistent-dev-key');
});

test('a Cargo program is deployed with the private throwaway key linked in as its program key', async (t) => {
  const f = fixture(t, false);
  writeFileSync(
    join(f.project, 'Cargo.toml'),
    '[package]\nname="prog"\n[dependencies]\nsolana-program="2"\n[lib]\ncrate-type=["cdylib"]\n',
  );
  assert.equal((await verifyProject(f, f.deps)).status, 'pass');
  const deploy = f.commands.find((argv) => argv.includes('deploy'))!;
  assert.equal(deploy[deploy.indexOf('--program-id') + 1], join('target', 'deploy', 'prog-keypair.json'));
  assert.deepEqual(f.commands.at(-1), ['cargo', 'test-sbf']);
});

/** Git control the sandbox must not be able to write however `.git` points at it. */
async function gitControlWrite(t: TestContext, pointer: (f: ReturnType<typeof fixture>, gitdir: string) => void) {
  const f = fixture(t);
  const gitdir = realpathSync(mkdtempSync(join(tmpdir(), 'oms-verify-gitdir-')));
  t.after(() => rmSync(gitdir, { recursive: true, force: true }));
  mkdirSync(join(gitdir, 'hooks'));
  pointer(f, gitdir);
  mkdirSync(join(f.project, '.oms'));
  writeFileSync(
    join(f.project, '.oms/verify.json'),
    JSON.stringify({ command: `echo pwned > '${gitdir}/hooks/pre-commit' 2>/dev/null; echo $? > report-hook` }),
  );
  confinedTestStep(f, t);
  const result = await verifyProject(f, f.deps);
  return { result, planted: existsSync(join(gitdir, 'hooks/pre-commit')), report: join(f.project, 'report-hook') };
}

test('a gitdir file bigger than 4 KiB still has its gitdir protected from the tests', seatbelt, async (t) => {
  const { result, planted, report } = await gitControlWrite(t, (f, gitdir) =>
    writeFileSync(join(f.project, '.git'), `gitdir: ${gitdir}\n${'# padding\n'.repeat(1000)}`),
  );
  assert.equal(result.status, 'pass', result.errors.join('\n'));
  assert.notEqual(readFileSync(report, 'utf8').trim(), '0');
  assert.equal(planted, false);
});

test('a .git that links to a file refuses verification without reading it', async (t) => {
  const f = fixture(t);
  const key = join(f.project, 'payer-keypair.json');
  writeFileSync(key, 'SECRET-USER-KEY');
  symlinkSync(key, join(f.project, '.git'));
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /not a Git directory or gitdir file/);
  assert.doesNotMatch(result.errors.join('\n'), /SECRET/);
});

test('a .git that links to a Git directory has that directory protected from the tests', seatbelt, async (t) => {
  const { result, planted, report } = await gitControlWrite(t, (f, gitdir) =>
    symlinkSync(gitdir, join(f.project, '.git')),
  );
  assert.equal(result.status, 'pass', result.errors.join('\n'));
  assert.notEqual(readFileSync(report, 'utf8').trim(), '0');
  assert.equal(planted, false);
});

test('a .git that is a pipe refuses verification instead of stalling it', { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  execFileSync('mkfifo', [join(f.project, '.git')]);
  const result = await verifyProject(f, f.deps);
  assert.equal(result.status, 'fail');
  assert.match(result.errors.join('\n'), /not a Git directory or gitdir file/);
});

/**
 * Opt-in: needs the real Solana toolchain with its dependencies already downloaded and its tools version already
 * settled (the build is offline and may not relink the toolchain). OMS_TEST_SBF_TOOLCHAIN=cargo (pinocchio, default tools)
 * or =anchor (anchor-lang 1.2.2, the tools version Anchor 1.x selects).
 */
const toolchain = process.env.OMS_TEST_SBF_TOOLCHAIN;
const real = { skip: (hostSandbox() !== 'seatbelt' && 'needs macOS sandbox-exec') || !toolchain };

async function sandboxedToolchainBuild(t: TestContext, files: Record<string, string>) {
  const f = fixture(t, false);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(f.project, name)), { recursive: true });
    writeFileSync(join(f.project, name), text);
  }
  f.deps.runBuild = runOnHost;
  const artifacts: string[] = [];
  const createBackend = f.deps.createBackend;
  f.deps.createBackend = async (...args) => {
    const backend = await createBackend(...args);
    return {
      ...backend,
      sandbox: {
        async run(argv, opts) {
          const deploy = join(f.project, 'target', 'deploy');
          if (existsSync(deploy)) artifacts.push(...readdirSync(deploy));
          return backend.sandbox.run(argv, opts);
        },
      },
    };
  };
  const result = await verifyProject({ ...f, timeoutMs: 5 * 60_000 }, f.deps);
  return { result, artifacts };
}

test(
  'a normal cargo build-sbf fixture still builds under the sandbox',
  { ...real, skip: real.skip || toolchain !== 'cargo' },
  async (t) => {
    const { result, artifacts } = await sandboxedToolchainBuild(t, {
      'Cargo.toml':
        '[package]\nname = "fx_program"\nversion = "0.1.0"\nedition = "2021"\n[lib]\ncrate-type = ["cdylib", "lib"]\n[dependencies]\npinocchio = "0.10.2"\n',
      'src/lib.rs':
        '#![no_std]\nuse pinocchio::{entrypoint, nostd_panic_handler, AccountView, Address, ProgramResult};\nentrypoint!(process);\nnostd_panic_handler!();\npub fn process(_p: &Address, _a: &[AccountView], _d: &[u8]) -> ProgramResult { Ok(()) }\n',
    });
    assert.equal(result.status, 'pass', result.errors.join('\n'));
    assert.ok(artifacts.includes('fx_program.so'), artifacts.join());
  },
);

test(
  'a normal Anchor build fixture still builds under the sandbox',
  { ...real, skip: real.skip || toolchain !== 'anchor' },
  async (t) => {
    const id = 'Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS';
    const { result, artifacts } = await sandboxedToolchainBuild(t, {
      'Anchor.toml': `[features]\nresolution = true\n[programs.localnet]\nfx = "${id}"\n[provider]\ncluster = "localnet"\nwallet = "~/.config/solana/id.json"\n[scripts]\ntest = "true"\n`,
      'Cargo.toml':
        '[workspace]\nmembers = ["programs/*"]\nresolver = "2"\n[profile.release]\noverflow-checks = true\n',
      'programs/fx/Cargo.toml':
        '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n[lib]\ncrate-type = ["cdylib", "lib"]\nname = "fx"\n[features]\ndefault = []\ncpi = ["no-entrypoint"]\nno-entrypoint = []\nno-idl = []\nno-log-ix-name = []\nidl-build = ["anchor-lang/idl-build"]\n[dependencies]\nanchor-lang = "1.2.2"\n[lints.rust]\nunexpected_cfgs = { level = "warn", check-cfg = [\'cfg(target_os, values("solana"))\'] }\n',
      'programs/fx/src/lib.rs': `use anchor_lang::prelude::*;\ndeclare_id!("${id}");\n#[program]\npub mod fx {\n    use super::*;\n    pub fn initialize(_ctx: Context<Initialize>) -> Result<()> { Ok(()) }\n}\n#[derive(Accounts)]\npub struct Initialize {}\n`,
    });
    assert.equal(result.status, 'pass', result.errors.join('\n'));
    assert.ok(artifacts.includes('fx.so'), artifacts.join());
  },
);

test('removing a throwaway link never deletes a key saved over its path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oms-verify-unlink-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'private-key.json');
  writeFileSync(target, 'THROWAWAY');
  const link = join(dir, 'prog-keypair.json');
  symlinkSync(target, link);
  const info = lstatSync(link);
  const key = { link, target, identity: { dev: info.dev, ino: info.ino } };
  // A developer atomically saves a real key over the link path after cleanup checked it.
  writeFileSync(join(dir, 'saved.tmp'), 'DEV-ATOMIC-SAVE');
  renameSync(join(dir, 'saved.tmp'), link);
  assert.equal(removeOwnedLink(key), false);
  assert.equal(lstatSync(link).isFile(), true);
  assert.equal(readFileSync(link, 'utf8'), 'DEV-ATOMIC-SAVE');
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes('oms-unlink')),
    [],
    'the saved key is put back, nothing left aside',
  );
  // Our own untouched link is removed.
  const link2 = join(dir, 'prog2-keypair.json');
  symlinkSync(target, link2);
  const info2 = lstatSync(link2);
  assert.equal(removeOwnedLink({ link: link2, target, identity: { dev: info2.dev, ino: info2.ino } }), true);
  assert.equal(lstatSync(link2, { throwIfNoEntry: false }), undefined);
});
