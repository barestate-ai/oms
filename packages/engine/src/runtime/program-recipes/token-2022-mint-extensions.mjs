// Tested core-program lifecycle recipe. Usage: save this file, run `node token-2022-mint-extensions.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx (use buildCommand for the run and transactionFiles in dependency order).
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import { Transaction, TransactionInstruction, PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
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
} from '@solana/spl-token';
import { createNoopSigner } from '@solana/kit';
import {
  getInitializeConfidentialTransferMintInstruction,
  getInitializeConfidentialTransferFeeInstruction,
  getWithdrawExcessLamportsInstruction,
  getInitializeTokenMetadataInstruction,
  getUpdateTokenMetadataFieldInstruction,
  getRemoveTokenMetadataKeyInstruction,
  getUpdateTokenMetadataUpdateAuthorityInstruction,
  getEmitTokenMetadataInstruction,
  getInitializeTokenGroupInstruction,
  getUpdateTokenGroupMaxSizeInstruction,
  getUpdateTokenGroupUpdateAuthorityInstruction,
  getInitializeTokenGroupMemberInstruction,
  tokenMetadataField,
} from '@solana-program/token-2022';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const walletAddr = wallet.toBase58();
const walletSigner = createNoopSigner(walletAddr);
const toWeb3 = (ix) =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({
      pubkey: new PublicKey(a.address),
      isSigner: a.role >= 2,
      isWritable: (a.role & 1) !== 0,
    })),
    data: Buffer.from(ix.data),
  });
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
function createMint(tx, mint, space, lamports = 12_000_000) {
  tx.add(
    SystemProgram.createAccount({
      fromPubkey: wallet,
      newAccountPubkey: mint.publicKey,
      lamports,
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
// Incompatible or behavior-changing mints + withdrawExcessLamports (38).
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
  tx.add(
    toWeb3(
      getWithdrawExcessLamportsInstruction({
        source: nontransfer.publicKey.toBase58(),
        destination: walletAddr,
        authority: walletSigner,
      }),
    ),
  );
  await finish(tx, [nontransfer, hook], '320-token-2022-extensions-isolated-a');
}
// Confidential transfer mint (27) + confidential transfer fee (37) + Token Metadata (210, 221, 234, 215, 250).
{
  const conf = Keypair.generate(),
    metaMint = Keypair.generate();
  const tx = new Transaction();
  // ConfidentialTransferFeeConfig TLV is 4 + 129 = 133 bytes.
  createMint(tx, conf, getMintLen([ExtensionType.ConfidentialTransferMint, ExtensionType.TransferFeeConfig]) + 133);
  tx.add(
    toWeb3(
      getInitializeConfidentialTransferMintInstruction({
        mint: conf.publicKey.toBase58(),
        authority: walletAddr,
        autoApproveNewAccounts: true,
        auditorElgamalPubkey: null,
      }),
    ),
  );
  tx.add(createInitializeTransferFeeConfigInstruction(conf.publicKey, wallet, wallet, 0, 0n, TOKEN_2022_PROGRAM_ID));
  tx.add(
    toWeb3(
      getInitializeConfidentialTransferFeeInstruction({
        mint: conf.publicKey.toBase58(),
        authority: walletAddr,
        withdrawWithheldAuthorityElGamalPubkey: walletAddr,
      }),
    ),
  );
  initMint(tx, conf);
  // Metadata mint: allocate pointer space, fund extra lamports for realloc when TokenMetadata TLV is added
  createMint(tx, metaMint, getMintLen([ExtensionType.MetadataPointer]), 20_000_000);
  tx.add(
    createInitializeMetadataPointerInstruction(metaMint.publicKey, wallet, metaMint.publicKey, TOKEN_2022_PROGRAM_ID),
  );
  initMint(tx, metaMint);
  tx.add(
    toWeb3(
      getInitializeTokenMetadataInstruction({
        metadata: metaMint.publicKey.toBase58(),
        updateAuthority: walletAddr,
        mint: metaMint.publicKey.toBase58(),
        mintAuthority: walletSigner,
        name: 'A',
        symbol: 'A',
        uri: 'a',
      }),
    ),
  );
  tx.add(
    toWeb3(
      getUpdateTokenMetadataFieldInstruction({
        metadata: metaMint.publicKey.toBase58(),
        updateAuthority: walletSigner,
        field: tokenMetadataField('Key', ['k']),
        value: 'v',
      }),
    ),
  );
  tx.add(
    toWeb3(
      getRemoveTokenMetadataKeyInstruction({
        metadata: metaMint.publicKey.toBase58(),
        updateAuthority: walletSigner,
        idempotent: true,
        key: 'k',
      }),
    ),
  );
  tx.add(
    toWeb3(
      getUpdateTokenMetadataUpdateAuthorityInstruction({
        metadata: metaMint.publicKey.toBase58(),
        updateAuthority: walletSigner,
        newUpdateAuthority: null,
      }),
    ),
  );
  tx.add(
    toWeb3(
      getEmitTokenMetadataInstruction({
        metadata: metaMint.publicKey.toBase58(),
      }),
    ),
  );
  await finish(tx, [conf, metaMint], '325-token-2022-extensions-confidential');
}
// Token Group & GroupMember (4 distinct first bytes: 121, 108, 161, 152).
{
  const groupMint = Keypair.generate(),
    memberMint = Keypair.generate();
  const tx = new Transaction();
  createMint(tx, groupMint, getMintLen([ExtensionType.GroupPointer]), 20_000_000);
  tx.add(
    createInitializeGroupPointerInstruction(groupMint.publicKey, wallet, groupMint.publicKey, TOKEN_2022_PROGRAM_ID),
  );
  initMint(tx, groupMint);
  tx.add(
    toWeb3(
      getInitializeTokenGroupInstruction({
        group: groupMint.publicKey.toBase58(),
        mint: groupMint.publicKey.toBase58(),
        mintAuthority: walletSigner,
        updateAuthority: walletAddr,
        maxSize: 2n,
      }),
    ),
  );
  tx.add(
    toWeb3(
      getUpdateTokenGroupMaxSizeInstruction({
        group: groupMint.publicKey.toBase58(),
        updateAuthority: walletSigner,
        maxSize: 3n,
      }),
    ),
  );
  createMint(tx, memberMint, getMintLen([ExtensionType.GroupMemberPointer]), 20_000_000);
  tx.add(
    createInitializeGroupMemberPointerInstruction(
      memberMint.publicKey,
      wallet,
      memberMint.publicKey,
      TOKEN_2022_PROGRAM_ID,
    ),
  );
  initMint(tx, memberMint);
  tx.add(
    toWeb3(
      getInitializeTokenGroupMemberInstruction({
        member: memberMint.publicKey.toBase58(),
        memberMint: memberMint.publicKey.toBase58(),
        memberMintAuthority: walletSigner,
        group: groupMint.publicKey.toBase58(),
        groupUpdateAuthority: walletSigner,
      }),
    ),
  );
  tx.add(
    toWeb3(
      getUpdateTokenGroupUpdateAuthorityInstruction({
        group: groupMint.publicKey.toBase58(),
        updateAuthority: walletSigner,
        newUpdateAuthority: null,
      }),
    ),
  );
  await finish(tx, [groupMint, memberMint], '330-token-2022-metadata-groups');
}
