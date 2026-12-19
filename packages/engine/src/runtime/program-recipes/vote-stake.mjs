// Tested core-program lifecycle recipe (packed 2 txs). Usage: save this file, run `node vote-stake.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx in dependency order.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  SystemProgram,
  VoteProgram,
  VoteInit,
  VoteAuthorizationLayout,
  StakeProgram,
  Authorized,
  Lockup,
  StakeAuthorizationLayout,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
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
const ix = (programId, keys, data) => new TransactionInstruction({ programId, keys, data: Buffer.from(data) });
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const tag = crypto.randomBytes(2).toString('hex');
async function createStakeSeeded(
  tx,
  label,
  authorized = new Authorized(wallet, wallet),
  lockup = new Lockup(0, 0, wallet),
  lamports = 2_000_000_000,
) {
  const seed = `s${tag}${label}`;
  const stakePubkey = await PublicKey.createWithSeed(wallet, seed, StakeProgram.programId);
  tx.add(
    ...StakeProgram.createAccountWithSeed({
      fromPubkey: wallet,
      stakePubkey,
      basePubkey: wallet,
      seed,
      authorized,
      lockup,
      lamports,
    }).instructions,
  );
  return stakePubkey;
}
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

// Tx 1: Full Vote lifecycle + Stake delegate & deactivate.
{
  const tx = new Transaction();
  const vSeed = `v${tag}`;
  const votePubkey = await PublicKey.createWithSeed(wallet, vSeed, VoteProgram.programId);
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: vSeed,
      newAccountPubkey: votePubkey,
      lamports: 50_000_000,
      space: VoteProgram.space,
      programId: VoteProgram.programId,
    }),
    VoteProgram.initializeAccount({
      votePubkey,
      nodePubkey: wallet,
      voteInit: new VoteInit(wallet, wallet, wallet, 1),
    }),
    ...VoteProgram.authorize({
      votePubkey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: wallet,
      voteAuthorizationType: VoteAuthorizationLayout.Voter,
    }).instructions,
    ...VoteProgram.withdraw({
      votePubkey,
      authorizedWithdrawerPubkey: wallet,
      toPubkey: wallet,
      lamports: 1,
    }).instructions,
    ...VoteProgram.updateValidatorIdentity({
      votePubkey,
      authorizedWithdrawerPubkey: wallet,
      nodePubkey: wallet,
    }).instructions,
    ix(
      VoteProgram.programId,
      [meta(votePubkey, false, true), meta(wallet, true, false)],
      Buffer.concat([u32(5), Buffer.from([0])]),
    ),
    ix(
      VoteProgram.programId,
      [meta(votePubkey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(7), u32(0)]),
    ),
  );
  const voteSeed = 'vote-auth';
  const voteSeedAuth = await PublicKey.createWithSeed(wallet, voteSeed, SystemProgram.programId);
  const voteSeedBytes = Buffer.from(voteSeed);
  const voteSeedLen = Buffer.alloc(8);
  voteSeedLen.writeBigUInt64LE(BigInt(voteSeedBytes.length));
  tx.add(
    ...VoteProgram.authorize({
      votePubkey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: voteSeedAuth,
      voteAuthorizationType: VoteAuthorizationLayout.Withdrawer,
    }).instructions,
    ix(
      VoteProgram.programId,
      [meta(votePubkey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true)],
      Buffer.concat([
        u32(10),
        u32(1),
        SystemProgram.programId.toBuffer(),
        voteSeedLen,
        voteSeedBytes,
        wallet.toBuffer(),
      ]),
    ),
    ...VoteProgram.authorize({
      votePubkey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: voteSeedAuth,
      voteAuthorizationType: VoteAuthorizationLayout.Withdrawer,
    }).instructions,
    ix(
      VoteProgram.programId,
      [meta(votePubkey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(11), u32(1), SystemProgram.programId.toBuffer(), voteSeedLen, voteSeedBytes]),
    ),
  );
  const stake = await createStakeSeeded(tx, 'd');
  tx.add(
    ...StakeProgram.delegate({ stakePubkey: stake, authorizedPubkey: wallet, votePubkey }).instructions,
    ...StakeProgram.deactivate({ stakePubkey: stake, authorizedPubkey: wallet }).instructions,
  );
  await finish(tx, '510-vote-stake-delegate');
}

// Tx 2: Split/merge + authorize/lockup/withdraw + checked & seed-authorized Stake forms + getMinimumDelegation.
{
  const tx = new Transaction();
  const seed = 'stake-auth';
  const seedAuthority = await PublicKey.createWithSeed(wallet, seed, SystemProgram.programId);
  const splitSource = await createStakeSeeded(tx, 'ss', new Authorized(wallet, seedAuthority));
  const destSeed = `s${tag}sd`;
  const splitDest = await PublicKey.createWithSeed(wallet, destSeed, StakeProgram.programId);
  const seedBytes = Buffer.from(seed);
  const seedLen = Buffer.alloc(8);
  seedLen.writeBigUInt64LE(BigInt(seedBytes.length));
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: destSeed,
      newAccountPubkey: splitDest,
      lamports: 2_000_000,
      space: StakeProgram.space,
      programId: StakeProgram.programId,
    }),
    StakeProgram.splitInstruction({
      stakePubkey: splitSource,
      authorizedPubkey: wallet,
      splitStakePubkey: splitDest,
      lamports: 1_000_000,
    }),
    ...StakeProgram.merge({ stakePubkey: splitDest, sourceStakePubKey: splitSource, authorizedPubkey: wallet })
      .instructions,
    ...StakeProgram.authorizeWithSeed({
      stakePubkey: splitDest,
      authorityBase: wallet,
      authoritySeed: seed,
      authorityOwner: SystemProgram.programId,
      newAuthorizedPubkey: wallet,
      stakeAuthorizationType: StakeAuthorizationLayout.Withdrawer,
    }).instructions,
    ix(
      StakeProgram.programId,
      [meta(splitDest, false, true), meta(wallet, true, false)],
      Buffer.from('06000000000000', 'hex'),
    ),
    ...StakeProgram.withdraw({ stakePubkey: splitDest, authorizedPubkey: wallet, toPubkey: wallet, lamports: 1 })
      .instructions,
    ...StakeProgram.authorize({
      stakePubkey: splitDest,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: seedAuthority,
      stakeAuthorizationType: StakeAuthorizationLayout.Withdrawer,
    }).instructions,
    ix(
      StakeProgram.programId,
      [meta(splitDest, false, true), meta(wallet, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true)],
      Buffer.concat([u32(11), u32(1), seedLen, seedBytes, SystemProgram.programId.toBuffer()]),
    ),
  );
  const chkSeed = `s${tag}ck`;
  const checked = await PublicKey.createWithSeed(wallet, chkSeed, StakeProgram.programId);
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: chkSeed,
      newAccountPubkey: checked,
      lamports: 5_000_000,
      space: StakeProgram.space,
      programId: StakeProgram.programId,
    }),
    ix(
      StakeProgram.programId,
      [meta(checked, false, true), meta(SYSVAR_RENT_PUBKEY), meta(wallet), meta(wallet, true)],
      u32(9),
    ),
    ix(
      StakeProgram.programId,
      [meta(checked, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(10), u32(0)]),
    ),
    ix(StakeProgram.programId, [meta(checked, false, true), meta(wallet, true)], Buffer.from('0c0000000000', 'hex')),
    ix(StakeProgram.programId, [], u32(13)),
  );
  await finish(tx, '520-stake-forms');
}
