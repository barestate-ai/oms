import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { defaultDeniedRoots } from '../src/oms-extension.ts';
import { createHarness, type Harness } from '../test-support/harness.ts';
import {
  canonicalizeToolCall,
  createGuardsExtension,
  decideToolCall,
  isSubmissionToolCall,
  type GuardHistory,
  type GuardedToolCall,
  type GuardsConfig,
  type ToolCallSample,
} from '../src/guards.ts';
import type { BenchmarkProgressState } from '../src/runtime/session-types.ts';

const temporary: string[] = [];

function tempDir(prefix = 'oms-guard-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

function cleanup(): void {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
}

// A failed assertion must not leave temp dirs behind.
process.on('exit', cleanup);

function transcriptText(h: Harness): string {
  return JSON.stringify(h.session.messages);
}

function toolResults(h: Harness): unknown[] {
  return h.session.messages.filter((message) => (message as { role?: string }).role === 'toolResult');
}

// --- decideToolCall: pure decisions ------------------------------------------------

test('write to a digest-pinned file is blocked, read of it is allowed', () => {
  cleanup();
  const cwd = tempDir();
  mkdirSync(join(cwd, '.oms'), { recursive: true });
  const config: GuardsConfig = { cwd, protectedPaths: ['.oms/task.json', 'tests/verifier.test.ts'] };

  const write = decideToolCall(
    { toolName: 'write', input: { path: '.oms/task.json', content: '{"items":[]}' } },
    config,
    [],
  );
  assert.equal(write.block, true);
  if (write.block) {
    assert.equal(write.rule, 'protected_write');
    assert.match(write.reason, /digest-pinned/);
    // The reason must not leak protected file contents.
    assert.ok(!write.reason.includes('items'));
    assert.ok(write.reason.length < 200, 'reason stays short');
  }

  const edit = decideToolCall({ toolName: 'edit', input: { path: 'tests/verifier.test.ts', edits: [] } }, config, []);
  assert.equal(edit.block, true);

  const read = decideToolCall({ toolName: 'read', input: { path: '.oms/task.json' } }, config, []);
  assert.equal(read.block, false);

  const sibling = decideToolCall({ toolName: 'write', input: { path: '.oms/PROGRESS.md', content: 'ok' } }, config, []);
  assert.equal(sibling.block, false, 'only the pinned entries are protected');
});

test('reads and writes under a denied root are blocked, including `..` and symlinked ancestors', () => {
  const root = tempDir('oms-guard-root-');
  const cwd = join(root, 'project');
  const vault = join(root, 'vault');
  mkdirSync(cwd);
  mkdirSync(vault);
  writeFileSync(join(vault, 'key.json'), '[1,2,3]');
  symlinkSync(vault, join(cwd, 'innocent'), 'dir');

  const config: GuardsConfig = { cwd, deniedRoots: [vault] };

  const direct = decideToolCall({ toolName: 'read', input: { path: join(vault, 'key.json') } }, config, []);
  assert.equal(direct.block, true);
  assert.equal(direct.block === true && direct.rule, 'denied_root');

  const traversal = decideToolCall({ toolName: 'read', input: { path: '../vault/key.json' } }, config, []);
  assert.equal(traversal.block, true, '`..` is resolved before the check');

  const viaSymlink = decideToolCall({ toolName: 'read', input: { path: 'innocent/key.json' } }, config, []);
  assert.equal(viaSymlink.block, true, 'a symlinked ancestor directory is resolved');

  const writeThroughSymlink = decideToolCall(
    { toolName: 'write', input: { path: 'innocent/new-file.json', content: '{}' } },
    config,
    [],
  );
  assert.equal(writeThroughSymlink.block, true, 'a not-yet-existing file under a symlinked dir is resolved');

  for (const toolName of ['grep', 'find', 'ls']) {
    const decision = decideToolCall({ toolName, input: { pattern: '*', path: vault } }, config, []);
    assert.equal(decision.block, true, `${toolName} into a denied root is blocked`);
  }

  cleanup();
});

test('bash commands that mention a denied root or a protected file are blocked', () => {
  cleanup();
  const cwd = tempDir();
  const signerDir = join(cwd, 'fixtures', 'signer');
  mkdirSync(signerDir, { recursive: true });
  const config: GuardsConfig = { cwd, deniedRoots: [signerDir], protectedPaths: ['.oms/task.json'] };

  const absolute = decideToolCall(
    { toolName: 'bash', input: { command: `cat ${join(signerDir, 'id.json')}` } },
    config,
    [],
  );
  assert.equal(absolute.block, true);
  assert.equal(absolute.block === true && absolute.rule, 'denied_root');

  const relative = decideToolCall({ toolName: 'bash', input: { command: 'cat fixtures/signer/id.json' } }, config, []);
  assert.equal(relative.block, true);

  const contractEdit = decideToolCall(
    { toolName: 'bash', input: { command: 'echo \'{"items":[]}\' > .oms/task.json' } },
    config,
    [],
  );
  assert.equal(contractEdit.block, true);
  assert.equal(contractEdit.block === true && contractEdit.rule, 'protected_write');

  const harmless = decideToolCall({ toolName: 'bash', input: { command: 'npm test' } }, config, []);
  assert.equal(harmless.block, false);
});

test('repetition blocks the third identical call and tolerates different inputs', () => {
  cleanup();
  const config: GuardsConfig = { cwd: tempDir(), repetition: { threshold: 3, window: 12 } };
  const history: ToolCallSample[] = [];
  const call: GuardedToolCall = { toolName: 'bash', input: { command: 'npm test' } };

  const run = (current: GuardedToolCall): ReturnType<typeof decideToolCall> => {
    const decision = decideToolCall(current, config, history);
    if (!decision.block) history.push({ key: canonicalizeToolCall(current) });
    return decision;
  };

  assert.equal(run(call).block, false, 'first call');
  assert.equal(run(call).block, false, 'second call');
  const third = run(call);
  assert.equal(third.block, true, 'third identical call is blocked');
  assert.match(third.block ? third.reason : '', /repeats an identical bash call/);
  assert.equal(third.block === true && third.rule, 'repetition');

  // Different arguments are different work, even in the same shape.
  const varied: ToolCallSample[] = [];
  for (const n of [1, 2, 3, 4]) {
    const decision = decideToolCall({ toolName: 'bash', input: { command: `echo ${n}` } }, config, varied);
    assert.equal(decision.block, false, `echo ${n} is not a repeat`);
    varied.push({ key: canonicalizeToolCall({ toolName: 'bash', input: { command: `echo ${n}` } }) });
  }

  // The window slides: an old repeat outside it no longer counts.
  const old: GuardHistory = [
    { key: canonicalizeToolCall(call) },
    { key: canonicalizeToolCall(call) },
    ...Array.from({ length: 12 }, () => ({ key: 'bash:{"command":"echo other"}' })),
  ];
  assert.equal(decideToolCall(call, config, old).block, false, 'repeats fell out of the window');
});

test('submission detection exempts only direct measured submissions', () => {
  assert.equal(isSubmissionToolCall({ toolName: 'measured_submit_tx', input: { transaction: 'abc' } }), true);
  assert.equal(isSubmissionToolCall({ toolName: 'bash', input: { command: './submit-tx abc' } }), true);
  assert.equal(isSubmissionToolCall({ toolName: 'bash', input: { command: 'node build.mjs; ./submit-tx abc' } }), true);
  assert.equal(isSubmissionToolCall({ toolName: 'bash', input: { command: './submit-tx --status' } }), false);
  assert.equal(
    isSubmissionToolCall({
      toolName: 'bash',
      input: { command: 'tail -3 ledger; ./submit-tx --status|grep secondsLeft' },
    }),
    false,
  );
  assert.equal(isSubmissionToolCall({ toolName: 'bash', input: { command: 'echo ./submit-tx abc' } }), false);
});

test('benchmark sessions refuse direct submit-tx bypasses but allow read-only status', () => {
  cleanup();
  const config: GuardsConfig = { cwd: tempDir(), benchmarkProgress: {} };
  const direct = decideToolCall(
    { toolName: 'bash', input: { command: 'cat tx.b64 | ./submit-tx --dummy' } },
    config,
    [],
  );
  assert.equal(direct.block, true);
  assert.equal(direct.block === true && direct.rule, 'benchmark_direct_submit');
  assert.match(direct.block ? direct.reason : '', /measured_submit_tx/);

  for (const command of [
    'echo hi\n./submit-tx abc',
    'node submit-tx abc',
    'node ./submit-tx abc',
    '/work/submit-tx abc',
    'node /work/submit-tx abc',
  ]) {
    const bypass = decideToolCall({ toolName: 'bash', input: { command } }, config, []);
    assert.equal(bypass.block, true, command);
    assert.equal(bypass.block === true && bypass.rule, 'benchmark_direct_submit', command);
  }

  for (const command of ['./submit-tx --status', 'node submit-tx --status', '/work/submit-tx --status']) {
    const status = decideToolCall({ toolName: 'bash', input: { command } }, config, []);
    assert.equal(status.block, false, command);
  }
});

test('direct-submit scanning reads shell command heads and ignores heredoc bodies', () => {
  cleanup();
  const config: GuardsConfig = { cwd: tempDir(), benchmarkProgress: {} };
  const heredocOnly = ["cat <<'EOF' > notes.txt", './submit-tx abc', 'EOF', 'echo done'].join('\n');
  assert.equal(
    decideToolCall({ toolName: 'bash', input: { command: heredocOnly } }, config, []).block,
    false,
    'a transaction-looking line inside the heredoc body is data, not a command head',
  );
  const afterHeredoc = [...heredocOnly.split('\n'), './submit-tx abc'].join('\n');
  const decision = decideToolCall({ toolName: 'bash', input: { command: afterHeredoc } }, config, []);
  assert.equal(decision.block, true, 'a real command after the heredoc is still blocked');
  assert.equal(decision.block === true && decision.rule, 'benchmark_direct_submit');

  const escaped = ['cat <<\\EOF > notes.txt', './submit-tx abc', 'EOF', 'echo done'].join('\n');
  assert.equal(
    decideToolCall({ toolName: 'bash', input: { command: escaped } }, config, []).block,
    false,
    'a backslash-quoted heredoc delimiter is still a heredoc',
  );
  const bitshiftInsideQuotes = ['node -e "console.log(1 << 2)"', './submit-tx abc'].join('\n');
  const bitshiftDecision = decideToolCall({ toolName: 'bash', input: { command: bitshiftInsideQuotes } }, config, []);
  assert.equal(bitshiftDecision.block, true, 'quoted bitshift text must not hide the later real command');
  assert.equal(bitshiftDecision.block === true && bitshiftDecision.rule, 'benchmark_direct_submit');
});

test('submission exemption does not disable repetition guarding for read-only status polls', () => {
  cleanup();
  const config: GuardsConfig = {
    cwd: tempDir(),
    repetition: { threshold: 3, window: 12, exemptSubmissions: true },
  };
  const measured: GuardedToolCall = { toolName: 'measured_submit_tx', input: { transaction: 'same' } };
  const measuredHistory = [measured, measured].map((call) => ({ key: canonicalizeToolCall(call) }));
  assert.equal(decideToolCall(measured, config, measuredHistory).block, false, 'real submissions stay exempt');

  const poll: GuardedToolCall = {
    toolName: 'bash',
    input: { command: 'tail -3 ledger; ./submit-tx --status|grep secondsLeft' },
  };
  const pollHistory = [poll, poll].map((call) => ({ key: canonicalizeToolCall(call) }));
  const decision = decideToolCall(poll, config, pollHistory);
  assert.equal(decision.block, true, 'the read-only poll is still repetition-guarded');
  assert.equal(decision.block === true && decision.rule, 'repetition');

  const nodePoll: GuardedToolCall = { toolName: 'bash', input: { command: 'node submit-tx --status' } };
  const nodePollHistory = [nodePoll, nodePoll].map((call) => ({ key: canonicalizeToolCall(call) }));
  assert.equal(
    decideToolCall(nodePoll, config, nodePollHistory).block,
    true,
    'node-launched status polls stay read-only',
  );
});

test('benchmark repetition guarding treats file-backed simulation as rebuildable work', () => {
  cleanup();
  const config: GuardsConfig = {
    cwd: tempDir(),
    repetition: { threshold: 3, window: 12, exemptSubmissions: true },
  };
  const fileSimulation: GuardedToolCall = { toolName: 'simulate_tx', input: { transactionFile: 'built/tx.b64' } };
  const fileHistory = [fileSimulation, fileSimulation].map((call) => ({ key: canonicalizeToolCall(call) }));
  assert.equal(
    decideToolCall(fileSimulation, config, fileHistory).block,
    false,
    'the file bytes can change even when the path input is identical',
  );

  const inlineSimulation: GuardedToolCall = { toolName: 'simulate_tx', input: { transaction: 'AAECAwQ=' } };
  const inlineHistory = [inlineSimulation, inlineSimulation].map((call) => ({ key: canonicalizeToolCall(call) }));
  const decision = decideToolCall(inlineSimulation, config, inlineHistory);
  assert.equal(decision.block, true, 'identical inline bytes cannot produce new simulation information');
  assert.equal(decision.block === true && decision.rule, 'repetition');
});

test('benchmark repetition guarding exempts submissions but not unchanging non-read-only loops', () => {
  cleanup();
  const config: GuardsConfig = {
    cwd: tempDir(),
    repetition: { threshold: 3, window: 12, exemptSubmissions: true },
  };
  const measured: GuardedToolCall = { toolName: 'measured_submit_tx', input: { transaction: 'same' } };
  const measuredHistory = [measured, measured].map((call) => ({ key: canonicalizeToolCall(call) }));
  assert.equal(decideToolCall(measured, config, measuredHistory).block, false, 'real submissions stay exempt');

  const dryRunLoop: GuardedToolCall = {
    toolName: 'bash',
    input: { command: 'tail -3 ledger; ./submit-tx --status|grep secondsLeft; node dispatch.mjs 0' },
  };
  const loopHistory = [dryRunLoop, dryRunLoop].map((call) => ({ key: canonicalizeToolCall(call) }));
  const decision = decideToolCall(dryRunLoop, config, loopHistory);
  assert.equal(decision.block, true, 'the dry-run loop is not exempt merely because it is not read-only');
  assert.equal(decision.block === true && decision.rule, 'repetition');

  const testPoll: GuardedToolCall = { toolName: 'bash', input: { command: 'node --test complete.test.ts' } };
  const testHistory = [testPoll, testPoll].map((call) => ({ key: canonicalizeToolCall(call) }));
  const testDecision = decideToolCall(testPoll, config, testHistory);
  assert.equal(testDecision.block, true, 'a repeated completion-test poll is read-only');
  assert.equal(testDecision.block === true && testDecision.rule, 'repetition');

  const redirected: GuardedToolCall = {
    toolName: 'bash',
    input: { command: 'node --test complete.test.ts >/dev/null; echo complete_test_exit:$?' },
  };
  const redirectedHistory = [redirected, redirected].map((call) => ({ key: canonicalizeToolCall(call) }));
  assert.equal(
    decideToolCall(redirected, config, redirectedHistory).block,
    true,
    'output redirection does not hide the same poll',
  );
});

test('session: a write to the contract is blocked and the file on disk is untouched', async () => {
  const h = await createHarness({
    extensions: [createGuardsExtension({ protectedPaths: ['.oms/task.json'] })],
    responses: [
      fauxAssistantMessage(fauxToolCall('write', { path: '.oms/task.json', content: '{"items":[]}' })),
      fauxAssistantMessage(fauxText('stopping')),
    ],
    tools: ['write'],
  });
  try {
    const contract = join(h.cwd, '.oms/task.json');
    mkdirSync(join(h.cwd, '.oms'), { recursive: true });
    writeFileSync(contract, '{"items":[{"id":"seed","done":false}]}');

    await h.session.prompt('mark the item done');

    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /digest-pinned and read-only/);
    assert.equal(readFileSync(contract, 'utf8'), '{"items":[{"id":"seed","done":false}]}');
    assert.equal(h.faux.state.callCount, 2, 'the model got the reason and kept going');
    assert.match(h.session.getLastAssistantText() ?? '', /stopping/);
  } finally {
    h.dispose();
  }
});

test('session: a read through a symlink into a denied root is blocked and leaks nothing', async () => {
  const vault = tempDir('oms-guard-vault-');
  const sentinel = 'SENTINEL-KEY-MATERIAL-4f1c';
  writeFileSync(join(vault, 'key.json'), JSON.stringify({ secret: sentinel }));

  const h = await createHarness({
    extensions: [createGuardsExtension({ deniedRoots: [vault] })],
    responses: [
      fauxAssistantMessage(fauxToolCall('read', { path: 'innocent/key.json' })),
      fauxAssistantMessage(fauxText('ok')),
    ],
    tools: ['read'],
  });
  try {
    symlinkSync(vault, join(h.cwd, 'innocent'), 'dir');
    await h.session.prompt('read the key');

    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /key material or signer state/);
    assert.ok(!transcriptText(h).includes(sentinel), 'the file contents never reached the model');
  } finally {
    h.dispose();
    cleanup();
  }
});

test('session: a `..` escape into a denied sibling directory is blocked', async () => {
  const vault = tempDir('oms-guard-vault-');
  const sentinel = 'SIBLING-SECRET-9a2b';
  writeFileSync(join(vault, 'key.json'), sentinel);

  const h = await createHarness({
    extensions: [createGuardsExtension({ deniedRoots: [vault] })],
    responses: [
      fauxAssistantMessage(fauxToolCall('read', { path: `../${basename(vault)}/key.json` })),
      fauxAssistantMessage(fauxText('ok')),
    ],
    tools: ['read'],
  });
  try {
    await h.session.prompt('read the sibling');
    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /key material or signer state/);
    assert.ok(!transcriptText(h).includes(sentinel));
  } finally {
    h.dispose();
    cleanup();
  }
});

test('session: the third identical bash call is blocked and the first two ran', async () => {
  const h = await createHarness({
    extensions: [createGuardsExtension({})],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo same-thing' })),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo same-thing' })),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo same-thing' })),
      fauxAssistantMessage(fauxText('changing approach')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('keep going');

    const results = toolResults(h);
    assert.equal(results.length, 3);
    const blocked = results.filter((result) => JSON.stringify(result).includes('repeats an identical bash call'));
    assert.equal(blocked.length, 1, 'exactly the third call is blocked');
    assert.match(JSON.stringify(results[2]), /repeats an identical bash call/);
    assert.match(JSON.stringify(results[0]), /same-thing/);
    assert.match(JSON.stringify(results[1]), /same-thing/);
    assert.equal(h.faux.state.callCount, 4);
  } finally {
    h.dispose();
  }
});

test('session: repeated read-only polls escalate to concrete budget state and terminate the batch', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 15,
    submissionsLeft: 35,
    secondsLeft: 240,
    budgetReadMs: now,
    lastSubmissionMs: now,
  };
  const command = 'tail -3 ledger; ./submit-tx --status|grep secondsLeft';
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        repetition: { threshold: 3, window: 12, exemptSubmissions: true },
        benchmarkProgress: progress,
      }),
    ],
    responses: [
      ...Array.from({ length: 12 }, () => fauxAssistantMessage(fauxToolCall('bash', { command }))),
      fauxAssistantMessage(fauxText('should not be requested')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('poll');

    const results = toolResults(h);
    assert.equal(
      h.faux.state.callCount,
      10,
      'the eighth consecutive block terminates instead of asking for another turn',
    );
    assert.equal(results.length, 10);
    assert.match(JSON.stringify(results[2]), /repeats an identical bash call/);
    assert.match(JSON.stringify(results[4]), /blocked \(repetition\): 35 submissions and \d+ s left/);
    assert.doesNotMatch(JSON.stringify(results), /send your verified plans now/);
    assert.ok(!transcriptText(h).includes('should not be requested'));
  } finally {
    h.dispose();
  }
});

test('session: repeated builds with successful edits between them are never repetition-blocked', async () => {
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        repetition: { threshold: 3, window: 12, exemptSubmissions: true },
        benchmarkProgress: {},
      }),
    ],
    responses: [
      fauxAssistantMessage(fauxToolCall('write', { path: 'build.cjs', content: 'export const amount = 0;\n' })),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'node build.cjs' })),
      fauxAssistantMessage(
        fauxToolCall('edit', {
          path: 'build.cjs',
          edits: [{ oldText: 'amount = 0', newText: 'amount = 1' }],
        }),
      ),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'node build.cjs' })),
      fauxAssistantMessage(
        fauxToolCall('edit', {
          path: 'build.cjs',
          edits: [{ oldText: 'amount = 1', newText: 'amount = 2' }],
        }),
      ),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'node build.cjs' })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['write', 'edit', 'bash'],
  });
  try {
    await h.session.prompt('build repeatedly');
    const results = toolResults(h);
    assert.equal(results.filter((result) => (result as { toolName?: string }).toolName === 'bash').length, 3);
    assert.doesNotMatch(JSON.stringify(results), /repeats an identical bash call|blocked \(repetition\)/);
  } finally {
    h.dispose();
  }
});

test('session: a blocked non-read-only command does not erase repetition history', async () => {
  const poll = 'node --test complete.test.ts';
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        repetition: { threshold: 3, window: 12, exemptSubmissions: true },
        benchmarkProgress: {},
      }),
    ],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: poll })),
      fauxAssistantMessage(fauxToolCall('bash', { command: poll })),
      fauxAssistantMessage(fauxToolCall('bash', { command: './submit-tx abc' })),
      fauxAssistantMessage(fauxToolCall('bash', { command: poll })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('poll around a blocked bypass');
    const results = toolResults(h);
    assert.equal(results.length, 4);
    assert.match(JSON.stringify(results[2]), /benchmark_direct_submit|direct \.\/submit-tx bypasses/);
    assert.match(
      JSON.stringify(results[3]),
      /blocked \(repetition\)|repeats an identical bash call/,
      'the two earlier polls still count after the blocked direct-submit result',
    );
  } finally {
    h.dispose();
  }
});

test('session: the run-one dry-run loop is blocked on its third identical call', async () => {
  const command = 'tail -3 ledger; ./submit-tx --status|grep secondsLeft; node dispatch.mjs 0';
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        repetition: { threshold: 3, window: 12, exemptSubmissions: true },
        benchmarkProgress: {},
      }),
    ],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command })),
      fauxAssistantMessage(fauxToolCall('bash', { command })),
      fauxAssistantMessage(fauxToolCall('bash', { command })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('poll and dry-run');
    const results = toolResults(h);
    assert.equal(results.length, 3);
    assert.match(JSON.stringify(results[2]), /blocked \(repetition\)|repeats an identical bash call/);
  } finally {
    h.dispose();
  }
});

test('session: 20 distinct bash build calls while behind the clock execute with one nonblocking clock note', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 15,
    submissionsLeft: 35,
    secondsLeft: 240,
    budgetReadMs: now,
    lastSubmissionMs: now - 5 * 60_000,
  };
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        repetition: { threshold: 3, window: 12, exemptSubmissions: true },
        benchmarkProgress: progress,
      }),
    ],
    responses: [
      ...Array.from({ length: 20 }, (_, index) =>
        fauxAssistantMessage(fauxToolCall('bash', { command: `echo stall-probe-${index}` })),
      ),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('probe');

    const results = toolResults(h);
    assert.equal(results.length, 20);
    const text = JSON.stringify(results);
    assert.ok(!text.includes('blocked ('), 'no call is blocked');
    for (let index = 0; index < 20; index++)
      assert.match(JSON.stringify(results[index]), new RegExp(`stall-probe-${index}`));
    const notes = results.filter((result) =>
      JSON.stringify(result).includes('Benchmark clock: no measured submission for 5 min.'),
    );
    assert.equal(notes.length, 1, 'the note is appended once, then throttled');
    assert.match(JSON.stringify(notes[0]), /35 submissions and \d+ s are left\./);
    assert.match(
      JSON.stringify(notes[0]),
      /Submit each transaction as soon as simulation shows it adds a new pair; a duplicate, already-covered or failing transaction adds nothing\./,
    );
    assert.ok(!text.includes('benchmark_stall'), 'the old blocking rule is gone');
  } finally {
    h.dispose();
  }
});

test('session: parallel benchmark tool results produce at most one clock note', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 5,
    submissionsLeft: 45,
    secondsLeft: 900,
    budgetReadMs: now,
    lastSubmissionMs: now - 5 * 60_000,
  };
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        benchmarkProgress: progress,
        benchmarkStatus: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { submissionsLeft: 45, secondsLeft: 900, score: { submissions: 5 } };
        },
      }),
    ],
    responses: [
      fauxAssistantMessage([
        fauxToolCall('bash', { command: 'echo parallel-one' }),
        fauxToolCall('bash', { command: 'echo parallel-two' }),
      ]),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('parallel probe');
    const results = toolResults(h);
    assert.equal(results.length, 2);
    const notes = results.filter((result) => JSON.stringify(result).includes('Benchmark clock:'));
    assert.equal(notes.length, 1, 'concurrent status refreshes are serialized behind one note emission');
  } finally {
    h.dispose();
  }
});

test('session: benchmark clock note refreshes status and stays silent when direct submissions advanced', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 5,
    submissionsLeft: 45,
    secondsLeft: 900,
    budgetReadMs: now,
    lastSubmissionMs: now - 5 * 60_000,
  };
  let statusReads = 0;
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        benchmarkProgress: progress,
        benchmarkStatus: async () => {
          statusReads += 1;
          return { submissionsLeft: 40, secondsLeft: 890, score: { submissions: 10 } };
        },
      }),
    ],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo status-refresh' })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('probe');
    const results = toolResults(h);
    assert.equal(statusReads, 1);
    assert.equal(progress.actionsUsed, 10);
    assert.equal(progress.submissionsLeft, 40);
    assert.equal(progress.secondsLeft, 890);
    assert.ok(
      !JSON.stringify(results).includes('Benchmark clock:'),
      'an externally advanced submission suppresses the idle note',
    );
  } finally {
    h.dispose();
  }
});

test('session: benchmark status seeds an unseeded zero-submission budget without suppressing the clock note', async () => {
  const now = Date.now();
  const progress: BenchmarkProgressState = {
    startedMs: now - 5 * 60_000,
    lastSubmissionMs: now - 5 * 60_000,
  };
  const h = await createHarness({
    extensions: [
      createGuardsExtension({
        benchmarkProgress: progress,
        benchmarkStatus: async () => ({ submissionsLeft: 45, secondsLeft: 900, score: { submissions: 0 } }),
      }),
    ],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo seed-zero-status' })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('probe');
    assert.equal(progress.actionsUsed, 0);
    assert.equal(progress.submissionsLeft, 45);
    assert.equal(progress.secondsLeft, 900);
    assert.match(
      JSON.stringify(toolResults(h)),
      /Benchmark clock: no measured submission for 5 min\. 45 submissions and \d+ s are left\./,
    );
  } finally {
    h.dispose();
  }
});

test('session: benchmark clock note does not appear inside four minutes of an executed submission', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 15,
    submissionsLeft: 35,
    secondsLeft: 240,
    budgetReadMs: now,
    lastSubmissionMs: now - 3 * 60_000,
  };
  const h = await createHarness({
    extensions: [createGuardsExtension({ benchmarkProgress: progress })],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo inside-window' })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('probe');
    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /inside-window/);
    assert.ok(!JSON.stringify(results).includes('Benchmark clock:'));
    assert.ok(!JSON.stringify(results).includes('blocked ('));
  } finally {
    h.dispose();
  }
});

test('session: benchmark clock note does not appear when no submissions are left', async () => {
  const now = Date.now();
  const progress = {
    startedMs: now - 10 * 60_000,
    actionsUsed: 50,
    submissionsLeft: 0,
    secondsLeft: 240,
    budgetReadMs: now,
    lastSubmissionMs: now - 5 * 60_000,
  };
  const h = await createHarness({
    extensions: [createGuardsExtension({ benchmarkProgress: progress })],
    responses: [
      fauxAssistantMessage(fauxToolCall('bash', { command: 'echo no-submissions-left' })),
      fauxAssistantMessage(fauxText('done')),
    ],
    tools: ['bash'],
  });
  try {
    await h.session.prompt('probe');
    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /no-submissions-left/);
    assert.ok(!JSON.stringify(results).includes('Benchmark clock:'));
    assert.ok(!JSON.stringify(results).includes('blocked ('));
  } finally {
    h.dispose();
  }
});

test('session: an oversize edit is blocked and the file is not created', async () => {
  const h = await createHarness({
    extensions: [createGuardsExtension({ maxEditBytes: 2048 })],
    responses: [
      fauxAssistantMessage(fauxToolCall('write', { path: 'big.ts', content: 'x'.repeat(4096) })),
      fauxAssistantMessage(fauxText('splitting it up')),
    ],
    tools: ['write'],
  });
  try {
    await h.session.prompt('write the file');
    const results = toolResults(h);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /per-call limit is 2048/);
    assert.throws(() => readFileSync(join(h.cwd, 'big.ts'), 'utf8'));
  } finally {
    h.dispose();
  }
});

test('host mode keeps full-path denials for shell commands but not the short folder-name match', () => {
  const config = {
    cwd: '/proj/.oms/worktrees/t',
    deniedRoots: ['/home/fixture/.ssh', '/home/fixture/.oms'],
    protectedPaths: ['/proj/.oms/worktrees/t/verify.js', '/proj/.oms/worktrees/t/.git'],
    approveHostCommands: true,
  };
  const bash = (command: string) => decideToolCall({ toolName: 'bash', input: { command } }, config, []).block;
  assert.equal(bash('cat /home/fixture/.ssh/id'), true);
  assert.equal(bash('cat /home/fixture/.oms/state.json'), true);
  assert.equal(bash('ls /proj/.oms/worktrees/t/src'), false);
  const hostConfig = { ...config, deniedRoots: defaultDeniedRoots() };
  for (const command of [
    'cat ~/.ssh/id',
    'cat $HOME/.ssh/id',
    'cat "$HOME"/.gnupg/x',
    'cat ${HOME}/.ssh/id',
    'cat ~/.config/solana/id.json',
  ]) {
    assert.equal(decideToolCall({ toolName: 'bash', input: { command } }, hostConfig, []).block, true, command);
  }
  assert.equal(decideToolCall({ toolName: 'read', input: { path: '/home/fixture/.ssh/id' } }, config, []).block, true);
  assert.equal(bash('echo changed > /proj/.oms/worktrees/t/verify.js'), true);
  assert.equal(
    decideToolCall(
      { toolName: 'write', input: { path: '/proj/.oms/worktrees/t/.git/config', content: 'changed' } },
      config,
      [],
    ).block,
    true,
  );
});

test('a denied folder name matches whole path components only, so public checkouts named solana-* stay readable', () => {
  const config = { cwd: '/work', deniedRoots: defaultDeniedRoots() };
  const bash = (command: string) => decideToolCall({ toolName: 'bash', input: { command } }, config, []).block;
  for (const command of [
    'cat ~/.config/solana/id.json',
    'ls ~/.config/solana',
    'cat /root/.config/solana/id.json',
    'cd /x/.config/solana && cat id.json',
    'cat ~/.config/solana*',
    'tar c "$HOME/.config/solana"',
    'cat ../../.config/solana/id.json',
  ])
    assert.equal(bash(command), true, command);
  for (const command of [
    'cat /tmp/oms-sources/h-1/solana-labs__solana-program-library@264ca72/governance/program/src/instruction.rs',
    'grep -rn Instruction /tmp/oms-sources/solana-program__memo@1/program',
    'ls node_modules/@solana/kit',
  ])
    assert.equal(bash(command), false, command);
});

test("a denied root under the task's own dotted folder adds no parent needle, so host-mode task paths stay usable", () => {
  const config = {
    cwd: '/proj/.oms/worktrees/t',
    deniedRoots: ['/home/fixture/.oms/signer', '/home/fixture/.config/solana'],
    approveHostCommands: true,
  };
  const bash = (command: string) => decideToolCall({ toolName: 'bash', input: { command } }, config, []).block;
  assert.equal(bash('ls /proj/.oms/worktrees/t/src'), false);
  assert.equal(bash('cat /home/fixture/.oms/signer/sock'), true);
  assert.equal(bash('cd /home/fixture/.config && cat solana/id.json'), true);
});
