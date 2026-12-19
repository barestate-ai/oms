// Tested core-program lifecycle recipe. Usage: save this file, run `node spl-name-service.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Transaction, TransactionInstruction, PublicKey, SystemProgram } from '@solana/web3.js';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const NAME_SERVICE = new PublicKey('namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX');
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
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const ix = (programId, keys, data) => new TransactionInstruction({ programId, keys, data });
async function finish(tx, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}
// Full SPL Name Service lifecycle: Create (0), Update (1), Realloc (4), Transfer (2), Delete (3).
{
  const hashedName = crypto.createHash('sha256').update(`SPL Name Service${crypto.randomUUID()}`).digest();
  const [nameRecord] = PublicKey.findProgramAddressSync(
    [hashedName, PublicKey.default.toBuffer(), PublicKey.default.toBuffer()],
    NAME_SERVICE,
  );
  const tx = new Transaction();
  // Create (0): [system, payer(s,w), nameRecord(w), owner, class, parent]
  tx.add(
    ix(
      NAME_SERVICE,
      [
        meta(SystemProgram.programId),
        meta(wallet, true, true),
        meta(nameRecord, false, true),
        meta(wallet),
        meta(PublicKey.default),
        meta(PublicKey.default),
      ],
      Buffer.concat([Buffer.from([0]), u32(hashedName.length), hashedName, u64(5_000_000), u32(32)]),
    ),
  );
  // Update (1): [nameRecord(w), owner(s)]
  tx.add(
    ix(
      NAME_SERVICE,
      [meta(nameRecord, false, true), meta(wallet, true)],
      Buffer.concat([Buffer.from([1]), u32(0), u32(4), Buffer.from([1, 2, 3, 4])]),
    ),
  );
  // Realloc (4): [system, payer(s,w), nameRecord(w), owner(s)]
  tx.add(
    ix(
      NAME_SERVICE,
      [meta(SystemProgram.programId), meta(wallet, true, true), meta(nameRecord, false, true), meta(wallet, true)],
      Buffer.concat([Buffer.from([4]), u32(64)]),
    ),
  );
  // Transfer (2): [nameRecord(w), owner(s)]
  tx.add(
    ix(
      NAME_SERVICE,
      [meta(nameRecord, false, true), meta(wallet, true)],
      Buffer.concat([Buffer.from([2]), wallet.toBuffer()]),
    ),
  );
  // Delete (3): [nameRecord(w), owner(s), refund(w)]
  tx.add(
    ix(NAME_SERVICE, [meta(nameRecord, false, true), meta(wallet, true), meta(wallet, false, true)], Buffer.from([3])),
  );
  await finish(tx, '760-spl-name-service');
}
