// Tested core-program lifecycle recipe, setup stage. Usage: save this file, run `node address-lookup-table-setup.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx. After the 512-slot deactivation cooldown (normally several minutes), run address-lookup-table-close.mjs and submit its output in a later measured call.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import {
  Transaction,
  PublicKey,
  Keypair,
  AddressLookupTableProgram,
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
const recentSlot = await rpc('getSlot', [{ commitment: 'processed' }]);
const seedAddresses = [SystemProgram.programId, ComputeBudgetProgram.programId, wallet];
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync('state/address-lookup-table.json', JSON.stringify({ recentSlot }) + '\n');
// Create, extend, and deactivate one table. Its close must be submitted after the 512-slot deactivation cooldown; freeze a second table immediately.
{
  const tx = new Transaction();
  const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: wallet, payer: wallet, recentSlot });
  tx.add(create);
  tx.add(
    AddressLookupTableProgram.extendLookupTable({
      authority: wallet,
      payer: wallet,
      lookupTable: table,
      addresses: seedAddresses,
    }),
  );
  tx.add(AddressLookupTableProgram.deactivateLookupTable({ authority: wallet, lookupTable: table }));
  await finish(tx, [], '410-alt-create-extend-deactivate');
}
{
  const freezeAuth = Keypair.generate();
  const tx = new Transaction();
  const [create, table] = AddressLookupTableProgram.createLookupTable({
    authority: freezeAuth.publicKey,
    payer: wallet,
    recentSlot,
  });
  tx.add(create);
  tx.add(
    AddressLookupTableProgram.extendLookupTable({
      authority: freezeAuth.publicKey,
      payer: wallet,
      lookupTable: table,
      addresses: seedAddresses,
    }),
  );
  tx.add(AddressLookupTableProgram.freezeLookupTable({ authority: freezeAuth.publicKey, lookupTable: table }));
  await finish(tx, [freezeAuth], '420-alt-freeze');
}
