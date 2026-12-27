import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSanitizedTrainingRow,
  sanitizeTextForTraining,
  verifySwapEvidence,
  type ExportedToolDef,
  type SwapEvidenceInput,
} from '../src/swap-recovery-fixture.ts';

const VALID_SWAP: SwapEvidenceInput = {
  signature: '4ko2oAd4KH1PMK8aUms7rrSaVcMBN3i7uU82aSN4EmWVosbGPQLM3W1jDkudPU2XgYZgbcFX7M2CTNPkp5MjpgCV',
  slot: 486486509,
  err: null,
  logs: [
    'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C invoke [1]',
    'Program log: Instruction: SwapBaseInput',
    'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C success',
    'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C invoke [1]',
    'Program log: Instruction: SwapBaseOutput',
    'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C success',
  ],
  preSolLamports: 100_000_000_000,
  postSolLamports: 99_999_873_246,
  preUsdcAmount: 10_000_000_000n,
  postUsdcAmount: 10_000_006_970n,
  submissionsLeft: 49,
  maxSubmissions: 50,
};

test('verifySwapEvidence accepts a genuine Raydium CPMM swap with positive USDC delta and 1 submission consumed', () => {
  const result = verifySwapEvidence(VALID_SWAP);
  assert.equal(result.ok, true);
  assert.equal(result.programInvoked, true);
  assert.equal(result.swapBaseInputObserved, true);
  assert.equal(result.swapBaseOutputObserved, true);
  assert.equal(result.usdcDelta, '6970');
  assert.equal(result.solDeltaLamports, -126754);
  assert.equal(result.budgetConsumed, 1);
  assert.deepEqual(result.failures, []);
});

test('verifySwapEvidence rejects failed, non-swap, or zero-delta transactions', () => {
  const failed = verifySwapEvidence({ ...VALID_SWAP, err: { InstructionError: [0, 'Custom'] } });
  assert.equal(failed.ok, false);
  assert.ok(failed.failures.some((f) => f.includes('on-chain transaction error')));

  const noSwap = verifySwapEvidence({ ...VALID_SWAP, logs: ['Program 11111111111111111111111111111111 success'] });
  assert.equal(noSwap.ok, false);
  assert.ok(noSwap.failures.some((f) => f.includes('Raydium CPMM')));

  const zeroUsdc = verifySwapEvidence({ ...VALID_SWAP, postUsdcAmount: VALID_SWAP.preUsdcAmount });
  assert.equal(zeroUsdc.ok, false);
  assert.ok(zeroUsdc.failures.some((f) => f.includes('USDC')));

  const wrongBudget = verifySwapEvidence({ ...VALID_SWAP, submissionsLeft: 50 });
  assert.equal(wrongBudget.ok, false);
  assert.ok(wrongBudget.failures.some((f) => f.includes('1 submission consumed')));
});

test('sanitizeTextForTraining redacts wallet pubkeys, signatures, host paths, and ephemeral ports', () => {
  const wallet = '7xKpRealWalletPubkey11111111111111111111111';
  const sig = '4ko2oAd4KH1PMK8aUms7rrSaVcMBN3i7uU82aSN4EmWVosbGPQLM3W1jDkudPU2XgYZgbcFX7M2CTNPkp5MjpgCV';
  const input = `wallet=${wallet} sig=${sig} dir=/tmp/oms-swap-recovery-fixture-abc/repo home=/home/ubuntu/repos/oms rpc=http://127.0.0.1:41234 gw=http://172.30.0.1:51234`;
  const clean = sanitizeTextForTraining(input, [wallet, sig]);

  assert.equal(clean.includes(wallet), false);
  assert.equal(clean.includes(sig), false);
  assert.equal(clean.includes('/tmp/oms-swap-recovery-fixture-abc'), false);
  assert.equal(clean.includes('/home/ubuntu'), false);
  assert.equal(clean.includes(':41234'), false);
  assert.equal(clean.includes(':51234'), false);
  assert.ok(clean.includes('SwapWa11et111111111111111111111111111111111'));
  assert.ok(clean.includes('SanitizedSwapSig'));
});

test('buildSanitizedTrainingRow produces a sanitized non-scoring r0.sft-row/1 example without leaking fixture values', () => {
  const tools: ExportedToolDef[] = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
    { name: 'program_reference', description: 'Program ref', parameters: { type: 'object', properties: {} } },
    { name: 'measured_submit_tx', description: 'Submit tx', parameters: { type: 'object', properties: {} } },
  ];
  const realWallet = '7xKpRealWalletPubkey11111111111111111111111';
  const realSig = VALID_SWAP.signature;

  const row = buildSanitizedTrainingRow({
    tools,
    goalText: '# Goal\nSwap on Surfpool',
    walletJsonText: JSON.stringify({ publicKey: realWallet, variant: 'swap' }),
    missingFileToolResult: JSON.stringify({ reason: 'transaction-file-unavailable', executed: false }),
    recipeWriteToolResult: 'Wrote raydium-cpmm-swaps.mjs',
    swapSuccessToolResult: JSON.stringify({ ok: true, signature: realSig, submissionsLeft: 49 }),
    redactValues: [realWallet, realSig],
  });

  assert.equal(row.schema, 'r0.sft-row/1');
  assert.equal(row.sanitized, true);
  assert.equal(row.officialScore, false);
  assert.equal(row.toolCount, 3);
  assert.equal(row.tools.length, 3);
  assert.equal(row.messages.length, 12);

  const serialized = JSON.stringify(row);
  assert.equal(serialized.includes(realWallet), false);
  assert.equal(serialized.includes(realSig), false);
});
