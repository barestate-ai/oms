/** Serialized bytes assumed per token. Conservative (JSON, code and base64 run 3-4 bytes per token), so a byte budget
 * derived from a token cap errs toward trimming and refusing early rather than overflowing the provider's window. */
export const BYTES_PER_TOKEN = 3;

/** Bytes the context hook never sees but the provider serializes and bills on every request: the tool schemas
 * (about 10 KB), the routing advisory on `oms` routes (up to about 12 KB) and the request envelope. The system
 * prompt is measured separately on top of this. */
export const CONTEXT_FIXED_OVERHEAD = 24 * 1024;
/** Share of the input cap the messages may fill before trimming starts, and the share trimming brings them back under.
 * Each share is capped by the absolute budget too: cap minus the measured system prompt and CONTEXT_FIXED_OVERHEAD, so
 * the proportional margin is a fallback for large caps, not the only allowance. */
export const CONTEXT_TRIM_START = 0.6;
export const CONTEXT_TRIM_TARGET = 0.4;
/** Newest tool results are sent in full while they fit; when they alone would overflow the budget they are stubbed too. */
export const CONTEXT_TRIM_KEEP = 2;
/** Encrypted reasoning is billed close to its decrypted token count, not one token per opaque byte. */
export const ENCRYPTED_REASONING_BYTES_PER_TOKEN = 56;
/** The newest assistant turns always keep replayable reasoning; older reasoning is the only reasoning cap pressure may drop. */
export const CONTEXT_REASONING_KEEP_TURNS = 16;
const REASONING_WATERMARK_BLOCK = 4;
const HARD_LIMIT_TOOL_RESULT_BLOCK = 4;

const STUB_PREFIX = '[earlier ';
type ContextMessage = { role?: string; toolName?: string; content?: unknown; details?: unknown };
const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .filter((block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text')
        .map((block) => String((block as { text?: unknown }).text ?? ''))
        .join('\n')
    : typeof content === 'string'
      ? content
      : '';

const isPiMessage = (value: unknown): value is Record<string, unknown> & { role: string; content?: unknown } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as { role?: unknown; content?: unknown };
  if (record.role === 'toolResult') return true;
  if (
    (record.role !== 'assistant' && record.role !== 'user' && record.role !== 'system') ||
    !Array.isArray(record.content)
  )
    return false;
  return record.content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      ['thinking', 'toolCall', 'text'].includes(String((block as { type?: unknown }).type)),
  );
};

/** The provider-visible Responses items a Pi transcript message becomes. Usage metadata, timestamps and readable
 * thinking text are session state, not request bytes; signed reasoning is replayed as its reasoning item. */
function piMessageToProviderItems(message: Record<string, unknown>): unknown[] {
  const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
  if (message.role === 'user' || message.role === 'system') {
    if (typeof message.content === 'string')
      return [{ type: 'message', role: message.role, content: [{ type: 'input_text', text: message.content }] }];
    const text = textOf(content);
    const unknown = content.filter((block) => block?.type !== 'text');
    return [
      ...(text ? [{ type: 'message', role: message.role, content: [{ type: 'input_text', text }] }] : []),
      ...unknown,
    ];
  }
  if (message.role === 'toolResult') {
    const unknown = content.filter((block) => block?.type !== 'text');
    return [
      {
        type: 'function_call_output',
        call_id: String(message.toolCallId ?? '').split('|')[0],
        output: textOf(content),
      },
      ...unknown,
    ];
  }
  return content.flatMap((block) => {
    if (block.type === 'thinking' && typeof block.thinkingSignature === 'string') {
      try {
        return [JSON.parse(block.thinkingSignature) as unknown];
      } catch {
        return [block];
      }
    }
    if (block.type === 'text')
      return [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: String(block.text ?? ''), annotations: [] }],
          status: 'completed',
        },
      ];
    if (block.type === 'toolCall') {
      const [callId, itemId] = String(block.id ?? '').split('|');
      return [
        {
          type: 'function_call',
          ...(itemId?.startsWith('fc_') ? { id: itemId } : {}),
          call_id: callId,
          name: block.name,
          status: 'completed',
          arguments: JSON.stringify(block.arguments),
        },
      ];
    }
    return [block];
  });
}

function providerVisibleInput(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const converted = providerVisibleInput(item);
      return isPiMessage(item) ? (converted as unknown[]) : [converted];
    });
  }
  if (!value || typeof value !== 'object') return value;
  if (isPiMessage(value)) return piMessageToProviderItems(value);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, providerVisibleInput(item)]),
  );
}

/** A copy with encrypted reasoning discounted to its billed-token cost in the caller's byte units.
 * Normal text is measured as serialized bytes (the conservative token bound); encrypted reasoning inflates by about 56 bytes per token. */
function discountedEncryptedReasoning(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => discountedEncryptedReasoning(item));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const copy = Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, discountedEncryptedReasoning(item)]),
  );
  if (record.type === 'reasoning' && typeof record.encrypted_content === 'string') {
    copy.encrypted_content = 'e'.repeat(
      Math.ceil(record.encrypted_content.length / ENCRYPTED_REASONING_BYTES_PER_TOKEN),
    );
  }
  return copy;
}

/** Serialized byte cost after correcting only provider Responses reasoning items for their measured billed-token density. */
export function serializedInputCostBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(discountedEncryptedReasoning(value)));
}

/** Serialized byte cost of Pi context messages after converting them into the provider-visible Responses items. */
export function piContextInputCostBytes(value: unknown): number {
  return serializedInputCostBytes(providerVisibleInput(value));
}

/** Bytes the provider receives: tool-result `details` (pi's read truncation copy, edit diffs) are never sent. */
const bytes = (message: ContextMessage) => piContextInputCostBytes({ ...message, details: undefined }) + 1;
const isStub = (m: ContextMessage) =>
  Array.isArray(m.content) &&
  m.content.length === 1 &&
  typeof m.content[0]?.text === 'string' &&
  m.content[0].text.startsWith(STUB_PREFIX);

type Block = { type?: string; id?: string; text?: string; textSignature?: unknown };
/** Old assistant reasoning (the encrypted reasoning items replayed on every call, often most of the context) is dropped,
 * and the provider item ids that paired tool calls with it are dropped too (`call|fc_item` becomes `call`), the way the
 * provider adapters replay a different model's messages; text loses its signature id for the same reason. */
const reasoningFree = (m: ContextMessage): boolean =>
  !Array.isArray(m.content) ||
  !(m.content as Block[]).some(
    (b) =>
      b.type === 'thinking' ||
      (b.type === 'toolCall' && b.id?.includes('|')) ||
      (b.type === 'text' && b.textSignature !== undefined),
  );
const withoutReasoning = <M extends ContextMessage>(m: M): M => {
  const content = (m.content as Block[])
    .filter((b) => b.type !== 'thinking')
    .map((b) =>
      b.type === 'toolCall' && b.id?.includes('|')
        ? { ...b, id: b.id.split('|')[0] }
        : b.type === 'text' && b.textSignature !== undefined
          ? { ...b, textSignature: undefined }
          : b,
    );
  return {
    ...m,
    content: content.length
      ? content
      : [{ type: 'text', text: '[earlier reasoning removed to fit the context limit]' }],
  };
};

/**
 * Per session: once the messages pass CONTEXT_TRIM_START of the input cap (tokens, read per call so a model switch moves it),
 * the oldest trimmable messages are shrunk, oldest first, until the messages are under CONTEXT_TRIM_TARGET: a tool result
 * becomes a one-line stub, and an assistant message loses its reasoning. Everything from the CONTEXT_TRIM_KEEP-th newest
 * tool result on is sent in full while it fits, and tool calls and their arguments are never changed. No model call is
 * made, so metering is unchanged. The trimmed count only grows, so the prompt prefix stays the same between trims.
 * Results that are already stubs (web_fetch's, which name the URL) are left as they are. When even the newest results
 * cannot fit the byte budget (cap minus the prompt, schema and envelope allowance) they are stubbed too, keeping their
 * call ids. Applied per model call only; the session transcript keeps every message.
 */
/** The messages with the given assistant messages' reasoning dropped and the results of their renamed calls renamed to match. */
function stripReasoning<M extends ContextMessage>(messages: M[], indices: Set<number>, shrunk: (m: M) => M): M[] {
  const renamed = new Set(
    [...indices].flatMap((i) =>
      messages[i]!.role === 'assistant'
        ? (messages[i]!.content as Block[]).flatMap((b) => (b.type === 'toolCall' && b.id?.includes('|') ? [b.id] : []))
        : [],
    ),
  );
  return messages.map((m, i) => {
    const sent = indices.has(i) ? shrunk(m) : m;
    const id = (sent as { toolCallId?: string }).toolCallId;
    return sent.role === 'toolResult' && id && renamed.has(id) ? { ...sent, toolCallId: id.split('|')[0] } : sent;
  });
}

/** Every assistant reasoning block removed in one stable, deterministic transform. Byte-capped forced-SSE sessions use
 * this instead of letting encrypted reasoning grow until the incremental trimmer rewrites an early prefix. Tool-call ids
 * are normalized the same way as the trimmer's reasoning removal so calls and results still pair. */
export function withoutAssistantReasoning<M extends ContextMessage>(messages: M[]): M[] {
  const indices = new Set(messages.flatMap((m, i) => (m.role === 'assistant' && !reasoningFree(m) ? [i] : [])));
  return indices.size ? stripReasoning(messages, indices, withoutReasoning) : messages;
}

export const BENCHMARK_SOFT_CONTEXT_HIGH_BYTES = 192 * 1024;
export const BENCHMARK_SOFT_CONTEXT_LOW_BYTES = 128 * 1024;

export function createContextTrimmer(
  capTokens: () => number | undefined,
  overhead: () => number = () => 0,
  /** Tool-call ids whose results are still owed to a caller verbatim — Claude Code's pending native
   * batch sends them to its MCP socket unchanged, so a stub there would make the model re-issue the
   * call, and the next result would stub again. Results without such an id are trimmed as usual. */
  pendingResults: () => ReadonlySet<string> | undefined = () => undefined,
  /** Benchmark byte caps must stay append-only for prompt-cache reuse: no proactive tool-result rewriting. */
  appendOnly = false,
  /** Optional block-stepped high/low byte watermark for append-only benchmark sessions: keeps the prefix
   * cache-identical across dozens of turns and only advances forward in one block when crossing `high`. */
  appendOnlySoftLimitBytes?: { high: number; low: number },
) {
  let trimmed = 0;
  let reasoningDrops = 0;
  let fallbackToolResultStubs = 0;
  let forget = false;
  let floor = 0;
  const trimmer = <M extends ContextMessage>(input: M[]): M[] => {
    if (forget) {
      floor = input.length;
      forget = false;
    }
    // Reasoning before the floor is never sent again (see forgetReasoning).
    const forgotten = new Set(
      input.flatMap((m, i) => (i < floor && m.role === 'assistant' && !reasoningFree(m) ? [i] : [])),
    );
    const assistantTurns = input.flatMap((m, i) => (m.role === 'assistant' ? [i] : []));
    const newestKeptAssistant =
      assistantTurns.length > CONTEXT_REASONING_KEEP_TURNS
        ? assistantTurns[assistantTurns.length - CONTEXT_REASONING_KEEP_TURNS]!
        : Number.POSITIVE_INFINITY;
    const reasoningEligible = input.flatMap((m, i) =>
      i < newestKeptAssistant && m.role === 'assistant' && !reasoningFree(m) ? [i] : [],
    );
    const applyReasoningWatermark = (source: M[]): M[] => {
      const count = Math.min(reasoningDrops, reasoningEligible.length);
      return count ? stripReasoning(source, new Set(reasoningEligible.slice(0, count)), withoutReasoning) : source;
    };
    const forgottenMessages = forgotten.size ? stripReasoning(input, forgotten, withoutReasoning) : input;
    let messages = applyReasoningWatermark(forgottenMessages);
    const tokens = capTokens();
    if (tokens === undefined) return messages === input ? input : messages;
    const capBytes = tokens * BYTES_PER_TOKEN;
    // The absolute budget leaves room for what the hook cannot see: the measured system prompt plus
    // the tool schemas, routing advisory and serialized request envelope in CONTEXT_FIXED_OVERHEAD.
    const usable = capBytes - Math.max(0, overhead());
    const start = Math.min(capBytes * CONTEXT_TRIM_START, usable);
    const target = Math.min(capBytes * CONTEXT_TRIM_TARGET, usable);
    const results = messages.flatMap((m, i) => (m.role === 'toolResult' ? [i] : []));
    const cutoff = results.length > CONTEXT_TRIM_KEEP ? results[results.length - CONTEXT_TRIM_KEEP]! : 0;
    const candidates = messages.flatMap((m, i) => (i < cutoff && m.role === 'toolResult' ? [i] : []));
    const stub = (m: M): M =>
      isStub(m)
        ? m
        : {
            ...m,
            details: undefined,
            content: [
              {
                type: 'text',
                text: `${STUB_PREFIX}${m.toolName ?? 'tool'} result removed to fit the context limit; run the tool again on a smaller range if you need it]`,
              },
            ],
          };
    const shrunk = (m: M): M => stub(m);
    const resultIndices = messages.flatMap((m, i) => (m.role === 'toolResult' ? [i] : []));
    const applyToolResultWatermark = (source: M[]): M[] => {
      const count = Math.min(fallbackToolResultStubs, resultIndices.length);
      if (!count) return source;
      const marked = new Set(resultIndices.slice(0, count));
      return source.map((message, index) => (marked.has(index) && !isStub(message) ? stub(message) : message));
    };
    if (appendOnly) {
      const applyWatermarks = (): M[] => applyToolResultWatermark(applyReasoningWatermark(forgottenMessages));
      // Both existing watermarks are part of the stable prefix. Measure after applying them; otherwise
      // an already-stubbed oversized history would keep advancing the reasoning watermark on every turn.
      messages = applyWatermarks();
      let sizes = messages.map(bytes);
      let total = sizes.reduce((a, b) => a + b, 1);
      // Correctly accounted replay normally stays under the cap. If it still cannot fit, sacrifice only
      // reasoning older than the newest assistant turns, advancing this watermark in blocks and never backward.
      while (total > usable && reasoningDrops < reasoningEligible.length) {
        reasoningDrops = Math.min(reasoningEligible.length, reasoningDrops + REASONING_WATERMARK_BLOCK);
        messages = applyWatermarks();
        sizes = messages.map(bytes);
        total = sizes.reduce((a, b) => a + b, 1);
      }
      // In long benchmark sessions, optional block-stepped hysteresis bounds quadratic cache-read
      // growth while preserving 100% prefix stability between infrequent forward-only jumps.
      const softHigh = appendOnlySoftLimitBytes ? Math.min(appendOnlySoftLimitBytes.high, usable) : undefined;
      const softLow = appendOnlySoftLimitBytes ? Math.min(appendOnlySoftLimitBytes.low, usable) : undefined;
      const maxSoftStubs = Math.max(0, resultIndices.length - CONTEXT_TRIM_KEEP);
      if (softHigh !== undefined && softLow !== undefined && total > softHigh && fallbackToolResultStubs < maxSoftStubs) {
        while (total > softLow && fallbackToolResultStubs < maxSoftStubs) {
          fallbackToolResultStubs = Math.min(maxSoftStubs, fallbackToolResultStubs + HARD_LIMIT_TOOL_RESULT_BLOCK);
          messages = applyWatermarks();
          sizes = messages.map(bytes);
          total = sizes.reduce((a, b) => a + b, 1);
        }
      }
      // Once even discounted reasoning cannot fit the serialized body, refusing the request would end
      // the run. Stub oldest tool results in forward-only blocks instead; messages before the watermark
      // never change again.
      while (total > usable && fallbackToolResultStubs < resultIndices.length) {
        fallbackToolResultStubs = Math.min(
          resultIndices.length,
          fallbackToolResultStubs + HARD_LIMIT_TOOL_RESULT_BLOCK,
        );
        messages = applyWatermarks();
        sizes = messages.map(bytes);
        total = sizes.reduce((a, b) => a + b, 1);
      }
      return messages === input ? input : messages;
    }
    let sizes = messages.map(bytes);
    const pending = pendingResults();
    let total = sizes.reduce((a, b) => a + b, 1);
    // Correctly accounted replay normally stays under the cap. If it still cannot fit, sacrifice only
    // reasoning older than the newest assistant turns, advancing this watermark in blocks and never backward.
    while (total > usable && reasoningDrops < reasoningEligible.length) {
      reasoningDrops = Math.min(reasoningEligible.length, reasoningDrops + REASONING_WATERMARK_BLOCK);
      messages = applyReasoningWatermark(forgottenMessages);
      sizes = messages.map(bytes);
      total = sizes.reduce((a, b) => a + b, 1);
    }
    const shrunkSet = new Set<number>();
    // A stub is only written where it saves bytes — a short result keeps its content rather than
    // trading it for a longer replacement.
    const shrink = (i: number) => {
      const message = messages[i]!;
      if (message.role === 'toolResult' && pending?.has((message as { toolCallId?: string }).toolCallId ?? '')) return;
      const saved = sizes[i]! - bytes(shrunk(message));
      if (saved > 0) {
        total -= saved;
        shrunkSet.add(i);
      }
    };
    for (let n = 0; n < Math.min(trimmed, candidates.length); n++) shrink(candidates[n]!);
    if (total > start) {
      while (trimmed < candidates.length && total > target) shrink(candidates[trimmed++]!);
    }
    // Even the newest results can outweigh the request budget on their own; when the message total
    // still exceeds it, stub them too, oldest first. The stub keeps the toolCallId and tells the
    // model to re-read a smaller range.
    if (total > usable) {
      for (let i = cutoff; i < messages.length && total > usable; i++) {
        if (messages[i]!.role === 'toolResult' && !isStub(messages[i]!)) shrink(i);
      }
    }
    if (shrunkSet.size === 0) return messages === input ? input : messages;
    return stripReasoning(messages, shrunkSet, shrunk);
  };
  /** After the provider rejects a request without saying why, the next call and every later one leave out the reasoning
   * of every message sent so far: a replayed reasoning item the provider no longer accepts is the one part of an
   * otherwise well-formed history it could refuse. Newer messages keep theirs. */
  return Object.assign(trimmer, {
    forgetReasoning: () => {
      forget = true;
    },
  });
}
