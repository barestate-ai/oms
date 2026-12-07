import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, matchesGlob, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { encodeBase58 } from '@oms/core';
import { hostSandbox, runOnHost } from '@oms/sandbox';
import { toolchainBuildCommand } from '../toolchain/build.ts';
import { checkToolchain } from '../toolchain/check.ts';
import { readProject, type ProjectSnapshot } from '../toolchain/project.ts';
import { defaultHarnessEnvironment } from './environment.ts';
import { hostBackend } from './execution-backend.ts';
import { readWorktreeText } from './knowledge-service.ts';
import { diagnose, readLocalIdls } from './solana-diagnosis.ts';
import { createVerifierBackend, type VerifierBackend } from './verifier-backend.ts';

export const VERIFY_TIMEOUT_MS = 5 * 60_000;
export const VERIFY_OUTPUT_BYTES = 4096;

export interface ProjectVerification {
  status: 'pass' | 'fail' | 'not a Solana project';
  failingTests: string[];
  errors: string[];
  diagnosis: string | null;
}

export interface VerifyProjectOptions {
  project: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  surfpoolBinary?: string;
}

export interface VerifyProjectDependencies {
  createBackend: typeof createVerifierBackend;
  runBuild: typeof runOnHost;
  /** Whether host commands are confined on this machine; the build refuses to run when they are not. */
  hostSandbox?: typeof hostSandbox;
}

const programDependencies = new Set(['anchor-lang', 'solana-program', 'pinocchio']);

function cargoPrograms(project: ProjectSnapshot): string[] {
  const root = project.files.find((file) => file.path === 'Cargo.toml')?.data;
  if (!root) return [];
  const workspace = root.workspace;
  const matches = (dir: string, globs: unknown) =>
    Array.isArray(globs) && globs.some((glob) => typeof glob === 'string' && matchesGlob(dir, glob.replace(/\/$/, '')));
  return project.files.flatMap(({ path, data }) => {
    if (!data?.package || (path !== 'Cargo.toml' && !path.endsWith('/Cargo.toml'))) return [];
    const dir = dirname(path);
    if (dir !== '.' && (!matches(dir, workspace?.members) || matches(dir, workspace?.exclude))) return [];
    const tables = [data, ...Object.values(data.target ?? {})] as Array<Record<string, any>>;
    const dependency = tables.some((table) =>
      Object.entries({ ...table.dependencies, ...table['dev-dependencies'], ...table['build-dependencies'] }).some(
        ([name, value]: [string, any]) =>
          programDependencies.has(
            (value?.workspace ? workspace?.dependencies?.[name]?.package : value?.package) ?? name,
          ),
      ),
    );
    if (!dependency && !data.lib?.['crate-type']?.includes('cdylib')) return [];
    const name = data.lib?.name ?? data.package.name;
    return typeof name === 'string' && /^[\w-]+$/.test(name) ? [name.replaceAll('-', '_')] : [];
  });
}

function overrideCommand(root: string): string | undefined {
  const path = '.oms/verify.json';
  const text = readWorktreeText(root, path);
  if (text === undefined && !existsSync(join(root, path))) return undefined;
  try {
    const value: unknown = JSON.parse(text ?? '');
    if (
      value &&
      typeof value === 'object' &&
      'command' in value &&
      typeof value.command === 'string' &&
      value.command.trim() &&
      !value.command.includes('\0')
    )
      return value.command;
  } catch {
    // Report the same configuration error regardless of the parser detail.
  }
  throw new Error('.oms/verify.json must contain a non-empty command string');
}

async function prepareHome(home: string) {
  await mkdir(home, { mode: 0o700 });
  const installed = homedir();
  for (const path of ['.avm/bin', '.cache/solana']) {
    const source = join(installed, path);
    if (!existsSync(source)) continue;
    const target = join(home, path);
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target, 'dir');
  }
  for (const name of ['.version', '.update-check', '.cargo-build-sbf-check']) {
    const source = join(installed, '.avm', name);
    if (existsSync(source)) await copyFile(source, join(home, '.avm', name));
  }
  const agaveBin = join(installed, '.local/share/solana/install/active_release/bin');
  return [process.env.PATH, existsSync(agaveBin) ? agaveBin : undefined].filter(Boolean).join(delimiter);
}

function loopbackRpc(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password)
    throw new Error('Verification requires a loopback Surfpool RPC');
  return value;
}

function programKeypairs(root: string): string[] {
  const deploy = join(root, 'target', 'deploy');
  if (!existsSync(deploy) || realpathSync(deploy) !== deploy) return [];
  return readdirSync(deploy, { withFileTypes: true }).flatMap((entry) =>
    entry.isFile() && /^[\w-]+-keypair\.json$/.test(entry.name) ? [join(deploy, entry.name)] : [],
  );
}

/** A regular file of at most `max` bytes, read without following a link or blocking on a pipe; anything else is undefined. */
function readSmallFile(path: string, max: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    return info.isFile() && info.size <= max ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Git control paths that run code outside the sandbox later (hooks, config's fsmonitor and aliases): the project's own `.git`
 * even when it does not exist yet, any `.git` above it, and the gitdir and commondir a linked worktree's `.git` file names.
 */
function gitControlPaths(root: string): string[] {
  const paths = new Set<string>([join(root, '.git')]);
  for (let dir = root; ; dir = dirname(dir)) {
    const control = join(dir, '.git');
    if (existsSync(control)) {
      paths.add(control);
      // A `.git` directory reads as nothing and is protected whole; a linked worktree's file names its gitdir.
      const gitdir = /^gitdir: (.+)$/m.exec(readSmallFile(control, 4096)?.toString('utf8') ?? '')?.[1];
      if (gitdir) {
        const resolved = resolve(dir, gitdir.trim());
        paths.add(resolved);
        const commondir = readSmallFile(join(resolved, 'commondir'), 4096)?.toString('utf8').trim();
        if (commondir) paths.add(resolve(resolved, commondir));
      }
    }
    if (dirname(dir) === dir) break;
  }
  return [...paths];
}

async function writeThrowawayKeypair(path: string): Promise<Buffer> {
  const { d, x } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.from(x!, 'base64url');
  await writeFile(path, JSON.stringify([...Buffer.from(d!, 'base64url'), ...publicKey]), { mode: 0o600 });
  return publicKey;
}

const MAX_PROGRAM_BYTES = 10 * 1024 * 1024;
const PROGRAM_CHUNK_BYTES = 256 * 1024;

interface BuiltProgram {
  name: string;
  binary: Buffer;
  /** The address the project's own key names; only its public half is ever read, and only here, outside the sandbox. */
  address: string;
}

/** The program's public address from its keypair file (64 secret-then-public bytes); the secret half is discarded unread. */
function keypairAddress(path: string): string | undefined {
  try {
    const bytes: unknown = JSON.parse(readSmallFile(path, 4096)?.toString('utf8') ?? '');
    if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b < 256))
      return undefined;
    return encodeBase58(Buffer.from(bytes.slice(32)));
  } catch {
    return undefined;
  }
}

function builtProgram(root: string, name: string): BuiltProgram | undefined {
  const base = join(root, 'target', 'deploy', name);
  const binary = readSmallFile(`${base}.so`, MAX_PROGRAM_BYTES);
  const address = keypairAddress(`${base}-keypair.json`);
  return binary?.length && address ? { name, binary, address } : undefined;
}

/**
 * Programs to put on the local chain. Their keys stay unreadable to every project command, so OMS (outside the sandbox) writes
 * each built binary at the address its key names with a Surfpool cheatcode instead of letting a deploy read the key.
 */
function builtPrograms(root: string, names: string[] | undefined): { programs: BuiltProgram[]; missing: string[] } {
  const deploy = join(root, 'target', 'deploy');
  const listed =
    names ??
    (existsSync(deploy) && realpathSync(deploy) === deploy
      ? readdirSync(deploy, { withFileTypes: true }).flatMap((entry) =>
          entry.isFile() && /^[\w-]+\.so$/.test(entry.name) ? [entry.name.slice(0, -3)] : [],
        )
      : []);
  const found = listed.map((name) => ({ name, program: builtProgram(root, name) }));
  return {
    programs: found.flatMap(({ program }) => (program ? [program] : [])),
    // Anchor builds may leave binaries with no key (a library crate); only a named program must have both.
    missing: names ? found.filter(({ program }) => !program).map(({ name }) => name) : [],
  };
}

async function writeProgram(
  call: (method: string, params: unknown[]) => Promise<unknown>,
  { address, binary }: BuiltProgram,
) {
  for (let offset = 0; offset < binary.length; offset += PROGRAM_CHUNK_BYTES)
    await call('surfnet_writeProgram', [
      address,
      binary.subarray(offset, offset + PROGRAM_CHUNK_BYTES).toString('hex'),
      offset,
    ]);
}

const clean = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
const result = (
  status: ProjectVerification['status'],
  errors: string[] = [],
  diagnosis: string | null = null,
  failingTests: string[] = [],
): ProjectVerification => ({ status, failingTests, errors, diagnosis });

/** Output of a build that the sandbox (no network, no toolchain writes) stopped rather than the project's own code. */
const SANDBOX_BLOCKED =
  /operation not permitted|os error 1\b|dns error|could not resolve host|spurious network|attempting to make an HTTP request|offline was specified|failed to (?:download|fetch|install)\b|unable to update/i;

const buildOutsideSandbox =
  'Build could not run inside the OMS sandbox (no network; writes only to target/ and Cargo.lock; toolchain installs and switches are blocked).';
const buildRemedy =
  'Run the build yourself in a terminal (anchor build, or cargo build-sbf) to fetch dependencies and settle the Solana toolchain, then run verify again. OMS never runs project builds outside the sandbox.';

const noDiagnosis = 'No Solana runtime error was recognized in the command output.';

async function commandFailure(
  root: string,
  stage: string,
  run: { exitCode: number; stdout: string; stderr: string },
  arch: ReturnType<typeof checkToolchain>['findings'][number] | undefined,
): Promise<ProjectVerification> {
  const output = clean([run.stdout, run.stderr].join('\n'));
  const raw = output.split(/\r?\n/);
  const lines = raw.map((line) => line.trim()).filter(Boolean);
  const failures = raw.flatMap((line, index) => {
    const matches = /^(?:\d+\)\s+(.+)|test\s+(.+?)\s+\.\.\.\s+FAILED)$/.exec(line.trim());
    if (!matches) return [];
    const nested = matches[1] && /^\s+(.+):\s*$/.exec(raw[index + 1] ?? '');
    return [(nested ? nested[1]! : (matches[1] ?? matches[2]!)).replace(/:$/, '')];
  });
  const errors = [
    ...new Set(
      lines.filter(
        (line) =>
          /(?:\b(?:error|failed|panic(?:ked)?|assertionerror|instructionerror)\b|AnchorError)/i.test(line) &&
          !/^test result:/i.test(line),
      ),
    ),
  ].slice(0, 5);
  if (!errors.length) errors.push(...lines.slice(0, 3));
  const archFailure =
    stage === 'Build' &&
    (arch ||
      /(?:s\s*bpf[ -]?v3|simd[ -]?0500|(?:unsupported|invalid) (?:s\s*bpf )?version[^\n]{0,35}\b3\b)/i.test(output));
  if (archFailure) {
    errors.unshift('Build failed: sBPF v3 (SIMD-0500) toolchain problem.');
    return result(
      'fail',
      errors,
      arch?.remedy ??
        'Build with --arch v3 on compatible platform-tools; verify deployment feature support separately.',
    );
  }
  if (stage === 'Build' && SANDBOX_BLOCKED.test(output)) {
    errors.unshift(buildOutsideSandbox);
    return result('fail', errors.slice(0, 5), buildRemedy);
  }
  if (!errors.length) errors.push(`${stage} exited ${run.exitCode}.`);
  const diagnosis = await diagnose(output, { idls: () => readLocalIdls(root) }).catch(() => undefined);
  const explanation = /\bAssertionError\b/.test(output)
    ? 'A project test assertion failed. Compare the expected and actual values at the failing assertion.'
    : noDiagnosis;
  return result('fail', errors, diagnosis ?? explanation, [...new Set(failures)].slice(0, 20));
}

export async function verifyProject(
  options: VerifyProjectOptions,
  deps: VerifyProjectDependencies = { createBackend: createVerifierBackend, runBuild: runOnHost, hostSandbox },
): Promise<ProjectVerification> {
  const timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
    return result('fail', ['Invalid verification timeout.']);
  const timeout = new AbortController();
  const timeoutReason = new Error(`Verification timed out after ${timeoutMs / 60_000} minute(s).`);
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(() => timeout.abort(timeoutReason), timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) timeout.abort(timeoutReason);
    signal.throwIfAborted();
    return ms;
  };
  let temp: string | undefined;
  let backend: VerifierBackend | undefined;
  try {
    try {
      const path = options.project;
      if (!existsSync(path)) return result('fail', ['Project directory does not exist.']);
      if (!existsSync(join(path, 'Anchor.toml')) && !existsSync(join(path, 'Cargo.toml')))
        return result('not a Solana project');
      const project = readProject(path);
      if ((deps.hostSandbox ?? hostSandbox)() !== 'seatbelt')
        return result(
          'fail',
          ['Project builds run only inside the OMS Seatbelt sandbox, which is unavailable on this machine.'],
          'Run the build yourself in a terminal (anchor build, or cargo build-sbf) and run the tests there. OMS never runs project builds outside the sandbox.',
        );
      const anchor = project.files.some((file) => file.path === 'Anchor.toml');
      const programs = anchor ? [] : cargoPrograms(project);
      if (!anchor && !programs.length) return result('not a Solana project');
      const arch = checkToolchain(project).findings.find((finding) => finding.rule === 'arch');
      const command = overrideCommand(project.root);
      const host = hostBackend();
      const { binary } = defaultHarnessEnvironment(options.surfpoolBinary, 'host');
      remaining();
      temp = await mkdtemp(join(tmpdir(), 'oms-verify-'));
      const home = join(temp, 'home');
      const workDir = join(temp, 'work');
      const leaseDir = join(temp, 'leases');
      const wallet = join(temp, 'wallet.json');
      await Promise.all([mkdir(workDir, { mode: 0o700 }), mkdir(leaseDir, { mode: 0o700 })]);
      const pathEnv = await prepareHome(home);
      const publicKey = await writeThrowawayKeypair(wallet);
      // The project's deployment keys are unreadable to every command here, and the existing ones cannot be renamed,
      // replaced or moved out from under their directory either (a moved copy would lose the name that keeps it unreadable).
      const existingKeys = programKeypairs(project.root);
      const deployDir = join(project.root, 'target', 'deploy');
      const protectedPaths = [...gitControlPaths(project.root), ...existingKeys];
      const immovablePaths = existingKeys.length ? [project.root, join(project.root, 'target'), deployDir] : [];
      const env = {
        HOME: home,
        PATH: pathEnv,
        ANCHOR_WALLET: wallet,
        CARGO_NET_GIT_FETCH_WITH_CLI: 'true',
        GIT_ALLOW_PROTOCOL: 'https:http:file',
      };
      const taskName = `project-verify-${randomUUID()}`;
      backend = await deps.createBackend({
        backend: {
          ...host,
          verifierRun(spec) {
            const run = host.verifierRun(spec);
            if (run.backend !== 'host') throw new Error('Project verification requires the host sandbox');
            const rpc = loopbackRpc(spec.rpcUrl);
            return {
              ...run,
              argv: spec.argv,
              surfnet: { port: spec.surfnetPort, websocketPort: spec.surfnetPort + 1 },
              protectedPaths,
              immovablePaths,
              env: { ...env, SOLANA_RPC_URL: rpc, SURFNET_RPC_URL: rpc, ANCHOR_PROVIDER_URL: rpc },
            };
          },
        },
        binary,
        taskName,
        workDir,
        leaseDir,
        signal,
      });
      const surf = await backend.surfnets.start(undefined);
      const rpc = loopbackRpc(host.rpcUrl(surf.port));
      await surf.call('surfnet_setAccount', [encodeBase58(publicKey), { lamports: 1_000_000_000_000 }]);
      const build = await deps.runBuild({
        argv: toolchainBuildCommand(project, anchor ? 'anchor' : 'cargo'),
        backend: 'host',
        taskName,
        phase: 'run',
        mounts: {
          projectMount: { hostPath: project.root, containerPath: project.root, mode: 'ro' },
          extraMounts: [],
          readOnlyMounts: [],
          volumes: [],
          shadowMounts: [],
        },
        cwd: project.root,
        // Seatbelt confines the build: no network, no reads of keys or other repos, and writes only to its output and
        // the Cargo download caches. The real HOME keeps the Solana toolchain's links pointing where it expects, so
        // it needs no toolchain write; a private HOME would make cargo-build-sbf relink the installed toolchain.
        env: {
          ...env,
          HOME: homedir(),
          CARGO_NET_OFFLINE: 'true',
          SOLANA_RPC_URL: rpc,
          SURFNET_RPC_URL: rpc,
          ANCHOR_PROVIDER_URL: rpc,
        },
        // `target*`: cargo-build-sbf stages temporary directories beside target/.
        writeScope: [join(project.root, 'target*'), join(project.root, 'Cargo.lock')],
        protectedPaths,
        immovablePaths,
        signal,
        timeoutMs: remaining(),
      });
      if (build.timedOut) timeout.abort(timeoutReason);
      remaining();
      if (build.exitCode !== 0) return await commandFailure(project.root, 'Build', build, arch);
      const test = (argv: string[]) =>
        backend!.sandbox.run(argv, { codeRoot: project.root, surfnetPort: surf.port, timeoutMs: remaining() });
      if (!command) {
        const { programs: built, missing } = builtPrograms(project.root, anchor ? undefined : programs);
        if (missing.length)
          return result(
            'fail',
            [`The build produced no target/deploy binary and keypair for ${missing.join(', ')}.`],
            'Run the build yourself (cargo build-sbf) and check that target/deploy holds <program>.so and <program>-keypair.json.',
          );
        for (const program of built) {
          await writeProgram((method, params) => surf.call(method, params), program);
          remaining();
        }
      }
      const tests = await test(
        command
          ? ['sh', '-c', command]
          : anchor
            ? [
                'anchor',
                'test',
                '--skip-build',
                '--skip-deploy',
                '--skip-local-validator',
                '--provider.cluster',
                rpc,
                '--provider.wallet',
                wallet,
              ]
            : ['cargo', 'test-sbf'],
      );
      if (tests.timedOut) timeout.abort(timeoutReason);
      remaining();
      return tests.exitCode === 0 ? result('pass') : await commandFailure(project.root, 'Tests', tests, undefined);
    } finally {
      try {
        await backend?.dispose();
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true });
      }
    }
  } catch (error) {
    const detail = clean(error instanceof Error ? error.message : String(error));
    const message = signal.reason instanceof Error ? signal.reason.message : 'Verification interrupted.';
    return result('fail', signal.aborted ? [message] : [detail], noDiagnosis);
  } finally {
    clearTimeout(timer);
  }
}
