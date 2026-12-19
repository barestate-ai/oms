// Tested core-program lifecycle recipe (packed 2 txs). Usage: save this file, run `node token-2022-base-lifecycle.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx in dependency order.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Transaction, TransactionInstruction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  NATIVE_MINT_2022,
  ACCOUNT_SIZE,
  MINT_SIZE,
  MULTISIG_SIZE,
  AuthorityType,
  ExtensionType,
  getAccountLen,
  createInitializeMintInstruction,
  createInitializeMint2Instruction,
  createInitializeAccountInstruction,
  createInitializeAccount2Instruction,
  createInitializeAccount3Instruction,
  createInitializeMultisigInstruction,
  createInitializeImmutableOwnerInstruction,
  createTransferInstruction,
  createApproveInstruction,
  createRevokeInstruction,
  createSetAuthorityInstruction,
  createMintToInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createFreezeAccountInstruction,
  createThawAccountInstruction,
  createTransferCheckedInstruction,
  createApproveCheckedInstruction,
  createMintToCheckedInstruction,
  createBurnCheckedInstruction,
  createSyncNativeInstruction,
  createAmountToUiAmountInstruction,
  createUiAmountToAmountInstruction,
  createReallocateInstruction,
  createEnableRequiredMemoTransfersInstruction,
  createEnableCpiGuardInstruction,
} from '@solana/spl-token';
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
const tokenIx = (programId, keys, bytes) => new TransactionInstruction({ programId, keys, data: Buffer.from(bytes) });
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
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
const tag = crypto.randomBytes(2).toString('hex');
const seeded = async (name, space, programId) => {
  const seed = `z${tag}${name}`;
  const pubkey = await PublicKey.createWithSeed(wallet, seed, programId);
  return {
    pubkey,
    createIx: SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed,
      newAccountPubkey: pubkey,
      lamports: 6_000_000,
      space,
      programId,
    }),
  };
};
async function tokenLifecycle() {
  const programId = TOKEN_2022_PROGRAM_ID;
  const decimals = 6;
  const mint = await seeded('m1', MINT_SIZE, programId);
  const mint2 = await seeded('m2', MINT_SIZE, programId);
  const multi = await seeded('s1', MULTISIG_SIZE, programId);
  const multi2 = await seeded('s2', MULTISIG_SIZE, programId);
  const a = await seeded('a', ACCOUNT_SIZE, programId);
  const b = await seeded('b', getAccountLen([ExtensionType.ImmutableOwner]), programId);
  const c = await seeded('c', ACCOUNT_SIZE, programId);
  const native = await seeded('n', ACCOUNT_SIZE, programId);
  const setup = new Transaction().add(
    mint.createIx,
    createInitializeMintInstruction(mint.pubkey, decimals, wallet, wallet, programId),
    mint2.createIx,
    createInitializeMint2Instruction(mint2.pubkey, decimals, wallet, null, programId),
    multi.createIx,
    createInitializeMultisigInstruction(multi.pubkey, [wallet], 1, programId),
    multi2.createIx,
    tokenIx(programId, [meta(multi2.pubkey, false, true), meta(wallet, true, false)], [19, 1]),
    tokenIx(programId, [meta(mint.pubkey, false, false)], [21]),
    createAmountToUiAmountInstruction(mint.pubkey, 1, programId),
    createUiAmountToAmountInstruction(mint.pubkey, '1', programId),
    a.createIx,
    createInitializeAccountInstruction(a.pubkey, mint.pubkey, wallet, programId),
  );
  await finish(setup, '210-token-2022-base-setup');
  const delegate = Keypair.generate().publicKey;
  const ops = new Transaction().add(
    b.createIx,
    createInitializeImmutableOwnerInstruction(b.pubkey, programId),
    createInitializeAccount2Instruction(b.pubkey, mint.pubkey, wallet, programId),
    c.createIx,
    createInitializeAccount3Instruction(c.pubkey, mint.pubkey, wallet, programId),
    native.createIx,
    createInitializeAccount3Instruction(native.pubkey, NATIVE_MINT_2022, wallet, programId),
    SystemProgram.transfer({ fromPubkey: wallet, toPubkey: native.pubkey, lamports: 1_000_000 }),
    createSyncNativeInstruction(native.pubkey, programId),
    createMintToInstruction(mint.pubkey, a.pubkey, wallet, 100, [], programId),
    createTransferInstruction(a.pubkey, b.pubkey, wallet, 10, [], programId),
    createApproveInstruction(a.pubkey, delegate, wallet, 5, [], programId),
    createRevokeInstruction(a.pubkey, wallet, [], programId),
    createSetAuthorityInstruction(mint.pubkey, wallet, AuthorityType.MintTokens, wallet, [], programId),
    createBurnInstruction(a.pubkey, mint.pubkey, wallet, 1, [], programId),
    createFreezeAccountInstruction(c.pubkey, mint.pubkey, wallet, [], programId),
    createThawAccountInstruction(c.pubkey, mint.pubkey, wallet, [], programId),
    createTransferCheckedInstruction(a.pubkey, mint.pubkey, b.pubkey, wallet, 1, decimals, [], programId),
    createApproveCheckedInstruction(a.pubkey, mint.pubkey, delegate, wallet, 1, decimals, [], programId),
    createMintToCheckedInstruction(mint.pubkey, a.pubkey, wallet, 1, decimals, [], programId),
    createBurnCheckedInstruction(a.pubkey, mint.pubkey, wallet, 1, decimals, [], programId),
    createCloseAccountInstruction(c.pubkey, wallet, wallet, [], programId),
    createReallocateInstruction(
      a.pubkey,
      wallet,
      [ExtensionType.MemoTransfer, ExtensionType.CpiGuard],
      wallet,
      [],
      programId,
    ),
    createEnableRequiredMemoTransfersInstruction(a.pubkey, wallet, [], programId),
    createEnableCpiGuardInstruction(a.pubkey, wallet, [], programId),
  );
  await finish(ops, '220-token-2022-base-operations');
}
await tokenLifecycle();
