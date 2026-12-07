import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAssistantMessageEventStream, normalizeContext, type Api, type Model } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { createBudgetLedger } from '@oms/core';
import { createDispatchAllocator } from '@oms/core/dispatch';
import { clearDevinBinCache, findDevinBin, runDevin } from '../src/runtime/devin-local/cli.ts';
import { ensureDevinCliAuth, getDevinCliStatus } from '../src/runtime/devin-local/credentials.ts';
import {
  currentDevinModels,
  modelsFromCatalog,
  refreshDevinModels,
  resetDevinModelsCache,
} from '../src/runtime/devin-local/models.ts';
import { DEVIN_DENIED_TOOLS, streamDevin, unverifiedGenerationModel } from '../src/runtime/devin-local/stream.ts';
import { createMeteredStream, measuredInputBound, modelReadiness, requestBound } from '../src/runtime/usage.ts';

const model: Model<Api> = {
  id: 'swe-2-high',
  name: 'SWE-2',
  api: 'devin-local',
  provider: 'devin',
  baseUrl: 'devin-cli://local',
  reasoning: true,
  input: ['text'],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
  contextWindow: 262000,
  maxTokens: 128000,
  thinkingLevelMap: { medium: 'swe-2-medium', high: 'swe-2-high', max: 'swe-2-max' },
};

function fakeCli(
  directory: string,
  reply = 'noise\n<<<OMS_REPLY_BEGIN>>>\nI will inspect it.\n<<<OMS_TOOL_CALL>>>\n{"id":"call-1","name":"read","arguments":{"path":"src/main.ts"}}\n<<<OMS_END_TOOL_CALL>>>\n<<<OMS_REPLY_END>>>',
  generationModel = 'swe-2-high',
): void {
  const script = join(directory, 'devin');
  writeFileSync(
    script,
    `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2),get=k=>args[args.indexOf(k)+1];
fs.appendFileSync(require('node:path').dirname(process.argv[1])+'/calls',args[0]+'\\n');
if(args[0]==='auth'){console.log('Logged in');process.exit(0)}
if(args[0]==='models'){console.log(JSON.stringify({version:'1',families:[]}));process.exit(0)}
const root=require('node:path').dirname(process.argv[1]);fs.writeFileSync(root+'/captured-args',JSON.stringify(args));
fs.copyFileSync(process.cwd()+'/.devin/config.json',root+'/captured-config');
const prompt=fs.readFileSync(get('--prompt-file'),'utf8');fs.writeFileSync(root+'/captured-prompt',prompt);
fs.writeFileSync(get('--export'),JSON.stringify({agent:{model_name:'swe-2-high'},steps:[{source:'agent',metadata:{generation_model:${JSON.stringify(generationModel)},metrics:{input_tokens:110,output_tokens:20,cache_creation_tokens:0,cache_read_tokens:10}}}]}));
console.log(${JSON.stringify(reply)});`,
    { mode: 0o700 },
  );
  chmodSync(script, 0o700);
}

async function withFakeCli(
  run: (directory: string) => Promise<void>,
  reply?: string,
  generationModel?: string,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'oms-devin-cli-test-'));
  const originalPath = process.env.PATH;
  process.env.DEVIN_CLI = join(directory, 'devin');
  clearDevinBinCache();
  fakeCli(directory, reply, generationModel);
  try {
    await run(directory);
  } finally {
    delete process.env.DEVIN_CLI;
    process.env.PATH = originalPath;
    clearDevinBinCache();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('workspace devin binaries are not trusted during PATH resolution', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'oms-workspace-'));
  const bin = join(workspace, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'devin'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  clearDevinBinCache();
  try {
    assert.notEqual(findDevinBin(workspace), join(bin, 'devin'));
  } finally {
    delete process.env.DEVIN_CLI;
    process.env.PATH = originalPath;
    clearDevinBinCache();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('Devin CLI transport sends full context, returns text plus structured tool call, and parses usage', async () => {
  await withFakeCli(async (directory) => {
    const context = normalizeContext({
      systemPrompt: 'OMS trusted rules',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [{ role: 'user', content: 'inspect the app', timestamp: 1 }],
    });
    const events = [];
    for await (const event of streamDevin(model, context, { reasoning: 'max' })) events.push(event);
    const done = events.find((event) => event.type === 'done');
    assert.equal(done?.reason, 'toolUse');
    if (done?.type !== 'done') throw new Error('missing done');
    const call = done.message.content.find((part) => part.type === 'toolCall');
    assert.equal(call?.name, 'read');
    assert.deepEqual(call?.arguments, { path: 'src/main.ts' });
    assert.equal(done.message.content.find((part) => part.type === 'text')?.text, 'I will inspect it.');
    assert.deepEqual(
      [
        done.message.usage.input,
        done.message.usage.output,
        done.message.usage.cacheRead,
        done.message.usage.cacheWrite,
      ],
      [100, 20, 10, 0],
    );
    assert.equal(JSON.parse(readFileSync(join(directory, 'captured-args'), 'utf8')).at(-7), 'swe-2-max');
    const prompt = readFileSync(join(directory, 'captured-prompt'), 'utf8');
    assert.match(prompt, /OMS trusted rules/);
    assert.match(prompt, /inspect the app/);
    assert.match(prompt, /"name": "read"/);
  });
});

test('Devin tool-call ids are normalized and unique across the transcript', async () => {
  const reply = [
    '<<<OMS_REPLY_BEGIN>>>',
    '<<<OMS_TOOL_CALL>>>',
    '{"id":" call-1 ","name":"read","arguments":{"path":"one.ts"}}',
    '<<<OMS_END_TOOL_CALL>>>',
    '<<<OMS_TOOL_CALL>>>',
    '{"id":"call-1","name":"read","arguments":{"path":"two.ts"}}',
    '<<<OMS_END_TOOL_CALL>>>',
    '<<<OMS_TOOL_CALL>>>',
    '{"id":"","name":"read","arguments":{"path":"three.ts"}}',
    '<<<OMS_END_TOOL_CALL>>>',
    '<<<OMS_TOOL_CALL>>>',
    '{"id":"bad id\\ncontrol","name":"read","arguments":{"path":"four.ts"}}',
    '<<<OMS_END_TOOL_CALL>>>',
    '<<<OMS_REPLY_END>>>',
  ].join('\n');
  await withFakeCli(async () => {
    const context = normalizeContext({
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [
        { role: 'user', content: 'inspect the app', timestamp: 1 },
        {
          role: 'assistant',
          timestamp: 2,
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: 'toolUse',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'prior.ts' } }],
        },
        {
          role: 'toolResult',
          timestamp: 3,
          toolCallId: 'call-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'prior result' }],
        },
      ],
    } as never);
    const events = [];
    for await (const event of streamDevin(model, context)) events.push(event);
    const done = events.find((event) => event.type === 'done');
    if (done?.type !== 'done') throw new Error('missing done');
    const calls = done.message.content.filter((part) => part.type === 'toolCall');
    assert.deepEqual(
      calls.map((call) => call.id),
      ['call-1_2', 'call-1_3', 'devin_call_3', 'bad_id_control'],
    );
    assert.deepEqual(
      calls.map((call) => call.arguments.path),
      ['one.ts', 'two.ts', 'three.ts', 'four.ts'],
    );
  }, reply);
});

test('an already-cancelled Devin request is never launched', async () => {
  await withFakeCli(async (directory) => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runDevin(['--version'], { cwd: directory, timeoutMs: 1000, signal: controller.signal }),
      /cancelled/,
    );
    assert.equal(existsSync(join(directory, 'captured-args')), false);
  });
});

test('catalog pricing makes SWE variants budget-visible', () => {
  const models = modelsFromCatalog({
    families: [
      {
        family_label: 'SWE-2',
        family_uid: 'swe-2',
        slug: 'swe-2',
        label: 'SWE-2',
        variants: [
          {
            model_uid: 'swe-2-medium',
            label: 'medium',
            max_context_tokens: 262000,
            max_output_tokens: 128000,
            cost_summary: 'List pricing: $3.00 / MTok In, $15.00 / MTok Out',
          },
        ],
      },
    ],
  } as never);
  const listed = models[0];
  assert.ok(listed);
  assert.equal(listed.cost.input, 3);
  assert.equal(listed.cost.output, 15);
  assert.equal(listed.input.includes('image'), false);
});

test('Devin Local rejects local input caps and settles cancellations on each side of CLI launch', async () => {
  const preLaunchLedger = createBudgetLedger({
    caps: { tokens: 1_000_000, spendMicroUsd: 50_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist() {},
  });
  assert.equal(requestBound(model, 8_192, 'bounded', 65_536), null);
  assert.notEqual(requestBound(model, 8_192, 'bounded'), null);
  assert.equal(measuredInputBound(model, { messages: [{ role: 'user', content: 'hi' }] }), undefined);
  assert.equal(modelReadiness(model, preLaunchLedger, 8_192, 'bounded', 65_536).ready, false);
  assert.equal(modelReadiness(model, preLaunchLedger, 8_192, 'bounded').ready, true);

  const makeAbortedError = () => ({
    type: 'error' as const,
    reason: 'aborted' as const,
    error: {
      role: 'assistant' as const,
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'aborted' as const,
      errorMessage: 'cancelled',
      timestamp: Date.now(),
    },
  });

  // Cancelled before CLI launch: releases reservation as not_dispatched so bounded runs continue.
  const preController = new AbortController();
  const preMetered = createMeteredStream({
    streamFunction: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        preController.abort();
        stream.push(makeAbortedError());
        stream.end();
      });
      return stream;
    },
    ledger: preLaunchLedger,
    maxOutputTokens: 8_192,
    logicalTurnId: () => 'turn-pre',
    allocate: createDispatchAllocator(),
    executionMode: 'bounded',
  });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] });
  for await (const _event of await preMetered(model, context, { signal: preController.signal })) {
    // drain
  }
  assert.equal(preLaunchLedger.snapshot().accounting, 'known');

  // Cancelled after CLI launch: retains reservation as uncertain (fail-closed).
  const postLaunchLedger = createBudgetLedger({
    caps: { tokens: 1_000_000, spendMicroUsd: 50_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist() {},
  });
  const postController = new AbortController();
  const postMetered = createMeteredStream({
    streamFunction: (_m, _c, opts) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        (opts as { onDevinLaunch?: () => void } | undefined)?.onDevinLaunch?.();
        postController.abort();
        stream.push(makeAbortedError());
        stream.end();
      });
      return stream;
    },
    ledger: postLaunchLedger,
    maxOutputTokens: 8_192,
    logicalTurnId: () => 'turn-post',
    allocate: createDispatchAllocator(),
    executionMode: 'bounded',
  });
  for await (const _event of await postMetered(model, context, { signal: postController.signal })) {
    // drain
  }
  assert.equal(postLaunchLedger.snapshot().accounting, 'unknown');
});

test('discovered Devin models persist across restarts and ignore unpriced catalogs', async () => {
  const cacheHome = mkdtempSync(join(tmpdir(), 'oms-devin-cache-'));
  const cliDir = mkdtempSync(join(tmpdir(), 'oms-devin-models-cli-'));
  const script = join(cliDir, 'devin');
  writeFileSync(
    script,
    `#!${process.execPath}
console.log(JSON.stringify({families:[{family_label:'Custom Devin',family_uid:'custom-devin',slug:'custom-devin',variants:[{model_uid:'custom-devin-high',label:'high',max_context_tokens:262000,max_output_tokens:128000,cost_summary:'$2.00 / MTok In, $10.00 / MTok Out'}]}]}));`,
    { mode: 0o700 },
  );
  chmodSync(script, 0o700);
  const originalXdg = process.env.XDG_CACHE_HOME;
  const originalDevinCli = process.env.DEVIN_CLI;
  process.env.XDG_CACHE_HOME = cacheHome;
  process.env.DEVIN_CLI = script;
  clearDevinBinCache();
  resetDevinModelsCache();
  try {
    const refreshed = await refreshDevinModels(undefined, cliDir);
    assert.equal(refreshed[0]?.id, 'custom-devin-high');
    resetDevinModelsCache();
    const restored = currentDevinModels();
    assert.equal(restored[0]?.id, 'custom-devin-high');

    // An unpriced discovery response must not overwrite the usable cached catalog.
    writeFileSync(
      script,
      `#!${process.execPath}
console.log(JSON.stringify({families:[{family_label:'Unpriced',family_uid:'unpriced',slug:'unpriced',variants:[{model_uid:'unpriced-high',label:'high',max_context_tokens:262000,max_output_tokens:128000}]}]}));`,
      { mode: 0o700 },
    );
    chmodSync(script, 0o700);
    const afterUnpriced = await refreshDevinModels(undefined, cliDir);
    assert.equal(afterUnpriced[0]?.id, 'custom-devin-high');
    resetDevinModelsCache();
    assert.equal(currentDevinModels()[0]?.id, 'custom-devin-high');
  } finally {
    if (originalXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = originalXdg;
    if (originalDevinCli === undefined) delete process.env.DEVIN_CLI;
    else process.env.DEVIN_CLI = originalDevinCli;
    clearDevinBinCache();
    resetDevinModelsCache();
    rmSync(cacheHome, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
  }
});

function meteredDevinRun(turn: string) {
  const ledger = createBudgetLedger({
    caps: { tokens: 1_000_000, spendMicroUsd: 50_000_000, wallClockMs: 60_000 },
    clock: Date.now,
    persist() {},
  });
  const metered = createMeteredStream({
    streamFunction: (m, c, o) => streamDevin(m, c, o as never),
    ledger,
    maxOutputTokens: 8_192,
    logicalTurnId: () => turn,
    allocate: createDispatchAllocator(),
    executionMode: 'bounded',
  });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] });
  const run = async () => {
    const events = [];
    for await (const event of await metered(model, context, { reasoning: 'high' })) events.push(event);
    return events;
  };
  return { ledger, run };
}

test('a first prompt in a fresh process verifies the existing Devin login on demand, without catalog discovery', async () => {
  await withFakeCli(async (directory) => {
    assert.equal(getDevinCliStatus().configured, false);
    const before = getDevinCliStatus().checked;
    const status = await ensureDevinCliAuth();
    assert.equal(status.configured, true);
    assert.equal(getDevinCliStatus().configured, true);
    // Auth only: no `models list` discovery, and the explicit-inspection marker is untouched.
    assert.deepEqual(readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n'), ['auth']);
    assert.equal(getDevinCliStatus().checked, before);
    // A verified login is reused without spawning the CLI again.
    await ensureDevinCliAuth();
    assert.equal(readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n').length, 1);
  });
});

test(
  'an OS-rejected Devin start does not retain the bounded reservation',
  { skip: process.getuid?.() === 0 },
  async () => {
    await withFakeCli(async (directory) => {
      chmodSync(join(directory, 'devin'), 0o600); // a file the OS refuses to execute: `error` (EACCES), never `spawn`
      const { ledger, run } = meteredDevinRun('turn-eacces');
      const events = await run();
      assert.equal(events.at(-1)?.type, 'error');
      assert.equal(ledger.snapshot().accounting, 'known');
    });
  },
);

test('Devin trajectories that name a different model are never settled at the requested rate', async () => {
  await withFakeCli(
    async () => {
      const { ledger, run } = meteredDevinRun('turn-substituted');
      const events = await run();
      assert.equal(events.at(-1)?.type, 'error');
      assert.equal(ledger.snapshot().accounting, 'unknown');
    },
    undefined,
    'claude-opus-5-high',
  );
  // A sibling reasoning variant of the same family prices identically and stays known.
  await withFakeCli(
    async () => {
      const { ledger, run } = meteredDevinRun('turn-sibling');
      const events = await run();
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(ledger.snapshot().accounting, 'known');
    },
    undefined,
    'swe-2-medium',
  );
});

test('a charged step that names its model only in step.model_name verifies without a root default', async () => {
  const trajectory = (stepModel: string, agent?: { model_name: string }) =>
    JSON.stringify({
      ...(agent ? { agent } : {}),
      steps: [
        {
          source: 'agent',
          model_name: stepModel,
          metrics: { prompt_tokens: 110, completion_tokens: 20, cached_tokens: 10 },
        },
      ],
    });
  const run = async (exported: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'oms-devin-atif-'));
    try {
      const script = join(dir, 'devin');
      writeFileSync(
        script,
        `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2),get=k=>args[args.indexOf(k)+1];
if(args[0]==='auth'){process.exit(0)}
fs.writeFileSync(get('--export'),${JSON.stringify(exported)});
console.log('<<<OMS_REPLY_BEGIN>>>\\nok\\n<<<OMS_REPLY_END>>>');`,
        { mode: 0o700 },
      );
      process.env.DEVIN_CLI = script;
      clearDevinBinCache();
      const { ledger, run: stream } = meteredDevinRun(`turn-atif-${Math.random()}`);
      const events = await stream();
      return { type: events.at(-1)?.type, accounting: ledger.snapshot().accounting };
    } finally {
      delete process.env.DEVIN_CLI;
      clearDevinBinCache();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // Matching step model, no root default: valid receipt.
  assert.deepEqual(await run(trajectory('swe-2-high')), { type: 'done', accounting: 'known' });
  // Substituted step model even though the root default names the requested model: refused.
  assert.deepEqual(await run(trajectory('claude-opus-5-high', { model_name: 'swe-2-high' })), {
    type: 'error',
    accounting: 'unknown',
  });
});

test('generation model verification covers aliases, siblings, mixed receipts and missing identity', () => {
  const requested = 'swe-2-high';
  assert.equal(unverifiedGenerationModel(['swe-2-high'], requested, model), undefined);
  assert.equal(unverifiedGenerationModel(['SWE-2 High', 'swe-2-max'], requested, model), undefined);
  assert.equal(unverifiedGenerationModel(['swe-2-high', 'gpt-5-6-sol-high'], requested, model), 'gpt-5-6-sol-high');
  assert.equal(unverifiedGenerationModel(['swe-2-high', ''], requested, model), 'unknown');
  assert.equal(unverifiedGenerationModel(['swe-20-high'], requested, model), 'swe-20-high');
});

test('Devin turns deny every native tool, including auto-approved read-only search', async () => {
  await withFakeCli(async (directory) => {
    const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] });
    for await (const _event of streamDevin(model, context)) {
      // drain
    }
    const config = JSON.parse(readFileSync(join(directory, 'captured-config'), 'utf8'));
    assert.deepEqual(config.permissions.deny, DEVIN_DENIED_TOOLS);
    for (const tool of ['exec', 'read', 'write', 'edit', 'grep', 'glob', 'fetch', 'browser', 'mcp'])
      assert.ok(config.permissions.deny.includes(tool), tool);
    assert.deepEqual(config.permissions.allow, []);
    assert.deepEqual(config.permissions.ask, []);
  });
});
