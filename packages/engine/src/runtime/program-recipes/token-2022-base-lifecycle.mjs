// Tested core-program lifecycle recipe. Usage: save this file, run `node token-2022-base-lifecycle.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  NATIVE_MINT,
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
const createOwned = (payer, account, space, programId) =>
  SystemProgram.createAccount({
    fromPubkey: payer,
    newAccountPubkey: account.publicKey,
    lamports: 6_000_000,
    space,
    programId,
  });
async function tokenLifecycle(programId, slug, order) {
  const decimals = 6,
    mint = Keypair.generate(),
    mint2 = Keypair.generate(),
    multi = Keypair.generate(),
    multi2 = Keypair.generate();
  const a = Keypair.generate(),
    b = Keypair.generate(),
    c = Keypair.generate(),
    native = Keypair.generate();
  const setup = new Transaction();
  setup.add(createOwned(wallet, mint, MINT_SIZE, programId));
  setup.add(createInitializeMintInstruction(mint.publicKey, decimals, wallet, wallet, programId));
  setup.add(createOwned(wallet, mint2, MINT_SIZE, programId));
  setup.add(createInitializeMint2Instruction(mint2.publicKey, decimals, wallet, null, programId));
  setup.add(createOwned(wallet, multi, MULTISIG_SIZE, programId));
  setup.add(createInitializeMultisigInstruction(multi.publicKey, [wallet], 1, programId));
  setup.add(createOwned(wallet, multi2, MULTISIG_SIZE, programId));
  setup.add(tokenIx(programId, [meta(multi2.publicKey, false, true), meta(wallet, true, false)], [19, 1]));
  setup.add(tokenIx(programId, [meta(mint.publicKey, false, false)], [21]));
  setup.add(createAmountToUiAmountInstruction(mint.publicKey, 1, programId));
  setup.add(createUiAmountToAmountInstruction(mint.publicKey, '1', programId));
  await finish(setup, [mint, mint2, multi, multi2], `${order}10-${slug}-mints`);
  const accounts = new Transaction();
  accounts.add(createOwned(wallet, a, ACCOUNT_SIZE, programId));
  accounts.add(createInitializeAccountInstruction(a.publicKey, mint.publicKey, wallet, programId));
  accounts.add(
    createOwned(
      wallet,
      b,
      programId.equals(TOKEN_2022_PROGRAM_ID) ? getAccountLen([ExtensionType.ImmutableOwner]) : ACCOUNT_SIZE,
      programId,
    ),
  );
  accounts.add(createInitializeImmutableOwnerInstruction(b.publicKey, programId));
  accounts.add(createInitializeAccount2Instruction(b.publicKey, mint.publicKey, wallet, programId));
  accounts.add(createOwned(wallet, c, ACCOUNT_SIZE, programId));
  accounts.add(createInitializeAccount3Instruction(c.publicKey, mint.publicKey, wallet, programId));
  accounts.add(createOwned(wallet, native, ACCOUNT_SIZE, programId));
  accounts.add(
    createInitializeAccount3Instruction(
      native.publicKey,
      programId.equals(TOKEN_2022_PROGRAM_ID) ? NATIVE_MINT_2022 : NATIVE_MINT,
      wallet,
      programId,
    ),
  );
  accounts.add(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: native.publicKey, lamports: 1_000_000 }));
  accounts.add(createSyncNativeInstruction(native.publicKey, programId));
  await finish(accounts, [a, b, c, native], `${order}20-${slug}-accounts`);
  const ops = new Transaction();
  const delegate = Keypair.generate().publicKey;
  ops.add(createMintToInstruction(mint.publicKey, a.publicKey, wallet, 100, [], programId));
  ops.add(createTransferInstruction(a.publicKey, b.publicKey, wallet, 10, [], programId));
  ops.add(createApproveInstruction(a.publicKey, delegate, wallet, 5, [], programId));
  ops.add(createRevokeInstruction(a.publicKey, wallet, [], programId));
  ops.add(createSetAuthorityInstruction(mint.publicKey, wallet, AuthorityType.MintTokens, wallet, [], programId));
  ops.add(createBurnInstruction(a.publicKey, mint.publicKey, wallet, 1, [], programId));
  ops.add(createFreezeAccountInstruction(c.publicKey, mint.publicKey, wallet, [], programId));
  ops.add(createThawAccountInstruction(c.publicKey, mint.publicKey, wallet, [], programId));
  ops.add(
    createTransferCheckedInstruction(a.publicKey, mint.publicKey, b.publicKey, wallet, 1, decimals, [], programId),
  );
  ops.add(createApproveCheckedInstruction(a.publicKey, mint.publicKey, delegate, wallet, 1, decimals, [], programId));
  ops.add(createMintToCheckedInstruction(mint.publicKey, a.publicKey, wallet, 1, decimals, [], programId));
  ops.add(createBurnCheckedInstruction(a.publicKey, mint.publicKey, wallet, 1, decimals, [], programId));
  ops.add(createCloseAccountInstruction(c.publicKey, wallet, wallet, [], programId));
  await finish(ops, [], `${order}30-${slug}-operations`);
  if (programId.equals(TOKEN_2022_PROGRAM_ID)) {
    const extensionOps = new Transaction();
    extensionOps.add(
      createReallocateInstruction(
        a.publicKey,
        wallet,
        [ExtensionType.MemoTransfer, ExtensionType.CpiGuard],
        wallet,
        [],
        programId,
      ),
    );
    extensionOps.add(createEnableRequiredMemoTransfersInstruction(a.publicKey, wallet, [], programId));
    extensionOps.add(createEnableCpiGuardInstruction(a.publicKey, wallet, [], programId));
    await finish(extensionOps, [], `${order}40-${slug}-account-extensions`);
  }
}
await tokenLifecycle(TOKEN_2022_PROGRAM_ID, 'token-2022-base', '2');
