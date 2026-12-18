// Tested core-program lifecycle recipe, later stage. Usage: run only after address-lookup-table-setup.mjs and after the 512-slot deactivation cooldown (normally several minutes). Run `node address-lookup-table-close.mjs`, then submit out/990-alt-close.b64 with measured_submit_tx in that later call.
// Bench contract: WALLET.json supplies the fee-payer public key and the wallet signature is left empty for the environment; no script-generated account signature is needed here.
import fs from 'node:fs';
import { Transaction, PublicKey, AddressLookupTableProgram } from '@solana/web3.js';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const recentSlot = JSON.parse(fs.readFileSync('state/address-lookup-table.json', 'utf8')).recentSlot;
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
const [, table] = AddressLookupTableProgram.createLookupTable({ authority: wallet, payer: wallet, recentSlot });
tx.add(AddressLookupTableProgram.closeLookupTable({ authority: wallet, lookupTable: table, recipient: wallet }));
tx.feePayer = wallet;
tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(
  'out/990-alt-close.b64',
  tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
);
console.log('990-alt-close', tx.instructions.length, 'instructions');
