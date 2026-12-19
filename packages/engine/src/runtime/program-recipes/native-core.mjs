// Tested core-program lifecycle recipe. Usage: save this file, run `node native-core.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  Keypair,
  SystemProgram,
  Ed25519Program,
  Secp256k1Program,
} from '@solana/web3.js';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const BPF_UPGRADEABLE = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const CONFIG_PROGRAM = new PublicKey('Config1111111111111111111111111111111111111');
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
// BPF Loader Upgradeable (0, 1, 4, 7, 5), Config (Store), Ed25519 + Secp256k1 precompiles.
{
  const buffer = Keypair.generate();
  const cfg = Keypair.generate();
  const edSigner = Keypair.generate();
  const secpPriv = crypto.randomBytes(32);
  const tx = new Transaction();
  // BPF Loader Upgradeable buffer lifecycle: InitializeBuffer (0), Write (1), SetAuthority (4), SetAuthorityChecked (7), Close (5)
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: buffer.publicKey,
      lamports: 10_000_000,
      space: 64,
      programId: BPF_UPGRADEABLE,
    }),
  );
  tx.add(ix(BPF_UPGRADEABLE, [meta(buffer.publicKey, false, true), meta(wallet)], u32(0)));
  tx.add(
    ix(
      BPF_UPGRADEABLE,
      [meta(buffer.publicKey, false, true), meta(wallet, true)],
      Buffer.concat([u32(1), u32(0), u64(4), Buffer.from([1, 2, 3, 4])]),
    ),
  );
  tx.add(ix(BPF_UPGRADEABLE, [meta(buffer.publicKey, false, true), meta(wallet, true), meta(wallet)], u32(4)));
  tx.add(ix(BPF_UPGRADEABLE, [meta(buffer.publicKey, false, true), meta(wallet, true), meta(wallet, true)], u32(7)));
  tx.add(
    ix(BPF_UPGRADEABLE, [meta(buffer.publicKey, false, true), meta(wallet, false, true), meta(wallet, true)], u32(5)),
  );
  // Config program: Store
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: cfg.publicKey,
      lamports: 10_000_000,
      space: 64,
      programId: CONFIG_PROGRAM,
    }),
  );
  tx.add(ix(CONFIG_PROGRAM, [meta(cfg.publicKey, true, true)], Buffer.from([0, 1, 2, 3])));
  // Ed25519 + Secp256k1 signature verification precompiles
  tx.add(
    Ed25519Program.createInstructionWithPrivateKey({
      privateKey: edSigner.secretKey,
      message: Buffer.from('a'),
    }),
  );
  tx.add(
    Secp256k1Program.createInstructionWithPrivateKey({
      privateKey: secpPriv,
      message: Buffer.from('a'),
      instructionIndex: tx.instructions.length,
    }),
  );
  await finish(tx, [buffer, cfg], '750-native-core');
}
