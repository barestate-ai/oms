// Tested core-program lifecycle recipe. Usage: save this file, run `node spl-record.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const programId = new PublicKey('recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5');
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
const ix = (keys, data) => new TransactionInstruction({ programId, keys, data: Buffer.from(data) });
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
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
const tx = new Transaction();
const record = Keypair.generate();
tx.add(
  SystemProgram.createAccount({
    fromPubkey: wallet,
    newAccountPubkey: record.publicKey,
    lamports: 2_000_000,
    space: 33 + 16,
    programId,
  }),
);
tx.add(ix([meta(record.publicKey, false, true), meta(wallet)], [0]));
const payload = Buffer.from('oms');
tx.add(
  ix(
    [meta(record.publicKey, false, true), meta(wallet, true)],
    Buffer.concat([Buffer.from([1]), u64(0), u32(payload.length), payload]),
  ),
);
tx.add(ix([meta(record.publicKey, false, true), meta(wallet, true), meta(wallet)], [2]));
tx.add(ix([meta(record.publicKey, false, true), meta(wallet, true)], Buffer.concat([Buffer.from([4]), u64(8)])));
tx.add(ix([meta(record.publicKey, false, true), meta(wallet, true), meta(wallet, false, true)], [3]));
tx.feePayer = wallet;
tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
tx.partialSign(record);
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(
  'out/610-record-lifecycle.b64',
  tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
);
console.log('610-record-lifecycle', tx.instructions.length, 'instructions');
