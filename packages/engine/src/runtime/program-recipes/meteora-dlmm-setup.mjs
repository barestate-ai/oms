// Tested DeFi lifecycle recipe. Usage: run `node meteora-dlmm-setup.mjs`, submit the emitted out/*.b64 files in order, then later run meteora-dlmm-close.mjs after those transactions execute.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Connection, PublicKey, Keypair } from '@solana/web3.js';

const require = createRequire(import.meta.url);
const DLMM = require('@meteora-ag/dlmm');
const BN = require('bn.js');

const facts = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const wallet = new PublicKey(facts.publicKey);
const endpoint = process.env.SOLANA_RPC_URL;
if (!endpoint) throw new Error('SOLANA_RPC_URL is required');
const connection = maskedSystemProgramConnection(endpoint);

// A liquid wrapped-SOL/USDC DLMM pair derived from the standard bin-step-20 pair seed on mainnet.
const pair = new PublicKey('BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh');
const pool = await createPool(pair);

const inSol = pool.tokenX.publicKey.toBase58() === 'So11111111111111111111111111111111111111112';
const swapAmount = new BN(1_000_000);
const binArrays = await pool.getBinArrayForSwap(inSol);
const quote = await pool.swapQuote(swapAmount, inSol, new BN(1), binArrays);
const swapTx = await pool.swap({
  inToken: inSol ? pool.tokenX.publicKey : pool.tokenY.publicKey,
  binArraysPubkey: quote.binArraysPubkey,
  inAmount: swapAmount,
  lbPair: pool.pubkey,
  user: wallet,
  minOutAmount: quote.minOutAmount,
  outToken: inSol ? pool.tokenY.publicKey : pool.tokenX.publicKey,
});
await finish(swapTx, [], '800-meteora-dlmm-swap');

const active = await pool.getActiveBin();
const position = Keypair.generate();
const positionTxs = await pool.initializePositionAndAddLiquidityByStrategy({
  positionPubKey: position.publicKey,
  user: wallet,
  totalXAmount: new BN(100_000),
  totalYAmount: new BN(0),
  strategy: {
    minBinId: active.binId,
    maxBinId: active.binId + 2,
    strategyType: DLMM.StrategyType.Spot,
  },
});
const positionList = Array.isArray(positionTxs) ? positionTxs : [positionTxs];
if (positionList.length !== 1) throw new Error('expected the narrow position setup to fit in one transaction');
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync(
  'state/meteora-dlmm.json',
  JSON.stringify({ pair: pair.toBase58(), position: position.publicKey.toBase58() }, null, 2) + '\n',
);
await finish(positionList[0], [position], '801-meteora-dlmm-position');
console.log('position', position.publicKey.toBase58(), 'active bin', active.binId);

async function createPool(pair) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await DLMM.create(connection, pair);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function maskedSystemProgramConnection(url) {
  const base = new Connection(url, 'processed');
  const connection = Object.create(base);
  connection.getMultipleAccountsInfo = async (keys, commitment) => {
    const accounts = await base.getMultipleAccountsInfo(keys, commitment);
    return accounts.map((account, index) =>
      keys[index].toBase58() === '11111111111111111111111111111111' ? null : account,
    );
  };
  return connection;
}

async function finish(tx, signers, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await connection.getLatestBlockhash('processed')).blockhash;
  if (signers.length) tx.partialSign(...signers);
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}
