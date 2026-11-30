import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOnHost, type SandboxResult } from '@oms/sandbox';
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
      assert.equal(options.unsandboxed, true);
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

test('timeout kills the host build child, disposes the verifier and removes the private home', async (t) => {
  const f = fixture(t);
  let pid: number | undefined;
  let home: string | undefined;
  f.deps.runBuild = (options) => {
    home = options.env?.HOME;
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
