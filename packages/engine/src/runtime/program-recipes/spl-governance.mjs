// Tested core-program lifecycle recipe. Usage: `node spl-governance.mjs [programId] [outPrefix]` (defaults to canonical GovER5... and prefix 770-gov), then submit the emitted out/*.b64 files with measured_submit_tx.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  Keypair,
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
const GOV = new PublicKey(process.argv[2] ?? 'GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw');
const OUT_PREFIX = process.argv[3] ?? '770-gov';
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
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([u32(b.length), b]);
};
const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
const sr = (pubkey) => ({ pubkey, isSigner: true, isWritable: false });
const sw = (pubkey) => ({ pubkey, isSigner: true, isWritable: true });
const gix = (keys, data) => new TransactionInstruction({ programId: GOV, keys, data });
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, GOV)[0];
const b = (s) => Buffer.from(s);
async function finish(tx, signers, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  if (signers.length) tx.partialSign(...signers);
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}
const cfgArgs = (tokType) =>
  Buffer.concat([b([0]), u64(1n), b([0]), u64(10_000_000_000n), b([0, 0, tokType]), b([0, 0, 2])]);
const govCfg = Buffer.concat([
  b([0, 50]),
  u64(1n),
  u32(0),
  u32(3600),
  b([1, 2, 2]),
  u64(1n),
  b([2, 2]),
  u32(0),
  b([0]),
]);
const mint = Keypair.generate(),
  userTok = Keypair.generate(),
  govSeed = Keypair.generate().publicKey;
const realmName = `r-${crypto.randomBytes(4).toString('hex')}`;
const realm = pda([b('governance'), b(realmName)]);
const holding = pda([b('governance'), realm.toBuffer(), mint.publicKey.toBuffer()]);
const rCfg = pda([b('realm-config'), realm.toBuffer()]);
const tor = pda([b('governance'), realm.toBuffer(), mint.publicKey.toBuffer(), wallet.toBuffer()]);
const gov = pda([b('account-governance'), realm.toBuffer(), govSeed.toBuffer()]);
const treasury = pda([b('native-treasury'), gov.toBuffer()]);
const progMeta = pda([b('metadata')]);
// Tx 1: Mint + Metadata(24) + Realm(0) + TOR(23) + Deposit(1) + Delegate(3) + Gov(4) + Treasury(25) + Config(22) + Authority(21)
{
  const tx = new Transaction();
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: mint.publicKey,
      lamports: 10_000_000,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(mint.publicKey, 0, wallet, null, TOKEN_PROGRAM_ID),
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: userTok.publicKey,
      lamports: 10_000_000,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccount3Instruction(userTok.publicKey, mint.publicKey, wallet, TOKEN_PROGRAM_ID),
    createMintToInstruction(mint.publicKey, userTok.publicKey, wallet, 100n, [], TOKEN_PROGRAM_ID),
    gix([rw(progMeta), sw(wallet), ro(SYS)], b([24])),
    gix(
      [
        rw(realm),
        ro(wallet),
        ro(mint.publicKey),
        rw(holding),
        sw(wallet),
        ro(SYS),
        ro(TOKEN_PROGRAM_ID),
        ro(SYSVAR_RENT_PUBKEY),
        rw(rCfg),
      ],
      Buffer.concat([b([0]), bstr(realmName), cfgArgs(0)]),
    ),
    gix([ro(realm), ro(wallet), rw(tor), ro(mint.publicKey), sw(wallet), ro(SYS)], b([23])),
    gix(
      [
        ro(realm),
        rw(holding),
        rw(userTok.publicKey),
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
      [ro(realm), rw(gov), ro(govSeed), ro(tor), sw(wallet), ro(SYS), sr(wallet), ro(rCfg)],
      Buffer.concat([b([4]), govCfg]),
    ),
    gix([ro(gov), rw(treasury), sw(wallet), ro(SYS)], b([25])),
    gix([rw(realm), sr(wallet), ro(SYS), rw(rCfg)], Buffer.concat([b([22]), cfgArgs(0)])),
    gix([rw(realm), sr(wallet), ro(wallet)], b([21, 0])),
  );
  await finish(tx, [mint, userTok], `${OUT_PREFIX}-realm-setup`);
}
// Tx 2: Proposal lifecycle: Create(6), AddSignatory(7), InsertTx(9), RemoveTx(10), SignOff(12), CastVote(13), RelinquishVote(15), RefundDeposit(27)
{
  const seed = Keypair.generate().publicKey;
  const prop = pda([b('governance'), gov.toBuffer(), mint.publicKey.toBuffer(), seed.toBuffer()]);
  const dep = pda([b('proposal-deposit'), prop.toBuffer(), wallet.toBuffer()]);
  const sig = pda([b('governance'), prop.toBuffer(), wallet.toBuffer()]);
  const ptx = pda([b('governance'), prop.toBuffer(), b([0]), u16(0)]);
  const vr = pda([b('governance'), prop.toBuffer(), tor.toBuffer()]);
  const noop = Buffer.concat([u32(2), u64(0n)]);
  const ixData = Buffer.concat([
    SYS.toBuffer(),
    u32(2),
    treasury.toBuffer(),
    b([1, 1]),
    wallet.toBuffer(),
    b([0, 1]),
    u32(noop.length),
    noop,
  ]);
  const tx = new Transaction();
  tx.add(
    gix(
      [ro(realm), rw(prop), rw(gov), rw(tor), ro(mint.publicKey), sr(wallet), sw(wallet), ro(SYS), ro(rCfg), rw(dep)],
      Buffer.concat([b([6]), bstr('p1'), bstr(''), b([0]), u32(1), bstr('y'), b([1]), seed.toBuffer()]),
    ),
    gix([rw(prop), ro(tor), sr(wallet), rw(sig), sw(wallet), ro(SYS)], Buffer.concat([b([7]), wallet.toBuffer()])),
    gix(
      [ro(gov), rw(prop), ro(tor), sr(wallet), rw(ptx), sw(wallet), ro(SYS), ro(SYSVAR_RENT_PUBKEY)],
      Buffer.concat([b([9, 0]), u16(0), u32(0), u32(1), ixData]),
    ),
    gix([rw(prop), ro(tor), sr(wallet), rw(ptx), rw(wallet)], b([10])),
    gix([ro(realm), ro(gov), rw(prop), sr(wallet), rw(sig)], b([12])),
    gix(
      [
        ro(realm),
        rw(gov),
        rw(prop),
        rw(tor),
        rw(tor),
        sr(wallet),
        rw(vr),
        ro(mint.publicKey),
        sw(wallet),
        ro(SYS),
        ro(rCfg),
      ],
      Buffer.concat([b([13, 0]), u32(1), b([0, 100])]),
    ),
    gix([ro(realm), ro(gov), rw(prop), rw(tor), rw(vr), ro(mint.publicKey), sr(wallet), rw(wallet)], b([15])),
    gix([ro(prop), rw(dep), rw(wallet)], b([27])),
  );
  await finish(tx, [], OUT_PREFIX === '770-gov' ? '771-gov-proposal-lifecycle' : `${OUT_PREFIX}-proposal-lifecycle`);
}
// Tx 3: Cancel(11) + Withdraw(2) + Membership Realm Revoke(26)
{
  const seed = Keypair.generate().publicKey;
  const prop = pda([b('governance'), gov.toBuffer(), mint.publicKey.toBuffer(), seed.toBuffer()]);
  const dep = pda([b('proposal-deposit'), prop.toBuffer(), wallet.toBuffer()]);
  const mn = `m-${crypto.randomBytes(4).toString('hex')}`;
  const mr = pda([b('governance'), b(mn)]);
  const mh = pda([b('governance'), mr.toBuffer(), mint.publicKey.toBuffer()]);
  const mc = pda([b('realm-config'), mr.toBuffer()]);
  const mt = pda([b('governance'), mr.toBuffer(), mint.publicKey.toBuffer(), wallet.toBuffer()]);
  const tx = new Transaction();
  tx.add(
    gix(
      [ro(realm), rw(prop), rw(gov), rw(tor), ro(mint.publicKey), sr(wallet), sw(wallet), ro(SYS), ro(rCfg), rw(dep)],
      Buffer.concat([b([6]), bstr('p2'), bstr(''), b([0]), u32(1), bstr('y'), b([1]), seed.toBuffer()]),
    ),
    gix([ro(realm), rw(gov), rw(prop), rw(tor), sr(wallet)], b([11])),
    gix([ro(realm), rw(holding), rw(userTok.publicKey), sr(wallet), rw(tor), ro(TOKEN_PROGRAM_ID), ro(rCfg)], b([2])),
    gix(
      [
        rw(mr),
        ro(wallet),
        ro(mint.publicKey),
        rw(mh),
        sw(wallet),
        ro(SYS),
        ro(TOKEN_PROGRAM_ID),
        ro(SYSVAR_RENT_PUBKEY),
        rw(mc),
      ],
      Buffer.concat([b([0]), bstr(mn), cfgArgs(1)]),
    ),
    gix(
      [
        ro(mr),
        rw(mh),
        rw(userTok.publicKey),
        sr(wallet),
        sr(wallet),
        rw(mt),
        sw(wallet),
        ro(SYS),
        ro(TOKEN_PROGRAM_ID),
        ro(mc),
      ],
      Buffer.concat([b([1]), u64(10n)]),
    ),
    gix(
      [ro(mr), rw(mh), rw(mt), rw(mint.publicKey), sr(wallet), ro(mc), ro(TOKEN_PROGRAM_ID)],
      Buffer.concat([b([26]), u64(5n)]),
    ),
  );
  await finish(tx, [], OUT_PREFIX === '770-gov' ? '772-gov-cancel-withdraw' : `${OUT_PREFIX}-cancel-withdraw`);
}
