import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionHandler,
} from '@earendil-works/pi-coding-agent';
import type { RuntimeEnvironment } from '../src/runtime/session-environment.ts';
import { createSessionHooks } from '../src/runtime/session-hooks.ts';
import type { SessionLifecycle } from '../src/runtime/session-lifecycle.ts';
import type { SessionTools } from '../src/runtime/session-tools.ts';
import type { CommonSessionOptions } from '../src/runtime/session-types.ts';
import {
  BENCH_CAPPED_WORK,
  STANDARD_CAPPED_WORK,
  SOLANA_DEPLOYMENT_KNOWLEDGE,
  CO_AUTHOR_TRAILER,
} from '../src/runtime/system-prompt.ts';

async function beforeStart(contract: boolean, options: CommonSessionOptions = {} as CommonSessionOptions) {
  const hooks = createSessionHooks(
    options,
    {} as SessionLifecycle,
    { executionMode: 'bounded', ...(contract ? { contract: {} } : {}) } as RuntimeEnvironment,
    { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
  );
  let handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult> | undefined;
  await hooks.policy({
    on(name: string, registered: unknown) {
      if (name === 'before_agent_start') handler = registered as typeof handler;
      return () => {};
    },
    registerTool() {},
  } as unknown as ExtensionAPI);
  const before = handler;
  assert.ok(before);
  return async (provider: string | undefined, systemPrompt = hooks.promptFor(undefined)) => {
    const event = {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Complete the selected task',
      systemPrompt,
      systemPromptOptions: { cwd: '/original' },
    } as BeforeAgentStartEvent;
    const result = await before(event, { model: provider ? { provider } : undefined } as ExtensionContext);
    assert.equal(event.systemPromptOptions.cwd, '.');
    return result?.systemPrompt ?? systemPrompt;
  };
}

test('switching a folder conversation tells npx users how to resume without changing prompts', async (t) => {
  const previous = process.env.npm_command;
  process.env.npm_command = 'exec';
  t.after(() => {
    if (previous === undefined) delete process.env.npm_command;
    else process.env.npm_command = previous;
  });
  const hooks = createSessionHooks(
    {} as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'interactive' } as RuntimeEnvironment,
    { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
  );
  let switchSession: ((_event: unknown, ctx: ExtensionContext) => unknown) | undefined;
  await hooks.policy({
    on(name: string, handler: unknown) {
      if (name === 'session_before_switch') switchSession = handler as typeof switchSession;
      return () => {};
    },
    registerTool() {},
  } as unknown as ExtensionAPI);
  assert.ok(switchSession);
  const notices: string[] = [];
  assert.deepEqual(
    switchSession({}, { ui: { notify: (text: string) => notices.push(text) } } as unknown as ExtensionContext),
    { cancel: true },
  );
  assert.deepEqual(notices, [
    'Run npx @barestate/oms again in this folder to resume a conversation. This chat keeps its folder fixed.',
  ]);
});

for (const contract of [false, true]) {
  for (const provider of ['claude-code', 'anthropic', 'openai', undefined]) {
    test(`capped-work guidance is ${contract ? 'present' : 'absent'} for ${provider ?? 'no model'} with contract=${contract}`, async () => {
      const start = await beforeStart(contract);
      const text = await start(provider);
      assert.equal(text.includes('Capped Solana work procedure:'), contract);
      assert.equal(text.includes('Solana deployment knowledge:'), contract);
      if (contract) {
        assert.match(text, /1\. Before the first capped action, write a ledger file/);
        assert.match(text, /at least five candidate families/);
        assert.match(text, /5\. If the cap would run out/);
      }
    });
  }
}

for (const contract of [false, true]) {
  test(`co-author trailer rule is present by default and absent when off (${contract ? 'task' : 'chat'})`, () => {
    const hooks = (options: CommonSessionOptions) =>
      createSessionHooks(
        options,
        {} as SessionLifecycle,
        { executionMode: 'interactive', ...(contract ? { contract: {} } : {}) } as RuntimeEnvironment,
        { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
      );
    const on = hooks({} as CommonSessionOptions).promptFor(undefined);
    assert.equal(on.split(CO_AUTHOR_TRAILER).length - 1, 1);
    assert.match(on, /never add it to a commit the user made/);
    const off = hooks({ coAuthorTrailer: false } as CommonSessionOptions).promptFor(undefined);
    assert.ok(!off.includes('Co-Authored-By'));
  });
}

test('capped-work guidance is appended once across turns regardless of provider', async () => {
  const start = await beforeStart(true);
  const first = await start('claude-code', 'Trusted prompt');
  assert.ok(first.startsWith('Trusted prompt\n\nCapped Solana work procedure:'));
  assert.equal(await start('claude-code', first), first);
  assert.equal(first.split(SOLANA_DEPLOYMENT_KNOWLEDGE).length - 1, 1);
  assert.equal(await start('claude-code', 'Trusted prompt'), first);
  assert.equal(await start('openai', 'Trusted prompt'), first);
  assert.equal(
    await start('claude-code', 'Updated trusted prompt'),
    first.replace('Trusted prompt', 'Updated trusted prompt'),
  );
});

test('each provider-neutral guidance block is appended when only the other block is already present', async () => {
  const start = await beforeStart(true);
  for (const existing of [STANDARD_CAPPED_WORK, SOLANA_DEPLOYMENT_KNOWLEDGE]) {
    const text = await start('claude-code', `Trusted prompt\n\n${existing}`);
    for (const block of [STANDARD_CAPPED_WORK, SOLANA_DEPLOYMENT_KNOWLEDGE])
      assert.equal(text.split(block).length - 1, 1);
    assert.equal(await start('claude-code', text), text);
  }
});

test('benchmark capped-work rules use file-based measured actions without clock braking or filler pressure', async () => {
  const start = await beforeStart(true, { cappedWorkRules: 'benchmark' } as CommonSessionOptions);
  const text = await start('openai');
  assert.equal(text.split(BENCH_CAPPED_WORK).length - 1, 1);
  assert.equal(text.split(SOLANA_DEPLOYMENT_KNOWLEDGE).length - 1, 1);
  assert.match(text, /write a ledger file with at least five candidate families/);
  assert.match(text, /stable lowercase label/);
  assert.match(text, /list node_modules and each scope unfiltered/);
  assert.match(text, /helper module for wallet, blockhash, signing, simulation and file output/);
  assert.match(
    text,
    /write a complete short script importing it with a heredoc and run node in the same shell command/,
  );
  assert.match(text, /write each signed base64 transaction to its own file/);
  assert.match(
    text,
    /put the builder run in buildCommand and the files it writes in transactionFiles in dependency order/,
  );
  assert.match(text, /one call builds and submits; a failing build submits nothing/);
  assert.match(text, /Each tool call costs a model round trip: combine related lookups/);
  assert.match(text, /chain a program's lifecycle by creating and initializing fresh accounts/);
  assert.match(text, /Prefer one big transaction of many new instructions over several small ones/);
  assert.match(text, /rewriting a one-off builder per transaction/);
  assert.match(text, /never retype base64 or invoke \.\/submit-tx directly/);
  assert.match(text, /ask program_reference for instruction "recipes" with write=true/);
  assert.match(text, /run every listed builder unchanged through measured_submit_tx/);
  assert.match(text, /query each program family\'s own recipes/);
  assert.match(text, /before hard tails/);
  assert.match(text, /a touched high-count program's missing base instructions/);
  assert.doesNotMatch(text, /the simple first instructions of every untouched program/);
  assert.match(text, /missing listed first bytes per program/);
  assert.match(text, /plain variants of already scored instructions in sibling programs/);
  assert.match(text, /less than a third of the time is left/);
  assert.match(text, /stop sending single-instruction transactions/);
  assert.doesNotMatch(text, /At each third of the run, reread the ledger and give any candidate family not yet tried/);
  assert.doesNotMatch(text, /Move on only when a program is blocked by authority or a missing prerequisite/);
  assert.match(text, /Prefer @solana\/web3\.js plus @solana\/spl-token helpers/);
  assert.match(text, /Kit-to-web3\.js conversion/);
  assert.match(text, /completion test only marks the end of the run and is never a reason to submit/);
  assert.match(
    text,
    /a transaction that adds no new pair is wasted; keep building for uncovered pairs until the clock ends/,
  );
  assert.match(text, /record it in the ledger/);
  assert.doesNotMatch(text, /Pace only against the clock/);
  assert.doesNotMatch(text, /slow only the submission cadence/);
  assert.doesNotMatch(text, /Never hold back a verified action/);
  assert.doesNotMatch(text, /gain falls below a floor/);
  assert.doesNotMatch(text, /stop a strategy when its gain per action falls below/);
  assert.doesNotMatch(text, /one or two items waits for more/);
  assert.doesNotMatch(text, /spend time preparing fuller actions/);
  assert.doesNotMatch(text, /Sweeping one input dimension/);
  assert.doesNotMatch(text, /more than a quarter of the time left/);
});

test('byte-capped openai-codex sessions keep replayed reasoning deterministically', async () => {
  const hooksFor = (options: CommonSessionOptions) => {
    const hooks = createSessionHooks(
      options,
      {} as SessionLifecycle,
      { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
      { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
    );
    return hooks;
  };
  const contextHandler = async (hooks: ReturnType<typeof createSessionHooks>) => {
    let handler: ((event: { messages: unknown[] }) => unknown) | undefined;
    await hooks.policy({
      on(name: string, registered: unknown) {
        if (name === 'context') handler = registered as typeof handler;
        return () => {};
      },
      registerTool() {},
    } as unknown as ExtensionAPI);
    assert.ok(handler);
    return handler;
  };
  const reasoning = JSON.stringify({ type: 'reasoning', id: 'rs_1', encrypted_content: 'e'.repeat(100) });
  const messages = [
    { role: 'user', content: 'go', timestamp: 0 },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: reasoning },
        { type: 'toolCall', id: 'c1|fc_1', name: 'bash', arguments: { command: 'pwd' } },
      ],
      timestamp: 1,
    },
    {
      role: 'toolResult',
      toolName: 'bash',
      toolCallId: 'c1|fc_1',
      isError: false,
      content: [{ type: 'text', text: '/work' }],
      timestamp: 2,
    },
  ];
  const capped = await contextHandler(
    hooksFor({
      maxInputTokens: 100_000,
      modelSelection: { provider: 'openai-codex', id: 'gpt-6-luna' },
    } as CommonSessionOptions),
  );
  assert.equal(await capped({ messages }), undefined, 'small capped requests keep provider reasoning replay unchanged');

  const uncapped = await contextHandler(
    hooksFor({ modelSelection: { provider: 'openai-codex', id: 'gpt-6-luna' } } as CommonSessionOptions),
  );
  assert.equal(await uncapped({ messages }), undefined, 'ordinary uncapped sessions keep provider reasoning replay');
});

test('effectiveSystemPrompt captures the exact prompt after benchmark hook additions', async () => {
  const hooks = createSessionHooks(
    { cappedWorkRules: 'benchmark' } as CommonSessionOptions,
    {} as SessionLifecycle,
    { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
    { taskRoot: '/work', toolchainSummary: 'ok' } as SessionTools,
  );
  let handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult> | undefined;
  await hooks.policy({
    on(name: string, registered: unknown) {
      if (name === 'before_agent_start') handler = registered as typeof handler;
      return () => {};
    },
    registerTool() {},
  } as unknown as ExtensionAPI);
  assert.ok(handler);
  const base = hooks.promptFor(undefined);
  const event = {
    type: 'before_agent_start',
    messageType: 'user',
    prompt: 'run',
    systemPrompt: base,
    systemPromptOptions: { cwd: '/volatile' },
  } as BeforeAgentStartEvent;
  const result = await handler(event, {} as ExtensionContext);
  const expected = [base, BENCH_CAPPED_WORK, SOLANA_DEPLOYMENT_KNOWLEDGE].join('\n\n');
  assert.equal(result?.systemPrompt, expected);
  assert.equal(hooks.effectiveSystemPrompt(), expected);
  assert.notEqual(hooks.effectiveSystemPrompt(), base, 'the recorded prompt includes the hook additions');
  assert.match(hooks.effectiveSystemPrompt() ?? '', /pack as many distinct useful instructions per transaction as fit/);
});
