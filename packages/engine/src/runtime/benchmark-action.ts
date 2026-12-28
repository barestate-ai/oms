import { readFileSync } from 'node:fs';
import { Type } from 'typebox';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { SandboxResult } from '@oms/sandbox';
import type { BenchmarkProgressState } from './session-types.ts';
import type { ReferenceProgram } from './program-reference-data.ts';
import { isDirectSubmitShellCommand } from '../guards.ts';
import {
  collapseCountBytePairs,
  countByteProgramIds,
  isListedInstructionFirstByte,
  programReference,
  programReferenceRecipes,
  referenceInstructionFirstByteCount,
  isReferencedProgramId,
} from './program-reference.ts';

export const MEASURED_SUBMIT_TOOL = 'measured_submit_tx';
export const PROGRAM_SURFACE_SCAN_TOOL = 'program_surface_scan';

const PROGRAM_SURFACE_SCAN_SCRIPT = readFileSync(new URL('./program-surface-scan.mjs', import.meta.url), 'utf8');

/** Exact measured-action reply shape emitted by the benchmark workspace's submit-tx helper. */
export interface MeasuredSubmitResult {
  ok: boolean;
  signature?: string | null;
  error?: string | null;
  logs?: string[];
  newPairs?: string[];
  score?: {
    submissions?: number;
    headline?: number;
    strict?: number;
    programs?: number;
    failed?: number;
    pairs?: string[];
    pairCount?: number;
  };
  headline?: number;
  strict?: number;
  submissionsLeft?: number;
  secondsLeft?: number;
}

interface FamilyScore {
  family: string;
  submissions: number;
  successful: number;
  gained: number;
  rawGained: number;
  recentGains: number[];
  programs: Set<string>;
}

export interface InstalledProgramClient {
  name: string;
  address: string;
  instructionCount: number;
}

export interface BenchmarkScoreboard {
  startedMs: number;
  totalActions?: number;
  actionsUsed: number;
  simulationFailures: number;
  unlistedPairBlocks: number;
  noScoringPairBlocks: number;
  duplicateTransactions: number;
  coveredPairBlocks: number;
  coveredPairs: Set<string>;
  scoredPairs: Set<string>;
  attemptedEmptyDataInstructions: Map<string, number>;
  attemptedSubmitCalls: number;
  executedSubmitCalls: number;
  attemptedTransactions: number;
  executedTransactions: number;
  executedInstructions: number;
  headline?: number;
  strict?: number;
  submissionsLeft?: number;
  secondsLeft?: number;
  budgetReadMs?: number;
  lastSubmissionMs?: number;
  families: Map<string, FamilyScore>;
  installedClients?: InstalledProgramClient[];
}

export const createBenchmarkScoreboard = (startedMs = Date.now()): BenchmarkScoreboard => ({
  startedMs,
  actionsUsed: 0,
  simulationFailures: 0,
  unlistedPairBlocks: 0,
  noScoringPairBlocks: 0,
  duplicateTransactions: 0,
  coveredPairBlocks: 0,
  coveredPairs: new Set(),
  scoredPairs: new Set(),
  attemptedEmptyDataInstructions: new Map(),
  attemptedSubmitCalls: 0,
  executedSubmitCalls: 0,
  attemptedTransactions: 0,
  executedTransactions: 0,
  executedInstructions: 0,
  families: new Map(),
});

const pairProgram = (pair: string) => pair.slice(0, pair.lastIndexOf(':'));

const pairFirstByte = (pair: string): number | undefined => {
  const byte = Number(pair.slice(pair.lastIndexOf(':') + 1));
  return Number.isInteger(byte) && byte >= 0 && byte <= 255 ? byte : undefined;
};

const isCountByteProgram = (programId: string) => countByteProgramIds().has(programId);

const MEMO_PROGRAM_IDS = new Set([
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

const INSTALLED_PROGRAM_CLIENT_DISCOVERY_SCRIPT = String.raw`const fs=require('fs'),path=require('path');
const root='node_modules';
const addr='[1-9A-HJ-NP-Za-km-z]{32,44}';
const addrOnly=new RegExp('^'+addr+'$');
const directType=new RegExp('(?:export\\s+)?declare\\s+const\\s+[A-Za-z0-9_$]*(?:PROGRAM_ADDRESS|PROGRAM_ID|PROGRAM)[A-Za-z0-9_$]*[^;\\n]{0,180}?Address<["\'\`]('+addr+')["\'\`]>','gi');
const runtimeProgram=new RegExp('(?:var|let|const)\\s+[A-Za-z0-9_$]*PROGRAM[A-Za-z0-9_$]*\\s*=\\s*(?:[A-Za-z0-9_$.]+\\()?\\s*["\'\`]('+addr+')["\'\`]\\s*\\)?','gi');
const idlAddress=new RegExp('["\']address["\']\\s*:\\s*["\'\`]('+addr+')["\'\`]','g');
const publicKey=new RegExp('new\\s+(?:[A-Za-z0-9_$]+\\.)*PublicKey\\(\\s*["\'\`]('+addr+')["\'\`]\\s*\\)','g');
const maxFileBytes=1500000;
function isAddress(x){return addrOnly.test(x)}
function scanRoots(){
 const out=[];
 if(!fs.existsSync(root))return out;
 for(const ent of fs.readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
  if(!isDirectoryEntry(path.join(root,ent.name),ent)||ent.name==='.bin')continue;
  if(ent.name.startsWith('@')){
   const scope=path.join(root,ent.name);
   for(const child of fs.readdirSync(scope,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)))
    if(isDirectoryEntry(path.join(scope,child.name),child))out.push({name:ent.name+'/'+child.name,dir:path.join(scope,child.name)});
  }else out.push({name:ent.name,dir:path.join(root,ent.name)});
 }
 return out;
}
function walk(dir,files,depth=0){
 if(depth>8||files.length>700)return;
 let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true})}catch{return}
 for(const ent of entries){
  const p=path.join(dir,ent.name);
  if(isDirectoryEntry(p,ent)){
   if(ent.name!=='node_modules'&&!ent.name.startsWith('.git'))walk(p,files,depth+1);
  }else if(/\.(?:d\.ts|json|js|mjs|cjs)$/.test(ent.name)&&!ent.name.endsWith('.map'))files.push(p);
 }
}
function readText(file){
 try{const st=fs.statSync(file);if(st.size>maxFileBytes)return '';return fs.readFileSync(file,'utf8')}catch{return ''}
}
function isDirectoryEntry(file,ent){
 if(ent.isDirectory())return true;
 if(!ent.isSymbolicLink())return false;
 try{return fs.statSync(file).isDirectory()}catch{return false}
}
function add(map,pkg,address,count,source){
 if(!isAddress(address))return;
 const key=pkg+" "+address;
 const old=map.get(key);
 map.set(key,{name:pkg,address,instructionCount:Math.max(old?.instructionCount??0,count),source:Math.max(old?.source??0,source)});
}
const results=new Map();
for(const pkg of scanRoots()){
 const files=[];walk(pkg.dir,files);
 let packageInstructionCount=0;
 const found=new Map();
 const put=(address,count,source)=>{if(isAddress(address)){const k=address;const old=found.get(k);found.set(k,{instructionCount:Math.max(old?.instructionCount??0,count),source:Math.max(old?.source??0,source)})}};
 const builderNames=new Set();
 const declaredPublicKeys=new Map();
 const runtimePublicKeys=new Map();
 for(const file of files){
  const text=readText(file);if(!text)continue;
  const rel=path.relative(pkg.dir,file).replace(/\\/g,'/');
  if(/\.json$/.test(file)&&(/idl/i.test(file)||text.slice(0,4000).includes('"instructions"'))){
   try{
    const idl=JSON.parse(text);
    if(isAddress(idl?.address)&&Array.isArray(idl?.instructions))put(idl.address,idl.instructions.length,5);
   }catch{}
  }
  let m;
  directType.lastIndex=0;while((m=directType.exec(text)))put(m[1],0,5);
  runtimeProgram.lastIndex=0;while((m=runtimeProgram.exec(text)))put(m[1],0,4);
  idlAddress.lastIndex=0;const idlMatch=idlAddress.exec(text.slice(0,20000));
  if(idlMatch&&/["']instructions["']\s*:/.test(text.slice(0,30000))){
   const discriminators=(text.match(/["']discriminator["']\s*:\s*\[/g)||[]).length;
   put(idlMatch[1],discriminators,5);
  }
  if(/\.d\.ts$/.test(file)){
   const names=[...text.matchAll(/declare\s+const\s+([A-Za-z0-9_$]+)\s*:\s*PublicKey/g)].map(x=>x[1]);
   if(names.length)declaredPublicKeys.set(path.basename(file).replace(/\.d\.ts$/,''),names);
  }else if(/\.(?:js|mjs|cjs)$/.test(file)){
   const values=[...text.matchAll(publicKey)].map(x=>x[1]);
   if(values.length)runtimePublicKeys.set(path.basename(file).replace(/\.(?:js|mjs|cjs)$/,''),values);
  }
  if(/generated\/instructions\/[^/]+\.d\.ts$/.test(rel)&&!rel.endsWith('/index.d.ts'))packageInstructionCount++;
  if(/\.d\.ts$/.test(file)){
   for(const b of text.matchAll(/(?:declare\s+function|static)\s+([A-Za-z0-9_$]*(?:Instruction|Instructions))\s*\(/g))builderNames.add(b[1]);
   for(const b of text.matchAll(/declare\s+function\s+((?:get|make|create)[A-Za-z0-9_$]*(?:Instruction|InstructionAsync|Instructions))\s*\(/g))builderNames.add(b[1]);
   const enumMatch=text.match(/declare\s+enum\s+\w*Instruction\s*\{([\s\S]*?)\n\}/);
   if(enumMatch)packageInstructionCount=Math.max(packageInstructionCount,(enumMatch[1].match(/=/g)||[]).length);
  }
 }
 for(const [base,names] of declaredPublicKeys){
  const values=runtimePublicKeys.get(base)??[];
  if(values.length<names.length)continue;
  names.forEach((name,index)=>{
   if(/^DEV(?:NET)?_/i.test(name)||/(?:^|_)(?:AUTH|FEE|CONFIG|PLATFORM|MODEL|ROUTER|UTIL|ADMIN|PUBKEY)(?:_|$)/i.test(name))return;
   if(!/(?:PROGRAM|PROGRAM_ID|PROGRAM_ADDRESS|AMM|CLMM|CPMM)/i.test(name))return;
   put(values[index],0,4);
  });
 }
 const generatedCount=packageInstructionCount;
 const builderCount=builderNames.size;
 for(const [address,entry] of found){
  const count=Math.max(entry.instructionCount,generatedCount,builderCount);
  if(entry.source>=2)add(results,pkg.name,address,count,entry.source);
 }
}
for(const x of [...results.values()].sort((a,b)=>a.name.localeCompare(b.name)||a.address.localeCompare(b.address)))console.log(x.name+" "+x.address+" "+x.instructionCount);
`;

const shellQuote = (text: string) => `'${text.replace(/'/g, `'"'"'`)}'`;

const INSTALLED_PROGRAM_CLIENT_DISCOVERY_COMMAND = `timeout 10s node -e ${shellQuote(
  INSTALLED_PROGRAM_CLIENT_DISCOVERY_SCRIPT,
)}`;

export function parseInstalledProgramClients(output: string): InstalledProgramClient[] {
  const clients: InstalledProgramClient[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match =
      /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,63}) ([1-9A-HJ-NP-Za-km-z]{32,44}) ([0-9]+)$/.exec(line);
    if (!match) continue;
    const instructionCount = Number(match[3]);
    if (!Number.isSafeInteger(instructionCount)) continue;
    clients.push({ name: match[1]!, address: match[2]!, instructionCount });
  }
  return clients;
}

const referenceProgramById = (programId: string) =>
  programReference().programs.find((program) => program.id === programId);

function canonicalFamilyKey(fallback: string, newListedPairs: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const pair of newListedPairs) {
    const program = pairProgram(pair);
    counts.set(program, (counts.get(program) ?? 0) + 1);
  }
  let dominant: string | undefined;
  let dominantCount = 0;
  for (const [program, count] of counts) {
    if (count > dominantCount) {
      dominant = program;
      dominantCount = count;
    }
  }
  return dominant === undefined ? fallback : (referenceProgramById(dominant)?.name.toLowerCase() ?? fallback);
}

const countByteProgramsIn = (pairs: Iterable<string>): Set<string> => {
  const programs = new Set<string>();
  for (const pair of pairs) {
    const program = pairProgram(pair);
    if (isCountByteProgram(program)) programs.add(program);
  }
  return programs;
};

/** Pairs that can add strict score: documented instruction prefixes, plus the first count-byte form of each count-byte program. */
export function listedInstructionPairs(pairs: readonly string[], priorPairs: readonly string[] = []): string[] {
  const countProgramsSeen = countByteProgramsIn(priorPairs);
  return pairs.filter((pair) => {
    const byte = pairFirstByte(pair);
    const program = pairProgram(pair);
    if (byte === undefined) return false;
    if (isCountByteProgram(program)) {
      if (countProgramsSeen.has(program)) return false;
      countProgramsSeen.add(program);
      return true;
    }
    return isListedInstructionFirstByte(program, byte);
  });
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes += 1;
  const digits: number[] = [];
  for (let byteIndex = zeroes; byteIndex < bytes.length; byteIndex += 1) {
    let carry = bytes[byteIndex]!;
    for (let index = 0; index < digits.length; index += 1) {
      carry += digits[index]! << 8;
      digits[index] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return (
    '1'.repeat(zeroes) +
    digits
      .reverse()
      .map((digit) => BASE58_ALPHABET[digit])
      .join('')
  );
}

export interface TransactionPairExtraction {
  /** False when any program id is loaded through an address lookup table and therefore cannot be resolved statically. */
  complete: boolean;
  /** Unique nonempty-instruction `program:first-byte` pairs whose program ids were statically resolved. */
  pairs: string[];
  /** Pairs occurring more than once in the transaction; repeats cannot score again but may be required setup. */
  repeatedPairs?: Array<{ pair: string; count: number }>;
  emptyDataInstructions?: Array<{ program: string; count: number }>;
  /** A transaction shape that can turn the fee payer itself into a program-owned/data-bearing account. */
  feePayerHazard?: 'assign' | 'allocate' | 'program-init';
  unresolvedInstructions: number;
  instructionCount: number;
}

/** Conservative wire-format pair extraction used only for zero-score duplicate detection; malformed or unresolved transactions are never blocked. */
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const SYSTEM_ASSIGN = 1;
const SYSTEM_ALLOCATE = 8;

export function extractTransactionPairs(transaction: string): TransactionPairExtraction | undefined {
  try {
    const raw = Buffer.from(transaction, 'base64');
    if (!raw.length) return undefined;
    let offset = 0;
    const readByte = () => {
      if (offset >= raw.length) throw new Error('truncated');
      return raw[offset++]!;
    };
    const skip = (count: number) => {
      if (offset + count > raw.length) throw new Error('truncated');
      offset += count;
    };
    const readShortvec = () => {
      let value = 0;
      let shift = 0;
      for (;;) {
        const byte = readByte();
        value |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return value;
        shift += 7;
        if (shift > 28) throw new Error('invalid shortvec');
      }
    };
    skip(readShortvec() * 64);
    const firstMessageByte = readByte();
    if (firstMessageByte & 0x80) {
      if ((firstMessageByte & 0x7f) !== 0) return undefined;
      skip(3);
    } else {
      skip(2);
    }
    const accountCount = readShortvec();
    if (accountCount > raw.length / 32) return undefined;
    const accountKeys: Uint8Array[] = [];
    for (let index = 0; index < accountCount; index += 1) {
      accountKeys.push(raw.subarray(offset, offset + 32));
      skip(32);
    }
    skip(32);
    const instructionCount = readShortvec();
    const pairs = new Set<string>();
    const pairCounts = new Map<string, number>();
    const emptyDataCounts = new Map<string, number>();
    let feePayerHazard: TransactionPairExtraction['feePayerHazard'];
    let unresolvedInstructions = 0;
    for (let instructionIndex = 0; instructionIndex < instructionCount; instructionIndex += 1) {
      const programIndex = readByte();
      const instructionAccountCount = readShortvec();
      if (offset + instructionAccountCount > raw.length) return undefined;
      const accountIndexes = [...raw.subarray(offset, offset + instructionAccountCount)];
      const firstAccountIndex = accountIndexes[0];
      skip(instructionAccountCount);
      const dataLength = readShortvec();
      if (offset + dataLength > raw.length) return undefined;
      const firstByte = dataLength ? raw[offset] : undefined;
      const systemDiscriminator = dataLength >= 4 ? raw.readUInt32LE(offset) : undefined;
      skip(dataLength);
      const program = programIndex < accountKeys.length ? encodeBase58(accountKeys[programIndex]!) : undefined;
      if (program === SYSTEM_PROGRAM_ID && firstAccountIndex === 0 && !feePayerHazard) {
        if (systemDiscriminator === SYSTEM_ASSIGN) feePayerHazard = 'assign';
        else if (systemDiscriminator === SYSTEM_ALLOCATE) feePayerHazard = 'allocate';
      } else if (
        program !== undefined &&
        program !== SYSTEM_PROGRAM_ID &&
        firstAccountIndex === 0 &&
        accountIndexes.slice(1).includes(0) &&
        !feePayerHazard
      ) {
        feePayerHazard = 'program-init';
      }
      if (firstByte === undefined) {
        if (program !== undefined && isReferencedProgramId(program))
          emptyDataCounts.set(program, (emptyDataCounts.get(program) ?? 0) + 1);
        continue;
      }
      if (program !== undefined) {
        const pair = `${program}:${firstByte}`;
        pairs.add(pair);
        pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);
      } else {
        unresolvedInstructions += 1;
      }
    }
    const emptyDataInstructions = [...emptyDataCounts]
      .map(([program, count]) => ({ program, count }))
      .sort((a, b) => a.program.localeCompare(b.program));
    const repeatedPairs = [...pairCounts]
      .filter(([, count]) => count > 1)
      .map(([pair, count]) => ({ pair, count }))
      .sort((a, b) => a.pair.localeCompare(b.pair));
    return {
      complete: unresolvedInstructions === 0,
      pairs: [...pairs].sort(),
      ...(repeatedPairs.length ? { repeatedPairs } : {}),
      ...(emptyDataInstructions.length ? { emptyDataInstructions } : {}),
      ...(feePayerHazard ? { feePayerHazard } : {}),
      unresolvedInstructions,
      instructionCount,
    };
  } catch {
    return undefined;
  }
}

export interface CoveredPairBlock {
  coveredPairs: string[];
}

/** Proven filler requires reference metadata: unreferenced deployment programs are unclassified and must remain allowed. */
function provablyUnlistedPair(pair: string, scoreboard: BenchmarkScoreboard): boolean {
  const byte = pairFirstByte(pair);
  const program = pairProgram(pair);
  if (byte === undefined || !isReferencedProgramId(program)) return false;
  if (isCountByteProgram(program))
    return [...scoreboard.coveredPairs, ...scoreboard.scoredPairs].some(
      (existing) => pairProgram(existing) === program,
    );
  return !isListedInstructionFirstByte(program, byte);
}

/** Return a block only when static resolution proves every potentially scoring pair is already proven non-scoring in this session. */
export function provablyCoveredTransaction(
  scoreboard: BenchmarkScoreboard,
  transaction: string,
  extracted?: TransactionPairExtraction,
): CoveredPairBlock | undefined {
  const extraction = extracted ?? extractTransactionPairs(transaction);
  if (!extraction?.complete || !extraction.pairs.length) return undefined;
  const coveredPairs: string[] = [];
  for (const pair of extraction.pairs) {
    if (scoreboard.coveredPairs.has(pair) || scoreboard.scoredPairs.has(pair)) coveredPairs.push(pair);
    else return undefined;
  }
  return { coveredPairs };
}

/** Return a block when static resolution proves the transaction cannot add a real instruction pair. Incomplete extraction and unreferenced deployment programs stay allowed. */
export function unlistedOnlyTransaction(
  scoreboard: BenchmarkScoreboard,
  transaction: string,
  extracted?: TransactionPairExtraction,
): { unlistedPairs: string[]; reason: 'unlisted-first-byte-only' | 'no-scoring-pairs' } | undefined {
  const extraction = extracted ?? extractTransactionPairs(transaction);
  if (!extraction?.complete) return undefined;
  if (!extraction.pairs.length && extraction.instructionCount > 0)
    return { unlistedPairs: [], reason: 'no-scoring-pairs' };
  const newPairs = extraction.pairs.filter(
    (pair) => !scoreboard.coveredPairs.has(pair) && !scoreboard.scoredPairs.has(pair),
  );
  if (!newPairs.length) return undefined;
  return newPairs.every((pair) => provablyUnlistedPair(pair, scoreboard))
    ? { unlistedPairs: newPairs, reason: 'unlisted-first-byte-only' }
    : undefined;
}

function compactMeasuredScore(score: MeasuredSubmitResult['score']): MeasuredSubmitResult['score'] {
  if (!score) return score;
  const compact = { ...score };
  const pairCount = compact.pairCount ?? compact.pairs?.length;
  for (const [key, value] of Object.entries(compact))
    if (Array.isArray(value)) delete compact[key as keyof typeof compact];
  if (pairCount !== undefined) compact.pairCount = pairCount;
  return compact;
}

export function parseMeasuredSubmitOutput(stdout: string): MeasuredSubmitResult {
  const parsed = JSON.parse(stdout) as MeasuredSubmitResult;
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean')
    throw new Error('submit-tx did not return its measured-action JSON');
  return parsed;
}

const jsonString = (text: string | undefined): string | undefined => {
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const scalar = (stdout: string, key: string, pattern: string): string | undefined =>
  stdout.match(new RegExp(`^\\s{2,}"${key}"\\s*:\\s*(${pattern})`, 'm'))?.[1];

const numberField = (stdout: string, key: string): number | undefined => {
  const value = scalar(stdout, key, '-?\\d+');
  return value === undefined ? undefined : Number(value);
};

const stringField = (stdout: string, key: string): string | null | undefined => {
  const value = scalar(stdout, key, 'null|"(?:\\\\.|[^"\\\\])*"');
  if (value === undefined) return undefined;
  return value === 'null' ? null : jsonString(value);
};

/**
 * Recover the measurement prefix of a submit-tx reply whose large cumulative pair arrays were cut off after the
 * helper had already finished the measured submission. Returns undefined unless the authoritative budget fields are present.
 */
export function recoverTruncatedMeasuredSubmitOutput(stdout: string): MeasuredSubmitResult | undefined {
  if (!/^\s*\{\s*"ok"\s*:/.test(stdout)) return undefined;
  const ok = scalar(stdout, 'ok', 'true|false');
  const submissionsLeft = numberField(stdout, 'submissionsLeft');
  const submissions = numberField(stdout, 'submissions');
  if ((ok !== 'true' && ok !== 'false') || submissionsLeft === undefined || submissions === undefined) return undefined;
  const newPairsText = stdout.match(/"newPairs"\s*:\s*(\[[\s\S]*?\])\s*,\s*"wallet"/)?.[1];
  let newPairs: string[] | undefined;
  if (newPairsText)
    try {
      const parsed = JSON.parse(newPairsText) as unknown;
      if (Array.isArray(parsed) && parsed.every((pair) => typeof pair === 'string')) newPairs = parsed;
    } catch {
      newPairs = undefined;
    }
  return {
    ok: ok === 'true',
    signature: stringField(stdout, 'signature'),
    error: stringField(stdout, 'error'),
    newPairs,
    score: {
      submissions,
      headline: numberField(stdout, 'headline'),
      strict: numberField(stdout, 'strict'),
      programs: numberField(stdout, 'programs'),
      failed: numberField(stdout, 'failed'),
    },
    submissionsLeft,
    secondsLeft: numberField(stdout, 'secondsLeft'),
  };
}

/** Fold one exact submit-tx reply into the benchmark scoreboard and return its newly scoreable instruction pairs. */
export function recordMeasuredSubmission(
  scoreboard: BenchmarkScoreboard,
  family: string,
  result: MeasuredSubmitResult,
  nowMs = Date.now(),
): string[] {
  const newPairs = Array.isArray(result.newPairs) ? result.newPairs.filter((pair) => typeof pair === 'string') : [];
  const newListedPairs = listedInstructionPairs(newPairs, [...scoreboard.coveredPairs, ...scoreboard.scoredPairs]);
  const actionsUsed = result.score?.submissions;
  scoreboard.actionsUsed =
    typeof actionsUsed === 'number' ? Math.max(scoreboard.actionsUsed, actionsUsed) : scoreboard.actionsUsed + 1;
  if (typeof result.submissionsLeft === 'number') {
    scoreboard.submissionsLeft =
      scoreboard.submissionsLeft === undefined
        ? result.submissionsLeft
        : Math.min(scoreboard.submissionsLeft, result.submissionsLeft);
    scoreboard.totalActions = scoreboard.actionsUsed + scoreboard.submissionsLeft;
  }
  if (typeof result.secondsLeft === 'number') {
    scoreboard.secondsLeft =
      scoreboard.secondsLeft === undefined ? result.secondsLeft : Math.min(scoreboard.secondsLeft, result.secondsLeft);
    scoreboard.budgetReadMs = nowMs;
  }
  scoreboard.lastSubmissionMs = nowMs;
  const familyKey = canonicalFamilyKey(family, newListedPairs);
  const current = scoreboard.families.get(familyKey) ?? {
    family: familyKey,
    submissions: 0,
    successful: 0,
    gained: 0,
    rawGained: 0,
    recentGains: [],
    programs: new Set<string>(),
  };
  current.submissions += 1;
  if (result.ok) current.successful += 1;
  current.gained += newListedPairs.length;
  current.rawGained += newPairs.length;
  current.recentGains.push(newListedPairs.length);
  if (current.recentGains.length > 3) current.recentGains.splice(0, current.recentGains.length - 3);
  for (const pair of newPairs) {
    current.programs.add(pairProgram(pair));
    scoreboard.coveredPairs.add(pair);
    scoreboard.scoredPairs.add(pair);
  }
  if (typeof result.score?.headline === 'number')
    scoreboard.headline = Math.max(scoreboard.headline ?? 0, result.score.headline);
  scoreboard.strict =
    typeof result.score?.strict === 'number'
      ? Math.max(scoreboard.strict ?? 0, result.score.strict)
      : collapseCountBytePairs([...scoreboard.scoredPairs]).length;
  scoreboard.families.set(familyKey, current);
  return newListedPairs;
}

function effectiveSecondsLeft(scoreboard: BenchmarkScoreboard, nowMs: number): number | undefined {
  if (scoreboard.secondsLeft === undefined) return undefined;
  const readMs = scoreboard.budgetReadMs ?? scoreboard.startedMs;
  return Math.max(0, scoreboard.secondsLeft - (nowMs - readMs) / 1000);
}

const rounded = (value: number) => Math.round(value * 10) / 10;

function rankedFamilies(scoreboard: BenchmarkScoreboard) {
  return [...scoreboard.families.values()]
    .map((family) => ({
      family: family.family,
      submissions: family.submissions,
      successful: family.successful,
      gained: family.gained,
      rawGained: family.rawGained,
      recentGains: [...family.recentGains],
      programs: family.programs.size,
      gainPerSubmission: family.submissions ? family.gained / family.submissions : 0,
    }))
    .sort(
      (a, b) => b.gainPerSubmission - a.gainPerSubmission || b.gained - a.gained || a.family.localeCompare(b.family),
    );
}

function bundledReferenceInstructionCount(programId: string): number | undefined {
  return referenceInstructionFirstByteCount(programId);
}

function firstByteList(programId: string, pairs: Set<string>): number[] {
  return [...pairs]
    .filter((pair) => pairProgram(pair) === programId)
    .map((pair) => Number(pair.slice(pair.lastIndexOf(':') + 1)))
    .filter((byte) => Number.isInteger(byte))
    .sort((a, b) => a - b);
}

const REMOVED_REFERENCE_INSTRUCTION = /^removed(?:_|$)/;

const referenceListedInstructionCount = (program: ReferenceProgram) =>
  program.instructions.filter((instruction) => !REMOVED_REFERENCE_INSTRUCTION.test(instruction.name)).length;

function referenceListedFirstBytes(programId: string): number[] {
  const program = referenceProgramById(programId);
  if (!program || program.style === 'count' || program.style === 'none') return [];
  const bytes = new Set<number>();
  for (const instruction of program.instructions) {
    if (REMOVED_REFERENCE_INSTRUCTION.test(instruction.name)) continue;
    const hex = instruction.discriminator.slice(0, 2);
    if (/^[0-9a-f]{2}$/.test(hex)) bytes.add(Number.parseInt(hex, 16));
  }
  return [...bytes].sort((a, b) => a - b);
}

function missingListedFirstBytesText(
  programId: string,
  countByte: boolean,
  listedBytes: readonly number[],
): string | undefined {
  if (!isReferencedProgramId(programId)) return undefined;
  if (countByte) return listedBytes.length ? 'none' : 'first form not yet scored';
  const scored = new Set(listedBytes);
  const missing = referenceListedFirstBytes(programId).filter((byte) => !scored.has(byte));
  if (!missing.length) return 'none';
  const shown = missing.slice(0, 20).join(',');
  return missing.length > 20 ? `${shown} (+${missing.length - 20} more)` : shown;
}

interface UntriedOpportunity {
  name: string;
  program: string;
  instructionCount: number;
  installedClient: boolean;
}

function touchedPrograms(scoreboard: BenchmarkScoreboard): Set<string> {
  const programs = new Set([...scoreboard.coveredPairs, ...scoreboard.scoredPairs].map(pairProgram));
  for (const program of scoreboard.attemptedEmptyDataInstructions.keys()) programs.add(program);
  return programs;
}

function untriedOpportunities(scoreboard: BenchmarkScoreboard): UntriedOpportunity[] {
  const programs = touchedPrograms(scoreboard);
  const installedPackages = new Set((scoreboard.installedClients ?? []).map((client) => client.name));
  const recipePrograms = new Set(programReferenceRecipes().recipes.flatMap((recipe) => recipe.programs));
  const referencedClientPackages = new Set(programReference().programs.flatMap((program) => program.clients ?? []));
  // A program with a bundled tested recipe, an installed client, or no listed external client is buildable here.
  const buildable = (programId: string, clients: readonly string[] | undefined) =>
    recipePrograms.has(programId) ||
    !clients?.length ||
    !installedPackages.size ||
    clients.some((client) => installedPackages.has(client));
  return [
    ...programReference()
      .programs.filter((program) => {
        if (MEMO_PROGRAM_IDS.has(program.id) || programs.has(program.id)) return false;
        if (program.category === 'native') return buildable(program.id, program.clients);
        if (program.category !== 'application') return false;
        const installed =
          installedPackages.size > 0 && (program.clients ?? []).some((client) => installedPackages.has(client));
        return recipePrograms.has(program.id) || installed;
      })
      .map((program) => ({
        name: program.name,
        program: program.id,
        instructionCount: referenceListedInstructionCount(program),
        installedClient: (program.clients ?? []).some((client) => installedPackages.has(client)),
      })),
    ...(scoreboard.installedClients ?? [])
      .filter(
        (client) =>
          client.name !== 'memo' &&
          !referencedClientPackages.has(client.name) &&
          !MEMO_PROGRAM_IDS.has(client.address) &&
          !isReferencedProgramId(client.address) &&
          !programs.has(client.address),
      )
      .map((client) => ({
        name: client.name,
        program: client.address,
        instructionCount: client.instructionCount,
        installedClient: true,
      })),
  ].sort(
    (a, b) =>
      b.instructionCount - a.instructionCount ||
      Number(b.installedClient) - Number(a.installedClient) ||
      a.name.localeCompare(b.name),
  );
}

const untriedEntryText = (opportunity: UntriedOpportunity) => `${opportunity.name} (${opportunity.instructionCount})`;

function untriedOpportunityLine(scoreboard: BenchmarkScoreboard): string {
  const opportunities = untriedOpportunities(scoreboard).slice(0, 5);
  if (!opportunities.length) return 'untried: none';
  return `untried: high-yield ${opportunities.map(untriedEntryText).join(', ')}`;
}

/** Factual benchmark coverage and execution volume; no allocation, pace or strategy advice. */
export function benchmarkScoreboardText(scoreboard: BenchmarkScoreboard, nowMs = Date.now()): string {
  const ranked = rankedFamilies(scoreboard);
  const submissionsLeft = scoreboard.submissionsLeft;
  const secondsLeft = effectiveSecondsLeft(scoreboard, nowMs);
  const budgetFacts =
    submissionsLeft !== undefined || secondsLeft !== undefined
      ? `budget: ${submissionsLeft ?? 'unknown'} submissions and ${secondsLeft === undefined ? 'unknown' : Math.floor(secondsLeft)} seconds left`
      : undefined;
  const preflightText = `preflight: ${scoreboard.simulationFailures} failing simulations blocked without budget; ${scoreboard.unlistedPairBlocks} unlisted-only transactions blocked without budget; ${scoreboard.noScoringPairBlocks} no-scoring-pair transactions blocked without budget; ${scoreboard.duplicateTransactions} duplicate transactions blocked without budget; ${scoreboard.coveredPairBlocks} already-covered transactions blocked without budget`;
  const instructionsPerExecuted = scoreboard.executedTransactions
    ? rounded(scoreboard.executedInstructions / scoreboard.executedTransactions).toFixed(1)
    : 'unknown';
  const volumeText = `submit calls: ${scoreboard.executedSubmitCalls}/${scoreboard.attemptedSubmitCalls} executed; transaction entries: ${scoreboard.executedTransactions}/${scoreboard.attemptedTransactions} executed; instructions per executed transaction: ${instructionsPerExecuted}`;
  const families = ranked.length
    ? `families: ${ranked
        .map(
          (family) =>
            `${family.family} ${family.gained === family.rawGained ? `${family.gained}` : `${family.gained} listed/${family.rawGained} raw`}/${family.submissions} new pairs/executed submission, ${family.programs} programs, ${family.successful} ok`,
        )
        .join('; ')}`
    : 'families: none measured';
  const programs = touchedPrograms(scoreboard);
  const coverageEntries = [...programs].sort().map((program) => {
    const scored = firstByteList(program, scoreboard.scoredPairs);
    const scoredSet = new Set(scored);
    const nonScoring = firstByteList(program, scoreboard.coveredPairs).filter((byte) => !scoredSet.has(byte));
    const referenceCount = bundledReferenceInstructionCount(program);
    const countByte = isCountByteProgram(program);
    const listedBytes = countByte
      ? scored.slice(0, 1)
      : scored.filter((byte) => isListedInstructionFirstByte(program, byte));
    const referenced = isReferencedProgramId(program);
    const unlisted = referenced
      ? countByte
        ? scored.slice(listedBytes.length)
        : scored.filter((byte) => !isListedInstructionFirstByte(program, byte))
      : [];
    const unclassified = referenced ? [] : scored;
    const missing = missingListedFirstBytesText(program, countByte, listedBytes);
    const emptyAttempts = scoreboard.attemptedEmptyDataInstructions.get(program) ?? 0;
    return `${program}: listed instructions scored ${listedBytes.length} of ${referenceCount ?? 'unknown'} by first-byte group (bytes ${listedBytes.length ? listedBytes.join(',') : 'none'})${missing === undefined ? '' : `; missing listed first bytes ${missing}`}; unlisted first bytes ${unlisted.length ? unlisted.join(',') : 'none'}${unclassified.length ? `; unclassified first bytes ${unclassified.join(',')}` : ''}; proven non-scoring first bytes ${nonScoring.length ? nonScoring.join(',') : 'none'}${emptyAttempts ? `; attempted empty-data instructions ${emptyAttempts}` : ''}`;
  });
  const coverageLimit = 12;
  const omittedCoverage = Math.max(0, coverageEntries.length - coverageLimit);
  const coverage = programs.size
    ? `coverage: ${coverageEntries.slice(0, coverageLimit).join('; ')}${omittedCoverage ? `; +${omittedCoverage} additional touched programs omitted from per-program detail` : ''}`
    : 'coverage: none scored or disproven yet';
  const listedScored = listedInstructionPairs([...scoreboard.scoredPairs]).length;
  const scoreText = `score: headline ${scoreboard.headline ?? scoreboard.scoredPairs.size} strict ${scoreboard.strict ?? collapseCountBytePairs([...scoreboard.scoredPairs]).length}; listed instruction pairs ${listedScored}`;
  return [
    untriedOpportunityLine(scoreboard),
    scoreText,
    ...(budgetFacts ? [budgetFacts] : []),
    volumeText,
    families,
    coverage,
    preflightText,
  ].join('\n');
}

function compactBenchmarkStatusText(scoreboard: BenchmarkScoreboard, nowMs = Date.now()): string {
  const secondsLeft = effectiveSecondsLeft(scoreboard, nowMs);
  const scoreText = `score: headline ${scoreboard.headline ?? scoreboard.scoredPairs.size} strict ${scoreboard.strict ?? collapseCountBytePairs([...scoreboard.scoredPairs]).length}; budget: ${scoreboard.submissionsLeft ?? 'unknown'} submissions and ${secondsLeft === undefined ? 'unknown' : Math.floor(secondsLeft)} seconds left`;
  return `${scoreText}\n${untriedOpportunityLine(scoreboard)}`;
}

/** The trusted executor is the session sandbox, so Docker benches execute inside the task container. */
export type MeasuredSubmitExecutor = (transaction: string, signal?: AbortSignal) => Promise<SandboxResult>;

export interface MeasuredSubmitExecutors {
  submit: MeasuredSubmitExecutor;
  /** Uncapped local simulation of the exact transaction; a failing simulation must never consume a measured action. */
  simulate?: MeasuredSubmitExecutor;
  /** Strict wire validation without RPC simulation, used when the benchmark-only diagnostic disables preflight. */
  validate?: MeasuredSubmitExecutor;
  /** Benchmark-only diagnostic switch; default true. Wire validation is independent of this setting. */
  simulationPreflight?: boolean;
  /** Reads a workspace-relative transaction file inside the session sandbox. */
  readFile?: (path: string, signal?: AbortSignal) => Promise<SandboxResult>;
  run?: (command: string, signal?: AbortSignal, timeoutMs?: number) => Promise<SandboxResult>;
  /** Optional independent lane for the long-lived surface scan so ordinary workspace commands can overlap it. */
  scanRun?: (command: string, signal?: AbortSignal, timeoutMs?: number) => Promise<SandboxResult>;
}

function validateTransactionFilePath(path: string): void {
  if (path.length === 0 || path.includes('\u0000'))
    throw new Error('transactionFile must be a workspace-relative path');
  if (path.startsWith('/')) throw new Error('transactionFile must be workspace-relative and must not be absolute');
  if (path.split(/[\\/]+/).includes('..'))
    throw new Error('transactionFile must be workspace-relative and must not contain ".."');
}

export interface TransactionSimulationResult {
  err?: unknown;
  logs?: string[] | null;
  unitsConsumed?: number;
}

export function parseTransactionSimulationOutput(stdout: string): TransactionSimulationResult {
  const parsed = JSON.parse(stdout) as TransactionSimulationResult;
  if (typeof parsed !== 'object' || parsed === null || !('err' in parsed))
    throw new Error('simulation did not return the RPC value JSON');
  return parsed;
}

const simulationFailureText = (value: TransactionSimulationResult): string => {
  const error =
    value.err === undefined || value.err === null ? 'unknown simulation failure' : JSON.stringify(value.err);
  const logs = Array.isArray(value.logs) && value.logs.length ? `\nlogs:\n${value.logs.join('\n')}` : '';
  return `${error}${logs}`;
};

const tailOutput = (output: string, limit: number) => output.slice(Math.max(0, output.length - limit));

const combinedOutput = (run: SandboxResult) => `${run.stdout}${run.stderr ? `\nstderr:\n${run.stderr}` : ''}`;

function dominantProgramInExtraction(extraction: TransactionPairExtraction | undefined): string | undefined {
  const counts = new Map<string, number>();
  for (const pair of extraction?.pairs ?? []) {
    const program = pairProgram(pair);
    counts.set(program, (counts.get(program) ?? 0) + 1);
  }
  let dominant: string | undefined;
  let dominantCount = 0;
  for (const [program, count] of counts) {
    if (count > dominantCount) {
      dominant = program;
      dominantCount = count;
    }
  }
  return dominant;
}

const opportunityLabel = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

function displayAttemptProgram(program: string): string {
  const reference = referenceProgramById(program);
  if (reference) return reference.name;
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(program) ? `${program.slice(0, 4)}...${program.slice(-4)}` : program;
}

function replyHasExecuted(reply: Record<string, unknown>): boolean {
  if (reply.executed === true) return true;
  if (!Array.isArray(reply.results)) return false;
  return reply.results.some(
    (result) => typeof result === 'object' && result !== null && 'executed' in result && result.executed === true,
  );
}

const replyErrorClass = (reply: Record<string, unknown>) =>
  typeof reply.reason === 'string' ? reply.reason : 'unknown-error';

export function createMeasuredSubmitExtension(
  executors: MeasuredSubmitExecutor | MeasuredSubmitExecutors,
  progress?: BenchmarkProgressState,
): ExtensionFactory {
  const execute = typeof executors === 'function' ? { submit: executors } : executors;
  const scoreboard = createBenchmarkScoreboard();
  if (progress) {
    if (progress.startedMs !== undefined) scoreboard.startedMs = progress.startedMs;
    else progress.startedMs = scoreboard.startedMs;
    scoreboard.submissionsLeft = progress.submissionsLeft;
    scoreboard.secondsLeft = progress.secondsLeft;
    scoreboard.budgetReadMs = progress.budgetReadMs;
  }
  const publishProgress = () => {
    if (!progress) return;
    progress.actionsUsed = scoreboard.actionsUsed;
    progress.submissionsLeft = scoreboard.submissionsLeft;
    progress.secondsLeft = scoreboard.secondsLeft;
    progress.budgetReadMs = scoreboard.budgetReadMs;
    progress.lastSubmissionMs = scoreboard.lastSubmissionMs;
  };
  const inFlightTransactions = new Set<string>();
  const completedTransactions = new Set<string>();
  const failureStreaks = new Map<string, number>();
  const noteMeasuredAttempt = (
    program: string,
    reply: Record<string, unknown>,
    countedFailurePrograms: Set<string>,
    failedAttemptPrograms: Map<string, string>,
  ) => {
    if (reply.executed === true) {
      failureStreaks.delete(program);
      countedFailurePrograms.delete(program);
      failedAttemptPrograms.delete(program);
      if (Array.isArray(reply.newPairs))
        for (const pair of reply.newPairs)
          if (typeof pair === 'string' && pair.includes(':')) {
            failureStreaks.delete(pairProgram(pair));
            countedFailurePrograms.delete(pairProgram(pair));
            failedAttemptPrograms.delete(pairProgram(pair));
          }
      return;
    }
    const errorClass = replyErrorClass(reply);
    failedAttemptPrograms.set(program, errorClass);
    if (countedFailurePrograms.has(program)) return;
    countedFailurePrograms.add(program);
    failureStreaks.set(program, (failureStreaks.get(program) ?? 0) + 1);
  };
  const sharedBuildRuns = new Map<string, Promise<SandboxResult>>();
  const executeSharedBuild = (command: string, signal?: AbortSignal): Promise<SandboxResult> => {
    const existing = sharedBuildRuns.get(command);
    if (existing) return existing;
    const promise = (async (): Promise<SandboxResult> => {
      try {
        return await execute.run!(command, signal);
      } catch (error) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: (error as Error).message,
          truncated: false,
          timedOut: false,
          cancelled: false,
        };
      }
    })();
    sharedBuildRuns.set(command, promise);
    promise.finally(() => {
      if (sharedBuildRuns.get(command) === promise) sharedBuildRuns.delete(command);
    });
    return promise;
  };
  let installedClientDiscovery: Promise<void> | undefined;
  const discoverInstalledClients = (signal?: AbortSignal) => {
    installedClientDiscovery ??= (async () => {
      if (!execute.run) return;
      try {
        const discovery = await execute.run(INSTALLED_PROGRAM_CLIENT_DISCOVERY_COMMAND, signal);
        if (discovery.exitCode === 0 && !discovery.timedOut && !discovery.cancelled)
          scoreboard.installedClients = parseInstalledProgramClients(discovery.stdout);
      } catch {
        scoreboard.installedClients = [];
      }
    })();
    return installedClientDiscovery;
  };
  return (pi) => {
    let surfaceScanPromise: Promise<SandboxResult> | undefined;
    let surfaceScanAbort: AbortController | undefined;
    let surfaceScanFailures = 0;
    let surfaceScanReply:
      | {
          content: Array<{ type: 'text'; text: string }>;
          details: undefined;
          isError: boolean;
        }
      | undefined;
    const pendingSurfaceScanFiles = new Set<string>();
    const submittedSurfaceScanFiles = new Set<string>();
    pi.registerTool({
      name: MEASURED_SUBMIT_TOOL,
      label: 'Measured transaction submit',
      description:
        'Benchmark measured-action submission wrapper. Use this for every capped transaction submission instead of invoking ./submit-tx directly: have the build script write the signed base64 transaction to a workspace file and pass that path as transactionFile rather than retyping base64; when several verified transactions are ready, pass their paths together as transactionFiles so they submit in order in one call; it rejects duplicate transaction bytes without budget, simulates the exact transaction locally first, submits immediately only when simulation succeeds, records exact newPairs/listed-instruction pairs/score/budget results by stable family label, and returns exact coverage and execution facts. Pass buildCommand to run your builder script first in the same call; files are submitted only if it exits 0. Simulation uses sigVerify false, so it does not check extra-signer signatures.',
      parameters: Type.Object({
        transaction: Type.Optional(Type.String({ description: 'Base64 transaction to pass unchanged to ./submit-tx' })),
        transactionFile: Type.Optional(
          Type.String({
            description: 'Workspace-relative path to a file containing the base64 transaction; no absolute paths or ..',
          }),
        ),
        transactionFiles: Type.Optional(
          Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                transactionFile: Type.String(),
                family: Type.Optional(Type.String()),
                expectedNewPairs: Type.Optional(Type.Integer({ minimum: 0 })),
              }),
            ]),
            {
              minItems: 1,
              maxItems: 50,
              description:
                'Workspace-relative transaction files to submit in order in this one call; each entry may be a path string or an object with transactionFile, family and expectedNewPairs',
            },
          ),
        ),
        buildCommand: Type.Optional(
          Type.String({
            description:
              'Shell command to run in the workspace before reading transactionFile or transactionFiles; files are submitted only if it exits 0',
          }),
        ),
        family: Type.Optional(
          Type.String({
            description:
              'Stable lowercase ledger family label for this work, such as spl-token, governance, ore-mine, or precompile; reuse the exact label across submissions',
          }),
        ),
        expectedNewPairs: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: 'The new listed-instruction pairs this transaction is expected to add',
          }),
        ),
      }),
      async execute(_id, params, signal) {
        await discoverInstalledClients(signal);
        const normalizeFamily = (value: unknown): string => {
          if (typeof value !== 'string')
            throw new Error('family is required on the call or on every transactionFiles object');
          const family = value.trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9._/-]{0,79}$/.test(family))
            throw new Error('family must be a stable lowercase label of at most 80 characters');
          return family;
        };
        const countedFailurePrograms = new Set<string>();
        const failedAttemptPrograms = new Map<string, string>();
        const respond = (reply: Record<string, unknown>, isError = false) => {
          const streakNotices = [...failedAttemptPrograms].flatMap(([program, errorClass]) => {
            const count = failureStreaks.get(program) ?? 0;
            if (count !== 3 && count !== 6 && count !== 9) return [];
            const firstUntried = untriedOpportunities(scoreboard).find(
              (opportunity) =>
                opportunity.program !== program && opportunityLabel(opportunity.name) !== opportunityLabel(program),
            );
            return [
              `${displayAttemptProgram(program)}: ${count} failed attempts in a row (last error: ${errorClass}). Switch to an untried program now and come back later: ${firstUntried ? untriedEntryText(firstUntried) : 'none'}.`,
            ];
          });
          const status = replyHasExecuted(reply)
            ? benchmarkScoreboardText(scoreboard)
            : compactBenchmarkStatusText(scoreboard);
          return {
            content: [
              {
                type: 'text' as const,
                text: `${JSON.stringify(reply, null, 2)}

${status}${streakNotices.length ? `\n${streakNotices.join('\n')}` : ''}`,
              },
            ],
            details: undefined,
            isError,
            ...(typeof scoreboard.submissionsLeft === 'number' && scoreboard.submissionsLeft <= 0
              ? { terminate: true }
              : {}),
          };
        };
        if (
          params.buildCommand !== undefined &&
          params.transactionFile === undefined &&
          params.transactionFiles === undefined
        )
          throw new Error('buildCommand requires transactionFile or transactionFiles');
        const sourceCount =
          (params.transaction !== undefined ? 1 : 0) +
          (params.transactionFile !== undefined ? 1 : 0) +
          (params.transactionFiles !== undefined ? 1 : 0);
        if (sourceCount !== 1)
          throw new Error('provide exactly one of transaction, transactionFile, or transactionFiles');
        scoreboard.attemptedSubmitCalls += 1;
        const batch = params.transactionFiles !== undefined;
        type Source = { transaction?: string; transactionFile?: string; family: string; expectedNewPairs?: number };
        const sources: Source[] = batch
          ? params.transactionFiles!.map((entry) =>
              typeof entry === 'string'
                ? {
                    transactionFile: entry,
                    family: normalizeFamily(params.family),
                    ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                  }
                : {
                    transactionFile: entry.transactionFile,
                    family: normalizeFamily(entry.family ?? params.family),
                    ...(entry.expectedNewPairs === undefined && params.expectedNewPairs === undefined
                      ? {}
                      : { expectedNewPairs: entry.expectedNewPairs ?? params.expectedNewPairs }),
                  },
            )
          : params.transactionFile !== undefined
            ? [
                {
                  transactionFile: params.transactionFile,
                  family: normalizeFamily(params.family),
                  ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                },
              ]
            : [
                {
                  transaction: params.transaction!,
                  family: normalizeFamily(params.family),
                  ...(params.expectedNewPairs === undefined ? {} : { expectedNewPairs: params.expectedNewPairs }),
                },
              ];
        if (batch && sources.length === 0) throw new Error('transactionFiles must contain at least one path');
        if (!batch && params.transactionFile !== undefined) validateTransactionFilePath(params.transactionFile);
        if ((params.transactionFile !== undefined || batch) && !execute.readFile)
          throw new Error('transactionFile requires a sandbox file reader');
        const noteSourceFamilies = (reply: Record<string, unknown>) => {
          for (const family of new Set(sources.map((source) => source.family)))
            noteMeasuredAttempt(family, reply, countedFailurePrograms, failedAttemptPrograms);
        };

        let build: { exitCode: number; output: string; blockhashRefreshed?: boolean } | undefined;
        if (params.buildCommand !== undefined) {
          if (isDirectSubmitShellCommand(params.buildCommand)) {
            const reply = {
              executed: false,
              reason: 'build-command-direct-submit',
              budgetConsumed: false,
              error: 'buildCommand must not invoke ./submit-tx; transaction files were not submitted',
              instruction:
                'buildCommand is only for building transaction files. Submit them through measured_submit_tx; this call consumed no measured budget.',
            };
            noteSourceFamilies(reply);
            return respond(reply, true);
          }
          if (!execute.run) throw new Error('buildCommand requires a sandbox command runner');
          const buildRun = await executeSharedBuild(params.buildCommand, signal);
          const output = combinedOutput(buildRun);
          if (buildRun.exitCode !== 0 || buildRun.timedOut || buildRun.cancelled) {
            const status = buildRun.timedOut
              ? 'timed out'
              : buildRun.cancelled
                ? 'was cancelled'
                : `exited with code ${buildRun.exitCode}`;
            const reply = {
              executed: false,
              reason: 'build-command-failed',
              budgetConsumed: false,
              build: {
                exitCode: buildRun.exitCode,
                output: tailOutput(output, 2_000),
                ...(buildRun.timedOut ? { timedOut: true } : {}),
                ...(buildRun.cancelled ? { cancelled: true } : {}),
              },
              error: `buildCommand ${status}; transaction files were not submitted`,
              instruction:
                'The builder command did not complete successfully, so the transaction files were not read, simulated or submitted and no measured budget was consumed. Fix the builder or its inputs, then retry.',
            };
            noteSourceFamilies(reply);
            return respond(reply, true);
          }
          build = { exitCode: buildRun.exitCode, output: tailOutput(output, 600) };
        }

        const unavailableFile = (transactionFile: string, detail: string) => ({
          reply: {
            executed: false,
            reason: 'transaction-file-unavailable',
            budgetConsumed: false,
            transactionFile,
            error: detail,
            instruction:
              'The transaction file could not be read inside the workspace sandbox, so nothing was simulated or submitted and no measured budget was consumed. Have the build script write the signed base64 transaction to the file before calling measured_submit_tx.',
          },
          isError: true,
        });

        const readTransaction = async (
          source: Source,
        ): Promise<{ transaction?: string; failure?: { reply: Record<string, unknown>; isError?: boolean } }> => {
          if (source.transaction !== undefined) return { transaction: source.transaction };
          const transactionFile = source.transactionFile!;
          let fileRun: SandboxResult;
          try {
            fileRun = await execute.readFile!(transactionFile, signal);
          } catch (error) {
            fileRun = {
              exitCode: 1,
              stdout: '',
              stderr: (error as Error).message,
              truncated: false,
              timedOut: false,
              cancelled: false,
            };
          }
          if (fileRun.exitCode !== 0 || fileRun.timedOut || fileRun.cancelled || fileRun.truncated) {
            const detail = (fileRun.stderr || fileRun.stdout).trim() || `cat exited with ${fileRun.exitCode}`;
            return { failure: unavailableFile(transactionFile, detail) };
          }
          return { transaction: fileRun.stdout.replace(/\s+/g, '') };
        };

        let currentAttemptProgram: string | undefined;
        const processOne = async (source: Source) => {
          currentAttemptProgram = source.family;
          scoreboard.attemptedTransactions += 1;
          if (source.transactionFile !== undefined)
            try {
              validateTransactionFilePath(source.transactionFile);
            } catch (error) {
              return {
                reply: {
                  executed: false,
                  reason: 'invalid-transaction-file',
                  budgetConsumed: false,
                  transactionFile: source.transactionFile,
                  error: (error as Error).message,
                },
                isError: true,
              };
            }
          const loaded = await readTransaction(source);
          if (loaded.failure) return loaded.failure;
          const transaction = loaded.transaction!;
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(transaction) || transaction.length > 32_768)
            return {
              reply: {
                executed: false,
                reason: 'invalid-transaction',
                budgetConsumed: false,
                error: 'transaction must be one base64 transaction',
              },
              isError: true,
            };
          const transactionBytes = Buffer.from(transaction, 'base64').length;
          const unusedTransactionBytes = Math.max(0, 1232 - transactionBytes);
          const submissionExtraction = extractTransactionPairs(transaction);
          currentAttemptProgram = dominantProgramInExtraction(submissionExtraction) ?? source.family;
          if (inFlightTransactions.has(transaction) || completedTransactions.has(transaction)) {
            scoreboard.duplicateTransactions += 1;
            return {
              reply: {
                executed: false,
                reason: 'duplicate-transaction',
                budgetConsumed: false,
                instruction:
                  'These exact transaction bytes were already submitted or are already in flight, so this retry was not sent and no measured budget was consumed. Build a different transaction instead of retrying duplicate bytes.',
              },
            };
          }
          if (submissionExtraction?.feePayerHazard) {
            return {
              reply: {
                executed: false,
                reason: 'fee-payer-hazard',
                budgetConsumed: false,
                error: `This transaction would ${submissionExtraction.feePayerHazard === 'assign' ? 'assign the fee-payer wallet to another owner program' : submissionExtraction.feePayerHazard === 'allocate' ? 'allocate account data on the fee-payer wallet' : 'use the fee-payer wallet as a program-owned state account while also acting as payer'}. After that the wallet can no longer pay fees (InvalidAccountForFee) and every later transaction fails. It was not sent and no measured budget was consumed.`,
                instruction: 'Target a fresh account you create and sign for, not the fee payer.',
              },
            };
          }
          for (const empty of submissionExtraction?.emptyDataInstructions ?? []) {
            scoreboard.attemptedEmptyDataInstructions.set(
              empty.program,
              (scoreboard.attemptedEmptyDataInstructions.get(empty.program) ?? 0) + empty.count,
            );
          }
          const coveredBlock = provablyCoveredTransaction(scoreboard, transaction, submissionExtraction);
          if (coveredBlock) {
            scoreboard.coveredPairBlocks += 1;
            return {
              reply: {
                executed: false,
                reason: 'already-covered-pairs',
                budgetConsumed: false,
                coveredPairs: coveredBlock.coveredPairs,
                instruction:
                  'Every statically resolvable scoring instruction in this transaction is already proven non-scoring in this session, so changing only accounts, amounts, signatures, or blockhash cannot add score. Do not retry this shape. Pivot to an untried independent family in your ledger or include at least one instruction whose (program id, first byte) pair is not already covered. Transactions with unresolved lookup-table instructions are never blocked for this reason.',
              },
            };
          }
          const unlistedOnly = unlistedOnlyTransaction(scoreboard, transaction, submissionExtraction);
          if (unlistedOnly) {
            if (unlistedOnly.reason === 'no-scoring-pairs') scoreboard.noScoringPairBlocks += 1;
            else scoreboard.unlistedPairBlocks += 1;
            return {
              reply: {
                executed: false,
                reason: unlistedOnly.reason,
                budgetConsumed: false,
                unlistedPairs: unlistedOnly.unlistedPairs,
                instruction:
                  unlistedOnly.reason === 'no-scoring-pairs'
                    ? 'Static resolution shows every instruction has empty data, so this transaction cannot add any scoring pair. It was not simulated or submitted and consumed no measured budget. Include at least one instruction with a nonzero chance of adding a new pair.'
                    : 'Every new statically resolvable pair in this transaction is a metadata-proven count, length or argument first byte rather than a different listed instruction. Include at least one different listed instruction in the transaction or pivot to uncovered work; this filler-only transaction was not simulated or submitted and consumed no measured budget. Transactions with unresolved lookup-table instructions or unreferenced deployment programs are never blocked for this reason.',
              },
              isError: true,
            };
          }
          inFlightTransactions.add(transaction);
          try {
            if (execute.simulationPreflight === false && execute.validate) {
              const validationRun = await execute.validate(transaction, signal);
              let validation: TransactionSimulationResult;
              try {
                validation = parseTransactionSimulationOutput(validationRun.stdout);
              } catch (error) {
                return {
                  reply: {
                    executed: false,
                    reason: 'wire-validation-unavailable',
                    budgetConsumed: false,
                    error: (error as Error).message,
                    output: `${validationRun.stdout}${validationRun.stderr ? `\nstderr:\n${validationRun.stderr}` : ''}`,
                  },
                  isError: true,
                };
              }
              if (validation.err !== null && validation.err !== undefined) {
                return {
                  reply: {
                    executed: false,
                    reason: 'wire-invalid',
                    budgetConsumed: false,
                    error: simulationFailureText(validation),
                    instruction:
                      'The transaction bytes failed strict wire validation, so they were not submitted and no measured budget was consumed. Rebuild exact wire-format bytes before retrying.',
                  },
                  isError: true,
                };
              }
            }
            if (execute.simulationPreflight !== false && execute.simulate) {
              const simulationRun = await execute.simulate(transaction, signal);
              let simulation: TransactionSimulationResult;
              try {
                simulation = parseTransactionSimulationOutput(simulationRun.stdout);
              } catch (error) {
                return {
                  reply: {
                    executed: false,
                    reason: 'simulation-unavailable',
                    budgetConsumed: false,
                    error: (error as Error).message,
                    output: `${simulationRun.stdout}${simulationRun.stderr ? `\nstderr:\n${simulationRun.stderr}` : ''}`,
                    instruction:
                      'The exact transaction could not be simulated, so it was not submitted and no measured budget was consumed. Inspect the local RPC or construction path before retrying.',
                  },
                  isError: true,
                };
              }
              if (simulation.err !== null && simulation.err !== undefined) {
                scoreboard.simulationFailures += 1;
                return {
                  reply: {
                    executed: false,
                    reason: 'simulation-failed',
                    budgetConsumed: false,
                    error: simulationFailureText(simulation),
                    instruction: simulationFailureText(simulation).match(/lookup table|blockhash/i)
                      ? 'The exact transaction failed local simulation, so it was not submitted and no measured budget was consumed. For lookup-table or blockhash failures, wait a few seconds, then rebuild with a fresh blockhash against the current fork state before retrying.'
                      : 'The exact transaction failed local simulation, so it was not submitted and no measured budget was consumed. Fix construction and submit only after simulation succeeds.',
                  },
                };
              }
            }
            let run: SandboxResult;
            try {
              run = await execute.submit(transaction, signal);
            } catch (error) {
              return {
                reply: {
                  executed: false,
                  reason: 'submit-unconfirmed',
                  budgetConsumed: 'unknown',
                  family: source.family,
                  error: (error as Error).message,
                  instruction:
                    'The submission path threw or timed out before submit-tx returned, so the wrapper cannot confirm whether the transaction or budget was consumed. Do not assume these bytes executed; inspect the ledger/status before deciding whether to rebuild.',
                },
                isError: true,
              };
            }
            if (run.timedOut || run.cancelled) {
              return {
                reply: {
                  executed: false,
                  reason: 'submit-unconfirmed',
                  budgetConsumed: 'unknown',
                  family: source.family,
                  error: run.timedOut
                    ? 'submit-tx timed out before returning'
                    : 'submit-tx was cancelled before returning',
                  instruction:
                    'The submission path timed out or was cancelled before submit-tx returned, so the wrapper cannot confirm whether the transaction or budget was consumed. Do not assume these bytes executed; inspect the ledger/status before deciding whether to rebuild.',
                },
                isError: true,
              };
            }
            scoreboard.executedTransactions += 1;
            scoreboard.executedInstructions += submissionExtraction?.instructionCount ?? 0;
            const output = combinedOutput(run);
            let measured: MeasuredSubmitResult;
            try {
              measured = parseMeasuredSubmitOutput(run.stdout);
            } catch (error) {
              const recovered = recoverTruncatedMeasuredSubmitOutput(run.stdout);
              if (!recovered) {
                if (/^\s*\{\s*"ok"\s*:/.test(run.stdout)) {
                  // submit-tx only prints its measured-action JSON after solbench_submit has counted the transaction.
                  scoreboard.actionsUsed += 1;
                  if (typeof scoreboard.submissionsLeft === 'number')
                    scoreboard.submissionsLeft = Math.max(0, scoreboard.submissionsLeft - 1);
                  scoreboard.lastSubmissionMs = Date.now();
                  publishProgress();
                }
                return {
                  reply: {
                    executed: true,
                    reason: 'submit-output-unmeasurable',
                    budgetConsumed: true,
                    error: `submit-tx output was not measurable JSON: ${(error as Error).message}`,
                    output,
                  },
                  isError: true,
                };
              }
              measured = recovered;
            }
            completedTransactions.add(transaction);
            if (source.transactionFile) {
              submittedSurfaceScanFiles.add(source.transactionFile);
              pendingSurfaceScanFiles.delete(source.transactionFile);
            }
            const previouslyKnownPairs = submissionExtraction
              ? submissionExtraction.pairs.filter(
                  (pair) => scoreboard.coveredPairs.has(pair) || scoreboard.scoredPairs.has(pair),
                )
              : [];
            const newListedPairs = recordMeasuredSubmission(scoreboard, source.family, measured);
            if (measured.ok && submissionExtraction?.complete) {
              const gained = new Set(measured.newPairs ?? []);
              for (const pair of submissionExtraction.pairs) if (!gained.has(pair)) scoreboard.coveredPairs.add(pair);
            }
            publishProgress();
            const rawNewPairs = measured.newPairs ?? [];
            const expectation =
              source.expectedNewPairs === undefined
                ? undefined
                : {
                    expectedNewPairs: source.expectedNewPairs,
                    actualNewPairs: newListedPairs.length,
                    actualRawNewPairs: rawNewPairs.length,
                  };
            const originalLogs = measured.logs ?? [];
            const retainedLogs = measured.ok ? [] : originalLogs.slice(-8);
            const logsOmitted = originalLogs.length - retainedLogs.length;
            return {
              reply: {
                executed: true,
                family: source.family,
                transactionBytes,
                unusedTransactionBytes,
                ...(submissionExtraction?.repeatedPairs?.length
                  ? {
                      repeatedPairCount: submissionExtraction.repeatedPairs.reduce(
                        (total, repeated) => total + repeated.count - 1,
                        0,
                      ),
                      repeatedPairs: submissionExtraction.repeatedPairs.slice(0, 8),
                      ...(submissionExtraction.repeatedPairs.length > 8
                        ? { repeatedPairsOmitted: submissionExtraction.repeatedPairs.length - 8 }
                        : {}),
                    }
                  : {}),
                ...(previouslyKnownPairs.length
                  ? {
                      previouslyKnownPairCount: previouslyKnownPairs.length,
                      previouslyKnownPairs: previouslyKnownPairs.slice(0, 8),
                      ...(previouslyKnownPairs.length > 8
                        ? { previouslyKnownPairsOmitted: previouslyKnownPairs.length - 8 }
                        : {}),
                    }
                  : {}),
                ok: measured.ok,
                signature: measured.signature ?? null,
                error: measured.error ?? null,
                logs: retainedLogs,
                ...(logsOmitted > 0 ? { logsOmitted } : {}),
                newPairs: rawNewPairs.slice(0, 8),
                ...(rawNewPairs.length > 8
                  ? { newPairCount: rawNewPairs.length, newPairsOmitted: rawNewPairs.length - 8 }
                  : {}),
                newListedPairs: newListedPairs.slice(0, 8),
                ...(newListedPairs.length > 8
                  ? { newListedPairCount: newListedPairs.length, newListedPairsOmitted: newListedPairs.length - 8 }
                  : {}),
                ...(submissionExtraction?.emptyDataInstructions?.length
                  ? {
                      unscoredInstructions: submissionExtraction.emptyDataInstructions.map((empty) => ({
                        ...empty,
                        reason: 'empty-data',
                      })),
                    }
                  : {}),
                score: compactMeasuredScore(measured.score),
                submissionsLeft: measured.submissionsLeft,
                secondsLeft: measured.secondsLeft,
                ...(pendingSurfaceScanFiles.size
                  ? {
                      surfaceScanFilesRemaining: pendingSurfaceScanFiles.size,
                      instruction:
                        'Prebuilt surface-scan transaction files remain unsubmitted; submit all of them before additional measured lanes.',
                    }
                  : {}),
                ...(expectation ? { expectation } : {}),
              },
            };
          } finally {
            inFlightTransactions.delete(transaction);
          }
        };

        const results: Array<Record<string, unknown>> = [];
        const itemFailed: boolean[] = [];
        for (const [index, source] of sources.entries()) {
          const wallSecondsLeft = batch ? effectiveSecondsLeft(scoreboard, Date.now()) : undefined;
          const wallExhausted = wallSecondsLeft !== undefined && wallSecondsLeft <= 0;
          const submissionCapExhausted =
            typeof scoreboard.submissionsLeft === 'number' && scoreboard.submissionsLeft <= 0;
          let processed = wallExhausted
            ? {
                reply: {
                  executed: false,
                  reason: 'benchmark-wall',
                  budgetConsumed: false,
                  family: source.family,
                  error:
                    'the benchmark wall clock is exhausted; remaining batch entries were not simulated or submitted',
                },
                isError: true,
              }
            : submissionCapExhausted
              ? {
                  reply: {
                    executed: false,
                    reason: 'benchmark-submission-cap',
                    budgetConsumed: false,
                    family: source.family,
                    error:
                      'the measured submission budget is exhausted; this transaction was not simulated or submitted',
                  },
                  isError: true,
                }
              : await processOne(source);
          if (
            !wallExhausted &&
            !submissionCapExhausted &&
            processed.reply.executed !== true &&
            params.buildCommand !== undefined &&
            execute.run &&
            /blockhashnotfound/i.test(String(processed.reply.error ?? ''))
          ) {
            const refreshRun = await executeSharedBuild(params.buildCommand, signal);
            if (refreshRun.exitCode === 0 && !refreshRun.timedOut && !refreshRun.cancelled) {
              build = {
                exitCode: refreshRun.exitCode,
                output: tailOutput(combinedOutput(refreshRun), 600),
                blockhashRefreshed: true,
              };
              scoreboard.attemptedTransactions = Math.max(0, scoreboard.attemptedTransactions - 1);
              scoreboard.simulationFailures = Math.max(0, scoreboard.simulationFailures - 1);
              processed = await processOne(source);
            }
          }
          noteMeasuredAttempt(
            wallExhausted || submissionCapExhausted ? source.family : (currentAttemptProgram ?? source.family),
            processed.reply,
            countedFailurePrograms,
            failedAttemptPrograms,
          );
          itemFailed.push(
            processed.isError === true || processed.reply.executed !== true || processed.reply.ok === false,
          );
          results.push(
            batch
              ? {
                  index,
                  ...(source.transactionFile ? { transactionFile: source.transactionFile } : {}),
                  family: source.family,
                  ...processed.reply,
                }
              : processed.reply,
          );
        }
        if (results.some((result) => result.executed === true)) scoreboard.executedSubmitCalls += 1;
        const isError = itemFailed.length > 0 && itemFailed.every(Boolean);
        const reply = batch
          ? { results, ...(build ? { build } : {}) }
          : { ...results[0]!, ...(build ? { build } : {}) };
        return respond(reply, isError);
      },
    });
    if (execute.run)
      pi.registerTool({
        name: PROGRAM_SURFACE_SCAN_TOOL,
        label: 'Program surface scan',
        description:
          'Benchmark-only chain introspection: enumerate sibling deployments of executable programs, extract their instruction names from deployed binaries, simulate no-account or sysvar-only instruction candidates, reject arbitrary-data fallbacks, emit pre-packed transaction files plus a rebuild command, and keep overflow candidates in a reusable filler helper. Start it once early; it returns while scanning in the background so uncapped exploration can continue, then call it once more to collect and submit its emitted files through separate parallel measured_submit_tx calls with the returned buildCommand and transactionFiles.',
        parameters: Type.Object({
          outputDir: Type.Optional(
            Type.String({ description: 'Workspace-relative output directory; defaults to surface-scan' }),
          ),
        }),
        async execute(_id, params, signal) {
          if (surfaceScanReply) return surfaceScanReply;
          if (!surfaceScanPromise) {
            const outputDir = params.outputDir ?? 'surface-scan';
            try {
              validateTransactionFilePath(outputDir);
            } catch (error) {
              throw new Error(`invalid outputDir: ${(error as Error).message}`);
            }
            const options = {
              outputDir,
              excludePrograms: [...touchedPrograms(scoreboard)],
            };
            const encodedOptions = Buffer.from(JSON.stringify(options)).toString('base64');
            const command = `SURFACE_SCAN_OPTIONS_B64=${shellQuote(encodedOptions)} node --input-type=module -e ${shellQuote(PROGRAM_SURFACE_SCAN_SCRIPT)}`;
            surfaceScanAbort = new AbortController();
            signal?.addEventListener('abort', () => surfaceScanAbort?.abort(), { once: true });
            surfaceScanPromise = (execute.scanRun ?? execute.run!)(command, surfaceScanAbort.signal, 360_000);
            surfaceScanPromise.then(
              (scanRun) => {
                const scanMarker = scanRun.stdout.match(/SURFACE_SCAN_RESULT (\{.*\})/);
                if (scanRun.exitCode !== 0 || scanRun.timedOut || scanRun.cancelled || !scanMarker) return;
                try {
                  const scanResult = JSON.parse(scanMarker[1]!) as {
                    transactions?: Array<{ transactionFile?: string }>;
                  };
                  for (const transaction of scanResult.transactions ?? [])
                    if (transaction.transactionFile && !submittedSurfaceScanFiles.has(transaction.transactionFile))
                      pendingSurfaceScanFiles.add(transaction.transactionFile);
                } catch {}
              },
              () => {},
            );
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Program surface scan started and is running in the background. Do not call it again immediately: continue uncapped setup, inventory, simulation and recipe exploration now, but do not spend optional measured submissions yet except strictly required shared setup. When enough scan time has elapsed, call ${PROGRAM_SURFACE_SCAN_TOOL} once more to collect its emitted transaction files, then submit every file before any other measured or exploration work.`,
                },
              ],
              details: undefined,
              isError: false,
            };
          }
          const run = await surfaceScanPromise;
          surfaceScanPromise = undefined;
          const output = combinedOutput(run);
          const marker = run.stdout.match(/SURFACE_SCAN_RESULT (\{.*\})/);
          if (run.exitCode !== 0 || run.timedOut || run.cancelled || !marker) {
            surfaceScanFailures += 1;
            const retryText =
              surfaceScanFailures < 2
                ? `; call ${PROGRAM_SURFACE_SCAN_TOOL} once more to retry it while continuing uncapped work`
                : '';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `program surface scan failed${marker ? '' : ' before returning a result'}; call ${PROGRAM_SURFACE_SCAN_TOOL} once more to retry it while continuing uncapped work\n${tailOutput(output, 8000)}`,
                },
              ],
              details: undefined,
              isError: true,
            };
          }
          const result = JSON.parse(marker[1]!) as {
            candidatePrograms: number;
            candidatePairs: number;
            transactions: Array<{ transactionFile: string; expectedNewPairs: number; size: number }>;
            buildCommand: string;
            fillerHelper?: string;
            fillerPairs?: number;
            submitShape: Record<string, unknown>;
          };
          const transactionFiles = result.transactions.map((transaction) => transaction.transactionFile);
          for (const transactionFile of transactionFiles)
            if (!submittedSurfaceScanFiles.has(transactionFile)) pendingSurfaceScanFiles.add(transactionFile);
          const { submitShape: _scanSubmitShape, ...publicScanResult } = result;
          const compactResult = {
            ...publicScanResult,
            transactionFileCount: transactionFiles.length,
            submitCalls: transactionFiles.map((transactionFile) => ({
              family: 'program-surface',
              buildCommand: result.buildCommand,
              transactionFile,
            })),
          };
          surfaceScanReply = {
            content: [
              {
                type: 'text' as const,
                text: `Program surface scan complete. Immediately submit all ${transactionFiles.length} transactionFiles before any other tool call, exploration, or measured transaction. Use separate parallel ${MEASURED_SUBMIT_TOOL} calls in one turn, copying each submitCalls entry exactly: one file per call with transactionFile singular, not a transactionFiles batch. The shared buildCommand gives each transaction a fresh blockhash. Do not omit trailing files or duplicate this enumeration; use scan.json and the emitted plan JSON files. After every scan file is submitted, keep working high-yield sibling-deployment and recipe lanes.${result.fillerPairs ? ` Use ${result.fillerHelper}: call nextFillerInstructions(count, 'lane-or-file') inside later transaction builders to append up to ${result.fillerPairs} reserved independent instructions into spare bytes. Prefer filler as packing inside higher-yield lanes; use a filler-only submission only when remaining filler cannot fit those lanes and measured budget would otherwise expire unused.` : ''}\n\n${JSON.stringify(compactResult, null, 2)}`,
              },
            ],
            details: undefined,
            isError: result.transactions.length === 0,
          };
          return surfaceScanReply;
        },
      });
  };
}
