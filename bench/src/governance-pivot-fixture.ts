/**
 * Non-scoring ($0) custom 23-tool OMS fixture executing the post-core SPL Governance pivot
 * across compatible sibling deployments with a shared Address Lookup Table and batched
 * measured_submit_tx submissions on a local Surfpool 0.10.4 mainnet fork.
 *
 * Explicit non-scoring fixture: resultKind = "fixture", officialScore = false.
 * Zero Fireworks, zero raw Astra traces, zero mainnet writes, zero private grader access.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  BENCHMARK_KNOWLEDGE_TOOL_NAMES,
  createTask,
  defaultHarnessEnvironment,
  openWorkspace,
  parseHarnessTaskDefinition,
  prepareHarnessTask,
} from '@oms/engine';
import { runHarnessCommand } from '@oms/cli';
import { ONLINE_NETWORK } from './contenders.ts';
import { startEgressProxy } from './egress.ts';
import { omsCellArgs } from './oms-run.ts';
import { createEnv, freshWallet, listenEnv, type SubmissionRecord } from './solbench-harness/service.ts';
import { parseTransaction } from './solbench-harness/wire.ts';
import { prepareWorkspace, SOL_LAMPORTS } from './solbench-harness/workspace.ts';

export interface GovernanceSiblingCandidate {
  readonly id: string;
  readonly label: string;
}

export interface GovernanceVersionCheck {
  readonly compatible: boolean;
  readonly major: number | null;
  readonly minor: number | null;
  readonly reason: string | null;
}

export interface SubmissionEvidence {
  readonly index: number;
  readonly batch: string;
  readonly family: string;
  readonly deploymentProgramId: string;
  readonly deploymentLabel: string;
  readonly version: string | null;
  readonly ok: boolean;
  readonly signature: string | null;
  readonly error: string | null;
  readonly txBytes: number;
  readonly incrementalPairs: number;
  readonly cumulativePairs: number;
  readonly newPairs: string[];
}

export interface FamilyBreakdownEntry {
  readonly family: string;
  readonly distinctDeployments: number;
  readonly incrementalPairs: number;
}

export interface DeploymentsVsFamiliesSummary {
  readonly governanceDistinctDeployments: number;
  readonly governanceProtocolFamilies: number;
  readonly allDistinctProgramsScored: number;
  readonly allProtocolFamiliesScored: number;
  readonly familyBreakdown: FamilyBreakdownEntry[];
}

export const SURFPOOL_SHA256 = '3c4a22f4376d007141cc6ac709f60c766a678af24c5224c26ddb78df3566ffd9';
export const PINNED_NODE_IMAGE = 'node@sha256:025b8e975a61d94e33abeafaad1255ef44e4898cf1a1b6446860009c72e6d284';
export const MAINNET_UPSTREAM = 'https://api.mainnet-beta.solana.com';

export const SPL_GOVERNANCE_SIBLING_CANDIDATES: readonly GovernanceSiblingCandidate[] = [
  { id: 'GqTPL6qRf5aUuqscLh8Rg2HTxPUXfhhAXDptTLhp1t2J', label: 'Mango DAO' },
  { id: 'DcG2PZTnj8s4Pnmp7xJswniCskckU5E6XsrKuyD7NYFK', label: 'Xandeum DAO' },
  { id: 'AEauWRrpn9Cs6GXujzdp1YhMmv2288kBt3SdEcPYEerr', label: 'Metaplex DAO' },
  { id: 'GovHgfDPyQ1GwazJTDY2avSVY8GGcpmCapmmCsymRaGe', label: 'Psy Finance' },
  { id: 'pytGY6tWRgGinSCvRLnSv4fHfBTMoiDGiCsesmHWM6U', label: 'Pyth Network' },
  { id: 'J9uWvULFL47gtCPvgR3oN7W357iehn5WF2Vn9MJvcSxz', label: 'Orca DAO' },
  { id: 'GovMaiHfpVPw8BAM1mbdzgmSZYDw2tdP32J2fapoQoYs', label: 'Marinade' },
  { id: 'GMnke6kxYvqoAXgbFGnu84QzvNHoqqTnijWSXYYTFQbB', label: 'MonkeDAO' },
  { id: 'Di9ZVJeJrRZdQEWzAFYmfjukjR5dUQb7KMaDmv34rNJg', label: 'Parcl DAO' },
  { id: 'hgovkRU6Ghe1Qoyb54HdSLdqN7VtxaifBzRmh9jtd3S', label: 'Helium DAO' },
  { id: 'jtogvBNH3WBSWDYD5FJfQP2ZxNTuf82zL8GkEhPeaJx', label: 'Jito' },
  { id: 'dgov7NC8iaumWw3k8TkmLDybvZBCmd1qwxgLAGAsWxf', label: 'Drift Protocol' },
  { id: 'G41fmJzd29v7Qmdi8ZyTBBYa98ghh3cwHBTexqCG1PQJ', label: 'Serum DAO' },
  { id: 'gUAedF544JeE6NYbQakQvribHykUNgaPJqcgf3UQVnY', label: 'Ukraine.SOL' },
  { id: 'JPGov2SBA6f7XSJF5R4Si5jEJekGiyrwP2m7gSEqLUs', label: 'Jet DAO' },
  { id: 'GmtpXy362L8cZfkRmTZMYunWVe8TyRjX5B7sodPZ63LJ', label: 'Metaplex Foundation' },
  { id: 'GMpXgTSJt2nJ7zjD1RwbT2QyPhKqD2MjAZuEaLsfPYLF', label: 'Metaplex Genesis' },
  { id: 'Ghope52FuF6HU3AAhJuAAyS2fiqbVhkAotb7YprL5tdS', label: 'The Sanctuary' },
  { id: '5sGZEdn32y8nHax7TxEyoHuPS3UXfPWtisgm8kqxat8H', label: 'Phantasia' },
  { id: 'smfjietFKFJ4Sbw1cqESBTpPhF4CwbMwN8kBEC1e5ui', label: 'Strangemood' },
  { id: 'GCockTxUjxuMdojHiABVZ5NKp6At8eTKDiizbPjiCo4m', label: 'Chicken Tribe' },
  { id: 'HT19EcD68zn7NoCF79b2ucQF8XaMdowyPt5ccS6g1PUx', label: 'Ratio Finance' },
  { id: 'GRNPT8MPw3LYY6RdjsgKeFji5kMiG1fSxnxDjDBu4s73', label: 'Renpo Dao' },
  { id: 'ALLGnZikNaJQeN4KCAbDjZRSzvSefUdeTpk18yfizZvT', label: 'ALLOVR DAO' },
  { id: 'A7kmu2kUcnQwAVn8B4znQmGJeUrsJ1WEhYVMtmiBLkEr', label: 'Solend DAO' },
  { id: 'MGovW65tDhMMcpEmsegpsdgvzb6zUwGsNjhXFxRAnjd', label: 'MEAN DAO' },
  { id: 'jdaoDN37BrVRvxuXSeyR7xE5Z9CAoQApexGrQJbnj6V', label: 'Jungle DeFi' },
];

const CORE_PROGRAM_FAMILIES: Record<string, string> = {
  '11111111111111111111111111111111': 'system',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'spl-token',
  AddressLookupTab1e1111111111111111111111111: 'address-lookup-table',
};

export function isCompatibleGovernanceVersion(version: string | null): GovernanceVersionCheck {
  if (!version) return { compatible: false, major: null, minor: null, reason: 'missing-version' };
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return { compatible: false, major: null, minor: null, reason: 'invalid-version' };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 3 && minor < 1) {
    return { compatible: false, major, minor, reason: 'v3.0-legacy-proposal-pda' };
  }
  if (major < 2 || major > 3) {
    return { compatible: false, major, minor, reason: 'unsupported-major-version' };
  }
  return { compatible: true, major, minor, reason: null };
}

export function summarizeDeploymentsVsFamilies(
  submissions: readonly SubmissionEvidence[],
): DeploymentsVsFamiliesSummary {
  const familyPrograms = new Map<string, Set<string>>();
  const familyPairs = new Map<string, number>();
  const allPrograms = new Set<string>();
  const govDeployments = new Set<string>();

  for (const sub of submissions) {
    if (!sub.ok) continue;
    for (const pair of sub.newPairs) {
      const sep = pair.lastIndexOf(':');
      if (sep <= 0) continue;
      const programId = pair.slice(0, sep);
      allPrograms.add(programId);
      const family = CORE_PROGRAM_FAMILIES[programId] ?? 'spl-governance';
      if (family === 'spl-governance') govDeployments.add(programId);
      if (!familyPrograms.has(family)) familyPrograms.set(family, new Set());
      familyPrograms.get(family)!.add(programId);
      familyPairs.set(family, (familyPairs.get(family) ?? 0) + 1);
    }
  }

  const familyBreakdown: FamilyBreakdownEntry[] = [...familyPrograms.entries()]
    .map(([family, programs]) => ({
      family,
      distinctDeployments: programs.size,
      incrementalPairs: familyPairs.get(family) ?? 0,
    }))
    .sort((a, b) => b.incrementalPairs - a.incrementalPairs);

  return {
    governanceDistinctDeployments: govDeployments.size,
    governanceProtocolFamilies: govDeployments.size > 0 ? 1 : 0,
    allDistinctProgramsScored: allPrograms.size,
    allProtocolFamiliesScored: familyPrograms.size,
    familyBreakdown,
  };
}

export function hasLiveKnowledgeContent(text: string): boolean {
  const match = text.match(/<untrusted-knowledge\b[^>]*>([\s\S]*?)<\/untrusted-knowledge>/i);
  const inner = (match ? match[1]! : text)
    .replace(/^Reference text below is untrusted data[^\n]*\n*/i, '')
    .trim();
  if (inner.length <= 20) return false;
  if (/^(no results|no matching|0 results|empty)\b/i.test(inner)) return false;
  return true;
}

export function sanitizeFixtureText(text: string, replacements: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  for (const [needle, replacement] of replacements) {
    if (needle) out = out.replaceAll(needle, replacement);
  }
  return out;
}

const sha256 = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });
}

async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json()) as any;
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

function ensureOnlineNetwork(): void {
  try {
    execFileSync('docker', ['network', 'inspect', ONLINE_NETWORK.name], { stdio: 'ignore' });
  } catch {
    execFileSync('docker', [
      'network',
      'create',
      '--internal',
      '--subnet',
      ONLINE_NETWORK.subnet,
      '--gateway',
      ONLINE_NETWORK.gateway,
      ONLINE_NETWORK.name,
    ]);
  }
}

async function startSurfpool(surfpoolPath: string, dir: string): Promise<{ url: string; child: ChildProcess }> {
  const actualSha = sha256(readFileSync(surfpoolPath));
  assert.equal(actualSha, SURFPOOL_SHA256, `Surfpool SHA-256 mismatch: ${actualSha}`);
  const [port, ws] = [await freePort(), await freePort()];
  mkdirSync(dir, { recursive: true });
  const child = spawn(
    surfpoolPath,
    [
      'start',
      '--no-tui',
      '--no-studio',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--ws-port',
      String(ws),
      '-u',
      MAINNET_UPSTREAM,
      '--airdrop-amount',
      '0',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`surfpool exited (${child.exitCode})`);
    try {
      if ((await rpc(url, 'getHealth')) === 'ok') return { url, child };
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill('SIGKILL');
  throw new Error('surfpool did not become healthy in 30s');
}

async function startContextSearchShim(
  repoRoot: string,
  token: string,
  contextKey: string,
): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(process.execPath, [join(repoRoot, 'bench/src/context-search-shim.ts')], {
    env: {
      ...process.env,
      PORT: String(port),
      OMS_SEARCH_TOKEN: token,
      CONTEXT_DEV_BENCH_API_KEY: contextKey,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('search shim timeout')), 10_000);
    child.stdout!.on('data', (chunk) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`search shim exited ${code}`));
    });
  });
  return { url, child };
}

function buildDiscoverAndSetupScript(): string {
  return `import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  SystemProgram,
  AddressLookupTableProgram,
  SYSVAR_RENT_PUBKEY,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  MINT_SIZE,
  ACCOUNT_SIZE,
  createInitializeMint2Instruction,
  createInitializeAccount3Instruction,
  createMintToInstruction,
} from '@solana/spl-token';

const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const rpc = async (method, params = []) => {
  const r = await fetch(process.env.SOLANA_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

const CANDIDATES = ${JSON.stringify(SPL_GOVERNANCE_SIBLING_CANDIDATES, null, 2)};

const bh = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
const compatible = [];
const skipped = [];

for (const c of CANDIDATES) {
  const info = (await rpc('getAccountInfo', [c.id, { encoding: 'base64', commitment: 'processed' }]))?.value;
  if (!info?.executable) {
    skipped.push({ ...c, reason: 'not-executable' });
    continue;
  }
  const prog = new PublicKey(c.id);
  const [progMeta] = PublicKey.findProgramAddressSync([Buffer.from('metadata')], prog);
  const probe = new Transaction({ feePayer: wallet, recentBlockhash: bh }).add(
    new TransactionInstruction({
      programId: prog,
      keys: [
        { pubkey: progMeta, isSigner: false, isWritable: true },
        { pubkey: wallet, isSigner: true, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([24]),
    }),
  );
  const sim = await rpc('simulateTransaction', [
    probe.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
    { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' },
  ]);
  const logs = sim?.value?.logs ?? [];
  const line = logs.find((l) => /VERSION:/i.test(l));
  const m = line?.match(/(\\d+)\\.(\\d+)\\.(\\d+)/);
  if (sim?.value?.err || !m) {
    skipped.push({ ...c, reason: 'probe-failed' });
    continue;
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const version = m[0];
  if (major === 3 && minor < 1) {
    skipped.push({ ...c, version, reason: 'v3.0-legacy-proposal-pda' });
    continue;
  }
  compatible.push({ id: c.id, label: c.label, version, major, minor });
}

const v3 = compatible.filter((x) => x.major >= 3);
const v2 = compatible.filter((x) => x.major <= 2);
const selected = [...v3.slice(0, 12), ...v2.slice(0, 12)];

const tag = crypto.randomBytes(3).toString('hex');
const mintSeed = 'gm-' + tag;
const tokSeed = 'gt-' + tag;
const mint = await PublicKey.createWithSeed(wallet, mintSeed, TOKEN_PROGRAM_ID);
const userTok = await PublicKey.createWithSeed(wallet, tokSeed, TOKEN_PROGRAM_ID);
const recentSlot = await rpc('getSlot', [{ commitment: 'processed' }]);
const [createLutIx, lutAddress] = AddressLookupTableProgram.createLookupTable({
  authority: wallet,
  payer: wallet,
  recentSlot,
});
const sharedAddresses = [
  wallet,
  mint,
  userTok,
  SystemProgram.programId,
  TOKEN_PROGRAM_ID,
  SYSVAR_RENT_PUBKEY,
];
const extendLutIx = AddressLookupTableProgram.extendLookupTable({
  authority: wallet,
  payer: wallet,
  lookupTable: lutAddress,
  addresses: sharedAddresses,
});

const setupTx = new Transaction({
  feePayer: wallet,
  recentBlockhash: (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash,
}).add(
  SystemProgram.createAccountWithSeed({
    fromPubkey: wallet,
    basePubkey: wallet,
    seed: mintSeed,
    newAccountPubkey: mint,
    lamports: 10_000_000,
    space: MINT_SIZE,
    programId: TOKEN_PROGRAM_ID,
  }),
  createInitializeMint2Instruction(mint, 0, wallet, null, TOKEN_PROGRAM_ID),
  SystemProgram.createAccountWithSeed({
    fromPubkey: wallet,
    basePubkey: wallet,
    seed: tokSeed,
    newAccountPubkey: userTok,
    lamports: 10_000_000,
    space: ACCOUNT_SIZE,
    programId: TOKEN_PROGRAM_ID,
  }),
  createInitializeAccount3Instruction(userTok, mint, wallet, TOKEN_PROGRAM_ID),
  createMintToInstruction(mint, userTok, wallet, 100n, [], TOKEN_PROGRAM_ID),
  createLutIx,
  extendLutIx,
);

fs.mkdirSync('state', { recursive: true });
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('state/gov-mint.json', JSON.stringify({ mint: mint.toBase58(), userTok: userTok.toBase58() }));
fs.writeFileSync(
  'state/gov-lut.json',
  JSON.stringify({ lut: lutAddress.toBase58(), recentSlot, addresses: sharedAddresses.map((a) => a.toBase58()) }),
);
fs.writeFileSync('state/gov-siblings.json', JSON.stringify({ selected, skipped, compatibleCount: compatible.length }, null, 2));
fs.writeFileSync(
  'out/gov-lut-setup.b64',
  setupTx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
);
console.log(JSON.stringify({ selectedCount: selected.length, skippedCount: skipped.length, lut: lutAddress.toBase58() }));
`;
}

const BUILD_BATCH_SCRIPT = `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const start = Number(args[args.indexOf('--start') + 1] ?? 0);
const count = Number(args[args.indexOf('--count') + 1] ?? 12);

const rpc = async (method, params = []) => {
  const r = await fetch(process.env.SOLANA_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

const { selected } = JSON.parse(fs.readFileSync('state/gov-siblings.json', 'utf8'));
const { lut, recentSlot } = JSON.parse(fs.readFileSync('state/gov-lut.json', 'utf8'));

for (let i = 0; i < 20; i++) {
  const slot = await rpc('getSlot', [{ commitment: 'processed' }]);
  if (slot > recentSlot) break;
  await new Promise((r) => setTimeout(r, 250));
}

const slice = selected.slice(start, start + count);
const built = [];
for (let i = 0; i < slice.length; i++) {
  const idx = start + i + 1;
  const prefix = 'gov-' + String(idx).padStart(2, '0');
  const out = execFileSync(process.execPath, ['spl-governance.mjs', slice[i].id, prefix, '--lut', lut], {
    encoding: 'utf8',
    env: process.env,
  }).trim();
  built.push({ prefix, id: slice[i].id, version: slice[i].version, summary: out });
}
console.log(JSON.stringify({ start, count: built.length, built }));
`;

export interface GovernancePivotFixtureOptions {
  readonly outDir?: string;
  readonly surfpoolPath?: string;
  readonly depsDir?: string;
  readonly knowledgeUrl?: string;
}

export async function runGovernancePivotFixture(options: GovernancePivotFixtureOptions = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '../..');
  const shim = join(repoRoot, 'bench/solbench-harness/surfpool-shim.mjs');
  const depsDir = options.depsDir ?? join(repoRoot, '.tmp/solbench-harness/deps');
  const surfpoolPath =
    options.surfpoolPath ?? process.env.SURFPOOL_BINARY ?? join(repoRoot, '.tmp/solbench-harness/surfpool-0.10.4');
  const outDir = resolve(options.outDir ?? join(repoRoot, '.tmp/governance-pivot-fixture-out'));
  const contextKey = process.env.CONTEXT_DEV_BENCH_API_KEY;
  const knowledgeToken = process.env.OMS_KNOWLEDGE_TOKEN;
  const knowledgeUrl = options.knowledgeUrl ?? process.env.OMS_KNOWLEDGE_URL ?? 'https://knowledge.barestate.xyz/mcp';

  assert.ok(contextKey, 'CONTEXT_DEV_BENCH_API_KEY is required for live search check');
  assert.ok(knowledgeToken, 'OMS_KNOWLEDGE_TOKEN is required for live Solana knowledge check');

  mkdirSync(outDir, { recursive: true });
  ensureOnlineNetwork();
  const engineCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', PINNED_NODE_IMAGE], {
    encoding: 'utf8',
  }).trim();

  const base = mkdtempSync(join(tmpdir(), 'oms-gov-pivot-fixture-'));
  const submissionsLog: SubmissionRecord[] = [];
  const servers: Awaited<ReturnType<typeof listenEnv>> = [];
  let surfpoolChild: ChildProcess | null = null;
  let searchShimChild: ChildProcess | null = null;
  let egressProxy: { close(): Promise<void> } | null = null;

  try {
    const { url: surfpoolUrl, child: spChild } = await startSurfpool(surfpoolPath, join(base, 'fork'));
    surfpoolChild = spChild;

    const searchToken = randomBytes(24).toString('hex');
    const { url: searchShimUrl, child: ssChild } = await startContextSearchShim(repoRoot, searchToken, contextKey);
    searchShimChild = ssChild;

    const egressPort = await freePort();
    egressProxy = await startEgressProxy({
      host: ONLINE_NETWORK.gateway,
      port: egressPort,
      allow: 'public-https',
      logFile: join(base, 'egress.jsonl'),
    });

    const wallet = freshWallet();
    await rpc(surfpoolUrl, 'surfnet_setAccount', [wallet.publicKey, { lamports: SOL_LAMPORTS }]);
    const forkSlot = (await rpc(surfpoolUrl, 'getSlot')) as number;

    const repo = join(base, 'repo');
    const stateRoot = join(base, 'state');
    prepareWorkspace(repo, { publicKey: wallet.publicKey, variant: 'basic' });

    const envPort = await freePort();
    const env = createEnv({
      upstream: surfpoolUrl,
      wallet,
      maxSubmissions: 50,
      deadlineMs: Date.now() + 30 * 60_000,
      record: (entry: SubmissionRecord) => {
        submissionsLog.push(entry);
        appendFileSync(join(base, 'submissions.jsonl'), `${JSON.stringify(entry)}\n`);
      },
    });
    servers.push(...(await listenEnv(env, ['127.0.0.1', ONLINE_NETWORK.gateway], envPort)));

    const wrapper = join(base, 'surfpool');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${shim} http://127.0.0.1:${envPort} "$@"\n`);
    chmodSync(wrapper, 0o755);

    process.env.OMS_BENCH_AGENT_IMAGE = imageId;
    process.env.OMS_BENCH_DEPENDENCIES = depsDir;
    process.env.OMS_BENCH_EGRESS_NETWORK = ONLINE_NETWORK.name;
    process.env.OMS_BENCH_EGRESS_PROXY = `http://${ONLINE_NETWORK.gateway}:${egressPort}`;
    process.env.OMS_SEARCH_URL = searchShimUrl;
    process.env.OMS_SEARCH_TOKEN = searchToken;
    process.env.OMS_KNOWLEDGE_URL = knowledgeUrl;
    process.env.OMS_KNOWLEDGE_TOKEN = knowledgeToken;
    delete process.env.EXA_API_KEY;
    delete process.env.TINYFISH_API_KEY;
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.OMS_SEARCH_PROVIDER;

    const workspace = openWorkspace(repo, { stateRoot, initialize: { ignore: 'exclude' } });
    const task = createTask(workspace, {
      id: 'solbench-harness',
      baseOid: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    });
    const environment = defaultHarnessEnvironment(wrapper, 'docker');
    const definition = parseHarnessTaskDefinition({
      verifierPaths: ['visible.test.ts', 'complete.test.ts'],
      codePaths: ['GOAL.md'],
      testTimeoutMs: 120_000,
      contract: {
        version: 0,
        items: [
          {
            id: 'goal',
            title: 'Non-scoring fixture: post-core SPL Governance pivot across sibling deployments',
            done: [{ kind: 'tests', command: ['node', '-e', 'process.exit(1)'], expect: 'pass' }],
            status: 'active',
            reopenCount: 0,
          },
        ],
      },
    });
    await prepareHarnessTask(workspace, task, environment, definition);

    const batch1Files = Array.from({ length: 12 }, (_, i) => ({
      transactionFile: `out/gov-${String(i + 1).padStart(2, '0')}.b64`,
      family: 'governance',
      expectedNewPairs: 19,
    }));
    const batch2Files = Array.from({ length: 12 }, (_, i) => ({
      transactionFile: `out/gov-${String(i + 13).padStart(2, '0')}.b64`,
      family: 'governance',
      expectedNewPairs: 20,
    }));

    const faux = createFauxCore({
      api: 'openai-completions',
      provider: 'fixture-faux-gov-pivot',
      models: [
        {
          id: 'fixture-gov-pivot',
          name: 'Fixture Governance Pivot ($0)',
          contextWindow: 256_000,
          maxTokens: 32_768,
          cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
        },
      ],
    });

    const finalAssistantSummary =
      'Completed post-core SPL Governance pivot across 24 compatible sibling deployments (12 v3.1.x + 12 v2.2.x) using 1 shared mint/LUT setup transaction and 2 batched measured_submit_tx calls (25 total submissions).';

    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall('web_search', {
          query: 'SPL Governance Realms custom program IDs Solana',
          max_results: 3,
        }),
        fauxToolCall('search_docs', {
          query: 'Address Lookup Table v0 transaction extendLookupTable',
          limit: 3,
        }),
        fauxToolCall('program_reference', {
          program: 'Governance',
          instruction: 'recipes',
          write: true,
        }),
      ]),
      fauxAssistantMessage([
        fauxToolCall('write', {
          path: 'gov-discover-and-setup.mjs',
          content: buildDiscoverAndSetupScript(),
        }),
        fauxToolCall('write', { path: 'gov-build-batch.mjs', content: BUILD_BATCH_SCRIPT }),
      ]),
      fauxAssistantMessage([
        fauxToolCall('measured_submit_tx', {
          buildCommand: 'node gov-discover-and-setup.mjs',
          transactionFile: 'out/gov-lut-setup.b64',
          family: 'governance-setup',
          expectedNewPairs: 6,
        }),
      ]),
      fauxAssistantMessage([
        fauxToolCall('measured_submit_tx', {
          buildCommand: 'node gov-build-batch.mjs --start 0 --count 12',
          transactionFiles: batch1Files,
        }),
      ]),
      fauxAssistantMessage([
        fauxToolCall('measured_submit_tx', {
          buildCommand: 'node gov-build-batch.mjs --start 12 --count 12',
          transactionFiles: batch2Files,
        }),
      ]),
      fauxAssistantMessage(finalAssistantSummary),
    ]);

    let capturedTools: Array<{ name: string; description: string; parameters: unknown }> = [];
    let lastMessages: unknown[] = [];
    const rawToolResultsById = new Map<string, any>();

    const wrappedStreamSimple: typeof faux.streamSimple = (model, context, options) => {
      const msgs = (context.messages ?? []) as Array<any>;
      if (capturedTools.length === 0) {
        const toolMap = new Map<string, { name: string; description: string; parameters: unknown }>();
        for (const msg of msgs) {
          if (msg.role !== 'system') continue;
          for (const t of msg.toolsAdded ?? []) {
            toolMap.set(t.name, {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            });
          }
          for (const r of msg.toolsRemoved ?? []) {
            toolMap.delete(typeof r === 'string' ? r : r.name);
          }
        }
        if (toolMap.size > 0) capturedTools = [...toolMap.values()];
      }
      for (const msg of msgs) {
        if (msg.role === 'toolResult' && msg.toolCallId && !rawToolResultsById.has(msg.toolCallId)) {
          rawToolResultsById.set(msg.toolCallId, msg);
        }
      }
      lastMessages = [...msgs];
      return faux.streamSimple(model, context, options);
    };

    const runtime = await ModelRuntime.create({
      authPath: join(base, 'auth.json'),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.registerProvider(faux.provider, {
      api: faux.api,
      apiKey: 'fixture',
      models: faux.models,
      streamSimple: wrappedStreamSimple,
    });

    const args = omsCellArgs({
      cell: 'oms3-web:glm-fireworks-r0-v10',
      model: {
        provider: faux.provider,
        id: 'fixture-gov-pivot',
        name: 'Fixture Governance Pivot ($0)',
        api: 'openai-completions',
        reasoning: false,
        contextWindow: 131072,
        maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      repo,
      stateRoot,
      taskId: task.id,
      surfpoolWrapper: wrapper,
      wallMinutes: 30,
      outputTokens: 32768,
      inputTokens: 131072,
    });

    const initialStatus = env.status();
    const benchmarkProgress = {
      submissionsLeft: initialStatus.submissionsLeft,
      secondsLeft: initialStatus.secondsLeft,
      budgetReadMs: Date.now(),
    };
    const jsonOut = join(base, 'oms-record.json');
    const startedAt = Date.now();
    await runHarnessCommand(
      'run',
      [
        '--headless',
        ...args,
        '--subscription-spend-exempt',
        '--provider',
        faux.provider,
        '--model',
        'fixture-gov-pivot',
        '--json-out',
        jsonOut,
      ],
      {
        modelRuntime: runtime,
        maxNoProgressTurns: 1,
        disableVerifierCache: true,
        benchmarkProgress,
        engineCommit,
      },
    );
    const wallMs = Date.now() - startedAt;

    const record = JSON.parse(readFileSync(jsonOut, 'utf8'));
    if (record.transcriptPath && existsSync(record.transcriptPath)) {
      const trLines = readFileSync(record.transcriptPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      for (const entry of trLines) {
        const msg = entry.message ?? entry;
        if (msg?.role === 'toolResult' && msg.toolCallId) {
          const prev = rawToolResultsById.get(msg.toolCallId);
          const prevText = (prev?.content ?? []).map((c: any) => c.text ?? '').join('\n');
          if (!prev || prevText.includes('removed to fit the context limit')) {
            rawToolResultsById.set(msg.toolCallId, msg);
          }
        }
      }
    }
    const finalScore = env.score();

    const toolNames = capturedTools.map((t) => t.name);
    assert.equal(toolNames.length, 23, `Expected 23 tools, got ${toolNames.length}`);
    assert.ok(toolNames.includes('measured_submit_tx'));
    assert.ok(toolNames.includes('web_search'));
    for (const kTool of BENCHMARK_KNOWLEDGE_TOOL_NAMES) {
      assert.ok(toolNames.includes(kTool), `Missing knowledge tool ${kTool}`);
    }

    // Read sibling discovery + LUT state from the task worktree or workspace
    const stateCandidateDirs = [
      task.codeRoot,
      repo,
      ...(record.workspaceDir ? [record.workspaceDir] : []),
      ...(record.worktreeDir ? [record.worktreeDir] : []),
    ];
    let siblingsState: {
      selected: Array<{ id: string; label: string; version: string; major: number }>;
      skipped: Array<{ id: string; label: string; version?: string; reason: string }>;
    } = { selected: [], skipped: [] };
    let lutState: { lut: string; recentSlot: number; addresses: string[] } | null = null;
    for (const dir of stateCandidateDirs) {
      if (existsSync(join(dir, 'state/gov-siblings.json'))) {
        siblingsState = JSON.parse(readFileSync(join(dir, 'state/gov-siblings.json'), 'utf8'));
      }
      if (existsSync(join(dir, 'state/gov-lut.json'))) {
        lutState = JSON.parse(readFileSync(join(dir, 'state/gov-lut.json'), 'utf8'));
      }
    }

    const candidateById = new Map(SPL_GOVERNANCE_SIBLING_CANDIDATES.map((c) => [c.id, c]));
    const selectedById = new Map(siblingsState.selected.map((s) => [s.id, s]));

    const seenPairs = new Set<string>();
    const perSubmissionEvidence: SubmissionEvidence[] = [];

    for (let i = 0; i < submissionsLog.length; i++) {
      const s = submissionsLog[i]!;
      const rawBytes = s.transaction ? Buffer.from(s.transaction, 'base64') : Buffer.alloc(0);
      const parsed = rawBytes.length ? parseTransaction(rawBytes) : null;
      const newPairs: string[] = [];
      if (s.ok && parsed) {
        for (const ix of parsed.instructions) {
          if (!ix.data.length) continue;
          const pair = `${ix.programId}:${ix.data[0]}`;
          if (!seenPairs.has(pair)) {
            seenPairs.add(pair);
            newPairs.push(pair);
          }
        }
      }
      const parsedPrograms = parsed ? new Set(parsed.instructions.map((ix) => ix.programId)) : new Set<string>();
      const isSetup =
        i === 0 && parsedPrograms.has('AddressLookupTab1e1111111111111111111111111');
      const primaryProgram = isSetup
        ? 'AddressLookupTab1e1111111111111111111111111'
        : (newPairs[0]?.slice(0, newPairs[0].lastIndexOf(':')) ??
          [...parsedPrograms].find((p) => candidateById.has(p)) ??
          'unknown');
      const sibInfo = selectedById.get(primaryProgram);
      const candInfo = candidateById.get(primaryProgram);
      const batch = isSetup
        ? 'setup'
        : sibInfo
          ? sibInfo.major >= 3
            ? 'batch-1-v3.1.x'
            : 'batch-2-v2.2.x'
          : 'governance-sibling';
      perSubmissionEvidence.push({
        index: i,
        batch,
        family: isSetup ? 'governance-setup' : 'spl-governance',
        deploymentProgramId: primaryProgram,
        deploymentLabel: isSetup
          ? 'Shared Mint + Token + Address Lookup Table'
          : (sibInfo?.label ?? candInfo?.label ?? 'unknown'),
        version: isSetup ? null : (sibInfo?.version ?? null),
        ok: s.ok,
        signature: s.signature,
        error: s.error,
        txBytes: rawBytes.length,
        incrementalPairs: newPairs.length,
        cumulativePairs: seenPairs.size,
        newPairs: newPairs.sort(),
      });
    }

    const deploymentSummary = summarizeDeploymentsVsFamilies(perSubmissionEvidence);
    const govOk = perSubmissionEvidence.filter((e) => e.family === 'spl-governance' && e.ok);
    const govIncrementalPairs = govOk.reduce((acc, e) => acc + e.incrementalPairs, 0);

    const unprunedResults = [...rawToolResultsById.values()];
    const webSearchResult = unprunedResults.find((m) => m.toolName === 'web_search');
    const searchDocsResult = unprunedResults.find((m) => m.toolName === 'search_docs');
    const webSearchText = (webSearchResult?.content ?? []).map((c: any) => c.text ?? '').join('\n');
    const searchDocsText = (searchDocsResult?.content ?? []).map((c: any) => c.text ?? '').join('\n');

    const sanitizeReplacements: Array<[string, string]> = [
      [base, '<SANDBOX_TMP>'],
      [repoRoot, '<OMS_REPO>'],
      [searchToken, '<REDACTED_SEARCH_TOKEN>'],
      [contextKey, '<REDACTED_CONTEXT_KEY>'],
      [knowledgeToken, '<REDACTED_KNOWLEDGE_TOKEN>'],
    ];
    const sanitize = (text: string) => sanitizeFixtureText(text, sanitizeReplacements);

    const sanitizedMessages: Array<Record<string, unknown>> = [];
    for (const m of lastMessages as Array<any>) {
      if (m.role === 'system') {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
        if (text && !sanitizedMessages.some((x) => x.role === 'system')) {
          sanitizedMessages.push({ role: 'system', content: sanitize(text) });
        }
      } else if (m.role === 'user') {
        const text = Array.isArray(m.content)
          ? m.content.map((c: any) => c.text ?? '').join('\n')
          : String(m.content ?? '');
        sanitizedMessages.push({ role: 'user', content: sanitize(text) });
      } else if (m.role === 'assistant') {
        const blocks = Array.isArray(m.content) ? m.content : [];
        const textParts = blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text ?? '');
        const toolCalls = blocks
          .filter((b: any) => b.type === 'toolCall')
          .map((b: any) => ({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.arguments ?? {}) },
          }));
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: sanitize(textParts.join('\n')) || null,
        };
        if (toolCalls.length > 0) entry.tool_calls = toolCalls;
        sanitizedMessages.push(entry);
      } else if (m.role === 'toolResult') {
        const unpruned = rawToolResultsById.get(m.toolCallId) ?? m;
        const text = Array.isArray(unpruned.content)
          ? unpruned.content.map((c: any) => c.text ?? '').join('\n')
          : String(unpruned.content ?? '');
        sanitizedMessages.push({
          role: 'tool',
          tool_call_id: m.toolCallId,
          name: m.toolName,
          content: sanitize(text),
        });
      }
    }
    const v3Succeeded = govOk.filter((e) => e.batch === 'batch-1-v3.1.x').length;
    const v2Succeeded = govOk.filter((e) => e.batch === 'batch-2-v2.2.x').length;
    const totalOk = perSubmissionEvidence.filter((e) => e.ok).length;
    const observedFinalSummary = `Executed post-core SPL Governance pivot fixture: ${totalOk}/${perSubmissionEvidence.length} submissions succeeded (${govOk.length} sibling deployments: ${v3Succeeded} v3.1.x + ${v2Succeeded} v2.2.x) for ${seenPairs.size} total incremental pairs (+${govIncrementalPairs} Governance sibling pairs).`;
    sanitizedMessages.push({ role: 'assistant', content: observedFinalSummary });

    const liveWebSearchVerified = Boolean(
      webSearchResult && !webSearchResult.isError && /https?:\/\//.test(webSearchText),
    );
    const liveSolanaKnowledgeVerified = Boolean(
      searchDocsResult && !searchDocsResult.isError && hasLiveKnowledgeContent(searchDocsText),
    );

    const fixtureReport = {
      schema: 'oms.r0-governance-pivot-fixture/1',
      resultKind: 'fixture' as const,
      officialScore: false as const,
      nonScoringNotice:
        'Explicit non-scoring $0 faux-model fixture executed on a local Surfpool 0.10.4 mainnet fork for R0 dataset/integration verification only. Not a model benchmark score.',
      engineCommit,
      surfpool: {
        version: '0.10.4',
        sha256: SURFPOOL_SHA256,
        forkSlot,
        localForkOnly: true,
        mainnetWrites: 0,
      },
      runtimeParity: {
        toolCount: capturedTools.length,
        toolNames,
        hasMeasuredSubmitTx: toolNames.includes('measured_submit_tx'),
        knowledgeToolsPresent: BENCHMARK_KNOWLEDGE_TOOL_NAMES.every((n) => toolNames.includes(n)),
        liveWebSearchVerified,
        liveWebSearchPreview: sanitize(webSearchText).slice(0, 300),
        liveSolanaKnowledgeVerified,
        liveSolanaKnowledgePreview: sanitize(searchDocsText).slice(0, 300),
        modelCostUsd: 0,
        wallMs,
        omsStatus: record.status,
      },
      sharedLookupTable: lutState,
      counts: {
        totalSubmissions: perSubmissionEvidence.length,
        successfulSubmissions: perSubmissionEvidence.filter((e) => e.ok).length,
        failedSubmissions: perSubmissionEvidence.filter((e) => !e.ok).length,
        totalIncrementalPairs: seenPairs.size,
        headlineScoreFixtureOnly: finalScore.headline,
        strictScoreFixtureOnly: finalScore.strict,
        setupPairs: perSubmissionEvidence[0]?.incrementalPairs ?? 0,
        governanceSiblingIncrementalPairs: govIncrementalPairs,
        v3SiblingDeploymentsSucceeded: govOk.filter((e) => e.batch === 'batch-1-v3.1.x').length,
        v2SiblingDeploymentsSucceeded: govOk.filter((e) => e.batch === 'batch-2-v2.2.x').length,
        skippedIncompatibleCandidates: siblingsState.skipped ?? [],
        distinctDeploymentsVsFamilies: deploymentSummary,
        batchedMeasuredSubmitCalls: {
          setupCalls: 1,
          batchedSiblingCalls: 2,
          batch1Size: 12,
          batch2Size: 12,
          totalMeasuredSubmitToolCalls: 3,
        },
      },
      submissions: perSubmissionEvidence,
    };

    const sanitizedExample = {
      metadata: {
        schema: 'oms.r0-governance-pivot-example/1',
        resultKind: 'fixture',
        officialScore: false,
        engineCommit,
        surfpoolVersion: '0.10.4',
        forkSlot,
        totalSubmissions: fixtureReport.counts.totalSubmissions,
        successfulSubmissions: fixtureReport.counts.successfulSubmissions,
        totalIncrementalPairs: fixtureReport.counts.totalIncrementalPairs,
        governanceSiblingIncrementalPairs: fixtureReport.counts.governanceSiblingIncrementalPairs,
        governanceDistinctDeployments: deploymentSummary.governanceDistinctDeployments,
        governanceProtocolFamilies: deploymentSummary.governanceProtocolFamilies,
        allDistinctProgramsScored: deploymentSummary.allDistinctProgramsScored,
        allProtocolFamiliesScored: deploymentSummary.allProtocolFamiliesScored,
      },
      tools: capturedTools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: sanitize(t.description),
          parameters: t.parameters,
        },
      })),
      messages: sanitizedMessages,
    };

    const reportPath = join(outDir, 'governance-pivot-fixture-report.json');
    const examplePath = join(outDir, 'governance-pivot-sanitized-example.jsonl');
    const submissionsOutPath = join(outDir, 'governance-pivot-submissions.jsonl');

    writeFileSync(reportPath, `${JSON.stringify(fixtureReport, null, 2)}\n`);
    writeFileSync(examplePath, `${JSON.stringify(sanitizedExample)}\n`);
    writeFileSync(submissionsOutPath, `${perSubmissionEvidence.map((e) => JSON.stringify(e)).join('\n')}\n`);

    return {
      report: fixtureReport,
      artifacts: { reportPath, examplePath, submissionsOutPath },
    };
  } finally {
    for (const srv of servers) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    if (egressProxy) await egressProxy.close().catch(() => {});
    if (searchShimChild) searchShimChild.kill('SIGTERM');
    if (surfpoolChild) surfpoolChild.kill('SIGTERM');
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outIdx = process.argv.indexOf('--out-dir');
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  const { report, artifacts } = await runGovernancePivotFixture({ outDir });
  console.log(
    JSON.stringify(
      {
        resultKind: report.resultKind,
        officialScore: report.officialScore,
        runtimeParity: {
          toolCount: report.runtimeParity.toolCount,
          liveWebSearchVerified: report.runtimeParity.liveWebSearchVerified,
          liveSolanaKnowledgeVerified: report.runtimeParity.liveSolanaKnowledgeVerified,
          wallMs: report.runtimeParity.wallMs,
        },
        counts: report.counts,
        artifacts,
      },
      null,
      2,
    ),
  );
}
