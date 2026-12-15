import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  benchmarkContinuationInstruction,
  buildFirstTurn,
  ensureBenchmarkProgress,
  HEADLESS_INSTRUCTION,
} from '../src/headless.ts';

const status = { items: [{ id: 'swap', title: 'Swap tokens', status: 'active' }] };

test('the first turn carries the task status, TASK.md and primer, so no orientation call is needed', () => {
  const turn = buildFirstTurn({ status, brief: '# Build the swap\nUse kit.', primer: 'PRIMER-MARK' });
  assert.ok(turn.startsWith(HEADLESS_INSTRUCTION));
  assert.ok(turn.includes(JSON.stringify(status, null, 2)));
  assert.ok(turn.includes('# Build the swap\nUse kit.'));
  assert.ok(turn.endsWith('PRIMER-MARK'));
});

test('absent status, brief and primer leave only the instruction', () => {
  assert.equal(buildFirstTurn({ brief: '' }), HEADLESS_INSTRUCTION);
});

test('benchmark continuation states budget facts and never asks for filler submissions', () => {
  const now = 1_000_000;
  const prompt = benchmarkContinuationInstruction(
    {
      startedMs: now - 600_000,
      actionsUsed: 33,
      submissionsLeft: 17,
      secondsLeft: 600,
      budgetReadMs: now - 10_000,
      lastSubmissionMs: now - 10_000,
    },
    now,
  );
  assert.match(prompt, /17 submissions and 590 seconds are left/);
  assert.match(prompt, /completion test only marks the end of the run and is never a reason to submit/);
  assert.match(
    prompt,
    /a transaction that adds no new pair is wasted; keep building for uncovered pairs until the clock ends/,
  );
  assert.ok(!prompt.includes(HEADLESS_INSTRUCTION));
});

test('benchmark progress is one shared object across the headless launch copy', () => {
  const initial = { submissionsLeft: 50, secondsLeft: 1800, budgetReadMs: 1_000_000 };
  const options = {
    cappedWorkRules: 'benchmark',
    benchmarkProgress: initial,
  } as Parameters<typeof ensureBenchmarkProgress>[0];
  const progress = ensureBenchmarkProgress(options);
  assert.equal(progress, initial, 'an exactly seeded benchmark budget is preserved');
  assert.equal(options.benchmarkProgress, progress);
  const launchCopy = { ...options, endRunOnProposal: true };
  assert.equal(launchCopy.benchmarkProgress, progress);
  assert.match(
    benchmarkContinuationInstruction(launchCopy.benchmarkProgress, 1_000_000),
    /50 submissions and 1800 seconds/,
  );
});
