// Tested core-program lifecycle recipe. Usage: save this file, run `node spl-stake-pool.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  SystemProgram,
  StakeProgram,
  Authorized,
  Lockup,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  MINT_SIZE,
  ACCOUNT_SIZE,
  createInitializeMint2Instruction,
  createInitializeAccount3Instruction,
} from '@solana/spl-token';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const STAKE_POOL_ID = new PublicKey('SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy');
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
async function finish(tx, name) {
  tx.feePayer = wallet;
  tx.recentBlockhash = (await rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(
    `out/${name}.b64`,
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') + '\n',
  );
  console.log(name, tx.instructions.length, 'instructions');
}
const tag = crypto.randomBytes(3).toString('hex');
const seedAcct = async (suffix, programId) => {
  const seed = `sp-${tag}-${suffix}`;
  return { seed, pubkey: await PublicKey.createWithSeed(wallet, seed, programId) };
};
const stakePool = await seedAcct('p', STAKE_POOL_ID);
const validatorList = await seedAcct('v', STAKE_POOL_ID);
const reserveStake = await seedAcct('r', StakeProgram.programId);
const poolMint = await seedAcct('m', TOKEN_PROGRAM_ID);
const managerFee = await seedAcct('f', TOKEN_PROGRAM_ID);
const [withdrawAuth] = PublicKey.findProgramAddressSync(
  [stakePool.pubkey.toBuffer(), Buffer.from('withdraw')],
  STAKE_POOL_ID,
);
// Tx 1: Create seeded accounts (0 extra signers) + Initialize(0)
{
  const reserveRent = await rpc('getMinimumBalanceForRentExemption', [StakeProgram.space]);
  const poolRent = await rpc('getMinimumBalanceForRentExemption', [611]);
  const valListSpace = 1 + 4 + 4 + 73 * 2;
  const valListRent = await rpc('getMinimumBalanceForRentExemption', [valListSpace]);
  const tx = new Transaction();
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: stakePool.seed,
      newAccountPubkey: stakePool.pubkey,
      lamports: poolRent,
      space: 611,
      programId: STAKE_POOL_ID,
    }),
  );
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: validatorList.seed,
      newAccountPubkey: validatorList.pubkey,
      lamports: valListRent,
      space: valListSpace,
      programId: STAKE_POOL_ID,
    }),
  );
  tx.add(
    ...StakeProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: reserveStake.seed,
      stakePubkey: reserveStake.pubkey,
      authorized: new Authorized(withdrawAuth, withdrawAuth),
      lockup: new Lockup(0, 0, PublicKey.default),
      lamports: reserveRent,
    }).instructions,
  );
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: poolMint.seed,
      newAccountPubkey: poolMint.pubkey,
      lamports: 10_000_000,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
  );
  tx.add(createInitializeMint2Instruction(poolMint.pubkey, 9, withdrawAuth, null, TOKEN_PROGRAM_ID));
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: managerFee.seed,
      newAccountPubkey: managerFee.pubkey,
      lamports: 10_000_000,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
  );
  tx.add(createInitializeAccount3Instruction(managerFee.pubkey, poolMint.pubkey, wallet, TOKEN_PROGRAM_ID));
  await finish(tx, '780-stake-pool-create');
}
// Tx 2: Initialize(0) + Admin + Maintenance + SOL Deposit/Withdraw (11, 12, 13, 15, 6, 7, 8, 5, 14, 25, 16, 26)
{
  const tx = new Transaction();
  // initialize (0): Fee(0/1) x 3, referral_fee=0, max_validators=2
  const zeroFee = Buffer.concat([u64(1n), u64(0n)]);
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(wallet, true),
        meta(wallet),
        meta(withdrawAuth),
        meta(validatorList.pubkey, false, true),
        meta(reserveStake.pubkey),
        meta(poolMint.pubkey),
        meta(managerFee.pubkey),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([0]), zeroFee, zeroFee, zeroFee, Buffer.from([0]), u32(2)]),
    ),
  );
  // set_manager (11)
  tx.add(
    ix(
      STAKE_POOL_ID,
      [meta(stakePool.pubkey, false, true), meta(wallet, true), meta(wallet, true), meta(managerFee.pubkey)],
      Buffer.from([11]),
    ),
  );
  // set_fee (12): FeeType::SolReferral(0) -> variant 0, u8 0
  tx.add(ix(STAKE_POOL_ID, [meta(stakePool.pubkey, false, true), meta(wallet, true)], Buffer.from([12, 0, 0])));
  // set_staker (13)
  tx.add(ix(STAKE_POOL_ID, [meta(stakePool.pubkey, false, true), meta(wallet, true), meta(wallet)], Buffer.from([13])));
  // set_funding_authority (15): FundingType::SolDeposit (1) -> None
  tx.add(ix(STAKE_POOL_ID, [meta(stakePool.pubkey, false, true), meta(wallet, true)], Buffer.from([15, 1])));
  // update_validator_list_balance (6): start_index=0, no_merge=false
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey),
        meta(withdrawAuth),
        meta(validatorList.pubkey, false, true),
        meta(reserveStake.pubkey, false, true),
        meta(SYSVAR_CLOCK_PUBKEY),
        meta(SYSVAR_STAKE_HISTORY_PUBKEY),
        meta(StakeProgram.programId),
      ],
      Buffer.concat([Buffer.from([6]), u32(0), Buffer.from([0])]),
    ),
  );
  // update_stake_pool_balance (7)
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(withdrawAuth),
        meta(validatorList.pubkey, false, true),
        meta(reserveStake.pubkey),
        meta(managerFee.pubkey, false, true),
        meta(poolMint.pubkey, false, true),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.from([7]),
    ),
  );
  // cleanup_removed_validator_entries (8)
  tx.add(ix(STAKE_POOL_ID, [meta(stakePool.pubkey), meta(validatorList.pubkey, false, true)], Buffer.from([8])));
  // set_preferred_validator (5): PreferredValidatorType::Deposit (0), None (0)
  tx.add(
    ix(
      STAKE_POOL_ID,
      [meta(stakePool.pubkey, false, true), meta(wallet, true), meta(validatorList.pubkey)],
      Buffer.from([5, 0, 0]),
    ),
  );
  // deposit_sol (14): 10_000_000 lamports
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(withdrawAuth),
        meta(reserveStake.pubkey, false, true),
        meta(wallet, true, true),
        meta(managerFee.pubkey, false, true),
        meta(managerFee.pubkey, false, true),
        meta(managerFee.pubkey, false, true),
        meta(poolMint.pubkey, false, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([14]), u64(10_000_000n)]),
    ),
  );
  // deposit_sol_with_slippage (25): 10_000_000 lamports, min_out=1
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(withdrawAuth),
        meta(reserveStake.pubkey, false, true),
        meta(wallet, true, true),
        meta(managerFee.pubkey, false, true),
        meta(managerFee.pubkey, false, true),
        meta(managerFee.pubkey, false, true),
        meta(poolMint.pubkey, false, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([25]), u64(10_000_000n), u64(1n)]),
    ),
  );
  // withdraw_sol (16): 5_000_000 pool tokens
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(withdrawAuth),
        meta(wallet, true),
        meta(managerFee.pubkey, false, true),
        meta(reserveStake.pubkey, false, true),
        meta(wallet, false, true),
        meta(managerFee.pubkey, false, true),
        meta(poolMint.pubkey, false, true),
        meta(SYSVAR_CLOCK_PUBKEY),
        meta(SYSVAR_STAKE_HISTORY_PUBKEY),
        meta(StakeProgram.programId),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([16]), u64(5_000_000n)]),
    ),
  );
  // withdraw_sol_with_slippage (26): 5_000_000 pool tokens, min_out=1
  tx.add(
    ix(
      STAKE_POOL_ID,
      [
        meta(stakePool.pubkey, false, true),
        meta(withdrawAuth),
        meta(wallet, true),
        meta(managerFee.pubkey, false, true),
        meta(reserveStake.pubkey, false, true),
        meta(wallet, false, true),
        meta(managerFee.pubkey, false, true),
        meta(poolMint.pubkey, false, true),
        meta(SYSVAR_CLOCK_PUBKEY),
        meta(SYSVAR_STAKE_HISTORY_PUBKEY),
        meta(StakeProgram.programId),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([26]), u64(5_000_000n), u64(1n)]),
    ),
  );
  await finish(tx, '781-stake-pool-ops');
}
