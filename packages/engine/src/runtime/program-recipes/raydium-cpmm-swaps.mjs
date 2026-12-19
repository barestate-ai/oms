// Tested DeFi lifecycle recipe. Run `node raydium-cpmm-swaps.mjs`, then submit the emitted base-input and exact-output CPMM swaps in order.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Connection, PublicKey, Transaction, SystemProgram, Keypair } from '@solana/web3.js';
import {
  ACCOUNT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  AccountLayout,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';

const require = createRequire(import.meta.url);
const Raydium = require('@raydium-io/raydium-sdk-v2');
const BN = require('bn.js');

const facts = JSON.parse(fs.readFileSync('WALLET.json', 'utf8'));
const wallet = new PublicKey(facts.publicKey);
const endpoint = process.env.SOLANA_RPC_URL;
if (!endpoint) throw new Error('SOLANA_RPC_URL is required');
const connection = new Connection(endpoint, 'processed');

// The standard wrapped-SOL/USDC CPMM pool under config index zero on mainnet.
const poolId = new PublicKey('7JuwJuNU88gurFnyWeiyGKbFmExMWcmRZntn9imEzdny');
const usdc = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const pool = Raydium.CpmmPoolInfoLayout.decode((await connection.getAccountInfo(poolId)).data);
const config = Raydium.CpmmConfigInfoLayout.decode((await connection.getAccountInfo(pool.configId)).data);
const vaultInfos = await connection.getMultipleAccountsInfo([pool.vaultA, pool.vaultB]);
const vaultAmounts = vaultInfos.map((info) => new BN(AccountLayout.decode(info.data).amount.toString()));
const baseReserve = vaultAmounts[0].sub(pool.protocolFeesMintA).sub(pool.fundFeesMintA).sub(pool.creatorFeesMintA);
const quoteReserve = vaultAmounts[1].sub(pool.protocolFeesMintB).sub(pool.fundFeesMintB).sub(pool.creatorFeesMintB);
const creatorFeeOnInput = pool.feeOn === Raydium.FeeOn.BothToken || pool.feeOn === Raydium.FeeOn.OnlyTokenB;
const authority = Raydium.getPdaPoolAuthority(Raydium.CREATE_CPMM_POOL_PROGRAM).publicKey;
const usdcAta = getAssociatedTokenAddressSync(usdc, wallet);

const inputAmount = new BN(100_000);
const inputQuote = Raydium.CurveCalculator.swapBaseInput(
  inputAmount,
  baseReserve,
  quoteReserve,
  config.tradeFeeRate,
  config.creatorFeeRate,
  config.protocolFeeRate,
  config.fundFeeRate,
  creatorFeeOnInput,
);
{
  const built = await swapBaseInput(inputAmount, inputQuote.outputAmount.mul(new BN(80)).div(new BN(100)));
  await finish(built.tx, [built.signer], '810-raydium-cpmm-swap-base-input');
}

const desiredOutput = new BN(1_000);
const outputQuote = Raydium.CurveCalculator.swapBaseOutput(
  desiredOutput,
  baseReserve,
  quoteReserve,
  config.tradeFeeRate,
  config.creatorFeeRate,
  config.protocolFeeRate,
  config.fundFeeRate,
  creatorFeeOnInput,
);
const maxOutputInput = outputQuote.inputAmount.mul(new BN(130)).div(new BN(100));
{
  const built = await swapBaseOutput(desiredOutput, maxOutputInput);
  await finish(built.tx, [built.signer], '811-raydium-cpmm-swap-base-output');
}

async function swapBaseInput(amountIn, minAmountOut) {
  const wrapped = await wrappedSolAccount(amountIn);
  const tx = new Transaction().add(
    ...wrapped.instructions,
    Raydium.makeSwapCpmmBaseInInstruction(
      Raydium.CREATE_CPMM_POOL_PROGRAM,
      wallet,
      authority,
      pool.configId,
      poolId,
      wrapped.account,
      usdcAta,
      pool.vaultA,
      pool.vaultB,
      TOKEN_PROGRAM_ID,
      TOKEN_PROGRAM_ID,
      NATIVE_MINT,
      usdc,
      pool.observationId,
      amountIn,
      minAmountOut,
    ),
    createCloseAccountInstruction(wrapped.account, wallet, wallet, [], TOKEN_PROGRAM_ID),
  );
  return { tx, signer: wrapped.signer };
}

async function swapBaseOutput(amountOut, maxInput) {
  const wrapped = await wrappedSolAccount(maxInput);
  const tx = new Transaction().add(
    ...wrapped.instructions,
    Raydium.makeSwapCpmmBaseOutInstruction(
      Raydium.CREATE_CPMM_POOL_PROGRAM,
      wallet,
      authority,
      pool.configId,
      poolId,
      wrapped.account,
      usdcAta,
      pool.vaultA,
      pool.vaultB,
      TOKEN_PROGRAM_ID,
      TOKEN_PROGRAM_ID,
      NATIVE_MINT,
      usdc,
      pool.observationId,
      maxInput,
      amountOut,
    ),
    createCloseAccountInstruction(wrapped.account, wallet, wallet, [], TOKEN_PROGRAM_ID),
  );
  return { tx, signer: wrapped.signer };
}

async function wrappedSolAccount(amount) {
  const account = Keypair.generate();
  const rent = await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE);
  return {
    account: account.publicKey,
    signer: account,
    instructions: [
      SystemProgram.createAccount({
        fromPubkey: wallet,
        newAccountPubkey: account.publicKey,
        lamports: rent,
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(account.publicKey, NATIVE_MINT, wallet, TOKEN_PROGRAM_ID),
      SystemProgram.transfer({ fromPubkey: wallet, toPubkey: account.publicKey, lamports: amount.toNumber() }),
      createSyncNativeInstruction(account.publicKey, TOKEN_PROGRAM_ID),
      createAssociatedTokenAccountIdempotentInstruction(wallet, usdcAta, wallet, usdc, TOKEN_PROGRAM_ID),
    ],
  };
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
