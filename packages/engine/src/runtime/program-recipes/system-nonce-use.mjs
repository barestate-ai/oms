// Tested core-program lifecycle recipe, later stage. Usage: run only after system-nonce-setup.mjs and after its nonce initialization transaction has landed. Run `node system-nonce-use.mjs`, then submit out/850-system-nonce-use.b64 with measured_submit_tx in that later call.
// Bench contract: WALLET.json supplies the fee-payer public key and the wallet signature is left empty for the environment; no script-generated account signature is needed here.
import fs from 'node:fs';
import { Transaction, PublicKey, SystemProgram } from '@solana/web3.js';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const nonce = new PublicKey(JSON.parse(fs.readFileSync('state/system-nonce.json', 'utf8')).nonce);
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
tx.add(SystemProgram.nonceAdvance({ noncePubkey: nonce, authorizedPubkey: wallet }));
tx.add(SystemProgram.nonceAuthorize({ noncePubkey: nonce, authorizedPubkey: wallet, newAuthorizedPubkey: wallet }));
tx.add(SystemProgram.nonceWithdraw({ noncePubkey: nonce, toPubkey: wallet, lamports: 1, authorizedPubkey: wallet }));
tx.feePayer = wallet;
tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(
  'out/850-system-nonce-use.b64',
  tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
);
console.log('850-system-nonce-use', tx.instructions.length, 'instructions');
