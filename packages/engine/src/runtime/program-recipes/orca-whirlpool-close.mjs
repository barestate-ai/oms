// Tested DeFi lifecycle recipe. Run after the orca-whirlpool-setup.mjs transactions have executed; it removes the position liquidity and closes the empty position.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey } from '@solana/web3.js';
import { createSolanaRpc, address, createNoopSigner } from '@solana/kit';
import {
  decreaseLiquidityInstructions,
  setNativeMintWrappingStrategy,
  setEnforceTokenBalanceCheck,
} from '@orca-so/whirlpools';
import {
  fetchPosition,
  getClosePositionWithTokenExtensionsInstruction,
  getPositionAddress,
} from '@orca-so/whirlpools-client';
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';

const facts = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const state = JSON.parse(fs.readFileSync('state/orca-whirlpool.json', 'utf8'));
const wallet = new PublicKey(facts.publicKey);
const signer = createNoopSigner(address(facts.publicKey));
const endpoint = process.env.SOLANA_RPC_URL;
if (!endpoint) throw new Error('SOLANA_RPC_URL is required');
const kitRpc = createSolanaRpc(endpoint);
setNativeMintWrappingStrategy('keypair');
setEnforceTokenBalanceCheck(false);

const positionMint = address(state.positionMint);
const [positionAddress] = await getPositionAddress(positionMint);
const position = await fetchPosition(kitRpc, positionAddress);
if (position.data.liquidity === 0n) throw new Error('position has no liquidity to remove');
const decrease = await decreaseLiquidityInstructions(
  kitRpc,
  positionMint,
  { liquidity: position.data.liquidity },
  { authority: signer, slippageToleranceBps: 9_000 },
);
await finish(await kitTransaction(decrease.instructions), '792-orca-whirlpool-remove-liquidity');

// closePositionInstructions also removes whatever liquidity remains when it is built. This recipe already
// removes the exact liquidity above, so emit the bare close instruction for the now-empty position.
const positionTokenAccount = getAssociatedTokenAddressSync(
  new PublicKey(state.positionMint),
  wallet,
  false,
  TOKEN_2022_PROGRAM_ID,
);
const close = getClosePositionWithTokenExtensionsInstruction({
  positionAuthority: signer,
  receiver: address(facts.publicKey),
  position: positionAddress,
  positionMint,
  positionTokenAccount: address(positionTokenAccount.toBase58()),
  token2022Program: address(TOKEN_2022_PROGRAM_ID.toBase58()),
});
await finish(await kitTransaction([close]), '793-orca-whirlpool-close-position');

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
