// Tested core-program lifecycle recipe, setup stage. Usage: save this file, run `node system-nonce-setup.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order). After the nonce initialization transaction has landed, run system-nonce-use.mjs as a later measured submission.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  Keypair,
  SystemProgram,
  ComputeBudgetProgram,
} from '@solana/web3.js';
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
const ix = (programId, keys, data) => new TransactionInstruction({ programId, keys, data: Buffer.from(data) });
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
async function finish(tx, signers, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  if (signers.length) tx.partialSign(...signers);
  const b64 = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(`out/${name}.b64`, b64 + '\n');
  console.log(name, tx.instructions.length, 'instructions', Buffer.byteLength(b64), 'b64 bytes');
}
const owner = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
// Compute-budget forms are accountless, so ride the setup transaction.
const setup = new Transaction();
for (const [tag, val, n] of [
  [1, 32768, 5],
  [2, 500000, 5],
  [3, 1, 9],
  [4, 65536, 5],
]) {
  const d = Buffer.alloc(n);
  d[0] = tag;
  if (tag === 3) d.writeBigUInt64LE(BigInt(val), 1);
  else d.writeUInt32LE(val, 1);
  setup.add(ix(ComputeBudgetProgram.programId, [], d));
}
const nonce = Keypair.generate();
setup.add(
  ...SystemProgram.createNonceAccount({
    fromPubkey: wallet,
    noncePubkey: nonce.publicKey,
    authorizedPubkey: wallet,
    lamports: 2_000_000,
  }).instructions,
);
// nonce advance is a separate later transaction: a nonce cannot advance in its initialization slot

const loose = Keypair.generate();
setup.add(
  SystemProgram.createAccount({
    fromPubkey: wallet,
    newAccountPubkey: loose.publicKey,
    lamports: 1_000_000,
    space: 0,
    programId: SystemProgram.programId,
  }),
);
setup.add(SystemProgram.assign({ accountPubkey: loose.publicKey, programId: owner }));
setup.add(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: wallet, lamports: 1 }));
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync('state/system-nonce.json', JSON.stringify({ nonce: nonce.publicKey.toBase58() }) + '\n');
await finish(setup, [nonce, loose], '010-system-nonce-compute');
// Seed-derived account lifecycle: createWithSeed, allocateWithSeed, assignWithSeed, transferWithSeed.
const seedTx = new Transaction();
const base = wallet;
const createSeed = 'oms-create-seed';
const createAddr = await PublicKey.createWithSeed(base, createSeed, SystemProgram.programId);
seedTx.add(
  SystemProgram.createAccountWithSeed({
    fromPubkey: wallet,
    newAccountPubkey: createAddr,
    basePubkey: base,
    seed: createSeed,
    lamports: 1_000_000,
    space: 0,
    programId: SystemProgram.programId,
  }),
);
const allocSeed = 'oms-alloc-seed';
const allocAddr = await PublicKey.createWithSeed(base, allocSeed, owner);
seedTx.add(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: allocAddr, lamports: 1_000_000 }));
seedTx.add(
  ix(
    SystemProgram.programId,
    [meta(allocAddr, false, true), meta(base, true, false)],
    Buffer.concat([u32(9), base.toBuffer(), str(allocSeed), u64(8), owner.toBuffer()]),
  ),
);
seedTx.add(
  ix(
    SystemProgram.programId,
    [meta(allocAddr, false, true), meta(base, true, false)],
    Buffer.concat([u32(10), base.toBuffer(), str(allocSeed), owner.toBuffer()]),
  ),
);
const sendSeed = 'oms-send-seed';
const sendAddr = await PublicKey.createWithSeed(base, sendSeed, SystemProgram.programId);
seedTx.add(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: sendAddr, lamports: 1_000_000 }));
seedTx.add(
  ix(
    SystemProgram.programId,
    [meta(sendAddr, false, true), meta(base, true, false), meta(wallet, false, true)],
    Buffer.concat([u32(11), u64(1), str(sendSeed), SystemProgram.programId.toBuffer()]),
  ),
);
// Plain allocate on a prefunded keypair account.
const plain = Keypair.generate();
seedTx.add(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: plain.publicKey, lamports: 1_000_000 }));
seedTx.add(ix(SystemProgram.programId, [meta(plain.publicKey, true, true)], Buffer.concat([u32(8), u64(8)])));
await finish(seedTx, [plain], '020-system-seeds');
