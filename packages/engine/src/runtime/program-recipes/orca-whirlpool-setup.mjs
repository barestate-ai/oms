// Tested DeFi lifecycle recipe. Usage: run `node orca-whirlpool-setup.mjs`, submit the emitted out/*.b64 files in order, then later run orca-whirlpool-close.mjs after those transactions execute.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey } from '@solana/web3.js';
import { createSolanaRpc, address, createNoopSigner } from '@solana/kit';
import {
  swapInstructions,
  openFullRangePositionInstructions,
  setNativeMintWrappingStrategy,
  setEnforceTokenBalanceCheck,
} from '@orca-so/whirlpools';

const facts = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const wallet = new PublicKey(facts.publicKey);
const walletAddress = address(facts.publicKey);
const endpoint = process.env.SOLANA_RPC_URL;
if (!endpoint) throw new Error('SOLANA_RPC_URL is required');
const kitRpc = createSolanaRpc(endpoint);

// A liquid wrapped-SOL/USDC Whirlpool on mainnet. The same derivation and account pattern applies to other pools.
const pool = address('HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ');
const wsol = address('So11111111111111111111111111111111111111112');
const signer = createNoopSigner(walletAddress);
setNativeMintWrappingStrategy('keypair');
setEnforceTokenBalanceCheck(false);

const swap = await swapInstructions(kitRpc, { inputAmount: 1_000_000n, mint: wsol }, pool, {
  signer,
  slippageToleranceBps: 100,
});
const position = await openFullRangePositionInstructions(
  kitRpc,
  pool,
  { tokenMaxA: 500_000n, tokenMaxB: 1_000n },
  { funder: signer, slippageToleranceBps: 9_000, withTokenMetadataExtension: false },
);

fs.mkdirSync('state', { recursive: true });
fs.writeFileSync(
  'state/orca-whirlpool.json',
  JSON.stringify({ pool, positionMint: position.positionMint }, null, 2) + '\n',
);
await finish(await kitTransaction(swap.instructions), '790-orca-whirlpool-swap');
await finish(await kitTransaction(position.instructions), '791-orca-whirlpool-position');
console.log('position mint', position.positionMint, 'swap quote out', swap.quote.tokenEstOut.toString());

async function kitTransaction(instructions) {
  const tx = new Transaction();
  const localSigners = new Map();
  for (const ix of instructions) {
    tx.add(
      new TransactionInstruction({
        programId: new PublicKey(ix.programAddress),
        keys: ix.accounts.map((account) => {
          if (account.signer?.keyPair) localSigners.set(account.address, account.signer);
          return {
            pubkey: new PublicKey(account.address),
            isSigner: account.role >= 2,
            isWritable: account.role % 2 === 1,
          };
        }),
        data: Buffer.from(ix.data),
      }),
    );
  }
  tx.feePayer = wallet;
  tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  const message = tx.serializeMessage();
  for (const local of localSigners.values()) {
    tx.addSignature(
      new PublicKey(local.address),
      new Uint8Array(await crypto.subtle.sign('Ed25519', local.keyPair.privateKey, message)),
    );
  }
  return tx;
}

async function finish(tx, name) {
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}

async function rpc(method, params = []) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}
