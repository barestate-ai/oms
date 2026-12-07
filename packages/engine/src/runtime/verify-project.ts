import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path';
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

/** Cargo and Anchor accept `./` before and `/` after a member glob; Node's matcher does not. */
function matchesMember(dir: string, globs: unknown): boolean {
  return (
    Array.isArray(globs) &&
    globs.some((glob) => {
      if (typeof glob !== 'string') return false;
      try {
        return matchesGlob(dir, glob.replace(/\/$/, '').replace(/^\.\//, ''));
      } catch {
        return false;
      }
    })
  );
}

/** The SBF artifact name Cargo emits: the lib target name, else the package name with dashes replaced. */
function artifactName(data: Record<string, any> | undefined): string | undefined {
  const name = data?.lib?.name ?? data?.package?.name;
  return typeof name === 'string' && /^[\w-]+$/.test(name) ? name.replaceAll('-', '_') : undefined;
}

function cargoPrograms(project: ProjectSnapshot): string[] {
  const root = project.files.find((file) => file.path === 'Cargo.toml')?.data;
  if (!root) return [];
  const workspace = root.workspace;
  return project.files.flatMap(({ path, data }) => {
    if (!data?.package || (path !== 'Cargo.toml' && !path.endsWith('/Cargo.toml'))) return [];
    const dir = dirname(path);
    if (dir !== '.' && (!matchesMember(dir, workspace?.members) || matchesMember(dir, workspace?.exclude))) return [];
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
    const name = artifactName(data);
    return name ? [name] : [];
  });
}

/**
 * Anchor programs: every name in Anchor.toml's [programs.*] tables, and every package in Anchor's workspace (its
 * [workspace] members and exclude, defaulting to programs/*), which Anchor builds even without a cluster address.
 */
function anchorPrograms(project: ProjectSnapshot): string[] {
  const anchor = project.files.find((file) => file.path === 'Anchor.toml')?.data;
  const named = Object.values((anchor?.programs ?? {}) as Record<string, unknown>).flatMap((table) =>
    table && typeof table === 'object' ? Object.keys(table) : [],
  );
  const workspace = anchor?.workspace as Record<string, unknown> | undefined;
  const members = Array.isArray(workspace?.members) && workspace.members.length ? workspace.members : ['programs/*'];
  const fromWorkspace = project.files.flatMap(({ path, data }) => {
    if (!path.endsWith('Cargo.toml') || !data?.package) return [];
    const dir = dirname(path);
    if (!matchesMember(dir, members) || matchesMember(dir, workspace?.exclude)) return [];
    const name = artifactName(data);
    return name ? [name] : [];
  });
  return [...named, ...fromWorkspace].filter(
    (name): name is string => typeof name === 'string' && /^[\w-]+$/.test(name),
  );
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

/** Every entry occupying a program key path, including a recovered link cleanup left behind after an interrupted run. */
function programKeypairEntries(root: string, names: string[]): string[] {
  const deploy = join(root, 'target', 'deploy');
  let staging: string[] = [];
  try {
    staging = readdirSync(deploy).flatMap((name) => (name.startsWith('.oms-verify-keys-') ? [join(deploy, name)] : []));
  } catch {}
  return [
    ...staging,
    ...names.flatMap((name) => {
      const path = join(deploy, `${name}-keypair.json`);
      return lstatSync(path, { throwIfNoEntry: false }) ? [path] : [];
    }),
  ];
}

const MAX_GIT_POINTER_BYTES = 1024 * 1024;

/** Text of a regular file Git would read (a link is followed, as Git does); anything else, or a file too big to trust, throws. */
function readGitPointer(path: string): string {
  const info = statSync(path);
  if (!info.isFile() || info.size > MAX_GIT_POINTER_BYTES) throw new Error(`${path} is not a Git pointer file`);
  return readFileSync(path, 'utf8');
}

/**
 * Git control paths that run code outside the sandbox later (hooks, config's fsmonitor and aliases): the project's own `.git`
 * even when it does not exist yet, any `.git` above it, and what each one resolves to (a link's target, the gitdir and
 * commondir a linked worktree's `.git` file names). A `.git` this cannot account for refuses verification rather than
 * leaving part of the control tree writable.
 */
function gitControlPaths(root: string): string[] {
  const paths = new Set<string>([join(root, '.git')]);
  for (let dir = root; ; dir = dirname(dir)) {
    const control = join(dir, '.git');
    if (lstatSync(control, { throwIfNoEntry: false })) {
      paths.add(control);
      const resolved = realpathSync(control);
      paths.add(resolved);
      if (!statSync(resolved).isDirectory()) {
        // Only a gitdir file sitting at `.git` itself is read; a link to some other file could be anything, a key included.
        if (!lstatSync(control).isFile())
          throw new Error(`${control} is a link to a file or a special file, not a Git directory or gitdir file`);
        const gitdir = /^gitdir: (.+)$/m.exec(readGitPointer(resolved))?.[1];
        if (!gitdir) throw new Error(`${control} is neither a Git directory nor a gitdir file`);
        const target = realpathSync(resolve(dirname(control), gitdir.trim()));
        paths.add(target);
        if (existsSync(join(target, 'commondir')))
          paths.add(realpathSync(resolve(target, readGitPointer(join(target, 'commondir')).trim())));
      }
    }
    if (dirname(dir) === dir) break;
  }
  return [...paths];
}

async function writeThrowawayKeypair(path: string): Promise<Buffer> {
  const { d, x } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.from(x!, 'base64url');
  await writeFile(path, JSON.stringify([...Buffer.from(d!, 'base64url'), ...publicKey]), {
    flag: 'wx',
    mode: 0o600,
  });
  return publicKey;
}

/** A throwaway keypair living in the private directory, linked into the checkout where the build and tests look for it. */
interface SeededKey {
  name: string;
  link: string;
  target: string;
  /** Identity of the link this run made, so cleanup never removes a link a developer put there instead. */
  identity: { dev: number; ino: number };
  /** Identity and modification time of the regular private file this run wrote. */
  targetIdentity: { dev: number; ino: number; mtimeMs: number };
  bytes: Buffer;
  publicKey: Buffer;
}

/** Programs whose keypairs the build would otherwise generate inside the checkout: the Cargo programs and Anchor's. */
function programNames(project: ProjectSnapshot, anchor: boolean): string[] {
  return [...new Set([...cargoPrograms(project), ...(anchor ? anchorPrograms(project) : [])])];
}

/**
 * The deploy directory a seeded key may go in. A `target` or `target/deploy` that is a link is refused before anything is
 * created: making directories through one would write outside the checkout.
 */
function deployDirectory(root: string): string {
  const target = join(root, 'target');
  const targetInfo = lstatSync(target, { throwIfNoEntry: false });
  if (targetInfo?.isSymbolicLink())
    throw new Error('target is a symbolic link; verification refuses to create or read program keys through it');
  if (targetInfo && !targetInfo.isDirectory()) throw new Error('target exists and is not a directory');
  const deploy = join(target, 'deploy');
  const deployInfo = lstatSync(deploy, { throwIfNoEntry: false });
  if (deployInfo?.isSymbolicLink())
    throw new Error('target/deploy is a symbolic link; verification refuses to create or read program keys through it');
  if (deployInfo && !deployInfo.isDirectory()) throw new Error('target/deploy exists and is not a directory');
  mkdirSync(deploy, { recursive: true });
  // A component swapped in between would have made mkdir write elsewhere: refuse rather than use that directory.
  if (realpathSync(deploy) !== deploy)
    throw new Error('target/deploy does not resolve to itself; verification refuses to use a linked directory');
  return deploy;
}

/**
 * Put a throwaway keypair, generated in the private directory, where each program's key would go. An entry that already
 * exists is never linked over, and only the links made here are ever cleaned up.
 */
async function seedThrowawayKeys(root: string, names: string[], privateDir: string, keys: SeededKey[]): Promise<void> {
  if (!names.length) return;
  const deploy = deployDirectory(root);
  for (const name of names) {
    const link = join(deploy, `${name}-keypair.json`);
    if (lstatSync(link, { throwIfNoEntry: false })) continue;
    const target = join(privateDir, `${name}-keypair.json`);
    const publicKey = await writeThrowawayKeypair(target);
    try {
      symlinkSync(target, link);
    } catch {
      await rm(target, { force: true });
      continue;
    }
    const info = lstatSync(link);
    const targetInfo = lstatSync(target);
    // Recorded before anything can fail, so cleanup also owns a key whose seeding is interrupted.
    keys.push({
      name,
      link,
      target,
      identity: { dev: info.dev, ino: info.ino },
      targetIdentity: { dev: targetInfo.dev, ino: targetInfo.ino, mtimeMs: targetInfo.mtimeMs },
      bytes: readFileSync(target),
      publicKey,
    });
  }
}

/** Whether child is strictly inside parent, compared as paths. */
function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * A private key is trusted only while the private directory is itself and the key is a regular file at its own path inside
 * it: no link, and no linked parent, so a sandboxed build cannot point cleanup somewhere else.
 */
function privateKeyFile(path: string, dir: string, identity?: { dev: number; ino: number }): boolean {
  try {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return false;
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || !inside(path, dir)) return false;
    if (identity && (info.dev !== identity.dev || info.ino !== identity.ino)) return false;
    return realpathSync(path) === path;
  } catch {
    return false;
  }
}

/** Read the exact private file this run wrote, without following a swapped link or opening a replacement inode. */
function readPrivateKey(key: SeededKey, privateDir: string): { bytes: Buffer; mtimeMs: number } | undefined {
  if (!privateKeyFile(key.target, privateDir, key.targetIdentity)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(key.target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.dev !== key.targetIdentity.dev ||
      info.ino !== key.targetIdentity.ino
    )
      return undefined;
    return { bytes: readFileSync(fd), mtimeMs: info.mtimeMs };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
}

const unchangedSeed = (key: SeededKey, current: { bytes: Buffer; mtimeMs: number }): boolean =>
  current.bytes.equals(key.bytes) && current.mtimeMs === key.targetIdentity.mtimeMs;

/** Whether the entry at the link path is still the exact link this run made (same inode, same target). */
function ownedLink(key: SeededKey): boolean {
  try {
    const info = lstatSync(key.link);
    return (
      info.isSymbolicLink() &&
      info.dev === key.identity.dev &&
      info.ino === key.identity.ino &&
      readlinkSync(key.link) === key.target
    );
  } catch {
    return false;
  }
}

/**
 * What the tests may open: each throwaway key by its private path and by its link, but only while the link is still ours
 * and the key is the unchanged regular file we wrote, so a developer's key saved there meanwhile is never opened.
 */
function openableThrowawayKeys(keys: SeededKey[], privateDir: string): string[] {
  return keys.flatMap((key) => {
    try {
      if (!ownedLink(key)) return [];
      const current = readPrivateKey(key, privateDir);
      return current && unchangedSeed(key, current) ? [key.link, key.target] : [];
    } catch {
      return [];
    }
  });
}

/** The public half of a Solana keypair file (64 bytes as a JSON array: 32 secret, then 32 public), or undefined. */
function keypairPublicKey(bytes: Buffer): Buffer | undefined {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(value) || value.length !== 64 || value.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return undefined;
    return Buffer.from(value.slice(32));
  } catch {
    return undefined;
  }
}

/**
 * After the build, every seeded key must still be the key the build was given: the program id is the keypair's public key,
 * and a build that wrote its own key would deploy to an address the tests were never prepared for.
 */
function replacedProgramKey(keys: SeededKey[], privateDir: string): string | undefined {
  for (const key of keys) {
    let current: Buffer | undefined;
    try {
      const state = ownedLink(key) ? readPrivateKey(key, privateDir) : undefined;
      current = state && unchangedSeed(key, state) ? state.bytes : undefined;
    } catch {
      current = undefined;
    }
    const programId = current && keypairPublicKey(current);
    if (!current || !programId?.equals(key.publicKey))
      return `The build did not keep the throwaway program key for ${key.name} (expected program id ${encodeBase58(key.publicKey)}); verification stopped before deploying or testing with a key it did not seed.`;
  }
  return undefined;
}

/** Move the saved private inode into the checkout. Moving, never copying, keeps a writer that is still open writing the key the user keeps. */
function preserveSavedKey(key: SeededKey, replaceLink: boolean): string | undefined {
  const deploy = dirname(key.link);
  try {
    if (!lstatSync(deploy).isDirectory() || realpathSync(deploy) !== deploy) return undefined;
  } catch {
    return undefined;
  }
  // The primary destination atomically replaces only the link this run made. If that is impossible, the fallback is a new
  // random name ending in -keypair.json: future verification refuses it and Seatbelt never opens it to project commands.
  if (replaceLink && ownedLink(key)) {
    try {
      renameSync(key.target, key.link);
      return key.link;
    } catch {}
  }
  const recovery = join(deploy, `${key.name}-recovered-${randomUUID()}-keypair.json`);
  try {
    renameSync(key.target, recovery);
    return recovery;
  } catch {
    return undefined;
  }
}

/**
 * Remove only the links this run made, and only while the private key is still our unchanged regular file. A key changed
 * through one of those links is first moved into the checkout as a regular file; if that move cannot be proven, the
 * private directory is retained rather than risking the only copy.
 */
function releaseThrowawayKeys(keys: SeededKey[], privateDir: string): { retained: boolean; preserved: string[] } {
  let retained = false;
  const preserved: string[] = [];
  for (const key of keys) {
    try {
      const owned = ownedLink(key);
      if (!privateKeyFile(key.target, privateDir, key.targetIdentity)) {
        if (owned) unlinkSync(key.link);
        if (lstatSync(key.target, { throwIfNoEntry: false })) retained = true;
        continue;
      }
      const current = readPrivateKey(key, privateDir);
      // Unreadable bytes cannot be proven to be the throwaway key. Recovery moves the inode, so it does not need to read them.
      if (!current || !unchangedSeed(key, current)) {
        const saved = preserveSavedKey(key, owned);
        if (!saved) {
          retained = true;
          continue;
        }
        preserved.push(saved);
        continue;
      }
      // Re-check right before unlinking: a developer may have replaced the entry while the key was read.
      if (ownedLink(key)) unlinkSync(key.link);
    } catch {
      // The key could not be proven ours and unchanged: keep it rather than risk a saved key.
      retained = true;
    }
  }
  return { retained, preserved };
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

const existingKeysBlocked = (keys: string[]) =>
  `target/deploy already holds program keypairs (${keys.map((key) => basename(key)).join(', ')}); verification never lets project code read keys the project already had.`;
const existingKeysRemedy =
  'Move those keypair files out of target/deploy (do not delete them; they are the only copy of those private keys), run verify so the build generates throwaway keys, then move them back. Or run the tests yourself in a terminal.';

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
  let keyDir: string | undefined;
  let seeded: SeededKey[] = [];
  let backend: VerifierBackend | undefined;
  let outcome: ProjectVerification = result('fail', ['Verification did not run.']);
  const runVerification = async (): Promise<ProjectVerification> => {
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
    // No project command may read a key the project already had, and one that could rename it (a custom verify command
    // included) could read it under another name. Verification never replaces the keys (a program would land at another
    // address) and never opens them: it asks the user to step aside.
    const existingKeys = programKeypairs(project.root);
    if (existingKeys.length) return result('fail', [existingKeysBlocked(existingKeys)], existingKeysRemedy);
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
    const protectedPaths = gitControlPaths(project.root);
    // Throwaway program keys come from a private staging directory on the deploy filesystem. Recovery can then move
    // their exact inode into the checkout (never copy it), even when the verifier's work directory is on another volume.
    const names = programNames(project, anchor);
    const privateDir = names.length
      ? join(deployDirectory(project.root), `.oms-verify-keys-${randomUUID()}`)
      : join(realpathSync(temp), 'keys');
    keyDir = privateDir;
    await mkdir(privateDir, { mode: 0o700 });
    const recoveredKeys = programKeypairEntries(project.root, names);
    await seedThrowawayKeys(project.root, names, privateDir, seeded);
    // Private, seeded and recovered keys stay read-only inside every sandbox, whatever their parent (temp) allows.
    const keyControl = [...new Set([privateDir, ...recoveredKeys, ...seeded.flatMap((key) => [key.link, key.target])])];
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
            protectedPaths: [...protectedPaths, ...keyControl],
            // Only the private throwaway keys linked in by this run.
            localProgramKeypairs: command ? undefined : openableThrowawayKeys(seeded, privateDir),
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
      protectedPaths: [...protectedPaths, ...keyControl],
      // The build must reuse the seeded keys, so it may read exactly them, and nothing else that looks like a key.
      localProgramKeypairs: openableThrowawayKeys(seeded, privateDir),
      signal,
      timeoutMs: remaining(),
    });
    if (build.timedOut) timeout.abort(timeoutReason);
    remaining();
    if (build.exitCode !== 0) return await commandFailure(project.root, 'Build', build, arch);
    const replacedKey = replacedProgramKey(seeded, privateDir);
    if (replacedKey)
      return result(
        'fail',
        [replacedKey],
        'Move the program key the build wrote out of target/deploy and run verify again; verification never deploys or tests with a key it did not seed.',
      );
    const test = (argv: string[]) =>
      backend!.sandbox.run(argv, { codeRoot: project.root, surfnetPort: surf.port, timeoutMs: remaining() });
    if (!anchor && !command) {
      for (const program of programs) {
        const artifact = join('target', 'deploy', program);
        const deploy = await test([
          'solana',
          '--url',
          rpc,
          '--keypair',
          wallet,
          'program',
          'deploy',
          `${artifact}.so`,
          '--program-id',
          `${artifact}-keypair.json`,
        ]);
        if (deploy.timedOut) timeout.abort(timeoutReason);
        remaining();
        if (deploy.exitCode !== 0) return await commandFailure(project.root, 'Deploy', deploy, undefined);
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
  };
  try {
    outcome = await runVerification();
  } catch (error) {
    const detail = clean(error instanceof Error ? error.message : String(error));
    const message = signal.reason instanceof Error ? signal.reason.message : 'Verification interrupted.';
    outcome = result('fail', signal.aborted ? [message] : [detail], noDiagnosis);
  } finally {
    const cleanupErrors: string[] = [];
    try {
      await backend?.dispose();
    } catch (error) {
      cleanupErrors.push(
        `Cleanup after verification failed: ${clean(error instanceof Error ? error.message : String(error))}`,
      );
    }
    let released: { retained: boolean; preserved: string[] };
    try {
      released = keyDir ? releaseThrowawayKeys(seeded, keyDir) : { retained: false, preserved: [] };
    } catch (error) {
      released = { retained: true, preserved: [] };
      cleanupErrors.push(
        `Program key cleanup failed: ${clean(error instanceof Error ? error.message : String(error))}`,
      );
    }
    try {
      if (keyDir && !released.retained) await rm(keyDir, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(
        `Program key staging cleanup failed: ${clean(error instanceof Error ? error.message : String(error))}`,
      );
    }
    try {
      if (temp) await rm(temp, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(
        `Verification work cleanup failed: ${clean(error instanceof Error ? error.message : String(error))}`,
      );
    }
    const notices: string[] = [];
    if (released.preserved.length)
      notices.push(
        `A program key saved during verification was preserved as a regular file at ${released.preserved.join(', ')}.`,
      );
    if (released.retained && keyDir)
      notices.push(
        `A program key saved during verification could not be moved into place; its private copy is kept at ${keyDir} so nothing is lost.`,
      );
    if (cleanupErrors.length || notices.length)
      outcome = { ...outcome, errors: [...outcome.errors, ...cleanupErrors, ...notices] };
    clearTimeout(timer);
  }

  return outcome;
}
