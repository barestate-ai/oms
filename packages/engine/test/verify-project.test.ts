import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hostSandbox, runOnHost, type SandboxResult } from '@oms/sandbox';
import { verifyProject, type VerifyProjectDependencies } from '../src/runtime/verify-project.ts';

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
