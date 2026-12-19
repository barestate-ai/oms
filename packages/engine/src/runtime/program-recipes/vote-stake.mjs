// Tested core-program lifecycle recipe. Usage: save this file, run `node vote-stake.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  Keypair,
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
const createStake = (
  tx,
  stake,
  authorized = new Authorized(wallet, wallet),
  lockup = new Lockup(0, 0, wallet),
  lamports = 2_000_000_000,
) =>
  tx.add(
    ...StakeProgram.createAccount({ fromPubkey: wallet, stakePubkey: stake.publicKey, lamports, authorized, lockup })
      .instructions,
  );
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
const vote = Keypair.generate();
{
  const tx = new Transaction();
  tx.add(
    ...VoteProgram.createAccount({
      fromPubkey: wallet,
      votePubkey: vote.publicKey,
      lamports: 50_000_000,
      voteInit: new VoteInit(wallet, wallet, wallet, 1),
    }).instructions,
  );
  tx.add(
    ...VoteProgram.authorize({
      votePubkey: vote.publicKey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: wallet,
      voteAuthorizationType: VoteAuthorizationLayout.Voter,
    }).instructions,
  );
  tx.add(
    ...VoteProgram.withdraw({
      votePubkey: vote.publicKey,
      authorizedWithdrawerPubkey: wallet,
      toPubkey: wallet,
      lamports: 1,
    }).instructions,
  );
  tx.add(
    ...VoteProgram.updateValidatorIdentity({
      votePubkey: vote.publicKey,
      authorizedWithdrawerPubkey: wallet,
      nodePubkey: wallet,
    }).instructions,
  );
  // Decreasing commission (1 -> 0) succeeds in any half of an epoch; increasing fails in the second half.
  tx.add(
    ix(
      VoteProgram.programId,
      [meta(vote.publicKey, false, true), meta(wallet, true, false)],
      Buffer.concat([u32(5), Buffer.from([0])]),
    ),
  );
  // authorize_checked (7): [vote(w), clock, currentAuth(s), newAuth(s)]
  tx.add(
    ix(
      VoteProgram.programId,
      [meta(vote.publicKey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(7), u32(0)]),
    ),
  );
  // authorize_with_seed (10) + authorize_checked_with_seed (11) use Withdrawer (1), which can change multiple times per epoch.
  const voteSeed = 'vote-auth';
  const voteSeedAuth = await PublicKey.createWithSeed(wallet, voteSeed, SystemProgram.programId);
  const voteSeedBytes = Buffer.from(voteSeed);
  const voteSeedLen = Buffer.alloc(8);
  voteSeedLen.writeBigUInt64LE(BigInt(voteSeedBytes.length));
  tx.add(
    ...VoteProgram.authorize({
      votePubkey: vote.publicKey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: voteSeedAuth,
      voteAuthorizationType: VoteAuthorizationLayout.Withdrawer,
    }).instructions,
  );
  tx.add(
    ix(
      VoteProgram.programId,
      [meta(vote.publicKey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true)],
      Buffer.concat([
        u32(10),
        u32(1),
        SystemProgram.programId.toBuffer(),
        voteSeedLen,
        voteSeedBytes,
        wallet.toBuffer(),
      ]),
    ),
  );
  tx.add(
    ...VoteProgram.authorize({
      votePubkey: vote.publicKey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: voteSeedAuth,
      voteAuthorizationType: VoteAuthorizationLayout.Withdrawer,
    }).instructions,
  );
  tx.add(
    ix(
      VoteProgram.programId,
      [meta(vote.publicKey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(11), u32(1), SystemProgram.programId.toBuffer(), voteSeedLen, voteSeedBytes]),
    ),
  );
  await finish(tx, [vote], '510-vote-lifecycle');
}
{
  const stake = Keypair.generate(),
    tx = new Transaction();
  createStake(tx, stake);
  tx.add(
    ...StakeProgram.delegate({ stakePubkey: stake.publicKey, authorizedPubkey: wallet, votePubkey: vote.publicKey })
      .instructions,
  );
  tx.add(...StakeProgram.deactivate({ stakePubkey: stake.publicKey, authorizedPubkey: wallet }).instructions);
  await finish(tx, [stake], '520-stake-delegate');
}
{
  const inactive = Keypair.generate(),
    splitSource = Keypair.generate(),
    splitDest = Keypair.generate(),
    tx = new Transaction();
  createStake(tx, inactive);
  tx.add(
    ...StakeProgram.authorize({
      stakePubkey: inactive.publicKey,
      authorizedPubkey: wallet,
      newAuthorizedPubkey: wallet,
      stakeAuthorizationType: StakeAuthorizationLayout.Staker,
    }).instructions,
  );
  tx.add(
    ix(
      StakeProgram.programId,
      [meta(inactive.publicKey, false, true), meta(wallet, true, false)],
      Buffer.from('06000000000000', 'hex'),
    ),
  );
  tx.add(
    ...StakeProgram.withdraw({
      stakePubkey: inactive.publicKey,
      authorizedPubkey: wallet,
      toPubkey: wallet,
      lamports: 1,
    }).instructions,
  );
  createStake(tx, splitSource);
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: splitDest.publicKey,
      lamports: 2_000_000,
      space: StakeProgram.space,
      programId: StakeProgram.programId,
    }),
  );
  tx.add(
    StakeProgram.splitInstruction({
      stakePubkey: splitSource.publicKey,
      authorizedPubkey: wallet,
      splitStakePubkey: splitDest.publicKey,
      lamports: 1_000_000,
    }),
  );
  tx.add(
    ...StakeProgram.merge({
      stakePubkey: splitDest.publicKey,
      sourceStakePubKey: splitSource.publicKey,
      authorizedPubkey: wallet,
    }).instructions,
  );
  await finish(tx, [inactive, splitSource, splitDest], '530-stake-inactive-forms');
}
{
  const seeded = Keypair.generate(),
    checked = Keypair.generate(),
    tx = new Transaction();
  const seed = 'stake-auth';
  const seedAuthority = await PublicKey.createWithSeed(wallet, seed, SystemProgram.programId);
  createStake(tx, seeded, new Authorized(seedAuthority, seedAuthority));
  tx.add(
    ...StakeProgram.authorizeWithSeed({
      stakePubkey: seeded.publicKey,
      authorityBase: wallet,
      authoritySeed: seed,
      authorityOwner: SystemProgram.programId,
      newAuthorizedPubkey: wallet,
      stakeAuthorizationType: StakeAuthorizationLayout.Staker,
    }).instructions,
  );
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: checked.publicKey,
      lamports: 5_000_000,
      space: StakeProgram.space,
      programId: StakeProgram.programId,
    }),
  );
  tx.add(
    ix(
      StakeProgram.programId,
      [meta(checked.publicKey, false, true), meta(SYSVAR_RENT_PUBKEY), meta(wallet), meta(wallet, true)],
      u32(9),
    ),
  );
  tx.add(
    ix(
      StakeProgram.programId,
      [meta(checked.publicKey, false, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true), meta(wallet, true)],
      Buffer.concat([u32(10), u32(0)]),
    ),
  );
  // authorizeCheckedWithSeed (11): re-authorize seeded stake's Withdrawer authority using seed
  const seedBytes = Buffer.from(seed);
  const seedLen = Buffer.alloc(8);
  seedLen.writeBigUInt64LE(BigInt(seedBytes.length));
  tx.add(
    ix(
      StakeProgram.programId,
      [meta(seeded.publicKey, false, true), meta(wallet, true), meta(SYSVAR_CLOCK_PUBKEY), meta(wallet, true)],
      Buffer.concat([u32(11), u32(1), seedLen, seedBytes, SystemProgram.programId.toBuffer()]),
    ),
  );
  // setLockupChecked (12): [stake(w), custodian(s)] with None timestamp, None epoch
  tx.add(
    ix(
      StakeProgram.programId,
      [meta(checked.publicKey, false, true), meta(wallet, true)],
      Buffer.from('0c0000000000', 'hex'),
    ),
  );
  // getMinimumDelegation (13): accountless
  tx.add(ix(StakeProgram.programId, [], u32(13)));
  await finish(tx, [seeded, checked], '540-stake-checked-seed');
}
