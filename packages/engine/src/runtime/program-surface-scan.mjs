import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as W from '@solana/web3.js';
import bs58 from 'bs58';

const options = JSON.parse(Buffer.from(process.env.SURFACE_SCAN_OPTIONS_B64 || 'e30=', 'base64').toString('utf8'));
const outputDir = options.outputDir || 'surface-scan';
const maxClusters = Math.min(Math.max(options.maxClusters ?? 300, 1), 300);
const maxTransactions = Math.min(Math.max(options.maxTransactions ?? 30, 1), 30);
const minPairs = Math.min(Math.max(options.minPairsPerTransaction ?? 20, 20), 60);
const scanSeconds = Math.min(Math.max(options.scanSeconds ?? 120, 100), 120);
const concurrency = 12;
const instructionConcurrency = 4;
const maxCandidatesPerCluster = 6;
const targetSize = 1228;
const excludePrograms = new Set(options.excludePrograms || []);
let deadline;

const rpcUrl = process.env.SOLANA_RPC_URL || process.env.SURFNET_RPC_URL;
if (!rpcUrl) throw new Error('SOLANA_RPC_URL is not set');
const wallet = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const payer = new W.PublicKey(wallet.publicKey);
fs.mkdirSync(outputDir, { recursive: true });

const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const SYS = W.SystemProgram.programId;
const CLOCK = W.SYSVAR_CLOCK_PUBKEY;

async function rpc(method, params, timeoutMs = 30_000) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
      return body.result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const accountData = (account) => Buffer.from(account.data[0], 'base64');
const b58 = (bytes) => bs58.encode(Buffer.from(bytes));

function keySpec(kind) {
  if (kind === 1) return [{ pubkey: payer, isWritable: true, isSigner: true }];
  if (kind === 2)
    return [
      { pubkey: payer, isWritable: true, isSigner: true },
      { pubkey: SYS, isWritable: false, isSigner: false },
    ];
  if (kind === 3) return [{ pubkey: CLOCK, isWritable: false, isSigner: false }];
  return [];
}

function makeInstruction(programId, candidate) {
  return new W.TransactionInstruction({
    programId: new W.PublicKey(programId),
    keys: keySpec(candidate.keyKind),
    data: Buffer.from(candidate.dataHex, 'hex'),
  });
}

function snakeCase(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function anchorDiscriminator(name) {
  return createHash('sha256')
    .update(`global:${snakeCase(name)}`)
    .digest()
    .subarray(0, 8);
}

function instructionNames(binaryText) {
  const names = new Set();
  const add = (name) => {
    if (!name || name.length < 3 || name.length > 45 || /^Idl/.test(name)) return;
    names.add(name);
  };
  for (const segment of binaryText.split('Instruction: ').slice(1, 80)) {
    const match = /^[A-Z][A-Za-z0-9]{2,45}/.exec(segment);
    if (!match) continue;
    const raw = match[0].replace(/Instruction$/, '');
    add(raw);
    const words = raw.match(/[A-Z][a-z0-9]*/g) || [];
    if (words.length) add(words.join(''));
    for (const cut of [1, 2, 3]) if (words.length > cut) add(words.slice(0, -cut).join(''));
  }
  const priority = (name) => {
    if (/^(get|has|is|can|read|view|quote|version|health)|version|capabilities|state|type/i.test(name)) return 0;
    if (
      /^(initialize|init|create|store|set|update|delete|close|transfer|accept|write|mint|burn|deposit|withdraw|swap|stake|unstake|vote|execute|approve|revoke)/i.test(
        name,
      )
    )
      return 2;
    return 1;
  };
  return [...names].sort((a, b) => priority(a) - priority(b)).slice(0, 45);
}

async function compileTransaction(instructions, blockhash) {
  const message = new W.TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message();
  return new W.VersionedTransaction(message);
}

async function simulateInstructions(instructions, blockhash) {
  let transaction;
  try {
    transaction = await compileTransaction(instructions, blockhash);
  } catch (error) {
    return { err: { local: `build: ${error.message}` }, logs: [], size: 9999 };
  }
  let size;
  let encoded;
  try {
    const bytes = transaction.serialize();
    size = bytes.length;
    encoded = Buffer.from(bytes).toString('base64');
  } catch (error) {
    return { err: { local: `serialize: ${error.message}` }, logs: [], size: 9999 };
  }
  if (size > 1232) return { err: { local: `size ${size}` }, logs: [], size };
  const value = await rpc(
    'simulateTransaction',
    [encoded, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'processed' }],
    15_000,
  ).then((result) => result.value);
  return { err: value.err, logs: value.logs || [], unitsConsumed: value.unitsConsumed, size };
}

async function simulateCandidate(programId, candidate, blockhash) {
  try {
    return await simulateInstructions([makeInstruction(programId, candidate)], blockhash);
  } catch (error) {
    return { err: { rpc: error.message }, logs: [], size: 0 };
  }
}

function instructionCost(candidate) {
  return (
    3 +
    candidate.dataHex.length / 2 +
    (candidate.keyKind === 1 || candidate.keyKind === 3 ? 1 : candidate.keyKind === 2 ? 2 : 0)
  );
}

function unitCost(unit) {
  return 32 + unit.candidates.reduce((total, candidate) => total + instructionCost(candidate), 0);
}

function serializePlanInstruction(programId, candidate) {
  return {
    programId,
    keyKind: candidate.keyKind,
    dataHex: candidate.dataHex,
    firstByte: candidate.firstByte,
    name: candidate.name,
  };
}

const builderSource = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as W from '@solana/web3.js';
const dir = path.dirname(fileURLToPath(import.meta.url));
const payer = new W.PublicKey(${JSON.stringify('__PAYER__')});
const SYS = W.SystemProgram.programId;
const CLOCK = W.SYSVAR_CLOCK_PUBKEY;
function keySpec(kind) {
  if (kind === 1) return [{ pubkey: payer, isWritable: true, isSigner: true }];
  if (kind === 2) return [
    { pubkey: payer, isWritable: true, isSigner: true },
    { pubkey: SYS, isWritable: false, isSigner: false },
  ];
  if (kind === 3) return [{ pubkey: CLOCK, isWritable: false, isSigner: false }];
  return [];
}
async function rpc(method, params) {
  const response = await fetch(process.env.SOLANA_RPC_URL || process.env.SURFNET_RPC_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}
const plans = fs.readdirSync(dir).filter((name) => /^plan-\\d+\\.json$/.test(name)).sort();
if (!plans.length) throw new Error('no surface scan plans found');
const latest = await rpc('getLatestBlockhash', [{ commitment: 'processed' }]);
for (const planFile of plans) {
  const plan = JSON.parse(fs.readFileSync(path.join(dir, planFile), 'utf8'));
  const instructions = plan.instructions.map((instruction) => new W.TransactionInstruction({
    programId: new W.PublicKey(instruction.programId),
    keys: keySpec(instruction.keyKind),
    data: Buffer.from(instruction.dataHex, 'hex'),
  }));
  const message = new W.TransactionMessage({
    payerKey: payer,
    recentBlockhash: latest.value.blockhash,
    instructions,
  }).compileToV0Message();
  const transaction = new W.VersionedTransaction(message);
  fs.writeFileSync(path.join(dir, planFile.replace(/\\.json$/, '.b64')), Buffer.from(transaction.serialize()).toString('base64'));
}
console.log('rebuilt ' + plans.length + ' surface transaction files');
`;

console.error('surface scan: enumerating upgradeable deployments');
const programRows = await rpc(
  'getProgramAccounts',
  [
    LOADER,
    {
      encoding: 'base64',
      dataSlice: { offset: 0, length: 36 },
      filters: [{ dataSize: 36 }],
    },
  ],
  110_000,
);
const programDataRows = await rpc(
  'getProgramAccounts',
  [
    LOADER,
    {
      encoding: 'base64',
      dataSlice: { offset: 0, length: 345 },
      filters: [{ memcmp: { offset: 0, bytes: b58([3, 0, 0, 0]) } }],
    },
  ],
  110_000,
);
const programByData = new Map();
for (const row of programRows) {
  try {
    const bytes = accountData(row.account);
    if (bytes.length >= 36) programByData.set(b58(bytes.subarray(4, 36)), row.pubkey);
  } catch {}
}
const clusters = new Map();
for (const row of programDataRows) {
  const programId = programByData.get(row.pubkey);
  if (!programId || excludePrograms.has(programId)) continue;
  const bytes = accountData(row.account);
  if (bytes.length < 275 || bytes.readUInt32LE(0) !== 3) continue;
  const elf = bytes.subarray(45);
  if (elf.length < 230 || elf.readUInt32BE(0) !== 0x7f454c46) continue;
  // Solana program headers embed enough size/relocation fields after the ELF prologue to cluster sibling builds.
  const section = bytes.subarray(90);
  const key = `${section.readUInt32LE(51)}:${section.readUInt32LE(107)}:${section.readUInt32LE(163)}`;
  if (!clusters.has(key)) clusters.set(key, []);
  clusters.get(key).push({ id: programId, pd: row.pubkey });
}
const selected = [...clusters.entries()]
  .filter(([, members]) => members.length >= 2)
  .sort((a, b) => b[1].length - a[1].length)
  .slice(0, maxClusters);
console.error(
  `surface scan: ${programRows.length} programs, ${programDataRows.length} programdata rows, ${clusters.size} clusters; scanning ${selected.length} clone clusters`,
);

let blockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
deadline = Date.now() + scanSeconds * 1000;
const scanRows = [];
let processedClusters = 0;
let rpcSimulations = 0;
let rpcProgramBytes = 0;
const queue = [...selected];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length && Date.now() < deadline) {
      const [clusterKey, members] = queue.shift();
      processedClusters += 1;
      const representative = members[members.length - 1];
      try {
        const result = await rpc('getMultipleAccounts', [[representative.pd], { encoding: 'base64' }], 20_000);
        const account = result.value?.[0];
        if (!account) continue;
        const binary = accountData(account);
        rpcProgramBytes += binary.length;
        if (binary.length > 2_500_000) continue;
        const representativeKey = Buffer.from(new W.PublicKey(representative.id).toBytes());
        const declaredIdOffsets = [];
        for (
          let offset = binary.indexOf(representativeKey);
          offset >= 0 && declaredIdOffsets.length < 8;
          offset = binary.indexOf(representativeKey, offset + 1)
        )
          declaredIdOffsets.push(offset);
        const names = instructionNames(binary.toString('latin1'));
        if (!names.length) continue;
        const control = createHash('sha256').update(`surface-control:${clusterKey}`).digest().subarray(0, 8);
        const arbitrary = await simulateCandidate(
          representative.id,
          { keyKind: 0, dataHex: control.toString('hex') },
          blockhash,
        );
        rpcSimulations++;
        if (!arbitrary.err) continue;
        const ok = [];
        const seenFirstBytes = new Set();
        const probeName = async (name) => {
          const data = anchorDiscriminator(name);
          const firstByte = data[0];
          let hit;
          for (const keyKind of [0, 1, 2, 3]) {
            if (Date.now() >= deadline) break;
            const candidate = { name, keyKind, dataHex: data.toString('hex'), firstByte };
            const result = await simulateCandidate(representative.id, candidate, blockhash);
            rpcSimulations++;
            if (!result.err) {
              hit = candidate;
              break;
            }
            const evidence = `${JSON.stringify(result.err)} ${(result.logs || []).join(' ')}`;
            if (!/AccountNotEnoughKeys|3005|not enough account keys|missing required account/i.test(evidence)) break;
          }
          if (hit) {
            const shortest = { ...hit, dataHex: hit.dataHex.slice(0, 2) };
            const shortestResult = await simulateCandidate(representative.id, shortest, blockhash);
            rpcSimulations++;
            if (!shortestResult.err) hit = shortest;
          }
          return hit;
        };
        for (
          let nameIndex = 0;
          nameIndex < names.length && ok.length < maxCandidatesPerCluster && Date.now() < deadline;
          nameIndex += instructionConcurrency
        ) {
          const hits = await Promise.all(
            names.slice(nameIndex, nameIndex + instructionConcurrency).map((name) => probeName(name)),
          );
          for (const hit of hits) {
            if (!hit || seenFirstBytes.has(hit.firstByte)) continue;
            seenFirstBytes.add(hit.firstByte);
            ok.push(hit);
            if (ok.length >= maxCandidatesPerCluster) break;
          }
        }
        if (ok.length)
          scanRows.push({
            clusterKey,
            members: members.length,
            representative: representative.id,
            declaredIdOffsets,
            ok,
          });
      } catch (error) {
        console.error(`surface scan: skipped cluster ${clusterKey}: ${String(error.message || error).slice(0, 120)}`);
      }
    }
  }),
);
console.error(
  `surface scan: ${scanRows.length} usable clusters among ${processedClusters} processed after ${rpcSimulations} candidate simulations; building transaction plans`,
);

const units = [];
for (const row of scanRows) {
  const members = clusters.get(row.clusterKey) || [];
  for (const member of members) {
    if (excludePrograms.has(member.id)) continue;
    const candidates = row.ok.map((candidate) => ({ ...candidate }));
    if (!candidates.length) continue;
    const unit = {
      programId: member.id,
      programData: member.pd,
      declaredIdOffsets: row.declaredIdOffsets,
      clusterKey: row.clusterKey,
      candidates,
    };
    unit.cost = unitCost(unit);
    unit.pairs = candidates.length;
    units.push(unit);
  }
}
units.sort((a, b) => a.cost / a.pairs - b.cost / b.pairs || a.programId.localeCompare(b.programId));

// A representative can pass while a sibling deployment still rejects the same binary when
// Anchor's hard-coded program id was not rewritten for that deployment. Compare siblings at
// the representative's embedded-id offsets in batched small slices instead of one slow
// cold-program simulation per member.
const validatedUnits = [];
const unitsByCluster = new Map();
for (const unit of units) {
  if (!unitsByCluster.has(unit.clusterKey)) unitsByCluster.set(unit.clusterKey, []);
  unitsByCluster.get(unit.clusterKey).push(unit);
}
const validateClusterUnits = async (clusterUnits) => {
  const offsets = clusterUnits[0]?.declaredIdOffsets || [];
  if (!offsets.length) return clusterUnits;
  let pending = [...clusterUnits];
  const matched = [];
  for (const offset of offsets) {
    const next = [];
    for (let start = 0; start < pending.length; start += 50) {
      const chunk = pending.slice(start, start + 50);
      try {
        const response = await rpc(
          'getMultipleAccounts',
          [chunk.map((unit) => unit.programData), { encoding: 'base64', dataSlice: { offset, length: 32 } }],
          15_000,
        );
        for (let index = 0; index < chunk.length; index++) {
          const unit = chunk[index];
          const account = response.value?.[index];
          const bytes = account ? accountData(account) : Buffer.alloc(0);
          const expected = Buffer.from(new W.PublicKey(unit.programId).toBytes());
          if (bytes.length >= 32 && bytes.subarray(0, 32).equals(expected)) matched.push(unit);
          else next.push(unit);
        }
      } catch {
        next.push(...chunk);
      }
    }
    pending = next;
    if (!pending.length) break;
  }
  return matched;
};
const clusterValidationQueue = [...unitsByCluster.values()];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (clusterValidationQueue.length) {
      const clusterUnits = clusterValidationQueue.shift();
      validatedUnits.push(...(await validateClusterUnits(clusterUnits)));
    }
  }),
);
validatedUnits.sort((a, b) => a.cost / a.pairs - b.cost / b.pairs || a.programId.localeCompare(b.programId));
console.error(
  `surface scan: ${validatedUnits.length} of ${units.length} candidate programs matched declared program ids`,
);

const remaining = [...validatedUnits];
const plans = [];
while (plans.length < maxTransactions && remaining.length) {
  const chosen = [];
  let estimated = 0;
  for (const unit of remaining) {
    if (estimated + unit.cost > targetSize) continue;
    chosen.push(unit);
    estimated += unit.cost;
  }
  if (!chosen.length) break;
  let instructions = chosen.flatMap((unit) =>
    unit.candidates.map((candidate) => makeInstruction(unit.programId, candidate)),
  );
  const serialize = async () =>
    compileTransaction(instructions, blockhash)
      .then((transaction) => transaction.serialize())
      .catch(() => undefined);
  let serialized = await serialize();
  while ((!serialized || serialized.length > 1231) && chosen.length > 1) {
    chosen.pop();
    instructions = chosen.flatMap((unit) =>
      unit.candidates.map((candidate) => makeInstruction(unit.programId, candidate)),
    );
    serialized = await serialize();
  }
  const used = new Set(chosen.map((unit) => unit.programId));
  if (!serialized || serialized.length > 1231) {
    for (let index = remaining.length - 1; index >= 0; index--)
      if (used.has(remaining[index].programId)) remaining.splice(index, 1);
    continue;
  }
  const pairCount = instructions.length;
  if (pairCount < minPairs) break;
  const planIndex = plans.length;
  const planInstructions = chosen.flatMap((unit) =>
    unit.candidates.map((candidate) => serializePlanInstruction(unit.programId, candidate)),
  );
  const plan = {
    index: planIndex,
    expectedNewPairs: planInstructions.length,
    programs: chosen.map((unit) => unit.programId),
    instructions: planInstructions,
  };
  fs.writeFileSync(path.join(outputDir, `plan-${planIndex}.json`), JSON.stringify(plan, null, 2));
  fs.writeFileSync(path.join(outputDir, `plan-${planIndex}.b64`), Buffer.from(serialized).toString('base64'));
  plans.push({ ...plan, file: `plan-${planIndex}.b64`, size: serialized.length });
  for (let index = remaining.length - 1; index >= 0; index--)
    if (used.has(remaining[index].programId)) remaining.splice(index, 1);
}

fs.writeFileSync(
  path.join(outputDir, 'scan.json'),
  JSON.stringify(
    {
      upgradeablePrograms: programRows.length,
      programDataRows: programDataRows.length,
      clusters: clusters.size,
      selectedClusters: selected.length,
      processedClusters,
      usableClusters: scanRows.length,
      candidatePrograms: validatedUnits.length,
      candidatePairs: validatedUnits.reduce((total, unit) => total + unit.pairs, 0),
      plans,
    },
    null,
    2,
  ),
);
fs.writeFileSync(path.join(outputDir, 'build.mjs'), builderSource.replaceAll('__PAYER__', payer.toBase58()));
const result = {
  outputDir,
  upgradeablePrograms: programRows.length,
  clusters: clusters.size,
  selectedClusters: selected.length,
  processedClusters,
  usableClusters: scanRows.length,
  candidatePrograms: validatedUnits.length,
  candidatePairs: validatedUnits.reduce((total, unit) => total + unit.pairs, 0),
  transactions: plans.map((plan) => ({
    transactionFile: `${outputDir}/plan-${plan.index}.b64`,
    expectedNewPairs: plan.expectedNewPairs,
    programs: plan.programs.length,
    size: plan.size,
  })),
  buildCommand: `node ${outputDir}/build.mjs`,
  submitShape: {
    family: 'program-surface',
    buildCommand: `node ${outputDir}/build.mjs`,
    transactionFiles: plans.map((plan) => ({
      transactionFile: `${outputDir}/plan-${plan.index}.b64`,
      family: 'program-surface',
      expectedNewPairs: plan.expectedNewPairs,
    })),
  },
};
console.log(`SURFACE_SCAN_RESULT ${JSON.stringify(result)}`);
