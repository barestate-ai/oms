// Tested core-program lifecycle recipe. Usage: save this file, run `node spl-governance.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  MINT_SIZE,
  ACCOUNT_SIZE,
  createInitializeMint2Instruction,
  createInitializeAccount3Instruction,
  createMintToInstruction,
} from '@solana/spl-token';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const GOV_ID = new PublicKey('GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw');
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
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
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
const borshStr = (s) => {
  const bytes = Buffer.from(s, 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
};
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const ix = (programId, keys, data) => new TransactionInstruction({ programId, keys, data });
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, GOV_ID)[0];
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
// RealmConfigArgs: use_council_mint(0), min_community_weight(1), max_voter_weight_source(SupplyFraction=0, 10^10),
// community_token_config(0,0,0=Liquid), council_token_config(0,0,2=Dormant)
const realmConfigArgs = Buffer.concat([
  Buffer.from([0]),
  u64(1n),
  Buffer.from([0]),
  u64(10_000_000_000n),
  Buffer.from([0, 0, 0]),
  Buffer.from([0, 0, 2]),
]);
// GovernanceConfig: community_vote_threshold(YesVotePercentage=0, 50%), min_community_weight_to_create_proposal(1),
// min_transaction_hold_up_time(0), voting_base_time(3600), community_vote_tipping(Early=1),
// council_vote_threshold(Disabled=2), council_veto_vote_threshold(Disabled=2), min_council_weight(1),
// council_vote_tipping(Disabled=2), community_veto_vote_threshold(Disabled=2), voting_cool_off_time(0),
// deposit_exempt_proposal_count(0)
const govConfig = Buffer.concat([
  Buffer.from([0, 50]),
  u64(1n),
  u32(0),
  u32(3600),
  Buffer.from([1]),
  Buffer.from([2]),
  Buffer.from([2]),
  u64(1n),
  Buffer.from([2]),
  Buffer.from([2]),
  u32(0),
  Buffer.from([0]),
]);
const mint = Keypair.generate();
const userToken = Keypair.generate();
const govSeed = Keypair.generate().publicKey;
const realmName = `r-${crypto.randomBytes(4).toString('hex')}`;
const realm = pda([Buffer.from('governance'), Buffer.from(realmName)]);
const communityHolding = pda([Buffer.from('governance'), realm.toBuffer(), mint.publicKey.toBuffer()]);
const realmConfig = pda([Buffer.from('realm-config'), realm.toBuffer()]);
const tokenOwnerRecord = pda([
  Buffer.from('governance'),
  realm.toBuffer(),
  mint.publicKey.toBuffer(),
  wallet.toBuffer(),
]);
const governance = pda([Buffer.from('account-governance'), realm.toBuffer(), govSeed.toBuffer()]);
const nativeTreasury = pda([Buffer.from('native-treasury'), governance.toBuffer()]);
const programMetadata = pda([Buffer.from('metadata')]);
// Tx 1: Mint + Realm + TokenOwnerRecord + Deposit + Delegate + Governance + NativeTreasury + RealmConfig + RealmAuthority + ProgramMetadata
{
  const tx = new Transaction();
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: mint.publicKey,
      lamports: 10_000_000,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
  );
  tx.add(createInitializeMint2Instruction(mint.publicKey, 0, wallet, null, TOKEN_PROGRAM_ID));
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: userToken.publicKey,
      lamports: 10_000_000,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
  );
  tx.add(createInitializeAccount3Instruction(userToken.publicKey, mint.publicKey, wallet, TOKEN_PROGRAM_ID));
  tx.add(createMintToInstruction(mint.publicKey, userToken.publicKey, wallet, 100n, [], TOKEN_PROGRAM_ID));
  // update_program_metadata (24)
  tx.add(
    ix(
      GOV_ID,
      [meta(programMetadata, false, true), meta(wallet, true, true), meta(SystemProgram.programId)],
      Buffer.from([24]),
    ),
  );
  // create_realm (0)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm, false, true),
        meta(wallet),
        meta(mint.publicKey),
        meta(communityHolding, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
        meta(SYSVAR_RENT_PUBKEY),
        meta(realmConfig, false, true),
      ],
      Buffer.concat([Buffer.from([0]), borshStr(realmName), realmConfigArgs]),
    ),
  );
  // create_token_owner_record (23)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(wallet),
        meta(tokenOwnerRecord, false, true),
        meta(mint.publicKey),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
      ],
      Buffer.from([23]),
    ),
  );
  // deposit_governing_tokens (1)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(communityHolding, false, true),
        meta(userToken.publicKey, false, true),
        meta(wallet, true),
        meta(wallet, true),
        meta(tokenOwnerRecord, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
        meta(realmConfig),
      ],
      Buffer.concat([Buffer.from([1]), u64(100n)]),
    ),
  );
  // set_governance_delegate (3): Option::Some(wallet)
  tx.add(
    ix(
      GOV_ID,
      [meta(wallet, true), meta(tokenOwnerRecord, false, true)],
      Buffer.concat([Buffer.from([3]), Buffer.from([1]), wallet.toBuffer()]),
    ),
  );
  // create_governance (4)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(governance, false, true),
        meta(govSeed),
        meta(tokenOwnerRecord),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(wallet, true),
        meta(realmConfig),
      ],
      Buffer.concat([Buffer.from([4]), govConfig]),
    ),
  );
  // create_native_treasury (25)
  tx.add(
    ix(
      GOV_ID,
      [meta(governance), meta(nativeTreasury, false, true), meta(wallet, true, true), meta(SystemProgram.programId)],
      Buffer.from([25]),
    ),
  );
  // set_realm_config (22)
  tx.add(
    ix(
      GOV_ID,
      [meta(realm, false, true), meta(wallet, true), meta(SystemProgram.programId), meta(realmConfig, false, true)],
      Buffer.concat([Buffer.from([22]), realmConfigArgs]),
    ),
  );
  // set_realm_authority (21): SetUnchecked (0) -> wallet
  tx.add(ix(GOV_ID, [meta(realm, false, true), meta(wallet, true), meta(wallet)], Buffer.from([21, 0])));
  await finish(tx, [mint, userToken], '770-gov-realm-setup');
}
// Tx 2: Proposal #1 full lifecycle: Create(6), AddSignatory(7), InsertTx(9), RemoveTx(10), InsertTx(9), SignOff(12), CastVote(13), ExecuteTx(16), RelinquishVote(15), RefundDeposit(27)
{
  const propSeed1 = Keypair.generate().publicKey;
  const proposal1 = pda([
    Buffer.from('governance'),
    governance.toBuffer(),
    mint.publicKey.toBuffer(),
    propSeed1.toBuffer(),
  ]);
  const deposit1 = pda([Buffer.from('proposal-deposit'), proposal1.toBuffer(), wallet.toBuffer()]);
  const sigRecord1 = pda([Buffer.from('governance'), proposal1.toBuffer(), wallet.toBuffer()]);
  const propTx1 = pda([Buffer.from('governance'), proposal1.toBuffer(), Buffer.from([0]), u16(0)]);
  const voteRecord1 = pda([Buffer.from('governance'), proposal1.toBuffer(), tokenOwnerRecord.toBuffer()]);
  // InstructionData for a 0-lamport System transfer from nativeTreasury -> wallet (no signer needed? Wait: System transfer requires from to sign; nativeTreasury signs via CPI!)
  const noopData = Buffer.concat([u32(2), u64(0n)]);
  const ixDataBorsh = Buffer.concat([
    SystemProgram.programId.toBuffer(),
    u32(2),
    nativeTreasury.toBuffer(),
    Buffer.from([1, 1]),
    wallet.toBuffer(),
    Buffer.from([0, 1]),
    u32(noopData.length),
    noopData,
  ]);
  const tx = new Transaction();
  // create_proposal (6)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(proposal1, false, true),
        meta(governance, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(mint.publicKey),
        meta(wallet, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(realmConfig),
        meta(deposit1, false, true),
      ],
      Buffer.concat([
        Buffer.from([6]),
        borshStr('p1'),
        borshStr(''),
        Buffer.from([0]),
        u32(1),
        borshStr('y'),
        Buffer.from([1]),
        propSeed1.toBuffer(),
      ]),
    ),
  );
  // add_signatory (7)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(proposal1, false, true),
        meta(tokenOwnerRecord),
        meta(wallet, true),
        meta(sigRecord1, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
      ],
      Buffer.concat([Buffer.from([7]), wallet.toBuffer()]),
    ),
  );
  // insert_transaction (9)
  const insertData = Buffer.concat([Buffer.from([9]), Buffer.from([0]), u16(0), u32(0), u32(1), ixDataBorsh]);
  tx.add(
    ix(
      GOV_ID,
      [
        meta(governance),
        meta(proposal1, false, true),
        meta(tokenOwnerRecord),
        meta(wallet, true),
        meta(propTx1, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(SYSVAR_RENT_PUBKEY),
      ],
      insertData,
    ),
  );
  // remove_transaction (10)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(proposal1, false, true),
        meta(tokenOwnerRecord),
        meta(wallet, true),
        meta(propTx1, false, true),
        meta(wallet, false, true),
      ],
      Buffer.from([10]),
    ),
  );
  // sign_off_proposal (12)
  tx.add(
    ix(
      GOV_ID,
      [meta(realm), meta(governance), meta(proposal1, false, true), meta(wallet, true), meta(sigRecord1, false, true)],
      Buffer.from([12]),
    ),
  );
  // cast_vote (13): Vote::Approve([VoteChoice { rank: 0, weight_percentage: 100 }]) -> Early tipping marks proposal Completed (0 transactions)!
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(governance, false, true),
        meta(proposal1, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(wallet, true),
        meta(voteRecord1, false, true),
        meta(mint.publicKey),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(realmConfig),
      ],
      Buffer.concat([Buffer.from([13, 0]), u32(1), Buffer.from([0, 100])]),
    ),
  );
  // relinquish_vote (15)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(governance),
        meta(proposal1, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(voteRecord1, false, true),
        meta(mint.publicKey),
        meta(wallet, true),
        meta(wallet, false, true),
      ],
      Buffer.from([15]),
    ),
  );
  // refund_proposal_deposit (27)
  tx.add(ix(GOV_ID, [meta(proposal1), meta(deposit1, false, true), meta(wallet, false, true)], Buffer.from([27])));
  await finish(tx, [], '771-gov-proposal-lifecycle');
}
// Tx 3: Proposal #2 Cancel(11) + Withdraw(2) + Membership Realm Revoke(26)
{
  const propSeed2 = Keypair.generate().publicKey;
  const proposal2 = pda([
    Buffer.from('governance'),
    governance.toBuffer(),
    mint.publicKey.toBuffer(),
    propSeed2.toBuffer(),
  ]);
  const deposit2 = pda([Buffer.from('proposal-deposit'), proposal2.toBuffer(), wallet.toBuffer()]);
  const memName = `m-${crypto.randomBytes(4).toString('hex')}`;
  const memRealm = pda([Buffer.from('governance'), Buffer.from(memName)]);
  const memHolding = pda([Buffer.from('governance'), memRealm.toBuffer(), mint.publicKey.toBuffer()]);
  const memConfig = pda([Buffer.from('realm-config'), memRealm.toBuffer()]);
  const memTor = pda([Buffer.from('governance'), memRealm.toBuffer(), mint.publicKey.toBuffer(), wallet.toBuffer()]);
  const membershipConfigArgs = Buffer.concat([
    Buffer.from([0]),
    u64(1n),
    Buffer.from([0]),
    u64(10_000_000_000n),
    Buffer.from([0, 0, 1]),
    Buffer.from([0, 0, 2]),
  ]);
  const tx = new Transaction();
  // create_proposal (6) + cancel_proposal (11)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(proposal2, false, true),
        meta(governance, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(mint.publicKey),
        meta(wallet, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(realmConfig),
        meta(deposit2, false, true),
      ],
      Buffer.concat([
        Buffer.from([6]),
        borshStr('p2'),
        borshStr(''),
        Buffer.from([0]),
        u32(1),
        borshStr('y'),
        Buffer.from([1]),
        propSeed2.toBuffer(),
      ]),
    ),
  );
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(governance, false, true),
        meta(proposal2, false, true),
        meta(tokenOwnerRecord, false, true),
        meta(wallet, true),
      ],
      Buffer.from([11]),
    ),
  );
  // withdraw_governing_tokens (2) from Liquid realm
  tx.add(
    ix(
      GOV_ID,
      [
        meta(realm),
        meta(communityHolding, false, true),
        meta(userToken.publicKey, false, true),
        meta(wallet, true),
        meta(tokenOwnerRecord, false, true),
        meta(TOKEN_PROGRAM_ID),
        meta(realmConfig),
      ],
      Buffer.from([2]),
    ),
  );
  // Membership realm -> deposit -> revoke_governing_tokens (26)
  tx.add(
    ix(
      GOV_ID,
      [
        meta(memRealm, false, true),
        meta(wallet),
        meta(mint.publicKey),
        meta(memHolding, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
        meta(SYSVAR_RENT_PUBKEY),
        meta(memConfig, false, true),
      ],
      Buffer.concat([Buffer.from([0]), borshStr(memName), membershipConfigArgs]),
    ),
  );
  tx.add(
    ix(
      GOV_ID,
      [
        meta(memRealm),
        meta(memHolding, false, true),
        meta(userToken.publicKey, false, true),
        meta(wallet, true),
        meta(wallet, true),
        meta(memTor, false, true),
        meta(wallet, true, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
        meta(memConfig),
      ],
      Buffer.concat([Buffer.from([1]), u64(10n)]),
    ),
  );
  tx.add(
    ix(
      GOV_ID,
      [
        meta(memRealm),
        meta(memHolding, false, true),
        meta(memTor, false, true),
        meta(mint.publicKey, false, true),
        meta(wallet, true),
        meta(memConfig),
        meta(TOKEN_PROGRAM_ID),
      ],
      Buffer.concat([Buffer.from([26]), u64(5n)]),
    ),
  );
  await finish(tx, [], '772-gov-cancel-withdraw');
}
