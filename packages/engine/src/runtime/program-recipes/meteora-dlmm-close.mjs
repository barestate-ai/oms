// Tested DeFi lifecycle recipe. Run after the meteora-dlmm-setup.mjs transactions have executed; it removes the position liquidity, claims fees, and closes the empty position.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Connection, PublicKey } from '@solana/web3.js';

const require = createRequire(import.meta.url);
const DLMM = require('@meteora-ag/dlmm');
const BN = require('bn.js');

const facts = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const state = JSON.parse(fs.readFileSync('state/meteora-dlmm.json', 'utf8'));
const wallet = new PublicKey(facts.publicKey);
const endpoint = process.env.SOLANA_RPC_URL;
if (!endpoint) throw new Error('SOLANA_RPC_URL is required');
const connection = maskedSystemProgramConnection(endpoint);
const pool = await createPool(new PublicKey(state.pair));
const positionKey = new PublicKey(state.position);
const { userPositions } = await pool.getPositionsByUserAndLbPair(wallet);
const position = userPositions.find((entry) => entry.publicKey.equals(positionKey));
if (!position) throw new Error(`position ${state.position} was not found for this wallet and pair`);
const bins = position.positionData.positionBinData.map((bin) => bin.binId);
const transactions = await pool.removeLiquidity({
  position: positionKey,
  user: wallet,
  fromBinId: bins[0],
  toBinId: bins[bins.length - 1],
  bps: new BN(10_000),
  shouldClaimAndClose: true,
});
const transactionList = Array.isArray(transactions) ? transactions : [transactions];
if (transactionList.length !== 1) throw new Error('expected the narrow position close to fit in one transaction');
await finish(transactionList[0], '802-meteora-dlmm-close-position');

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

async function finish(tx, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await connection.getLatestBlockhash('processed')).blockhash;
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}
