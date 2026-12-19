// Tested core-program lifecycle recipe (packed 2 txs). Usage: save this file, run `node token-2022-mint-extensions.mjs`, then submit the emitted out/*.b64 files with measured_submit_tx in dependency order.
// Bench contract: WALLET.json supplies the fee-payer public key, the wallet signature is left empty for the environment, and script-generated accounts are signed here.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Transaction, TransactionInstruction, PublicKey, SystemProgram } from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import { createNoopSigner } from '@solana/kit';
import * as t22 from '@solana-program/token-2022';
const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);
const wa = wallet.toBase58();
const ws = createNoopSigner(wa);
const T = spl.TOKEN_2022_PROGRAM_ID;
const E = spl.ExtensionType;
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
const mkMint = async (tx, label, space, lamports = 12_000_000) => {
  const seed = `e${tag}${label}`;
  const pubkey = await PublicKey.createWithSeed(wallet, seed, T);
  tx.add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed,
      newAccountPubkey: pubkey,
      lamports,
      space,
      programId: T,
    }),
  );
  return pubkey;
};
const initMint = (tx, pk) => tx.add(spl.createInitializeMint2Instruction(pk, 6, wallet, null, T));

// Tx 1: Broad compatible mint extensions + NonTransferable + TransferHook + withdrawExcessLamports (38).
{
  const tx = new Transaction();
  const m = await mkMint(
    tx,
    'c',
    spl.getMintLen([
      E.TransferFeeConfig,
      E.MintCloseAuthority,
      E.DefaultAccountState,
      E.InterestBearingConfig,
      E.PermanentDelegate,
      E.MetadataPointer,
      E.GroupPointer,
      E.GroupMemberPointer,
    ]),
  );
  tx.add(
    spl.createInitializeMintCloseAuthorityInstruction(m, wallet, T),
    spl.createInitializeTransferFeeConfigInstruction(m, wallet, wallet, 0, 0n, T),
    spl.createInitializeDefaultAccountStateInstruction(m, spl.AccountState.Initialized, T),
    spl.createInitializeInterestBearingMintInstruction(m, wallet, 0, T),
    spl.createInitializePermanentDelegateInstruction(m, wallet, T),
    spl.createInitializeMetadataPointerInstruction(m, wallet, null, T),
    spl.createInitializeGroupPointerInstruction(m, wallet, null, T),
    spl.createInitializeGroupMemberPointerInstruction(m, wallet, null, T),
  );
  initMint(tx, m);
  const nt = await mkMint(tx, 'nt', spl.getMintLen([E.NonTransferable]));
  tx.add(spl.createInitializeNonTransferableMintInstruction(nt, T));
  initMint(tx, nt);
  const hk = await mkMint(tx, 'hk', spl.getMintLen([E.TransferHook]));
  tx.add(spl.createInitializeTransferHookInstruction(hk, wallet, SystemProgram.programId, T));
  initMint(tx, hk);
  tx.add(toWeb3(t22.getWithdrawExcessLamportsInstruction({ source: nt.toBase58(), destination: wa, authority: ws })));
  await finish(tx, '310-token-2022-extensions-a');
}

// Tx 2: Confidential mint (27) + confidential fee (37) + Token Metadata (210, 221, 234, 215, 250).
{
  const tx = new Transaction();
  const cf = await mkMint(tx, 'cf', spl.getMintLen([E.ConfidentialTransferMint, E.TransferFeeConfig]) + 133);
  tx.add(
    toWeb3(
      t22.getInitializeConfidentialTransferMintInstruction({
        mint: cf.toBase58(),
        authority: wa,
        autoApproveNewAccounts: true,
        auditorElgamalPubkey: null,
      }),
    ),
    spl.createInitializeTransferFeeConfigInstruction(cf, wallet, wallet, 0, 0n, T),
    toWeb3(
      t22.getInitializeConfidentialTransferFeeInstruction({
        mint: cf.toBase58(),
        authority: wa,
        withdrawWithheldAuthorityElGamalPubkey: wa,
      }),
    ),
  );
  initMint(tx, cf);
  const mm = await mkMint(tx, 'mm', spl.getMintLen([E.MetadataPointer]), 20_000_000);
  const ma = mm.toBase58();
  tx.add(spl.createInitializeMetadataPointerInstruction(mm, wallet, mm, T));
  initMint(tx, mm);
  tx.add(
    toWeb3(
      t22.getInitializeTokenMetadataInstruction({
        metadata: ma,
        updateAuthority: wa,
        mint: ma,
        mintAuthority: ws,
        name: 'A',
        symbol: 'A',
        uri: 'a',
      }),
    ),
    toWeb3(
      t22.getUpdateTokenMetadataFieldInstruction({
        metadata: ma,
        updateAuthority: ws,
        field: t22.tokenMetadataField('Key', ['k']),
        value: 'v',
      }),
    ),
    toWeb3(t22.getRemoveTokenMetadataKeyInstruction({ metadata: ma, updateAuthority: ws, idempotent: true, key: 'k' })),
    toWeb3(
      t22.getUpdateTokenMetadataUpdateAuthorityInstruction({
        metadata: ma,
        updateAuthority: ws,
        newUpdateAuthority: null,
      }),
    ),
    toWeb3(t22.getEmitTokenMetadataInstruction({ metadata: ma })),
  );
  await finish(tx, '320-token-2022-extensions-b');
}

// Tx 3: Token Group & GroupMember (121, 108, 161, 152).
{
  const tx = new Transaction();
  const gm = await mkMint(tx, 'gm', spl.getMintLen([E.GroupPointer]), 20_000_000);
  const ga = gm.toBase58();
  tx.add(spl.createInitializeGroupPointerInstruction(gm, wallet, gm, T));
  initMint(tx, gm);
  tx.add(
    toWeb3(
      t22.getInitializeTokenGroupInstruction({
        group: ga,
        mint: ga,
        mintAuthority: ws,
        updateAuthority: wa,
        maxSize: 2n,
      }),
    ),
    toWeb3(t22.getUpdateTokenGroupMaxSizeInstruction({ group: ga, updateAuthority: ws, maxSize: 3n })),
  );
  const mb = await mkMint(tx, 'mb', spl.getMintLen([E.GroupMemberPointer]), 20_000_000);
  const ba = mb.toBase58();
  tx.add(spl.createInitializeGroupMemberPointerInstruction(mb, wallet, mb, T));
  initMint(tx, mb);
  tx.add(
    toWeb3(
      t22.getInitializeTokenGroupMemberInstruction({
        member: ba,
        memberMint: ba,
        memberMintAuthority: ws,
        group: ga,
        groupUpdateAuthority: ws,
      }),
    ),
    toWeb3(
      t22.getUpdateTokenGroupUpdateAuthorityInstruction({ group: ga, updateAuthority: ws, newUpdateAuthority: null }),
    ),
  );
  await finish(tx, '330-token-2022-extensions-c');
}
