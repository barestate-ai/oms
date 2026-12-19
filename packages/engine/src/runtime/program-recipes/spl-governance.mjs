// Tested core-program lifecycle recipe (version-aware v2/v3, 1 packed tx per deployment).
// Usage: `node spl-governance.mjs [programId] [outPrefix] [--lut <lutPubkey>]`
// Defaults: canonical GovER5... and prefix `770-gov` -> emits `out/770-gov.b64`.
// Reuses `state/gov-mint.json` when present and live on-chain; otherwise creates the mint/token accounts inline via createAccountWithSeed (0 extra signers) and saves `state/gov-mint.json` for sibling deployments.
// Pass `--lut <lutPubkey>` to compile as a v0 transaction using an existing Address Lookup Table (fits extra instructions such as RemoveSignatory / MintGovernance / TokenGovernance).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  AddressLookupTableAccount,
  PublicKey,
  SystemProgram,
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
const positional = [];
let lutArg = null;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--lut' && process.argv[i + 1]) {
    lutArg = process.argv[++i];
  } else {
    positional.push(process.argv[i]);
  }
}
const GOV = new PublicKey(positional[0] ?? 'GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw');
const OUT_PREFIX = positional[1] ?? '770-gov';
const SYS = SystemProgram.programId;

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
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const bstr = (s) => {
  const buf = Buffer.from(s, 'utf8');
  return Buffer.concat([u32(buf.length), buf]);
};
const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
const sr = (pubkey) => ({ pubkey, isSigner: true, isWritable: false });
const sw = (pubkey) => ({ pubkey, isSigner: true, isWritable: true });
const gix = (keys, data) => new TransactionInstruction({ programId: GOV, keys, data });
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, GOV)[0];
const b = (s) => Buffer.from(s);

async function detectMajorVersion() {
  const progMeta = pda([b('metadata')]);
  const blockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  const probe = new Transaction({ feePayer: wallet, recentBlockhash: blockhash }).add(
    gix([rw(progMeta), sw(wallet), ro(SYS)], b([24])),
  );
  const b64 = probe.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
  const sim = await rpc('simulateTransaction', [
    b64,
    { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' },
  ]);
  const logs = sim?.value?.logs ?? [];
  const line = logs.find((l) => /VERSION:/i.test(l));
  const match = line?.match(/(\d+)\.(\d+)\.(\d+)/);
  const major = match ? Number(match[1]) : 3;
  return { major, version: match ? match[0] : 'unknown' };
}

async function resolveMintAndToken() {
  const statePath = 'state/gov-mint.json';
  if (fs.existsSync(statePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const res = await rpc('getMultipleAccounts', [
        [saved.mint, saved.userTok],
        { encoding: 'base64', commitment: 'processed' },
      ]);
      if (res?.value?.[0] && res?.value?.[1]) {
        return { mint: new PublicKey(saved.mint), userTok: new PublicKey(saved.userTok), createIxs: [] };
      }
    } catch {
      /* fall through to fresh creation */
    }
  }
  const tag = crypto.randomBytes(3).toString('hex');
  const mintSeed = `gm-${tag}`;
  const tokSeed = `gt-${tag}`;
  const mint = await PublicKey.createWithSeed(wallet, mintSeed, TOKEN_PROGRAM_ID);
  const userTok = await PublicKey.createWithSeed(wallet, tokSeed, TOKEN_PROGRAM_ID);
  fs.mkdirSync('state', { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ mint: mint.toBase58(), userTok: userTok.toBase58() }) + '\n');
  const createIxs = [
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
  ];
  return { mint, userTok, createIxs };
}

async function fetchLut(address) {
  if (!address) return null;
  const res = await rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'processed' }]);
  if (!res?.value?.data?.[0]) throw new Error(`LUT account not found: ${address}`);
  return new AddressLookupTableAccount({
    key: new PublicKey(address),
    state: AddressLookupTableAccount.deserialize(Buffer.from(res.value.data[0], 'base64')),
  });
}

function serializeTx(instructions, blockhash, lut) {
  if (lut) {
    const msg = new TransactionMessage({
      payerKey: wallet,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message([lut]);
    return Buffer.from(new VersionedTransaction(msg).serialize());
  }
  const tx = new Transaction({ feePayer: wallet, recentBlockhash: blockhash }).add(...instructions);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false });
}

const { major, version } = await detectMajorVersion();
const isV2 = major <= 2;
const { mint, userTok, createIxs } = await resolveMintAndToken();
const lut = await fetchLut(lutArg);

const cfgArgs = (tokType) =>
  isV2
    ? Buffer.concat([b([0]), u64(1n), b([0]), u64(10_000_000_000n), b([0, 0])])
    : Buffer.concat([b([0]), u64(1n), b([0]), u64(10_000_000_000n), b([0, 0, tokType]), b([0, 0, 2])]);
const govCfg = isV2
  ? Buffer.concat([b([0, 50]), u64(1n), u32(0), u32(3600), b([1]), u32(0), u64(1n)])
  : Buffer.concat([b([0, 50]), u64(1n), u32(0), u32(3600), b([1, 2, 2]), u64(1n), b([2, 2]), u32(0), b([0])]);

const realmName = crypto.randomBytes(3).toString('hex');
const realm = pda([b('governance'), b(realmName)]);
const holding = pda([b('governance'), realm.toBuffer(), mint.toBuffer()]);
const rCfg = pda([b('realm-config'), realm.toBuffer()]);
const tor = pda([b('governance'), realm.toBuffer(), mint.toBuffer(), wallet.toBuffer()]);
const gov = pda([b('account-governance'), realm.toBuffer(), wallet.toBuffer()]);
const treasury = pda([b('native-treasury'), gov.toBuffer()]);
const progMeta = pda([b('metadata')]);

const prop1 = pda([b('governance'), gov.toBuffer(), mint.toBuffer(), isV2 ? u32(0) : wallet.toBuffer()]);
const dep1 = pda([b('proposal-deposit'), prop1.toBuffer(), wallet.toBuffer()]);
const sig1 = pda([b('governance'), prop1.toBuffer(), wallet.toBuffer()]);
const ptx1 = pda([b('governance'), prop1.toBuffer(), b([0]), u16(0)]);
const vr1 = pda([b('governance'), prop1.toBuffer(), tor.toBuffer()]);

const prop2 = pda([b('governance'), gov.toBuffer(), mint.toBuffer(), isV2 ? u32(1) : mint.toBuffer()]);
const dep2 = pda([b('proposal-deposit'), prop2.toBuffer(), wallet.toBuffer()]);

// Core lifecycle that always fits in 1 legacy tx (even with inline mint/token creation).
const coreIxs = [
  ...createIxs,
  gix([rw(progMeta), sw(wallet), ro(SYS)], b([24])),
  gix(
    [
      rw(realm),
      ro(wallet),
      ro(mint),
      rw(holding),
      sw(wallet),
      ro(SYS),
      ro(TOKEN_PROGRAM_ID),
      ro(SYSVAR_RENT_PUBKEY),
      rw(rCfg),
    ],
    Buffer.concat([b([0]), bstr(realmName), cfgArgs(0)]),
  ),
  gix([ro(realm), ro(wallet), rw(tor), ro(mint), sw(wallet), ro(SYS)], b([23])),
  gix(
    [
      ro(realm),
      rw(holding),
      rw(userTok),
      sr(wallet),
      sr(wallet),
      rw(tor),
      sw(wallet),
      ro(SYS),
      ro(TOKEN_PROGRAM_ID),
      ro(rCfg),
    ],
    Buffer.concat([b([1]), u64(100n)]),
  ),
  gix([sr(wallet), rw(tor)], Buffer.concat([b([3, 1]), wallet.toBuffer()])),
  gix(
    [ro(realm), rw(gov), ro(wallet), ro(tor), sw(wallet), ro(SYS), sr(wallet), ...(isV2 ? [] : [ro(rCfg)])],
    Buffer.concat([b([4]), govCfg]),
  ),
  gix([ro(gov), rw(treasury), sw(wallet), ro(SYS)], b([25])),
  gix([rw(realm), sr(wallet), ro(SYS), rw(rCfg)], Buffer.concat([b([22]), cfgArgs(0)])),
  gix([rw(realm), sr(wallet), ro(wallet)], b([21, 0])),
  gix(
    [
      ro(realm),
      rw(prop1),
      rw(gov),
      rw(tor),
      ro(mint),
      sr(wallet),
      sw(wallet),
      ro(SYS),
      ro(rCfg),
      ...(isV2 ? [] : [rw(dep1)]),
    ],
    Buffer.concat([
      b([6]),
      bstr(''),
      bstr(''),
      b([0]),
      u32(1),
      bstr('y'),
      b([1]),
      ...(isV2 ? [] : [wallet.toBuffer()]),
    ]),
  ),
  gix([rw(prop1), ro(tor), sr(wallet), rw(sig1), sw(wallet), ro(SYS)], Buffer.concat([b([7]), wallet.toBuffer()])),
  gix(
    [ro(gov), rw(prop1), ro(tor), sr(wallet), rw(ptx1), sw(wallet), ro(SYS), ro(SYSVAR_RENT_PUBKEY)],
    Buffer.concat([b([9, 0]), u16(0), u32(0), u32(0)]),
  ),
  gix([rw(prop1), ro(tor), sr(wallet), rw(ptx1), rw(wallet)], b([10])),
  gix([ro(realm), ro(gov), rw(prop1), sr(wallet), rw(sig1)], b([12])),
  gix(
    [ro(realm), rw(gov), rw(prop1), rw(tor), rw(tor), sr(wallet), rw(vr1), ro(mint), sw(wallet), ro(SYS), ro(rCfg)],
    Buffer.concat([b([13, 0]), u32(1), b([0, 100])]),
  ),
  gix([...(isV2 ? [] : [ro(realm)]), ro(gov), rw(prop1), rw(tor), rw(vr1), ro(mint), sr(wallet), rw(wallet)], b([15])),
  ...(isV2 ? [] : [gix([ro(prop1), rw(dep1), rw(wallet)], b([27]))]),
];

// Additional instruction groups packed greedily while total serialized size <= 1232 bytes.
const withdrawIx = gix(
  [ro(realm), rw(holding), rw(userTok), sr(wallet), rw(tor), ro(TOKEN_PROGRAM_ID), ro(rCfg)],
  b([2]),
);
const cancelGroup = [
  gix(
    [
      ro(realm),
      rw(prop2),
      rw(gov),
      rw(tor),
      ro(mint),
      sr(wallet),
      sw(wallet),
      ro(SYS),
      ro(rCfg),
      ...(isV2 ? [] : [rw(dep2)]),
    ],
    Buffer.concat([b([6]), bstr(''), bstr(''), b([0]), u32(1), bstr('y'), b([1]), ...(isV2 ? [] : [mint.toBuffer()])]),
  ),
  gix([ro(realm), rw(gov), rw(prop2), rw(tor), sr(wallet)], b([11])),
];
const mintGov = pda([b('mint-governance'), realm.toBuffer(), mint.toBuffer()]);
const tokGov = pda([b('token-governance'), realm.toBuffer(), userTok.toBuffer()]);
const sig2 = pda([b('governance'), prop2.toBuffer(), mint.toBuffer()]);
const mintGovIx = gix(
  [
    ro(realm),
    rw(mintGov),
    rw(mint),
    sr(wallet),
    ro(tor),
    sw(wallet),
    ro(TOKEN_PROGRAM_ID),
    ro(SYS),
    sr(wallet),
    ...(isV2 ? [] : [ro(rCfg)]),
  ],
  Buffer.concat([b([17]), govCfg, b([0])]),
);
const tokGovIx = gix(
  [
    ro(realm),
    rw(tokGov),
    rw(userTok),
    sr(wallet),
    ro(tor),
    sw(wallet),
    ro(TOKEN_PROGRAM_ID),
    ro(SYS),
    sr(wallet),
    ...(isV2 ? [] : [ro(rCfg)]),
  ],
  Buffer.concat([b([18]), govCfg, b([0])]),
);
const removeSigGroup = [
  gix([rw(prop2), ro(tor), sr(wallet), rw(sig2), sw(wallet), ro(SYS)], Buffer.concat([b([7]), mint.toBuffer()])),
  gix([rw(prop2), ro(tor), sr(wallet), rw(sig2), rw(wallet)], Buffer.concat([b([8]), mint.toBuffer()])),
];

const blockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
const fits = (ixs) => {
  try {
    return serializeTx(ixs, blockhash, lut).length <= 1232;
  } catch {
    return false;
  }
};

// Always keep Withdraw(2) last so userTok retains its 100 tokens for sibling deployments.
// Pack CancelProposal(11), MintGov(17), TokenGov(18), RemoveSignatory(8) whenever they fit <= 1232 bytes.
let instructions = [...coreIxs];
if (!fits([...instructions, withdrawIx])) {
  // Trim proposal tail (keeping realm/gov setup before CreateProposal) until setup + Withdraw fits.
  const propStart = instructions.findIndex((x) => x.programId.equals(GOV) && x.data[0] === 6);
  const setupOnly = propStart > 0 ? instructions.slice(0, propStart) : instructions;
  instructions = [...setupOnly, withdrawIx];
  while (!fits(instructions) && instructions.length > 1) instructions.pop();
} else {
  let hasCancel = false;
  if (fits([...instructions, ...cancelGroup, withdrawIx])) {
    instructions = [...instructions, ...cancelGroup];
    hasCancel = true;
  }
  if (hasCancel) {
    const cancelIdx = instructions.findIndex((x) => x.programId.equals(GOV) && x.data[0] === 11);
    const withRem = [...instructions.slice(0, cancelIdx), ...removeSigGroup, ...instructions.slice(cancelIdx)];
    if (fits([...withRem, withdrawIx])) instructions = withRem;
  }
  if (fits([...instructions, mintGovIx, withdrawIx])) instructions = [...instructions, mintGovIx];
  if (fits([...instructions, tokGovIx, withdrawIx])) instructions = [...instructions, tokGovIx];
  instructions = [...instructions, withdrawIx];
}

const raw = serializeTx(instructions, blockhash, lut);
if (raw.length > 1232)
  throw new Error(`Transaction too large: ${raw.length} bytes (pass --lut or reuse state/gov-mint.json)`);
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(`out/${OUT_PREFIX}.b64`, raw.toString('base64') + '\n');
console.log(
  OUT_PREFIX,
  `v${version}`,
  lut ? 'v0+lut' : 'legacy',
  instructions.length,
  'instructions',
  raw.length,
  'bytes',
);
