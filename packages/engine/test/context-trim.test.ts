import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import {
  BYTES_PER_TOKEN,
  createContextTrimmer,
  piContextInputCostBytes,
  withoutAssistantReasoning,
  CONTEXT_TRIM_KEEP,
  CONTEXT_TRIM_START,
  CONTEXT_TRIM_TARGET,
} from '../src/runtime/context-trim.ts';
import { createHarnessFixture } from '../test-support/runtime-fixture.ts';
import { createHarnessSession, type HarnessSession } from '../src/runtime/session.ts';
import { createSessionHooks } from '../src/runtime/session-hooks.ts';
import type { RuntimeEnvironment } from '../src/runtime/session-environment.ts';
import type { SessionLifecycle } from '../src/runtime/session-lifecycle.ts';
import type { SessionTools } from '../src/runtime/session-tools.ts';
import type { CommonSessionOptions } from '../src/runtime/session-types.ts';

const CAP = 131_072;
const CAP_TOKENS = Math.ceil(CAP / BYTES_PER_TOKEN);
const call = (n: number) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id: `c${n}`, name: 'bash', arguments: { command: `step ${n}` } }],
});
const result = (n: number, bytes: number, id = `c${n}`) => ({
  role: 'toolResult',
  toolName: 'bash',
  toolCallId: id,
  isError: false,
  content: [{ type: 'text', text: `result-${n}-body ${'x'.repeat(bytes)}` }],
});
const transcript = (count: number, bytes: number) => [
  { role: 'user', content: 'go' },
  ...Array.from({ length: count }, (_, n) => [call(n), result(n, bytes)]).flat(),
];
const size = (messages: unknown[]) => Buffer.byteLength(JSON.stringify(messages));

test('between the target and the trim start a fresh session sends the context unchanged', () => {
  const messages = transcript(5, 12_000);
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_TARGET && size(messages) < CAP * CONTEXT_TRIM_START);
  assert.equal(createContextTrimmer(() => CAP_TOKENS)(messages), messages);
});

test('past the trim start the oldest tool results become stubs until the context is under the target; the newest results and every call stay', () => {
  const messages = transcript(10, 12_000);
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_START);
  const sent = createContextTrimmer(() => CAP_TOKENS)(messages);
  assert.ok(size(sent) <= CAP * CONTEXT_TRIM_TARGET, `trimmed to ${size(sent)}`);
  assert.equal(sent.length, messages.length, 'no message is dropped, so every tool call keeps its result');
  const text = JSON.stringify(sent);
  assert.match(text, /earlier bash result removed to fit the context limit/);
  assert.doesNotMatch(text, /result-0-body/);
  for (let n = 10 - CONTEXT_TRIM_KEEP; n < 10; n++) assert.match(text, new RegExp(`result-${n}-body`));
  for (let n = 0; n < 10; n++) assert.match(text, new RegExp(`step ${n}`));
  assert.ok(
    sent.every(
      (m, i) => (m as { toolCallId?: string }).toolCallId === (messages[i] as { toolCallId?: string }).toolCallId,
    ),
  );
});

test('stubs only grow: after a trim, a call back under the trim start keeps the same stubs, so the prompt prefix is stable', () => {
  const trim = createContextTrimmer(() => CAP_TOKENS);
  const messages = transcript(10, 12_000);
  const first = trim(messages);
  const later = [...messages, call(10), result(10, 10_000)];
  const next = trim(later);
  assert.ok(size(next) < CAP * CONTEXT_TRIM_START, 'the second call alone would not start a trim');
  assert.deepEqual(next.slice(0, first.length), first);
});

test('tool-result details are not sent to the provider, so they neither start a trim nor stay on a stub', () => {
  const messages = transcript(4, 1_000).map((m) =>
    m.role === 'toolResult' ? { ...m, details: { copy: 'd'.repeat(30_000) } } : m,
  );
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_START);
  assert.equal(createContextTrimmer(() => CAP_TOKENS)(messages), messages);
  const big = transcript(10, 12_000).map((m) =>
    m.role === 'toolResult' ? { ...m, details: { copy: 'd'.repeat(12_000) } } : m,
  );
  const sent = createContextTrimmer(() => CAP_TOKENS)(big) as Array<{
    role?: string;
    details?: unknown;
    content: unknown;
  }>;
  const results = sent.filter((m) => m.role === 'toolResult');
  const stubbed = results.filter((m) => /removed to fit the context limit/.test(JSON.stringify(m.content)));
  assert.ok(stubbed.length > 0);
  assert.ok(
    stubbed.every((m) => m.details === undefined),
    'a stub carries no details',
  );
  assert.ok(
    results.filter((m) => !stubbed.includes(m)).every((m) => m.details !== undefined),
    'a full result keeps its details',
  );
});

test('a web_fetch stub is left as it is, so it still names the URL to fetch again', () => {
  const fetchStub = {
    role: 'toolResult',
    toolName: 'web_fetch',
    toolCallId: 'f0',
    isError: false,
    content: [
      {
        type: 'text',
        text: '[earlier web_fetch of https://docs.example/p1 removed to fit the context limit; call web_fetch again to reread it]',
      },
    ],
  };
  const messages = [{ role: 'user', content: 'go' }, fetchStub, ...transcript(10, 12_000).slice(1)];
  assert.match(
    JSON.stringify(createContextTrimmer(() => CAP_TOKENS)(messages)),
    /web_fetch of https:\/\/docs\.example\/p1/,
  );
});

test('the newest results are stubbed too when they alone exceed the cap, keeping their call ids', () => {
  const messages = transcript(2, 140_000);
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_START);
  const sent = createContextTrimmer(() => CAP_TOKENS)(messages) as typeof messages;
  assert.equal(sent.length, messages.length, 'no message is dropped, so every tool call keeps its result');
  for (const [m, id] of [
    [sent[2]!, 'c0'],
    [sent[4]!, 'c1'],
  ] as const) {
    assert.equal((m as { toolCallId?: string }).toolCallId, id, 'the stub keeps its call id for a smaller re-read');
    assert.match(JSON.stringify(m.content), /removed to fit the context limit; run the tool again on a smaller range/);
  }
  assert.doesNotMatch(JSON.stringify(sent), /result-\d-body/);
});

test('a result still owed to a pending call is never stubbed, even oversized and even as a trim candidate', () => {
  const oversized = [{ role: 'user', content: 'go' }, call(0), result(0, 140_000), call(1), result(1, 140_000)];
  const sent = createContextTrimmer(
    () => CAP_TOKENS,
    () => 0,
    () => new Set(['c1']),
  )(oversized) as typeof oversized;
  assert.doesNotMatch(JSON.stringify(sent), /result-0-body/, 'the unprotected oversized result still stubs');
  const kept = sent[4]!;
  assert.match(JSON.stringify(kept.content), /result-1-body/);
  assert.equal((kept as { toolCallId?: string }).toolCallId, 'c1');
  // A pending id inside the candidate range — a batch with more than CONTEXT_TRIM_KEEP results —
  // survives the regular trim its settled neighbours get.
  const batch = transcript(10, 12_000);
  const trimmed = createContextTrimmer(
    () => CAP_TOKENS,
    () => 0,
    () => new Set(['c3']),
  )(batch);
  assert.match(JSON.stringify(trimmed), /result-3-body/);
  assert.doesNotMatch(JSON.stringify(trimmed), /result-0-body/);
});

test('an oversized result is stubbed without discarding a short result that already fits', () => {
  const small = {
    role: 'toolResult',
    toolName: 'read',
    toolCallId: 'c0',
    isError: false,
    content: [{ type: 'text', text: 'MODE=test' }],
  };
  const big = {
    role: 'toolResult',
    toolName: 'read',
    toolCallId: 'c1',
    isError: false,
    content: [{ type: 'text', text: `source-body ${'x'.repeat(140_000)}` }],
  };
  const messages = [{ role: 'user', content: 'go' }, call(0), small, call(1), big];
  const sent = createContextTrimmer(() => CAP_TOKENS)(messages) as typeof messages;
  // The short result stays readable: its stub would have been longer than the text itself.
  assert.match(JSON.stringify(sent), /MODE=test/);
  assert.doesNotMatch(JSON.stringify(sent), /source-body/);
  assert.match(JSON.stringify(sent), /earlier read result removed to fit the context limit/);
  for (const n of [0, 1]) assert.match(JSON.stringify(sent), new RegExp(`step ${n}`));
  assert.deepEqual(
    sent.filter((m) => m.role === 'toolResult').map((m) => (m as { toolCallId?: string }).toolCallId),
    ['c0', 'c1'],
    'both calls keep a result with the matching call id',
  );
});

test('a short result among oversized ones stays intact through the remembered prefix replay', () => {
  const small = {
    role: 'toolResult',
    toolName: 'read',
    toolCallId: 'c0',
    isError: false,
    content: [{ type: 'text', text: 'MODE=test' }],
  };
  const messages = [
    { role: 'user', content: 'go' },
    call(0),
    small,
    ...Array.from({ length: 4 }, (_, n) => [call(n + 1), result(n + 1, 30_000)]).flat(),
  ];
  const trim = createContextTrimmer(() => CAP_TOKENS);
  const first = trim(messages) as typeof messages;
  // The old short result is a trim candidate, but its stub saves nothing, so its text stays.
  assert.match(JSON.stringify(first), /MODE=test/);
  assert.doesNotMatch(JSON.stringify(first), /result-1-body/);
  // A later call replays the remembered stubs — and still never stubs the short result.
  const later = [...messages, call(5), result(5, 10_000)];
  const next = trim(later) as typeof messages;
  assert.ok(size(next) < CAP * CONTEXT_TRIM_START);
  assert.match(JSON.stringify(next), /MODE=test/);
  assert.deepEqual(next.slice(0, first.length), first);
});

test('the newest results are kept in full while they fit the budget', () => {
  const messages = transcript(2, 30_000);
  assert.equal(createContextTrimmer(() => CAP_TOKENS)(messages), messages);
});

test('the cap is a token count converted once: the same context that trims at a window of N tokens is left alone at a window 3x larger', () => {
  const messages = transcript(10, 12_000);
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_START);
  assert.notEqual(createContextTrimmer(() => CAP_TOKENS)(messages), messages);
  assert.equal(createContextTrimmer(() => CAP_TOKENS * BYTES_PER_TOKEN)(messages), messages);
});

test('the cap is read per call: a window change moves the threshold, earlier stubs survive, and no window means no trimming', () => {
  let cap: number | undefined = CAP_TOKENS;
  const trim = createContextTrimmer(() => cap);
  const messages = transcript(10, 12_000);
  const first = trim(messages);
  cap = CAP_TOKENS * 10;
  assert.deepEqual(trim(messages), first, 'a larger window keeps the stubs already sent');
  cap = undefined;
  assert.equal(createContextTrimmer(() => cap)(messages), messages);
});

test(
  'a capped session never sends the model more than the trim start of messages; the session transcript keeps every result',
  { timeout: 60_000 },
  async () => {
    const f = await createHarnessFixture({
      backend: 'host',
      binary: process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool'),
      image: '',
      forwarderImage: '',
    });
    let harness: HarnessSession | undefined;
    try {
      for (let n = 0; n < 10; n++)
        writeFileSync(join(f.task.codeRoot, `big${n}.txt`), `result-${n}-body ${'x'.repeat(14_000)}\n`);
      harness = await createHarnessSession({
        ...f.options,
        modelRuntime: f.modelRuntime,
        model: f.model,
        // The cap is enforced on serialized bytes (one byte can be one token), so CAP bytes of
        // message budget asks for CAP input tokens; the measured prompt and fixed overhead share it.
        maxInputTokens: CAP,
        caps: { ...f.caps, tokens: 2_000_000 },
      });
      let sent = '';
      f.faux.setResponses([
        ...Array.from({ length: 10 }, (_, n) =>
          fauxAssistantMessage(fauxToolCall('read', { path: `big${n}.txt` }), { stopReason: 'toolUse' }),
        ),
        (context) => {
          sent = JSON.stringify(context.messages);
          return fauxAssistantMessage('Done.');
        },
      ]);
      await harness.session.prompt('Read the ten files.');
      // The faux provider adds the system prompt to the messages; the hook (and so the trimmer) never sees it.
      const messages = Buffer.byteLength(
        JSON.stringify(JSON.parse(sent).filter((m: { role: string }) => m.role !== 'system')),
      );
      assert.ok(messages <= CAP * CONTEXT_TRIM_START, `sent ${messages} bytes of messages`);
      assert.doesNotMatch(sent, /result-0-body/);
      assert.match(sent, /earlier read result removed to fit the context limit/);
      assert.match(sent, /result-9-body/);
      const kept = JSON.stringify(harness.session.messages);
      for (let n = 0; n < 10; n++)
        assert.match(kept, new RegExp(`result-${n}-body`), 'the session transcript keeps every result');
    } finally {
      await harness?.close();
      rmSync(f.base, { recursive: true, force: true });
    }
  },
);

test('an interactive session with no input cap trims by the live model window', { timeout: 60_000 }, async () => {
  const f = await createHarnessFixture({
    backend: 'host',
    binary: process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool'),
    image: '',
    forwarderImage: '',
  });
  let harness: HarnessSession | undefined;
  try {
    for (let n = 0; n < 6; n++)
      writeFileSync(join(f.task.codeRoot, `big${n}.txt`), `result-${n}-body ${'x'.repeat(4_000)}\n`);
    harness = await createHarnessSession({
      ...f.options,
      modelRuntime: f.modelRuntime,
      model: f.model,
      caps: { ...f.caps, tokens: 2_000_000 },
    });
    assert.ok(
      f.model.contextWindow * BYTES_PER_TOKEN * CONTEXT_TRIM_START < 6 * 4_000,
      'the fixture window is small enough to trim',
    );
    let sent = '';
    f.faux.setResponses([
      ...Array.from({ length: 6 }, (_, n) =>
        fauxAssistantMessage(fauxToolCall('read', { path: `big${n}.txt` }), { stopReason: 'toolUse' }),
      ),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await harness.session.prompt('Read the six files.');
    assert.doesNotMatch(sent, /result-0-body/);
    assert.match(sent, /earlier read result removed to fit the context limit/);
    assert.match(sent, /result-5-body/);
  } finally {
    await harness?.close();
    rmSync(f.base, { recursive: true, force: true });
  }
});

test('encrypted reasoning is costed at billed-token density, so ordinary replay does not start a trim', () => {
  const sig = (n: number) =>
    JSON.stringify({ type: 'reasoning', id: `rs_${n}`, encrypted_content: 'e'.repeat(12_000) });
  const thinkingCall = (n: number) => ({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'plan', thinkingSignature: sig(n) },
      { type: 'toolCall', id: `c${n}|fc_${n}`, name: 'bash', arguments: { command: `step ${n}` } },
    ],
  });
  const messages = [
    { role: 'user', content: 'go' },
    ...Array.from({ length: 10 }, (_, n) => [thinkingCall(n), result(n, 200, `c${n}|fc_${n}`)]).flat(),
  ];
  assert.ok(size(messages) > CAP * CONTEXT_TRIM_START, 'raw bytes alone would pass the old trim start');
  assert.equal(
    createContextTrimmer(() => CAP_TOKENS)(messages),
    messages,
    'discounted reasoning cost stays append-only',
  );
});

test('cap pressure drops reasoning only before the newest sixteen assistant turns through a forward watermark', () => {
  const cap = 8_000;
  const sig = (n: number) =>
    JSON.stringify({ type: 'reasoning', id: `rs_${n}`, encrypted_content: 'e'.repeat(20_000) });
  const step = (n: number) => [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: sig(n) },
        { type: 'toolCall', id: `c${n}|fc_${n}`, name: 'bash', arguments: { command: `step ${n}` } },
      ],
    },
    result(n, 20, `c${n}|fc_${n}`),
  ];
  const trim = createContextTrimmer(
    () => Math.ceil(cap / BYTES_PER_TOKEN),
    () => 0,
    () => undefined,
    true,
  );
  const messages = [{ role: 'user', content: 'go' }, ...Array.from({ length: 30 }, (_, n) => step(n)).flat()];
  const sent = trim(messages) as Array<{ content?: Array<{ type: string; id?: string }>; toolCallId?: string }>;
  assert.notEqual(sent, messages, 'the reduced real cost still exceeds this small cap');
  const assistantAt = (n: number) => sent[1 + n * 2]!;
  assert.equal(
    JSON.stringify(assistantAt(0).content).includes('thinkingSignature'),
    false,
    'oldest reasoning is dropped',
  );
  assert.equal(assistantAt(0).content![0]!.id, 'c0');
  assert.equal(sent[2]!.toolCallId, 'c0');
  for (const n of [14, 15, 29]) {
    assert.equal(
      JSON.stringify(assistantAt(n).content).includes('thinkingSignature'),
      true,
      `assistant turn ${n} is inside the newest sixteen and keeps reasoning`,
    );
  }
  const longer = trim([...messages, ...step(30)]) as typeof sent;
  assert.deepEqual(longer.slice(0, 29), sent.slice(0, 29), 'the watermark never rewrites the prefix before it');
});
test('append-only cap pressure stubs oldest tool results in forward-only blocks', () => {
  const cap = 2_300;
  const trim = createContextTrimmer(
    () => Math.ceil(cap / BYTES_PER_TOKEN),
    () => 0,
    () => undefined,
    true,
  );
  const fits = transcript(2, 500);
  assert.equal(trim(fits), fits, 'no prefix rewrite before the hard cap is actually reached');

  const messages = transcript(5, 500);
  const first = trim(messages) as Array<{ role?: string; content?: Array<{ text?: string }> }>;
  assert.ok(
    piContextInputCostBytes(first) <= cap,
    `hard fallback leaves ${piContextInputCostBytes(first)} bytes inside ${cap}`,
  );
  const stubCount = (sent: typeof first) =>
    sent.filter(
      (m) =>
        m.role === 'toolResult' && Array.isArray(m.content) && String(m.content[0]?.text ?? '').startsWith('[earlier '),
    ).length;
  const firstStubs = stubCount(first);
  assert.ok(firstStubs > 0, 'the hard fallback uses tool-result stubs');
  assert.equal(firstStubs % 4, 0, 'the fallback advances in blocks');

  const stableInput = [...messages, call(10), result(10, 20)];
  const stable = trim(stableInput) as typeof first;
  assert.deepEqual(stable.slice(0, first.length), first, 'small growth never rewrites the existing prefix');
  assert.equal(stubCount(stable), firstStubs);

  const pressured = trim(transcript(8, 500)) as typeof first;
  assert.ok(
    piContextInputCostBytes(pressured) <= cap,
    `later hard fallback leaves ${piContextInputCostBytes(pressured)} bytes inside ${cap}`,
  );
  assert.ok(stubCount(pressured) > firstStubs, 'new pressure advances the watermark');
  assert.deepEqual(
    pressured.slice(0, 1 + firstStubs * 2),
    first.slice(0, 1 + firstStubs * 2),
    'advancing the watermark never rewrites messages before it',
  );
});

test('benchmark append-only trimming reserves extra provider payload headroom beyond the standard fixed overhead', () => {
  const hooksFor = (cappedWorkRules: 'standard' | 'benchmark') =>
    createSessionHooks(
      { maxInputTokens: 100_000, cappedWorkRules } as CommonSessionOptions,
      {} as SessionLifecycle,
      { executionMode: 'bounded', contract: {} } as RuntimeEnvironment,
      { taskRoot: '/work' } as unknown as SessionTools,
    );
  const messages = [{ role: 'user', content: 'go' }, call(0), result(0, 70_000)];
  const standard = hooksFor('standard').trim(messages);
  assert.equal(standard, messages, 'the standard fixed overhead still fits this transcript');
  const benchmark = hooksFor('benchmark').trim(messages);
  assert.notEqual(benchmark, messages, 'benchmark mode keeps added tool-schema and protocol headroom');
  assert.match(JSON.stringify(benchmark), /earlier bash result removed to fit the context limit/);
});

test('Pi context byte cost keeps unknown blocks at their raw size instead of dropping them', () => {
  const opaque = 'opaque-anthropic-thinking-signature';
  const messages = [
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'visible', thinkingSignature: opaque }],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'next' },
        { type: 'custom-user-block', payload: 'x'.repeat(200) },
      ],
    },
    {
      role: 'toolResult',
      toolName: 'bash',
      toolCallId: 'c1',
      content: [
        { type: 'text', text: 'output' },
        { type: 'custom-tool-block', payload: 'y'.repeat(200) },
      ],
    },
  ];
  const rawCost = Buffer.byteLength(JSON.stringify(messages));
  const piCost = piContextInputCostBytes(messages);
  assert.ok(
    piCost >= rawCost - 100,
    `Pi conversion cost ${piCost} dropped the unknown blocks from raw cost ${rawCost}`,
  );
});

test('append-only hard fallback does not keep advancing the reasoning watermark after small growth', () => {
  const cap = 10_000;
  const sig = (n: number) => JSON.stringify({ type: 'reasoning', id: `rs_${n}`, encrypted_content: 'e'.repeat(200) });
  const reasonedStep = (n: number, bytes = 500) => [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: sig(n) },
        { type: 'toolCall', id: `c${n}|fc_${n}`, name: 'bash', arguments: { command: `step ${n}` } },
      ],
    },
    result(n, bytes, `c${n}|fc_${n}`),
  ];
  const reasonedTranscript = (count: number) => [
    { role: 'user', content: 'go' },
    ...Array.from({ length: count }, (_, n) => reasonedStep(n)).flat(),
  ];
  const trim = createContextTrimmer(
    () => Math.ceil(cap / BYTES_PER_TOKEN),
    () => 0,
    () => undefined,
    true,
  );
  const base = reasonedTranscript(25);
  const first = trim(base) as Array<{
    role?: string;
    content?: Array<{ type?: string; thinkingSignature?: string; text?: string }>;
  }>;
  const reasoningIds = (sent: typeof first) =>
    sent.flatMap((message) =>
      message.role === 'assistant'
        ? (message.content ?? []).flatMap((block) =>
            block.type === 'thinking' && block.thinkingSignature
              ? [String(JSON.parse(block.thinkingSignature).id)]
              : [],
          )
        : [],
    );
  const stubCount = (sent: typeof first) =>
    sent.filter(
      (message) =>
        message.role === 'toolResult' &&
        Array.isArray(message.content) &&
        String(message.content[0]?.text ?? '').startsWith('[earlier '),
    ).length;
  assert.ok(stubCount(first) > 0, 'the oversized transcript activates the hard fallback');
  assert.ok(reasoningIds(first).includes('rs_9'), 'the first still-fitting boundary turn keeps its reasoning');

  const later = trim([...base, ...reasonedStep(25, 1)]) as typeof first;
  assert.deepEqual(
    reasoningIds(later).slice(0, reasoningIds(first).length),
    reasoningIds(first),
    'one tiny new turn does not drop another existing reasoning block',
  );
  assert.equal(reasoningIds(later).at(-1), 'rs_25', 'the new in-window turn keeps its own reasoning');
  assert.equal(stubCount(later), stubCount(first));
  assert.deepEqual(later.slice(0, first.length), first, 'no existing prefix changes without new pressure');
});

test('withoutAssistantReasoning removes every reasoning block deterministically and normalizes paired call ids', () => {
  const sig = (n: number) => JSON.stringify({ type: 'reasoning', id: `rs_${n}`, encrypted_content: 'e'.repeat(500) });
  const step = (n: number) => [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: sig(n) },
        { type: 'toolCall', id: `c${n}|fc_${n}`, name: 'bash', arguments: { command: `step ${n}` } },
      ],
    },
    result(n, 10, `c${n}|fc_${n}`),
  ];
  const messages = [{ role: 'user', content: 'go' }, ...step(0), ...step(1)] as Array<{
    role: string;
    content?: unknown;
    toolCallId?: string;
  }>;
  const sent = withoutAssistantReasoning(messages);
  assert.notEqual(sent, messages);
  assert.equal(JSON.stringify(sent).includes('thinkingSignature'), false);
  const assistants = sent.filter((m) => m.role === 'assistant') as Array<{
    content: Array<{ type: string; id?: string }>;
  }>;
  assert.deepEqual(
    assistants.map((m) => m.content.map((b) => b.type)),
    [['toolCall'], ['toolCall']],
    'even the newest reasoning is omitted, so later requests stay append-only',
  );
  assert.deepEqual(
    assistants.map((m) => m.content[0]!.id),
    ['c0', 'c1'],
  );
  assert.deepEqual(
    sent.filter((m) => m.role === 'toolResult').map((m) => m.toolCallId),
    ['c0', 'c1'],
  );
  for (let n = 0; n < 2; n++) assert.match(JSON.stringify(sent), new RegExp(`step ${n}`));
  assert.equal(withoutAssistantReasoning(sent), sent, 'the transform reaches a fixed point');
});

test('after forgetReasoning, every message sent so far goes without reasoning and with renamed ids; newer messages keep theirs', () => {
  const sig = (n: number) => JSON.stringify({ type: 'reasoning', id: `rs_${n}`, encrypted_content: 'e' });
  const step = (n: number) => [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: sig(n) },
        { type: 'toolCall', id: `c${n}|fc_${n}`, name: 'bash', arguments: { command: `step ${n}` } },
      ],
    },
    result(n, 10, `c${n}|fc_${n}`),
  ];
  const trim = createContextTrimmer(() => CAP_TOKENS);
  const before = [{ role: 'user', content: 'go' }, ...step(0), ...step(1)];
  assert.equal(trim(before), before, 'small context: unchanged');
  trim.forgetReasoning();
  const after = trim(before) as Array<{ content?: Array<{ type: string; id?: string }>; toolCallId?: string }>;
  assert.equal(JSON.stringify(after).includes('thinkingSignature'), false);
  assert.equal(after[1]!.content![0]!.id, 'c0');
  assert.equal(after[4]!.toolCallId, 'c1');
  const later = trim([...before, ...step(2)]) as typeof after;
  assert.deepEqual(
    later[5]!.content!.map((b) => b.type),
    ['thinking', 'toolCall'],
    'a message after the rejection keeps its reasoning',
  );
  assert.equal(later[6]!.toolCallId, 'c2|fc_2');
});
