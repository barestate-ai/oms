// Tested core-program lifecycle recipe. Usage: save this file, run `node associated-token.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  MINT_SIZE,
  createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createRecoverNestedInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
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
const tx = new Transaction();
tx.feePayer = wallet;
const ownerMint = Keypair.generate(),
  nestedMint = Keypair.generate();
for (const mint of [ownerMint, nestedMint]) {
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: mint.publicKey,
      lamports: 3_000_000,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
  );
  tx.add(createInitializeMintInstruction(mint.publicKey, 0, wallet, null, TOKEN_PROGRAM_ID));
}
const ownerAta = getAssociatedTokenAddressSync(ownerMint.publicKey, wallet, false, TOKEN_PROGRAM_ID);
const legacy = createAssociatedTokenAccountInstruction(wallet, ownerAta, wallet, ownerMint.publicKey, TOKEN_PROGRAM_ID);
// The numbered Create form is byte 0. The legacy SDK helper emits the byteless compatibility form, so keep its accounts and encode the discriminator explicitly.
tx.add(new TransactionInstruction({ programId: legacy.programId, keys: legacy.keys, data: Buffer.from([0]) }));
tx.add(
  createAssociatedTokenAccountIdempotentInstruction(wallet, ownerAta, wallet, ownerMint.publicKey, TOKEN_PROGRAM_ID),
);
const destinationAta = getAssociatedTokenAddressSync(nestedMint.publicKey, wallet, false, TOKEN_PROGRAM_ID);
const nestedAta = getAssociatedTokenAddressSync(nestedMint.publicKey, ownerAta, true, TOKEN_PROGRAM_ID);
tx.add(
  createAssociatedTokenAccountIdempotentInstruction(
    wallet,
    nestedAta,
    ownerAta,
    nestedMint.publicKey,
    TOKEN_PROGRAM_ID,
  ),
);
tx.add(createMintToInstruction(nestedMint.publicKey, nestedAta, wallet, 1, [], TOKEN_PROGRAM_ID));
tx.add(
  createAssociatedTokenAccountIdempotentInstruction(
    wallet,
    destinationAta,
    wallet,
    nestedMint.publicKey,
    TOKEN_PROGRAM_ID,
  ),
);
tx.add(
  createRecoverNestedInstruction(
    nestedAta,
    nestedMint.publicKey,
    destinationAta,
    ownerAta,
    ownerMint.publicKey,
    wallet,
    TOKEN_PROGRAM_ID,
  ),
);
tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
tx.partialSign(ownerMint, nestedMint);
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(
  'out/710-ata-create-recover.b64',
  tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
);
console.log('710-ata-create-recover', tx.instructions.length, 'instructions');
