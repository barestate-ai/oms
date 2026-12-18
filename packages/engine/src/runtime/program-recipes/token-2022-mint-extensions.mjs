// Tested core-program lifecycle recipe. Usage: save this file, run `node token-2022-mint-extensions.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  ExtensionType,
  getMintLen,
  AccountState,
  createInitializeMint2Instruction,
  createInitializeMintCloseAuthorityInstruction,
  createInitializeTransferFeeConfigInstruction,
  createInitializeDefaultAccountStateInstruction,
  createInitializeInterestBearingMintInstruction,
  createInitializePermanentDelegateInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeGroupPointerInstruction,
  createInitializeGroupMemberPointerInstruction,
  createInitializeNonTransferableMintInstruction,
  createInitializeTransferHookInstruction,
  createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction,
  createInitializePermissionedBurnInstruction,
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
function createMint(tx, mint, space) {
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: mint.publicKey,
      lamports: 12_000_000,
      space,
      programId: TOKEN_2022_PROGRAM_ID,
    }),
  );
}
function initMint(tx, mint) {
  tx.add(createInitializeMint2Instruction(mint.publicKey, 6, wallet, null, TOKEN_2022_PROGRAM_ID));
}
// Broad compatible mint extensions. Each extension initializer is a distinct first instruction byte.
{
  const mint = Keypair.generate();
  const extensions = [
    ExtensionType.TransferFeeConfig,
    ExtensionType.MintCloseAuthority,
    ExtensionType.DefaultAccountState,
    ExtensionType.InterestBearingConfig,
    ExtensionType.PermanentDelegate,
    ExtensionType.MetadataPointer,
    ExtensionType.GroupPointer,
    ExtensionType.GroupMemberPointer,
  ];
  const tx = new Transaction();
  createMint(tx, mint, getMintLen(extensions));
  tx.add(createInitializeMintCloseAuthorityInstruction(mint.publicKey, wallet, TOKEN_2022_PROGRAM_ID));
  tx.add(createInitializeTransferFeeConfigInstruction(mint.publicKey, wallet, wallet, 0, 0n, TOKEN_2022_PROGRAM_ID));
  tx.add(
    createInitializeDefaultAccountStateInstruction(mint.publicKey, AccountState.Initialized, TOKEN_2022_PROGRAM_ID),
  );
  tx.add(createInitializeInterestBearingMintInstruction(mint.publicKey, wallet, 0, TOKEN_2022_PROGRAM_ID));
  tx.add(createInitializePermanentDelegateInstruction(mint.publicKey, wallet, TOKEN_2022_PROGRAM_ID));
  tx.add(createInitializeMetadataPointerInstruction(mint.publicKey, wallet, null, TOKEN_2022_PROGRAM_ID));
  tx.add(createInitializeGroupPointerInstruction(mint.publicKey, wallet, null, TOKEN_2022_PROGRAM_ID));
  tx.add(createInitializeGroupMemberPointerInstruction(mint.publicKey, wallet, null, TOKEN_2022_PROGRAM_ID));
  initMint(tx, mint);
  await finish(tx, [mint], '310-token-2022-extensions-core');
}
// Incompatible or behavior-changing mints are isolated.
{
  const nontransfer = Keypair.generate(),
    hook = Keypair.generate();
  const tx = new Transaction();
  createMint(tx, nontransfer, getMintLen([ExtensionType.NonTransferable]));
  tx.add(createInitializeNonTransferableMintInstruction(nontransfer.publicKey, TOKEN_2022_PROGRAM_ID));
  initMint(tx, nontransfer);
  createMint(tx, hook, getMintLen([ExtensionType.TransferHook]));
  tx.add(
    createInitializeTransferHookInstruction(hook.publicKey, wallet, SystemProgram.programId, TOKEN_2022_PROGRAM_ID),
  );
  initMint(tx, hook);
  await finish(tx, [nontransfer, hook], '320-token-2022-extensions-isolated-a');
}
