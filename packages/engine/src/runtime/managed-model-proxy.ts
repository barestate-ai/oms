import { randomUUID } from 'node:crypto';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';

const SESSION_CAPS = { tokens: 10_000_000_000, spendMicroUsd: 10_000_000_000 };
// The gateway bounds routing at 5 s; this stops a stalled edge from waiting for undici's 300 s default.
const REQUEST_TIMEOUT_MS = 30_000;

function bounded(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface ManagedModelProxy {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  profile?: 'oms-pro' | 'oms-flash' | 'oms-auto';
}

interface RouteDecision {
  workerKey: string;
  plannerKey: string;
}

interface RoutedTurn {
  logicalTurnId: string;
  routeId: string;
  workerKey: string;
  plan: string;
  nextAttempt: number;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  spendMicroUsd: number;
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function receiptUsage(value: unknown): UsageTotals | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const receipt = value as Record<string, unknown>;
  if (!integer(receipt.tokens) || !integer(receipt.spendMicroUsd)) return undefined;
  const output = integer(receipt.outputTokens) ? receipt.outputTokens : 0;
  const cacheRead = integer(receipt.cacheReadTokens) ? receipt.cacheReadTokens : 0;
  const cacheWrite = integer(receipt.cacheWriteTokens) ? receipt.cacheWriteTokens : 0;
  const classified = (integer(receipt.inputTokens) ? receipt.inputTokens : 0) + output + cacheRead + cacheWrite;
  // Router receipts are spend-only in the gateway budget: their token total is zero even though
  // their raw input/output counters are disclosed. Locally those real router tokens still belong
  // in the conversation's usage partition.
  const spendOnlyRouter = receipt.role === 'router' && receipt.tokens === 0;
  if (classified > receipt.tokens && !spendOnlyRouter) return undefined;
  // A receipt may disclose only totals. Exact spend is authoritative, so assigning the
  // unclassified remainder to input is accounting-neutral and preserves the token partition.
  const tokens = spendOnlyRouter ? classified : receipt.tokens;
  const input = (integer(receipt.inputTokens) ? receipt.inputTokens : 0) + tokens - classified;
  return { input, output, cacheRead, cacheWrite, tokens, spendMicroUsd: receipt.spendMicroUsd };
}

function text(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? [String((part as { text?: unknown }).text ?? '')]
        : [],
    )
    .join('\n');
}

function advisoryContext(context: Context): Context {
  return {
    ...context,
    messages: context.messages.map((message) => {
      if (message.role !== 'system') return message;
      const copy = { ...(message as unknown as Record<string, unknown>) };
      delete copy.tools;
      delete copy.toolsAdded;
      delete copy.toolsRemoved;
      return copy as unknown as typeof message;
    }),
    tools: undefined,
  };
}

function errorMessage(model: Model<Api>, message: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'error',
    errorMessage: message,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

async function responseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error('Managed inference returned invalid JSON');
  }
  if (!response.ok) {
    const detail =
      body && typeof body === 'object' && typeof (body as { error?: { message?: unknown } }).error?.message === 'string'
        ? (body as { error: { message: string } }).error.message
        : `HTTP ${response.status}`;
    throw new Error(`Managed inference failed: ${detail}`);
  }
  return body;
}

/** Client for the managed inference session/route/dispatch boundary. It never falls back to provider keys. */
export function managedProxyStream(proxy: ManagedModelProxy, wallClockMs = 60 * 60 * 1000) {
  const transport = proxy.fetch ?? globalThis.fetch;
  const root = proxy.baseUrl.replace(/\/$/, '');
  const creationId = randomUUID();
  const localSessionId = randomUUID();
  let discovery: Promise<{ policyVersion: string; profile: string }> | undefined;
  let session: Promise<{ sessionId: string }> | undefined;

  async function request(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await transport(root + path, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: bounded(signal),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${proxy.token}`,
      },
      body: JSON.stringify(body),
    });
    return responseJson(response);
  }

  function managedDiscovery(signal?: AbortSignal): Promise<{ policyVersion: string; profile: string }> {
    discovery ??= (async () => {
      const response = await transport(root + '/api/models', {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: bounded(signal),
        headers: { accept: 'application/json', authorization: `Bearer ${proxy.token}` },
      });
      const body = (await responseJson(response)) as { policyVersion?: unknown; profiles?: unknown };
      if (typeof body.policyVersion !== 'string' || !body.policyVersion) {
        throw new Error('Managed inference did not disclose its policy version');
      }
      const profiles = Array.isArray(body.profiles) ? body.profiles.filter((value) => typeof value === 'string') : [];
      return {
        policyVersion: body.policyVersion,
        profile:
          proxy.profile ??
          (profiles.includes('oms-auto') ? 'oms-auto' : ((profiles[0] as string | undefined) ?? 'oms-auto')),
      };
    })().catch((error) => {
      discovery = undefined;
      throw error;
    });
    return discovery;
  }

  function managedSession(signal?: AbortSignal, policyVersion = ''): Promise<{ sessionId: string }> {
    session ??= request(
      '/api/managed/sessions',
      {
        creationId,
        localSessionId,
        sessionCaps: { ...SESSION_CAPS, wallClockMs: Math.max(1, Math.ceil(wallClockMs)) },
        policyVersion,
      },
      signal,
    ).catch((error) => {
      session = undefined;
      throw error;
    }) as Promise<{ sessionId: string }>;
    return session;
  }

  async function openSse(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const response = await transport(root + path, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${proxy.token}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.body) {
      await responseJson(response).catch((error) => {
        throw error;
      });
      throw new Error(`Managed inference failed: HTTP ${response.status}`);
    }
    return response;
  }

  async function* envelopes(response: Response): AsyncGenerator<Record<string, unknown>> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        buffered += decoder.decode(next.value, { stream: true });
        let index: number;
        while ((index = buffered.indexOf('\n\n')) !== -1) {
          const frame = buffered.slice(0, index);
          buffered = buffered.slice(index + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n');
          if (data) yield JSON.parse(data) as Record<string, unknown>;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function dispatch(
    input: {
      sessionId: string;
      logicalTurnId: string;
      routeId: string;
      role: 'planner' | 'worker';
      modelKey: string;
      context: Context;
      outputCap: number;
      attempt: number;
      additionalUsage?: UsageTotals;
      thinkingLevel?: string;
    },
    signal: AbortSignal | undefined,
    emit?: (event: AssistantMessageEvent) => void,
  ): Promise<AssistantMessage> {
    const response = await openSse(
      '/api/managed/dispatches',
      {
        dispatchId: randomUUID(),
        sessionId: input.sessionId,
        logicalTurnId: input.logicalTurnId,
        attempt: input.attempt,
        routeId: input.routeId,
        role: input.role,
        modelKey: input.modelKey,
        context: input.context,
        outputCap: input.outputCap,
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      },
      signal,
    );
    let terminal: AssistantMessage | undefined;
    let failure = '';
    let receipt: { tokens: number; spendMicroUsd: number } | undefined;
    for await (const envelope of envelopes(response)) {
      if (envelope.type === 'receipt') {
        const value = envelope.receipt as { tokens?: unknown; spendMicroUsd?: unknown };
        if (!integer(value.tokens) || !integer(value.spendMicroUsd)) {
          failure = 'Managed inference returned untrustworthy usage';
          continue;
        }
        receipt = { tokens: value.tokens, spendMicroUsd: value.spendMicroUsd };
        continue;
      }
      if (envelope.type !== 'event') continue;
      let event = envelope.event as AssistantMessageEvent;
      if (event.type === 'done' && !receipt) {
        failure = 'Managed inference finished without a durable usage receipt';
        continue;
      }
      if (event.type === 'done' && receipt) {
        if (receipt.tokens !== event.message.usage.totalTokens) {
          failure = 'Managed inference usage does not partition its receipt';
          continue;
        }
        const additional = input.additionalUsage ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          tokens: 0,
          spendMicroUsd: 0,
        };
        event = {
          ...event,
          message: {
            ...event.message,
            usage: {
              ...event.message.usage,
              input: event.message.usage.input + additional.input,
              output: event.message.usage.output + additional.output,
              cacheRead: event.message.usage.cacheRead + additional.cacheRead,
              cacheWrite: event.message.usage.cacheWrite + additional.cacheWrite,
              totalTokens: event.message.usage.totalTokens + additional.tokens,
              exactTokens: event.message.usage.totalTokens + additional.tokens,
              exactSpendMicroUsd: additional.spendMicroUsd + receipt.spendMicroUsd,
            } as typeof event.message.usage,
          },
        };
      }
      emit?.(event);
      if (event.type === 'done') terminal = event.message;
      if (event.type === 'error') failure = event.error.errorMessage || 'Managed inference failed';
    }
    if (terminal && receipt) return terminal;
    throw new Error(failure || 'Managed inference ended without a terminal event');
  }

  // One route per user turn: the gateway pins the routed worker and authorizes later attempts on that route.
  let turn: (RoutedTurn & { key: string }) | undefined;

  return function streamManaged(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
    const output = createAssistantMessageEventStream();
    void (async () => {
      const signal = options?.signal;
      const discovery = await managedDiscovery(signal);
      const current = await managedSession(signal, discovery.policyVersion);
      const latestUser = [...context.messages].reverse().find((message) => message.role === 'user');
      const key = latestUser && JSON.stringify([latestUser.timestamp, text(latestUser)]);
      const cached = key && turn?.key === key ? turn : undefined;
      // A failed or incomplete worker step blocks its route at the gateway, so only a completed step re-arms the cache.
      turn = undefined;
      let step: RoutedTurn | undefined = cached;
      let additionalUsage: UsageTotals | undefined;
      const outputCap = Math.max(1, options?.maxTokens ?? model.maxTokens ?? 4096);
      if (!step) {
        const logicalTurnId = randomUUID();
        const route = (await request(
          '/api/managed/routes',
          {
            dispatchId: randomUUID(),
            sessionId: current.sessionId,
            logicalTurnId,
            attempt: 1,
            profile: discovery.profile as 'oms-pro' | 'oms-flash' | 'oms-auto',
            state: { request: text(latestUser) || 'Continue the current task.' },
            policyVersion: discovery.policyVersion,
          },
          signal,
        )) as {
          routeId: string;
          decision: RouteDecision;
          routerReceipt: { tokens: number; spendMicroUsd: number };
        };
        additionalUsage = receiptUsage(route.routerReceipt);
        if (!additionalUsage) throw new Error('Managed routing returned untrustworthy usage');
        let attempt = 1;
        let plan = '';
        if (route.decision.plannerKey !== 'none') {
          const planner = await dispatch(
            {
              sessionId: current.sessionId,
              logicalTurnId,
              routeId: route.routeId,
              role: 'planner',
              modelKey: route.decision.plannerKey,
              context: advisoryContext(context),
              outputCap: Math.min(outputCap, 4096),
              attempt: ++attempt,
              ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
            },
            signal,
          );
          const plannerUsage = planner.usage as typeof planner.usage & { exactSpendMicroUsd?: number };
          if (typeof plannerUsage.exactSpendMicroUsd !== 'number') {
            throw new Error('Managed planning returned untrustworthy usage');
          }
          additionalUsage.input += planner.usage.input;
          additionalUsage.output += planner.usage.output;
          additionalUsage.cacheRead += planner.usage.cacheRead;
          additionalUsage.cacheWrite += planner.usage.cacheWrite;
          additionalUsage.tokens += planner.usage.totalTokens;
          additionalUsage.spendMicroUsd += plannerUsage.exactSpendMicroUsd;
          plan = planner.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('\n')
            .trim();
        }
        step = {
          logicalTurnId,
          routeId: route.routeId,
          workerKey: route.decision.workerKey,
          plan,
          nextAttempt: attempt + 1,
        };
      }
      const workerContext = step.plan
        ? {
            ...context,
            messages: [
              ...context.messages,
              {
                role: 'system' as const,
                content: cached
                  ? `Keep following this managed routing plan from earlier in this turn:\n${step.plan}`
                  : `Use this managed routing plan for the next implementation step:\n${step.plan}`,
                timestamp: Date.now(),
              },
            ],
          }
        : context;
      const attempt = step.nextAttempt;
      const next = key ? { ...step, key, nextAttempt: attempt + 1 } : undefined;
      await dispatch(
        {
          sessionId: current.sessionId,
          logicalTurnId: step.logicalTurnId,
          routeId: step.routeId,
          role: 'worker',
          modelKey: step.workerKey,
          context: workerContext,
          outputCap,
          attempt,
          // Router and planner usage is charged once, on the turn's first worker step.
          ...(additionalUsage ? { additionalUsage } : {}),
          ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
        },
        signal,
        (event) => {
          // Re-arm before the caller sees done: the gateway settled this phase before sending it.
          if (event.type === 'done' && (event.reason === 'stop' || event.reason === 'toolUse')) turn = next;
          output.push(event);
        },
      );
    })().catch((error) => {
      output.push({
        type: 'error',
        reason: signalReason(options?.signal),
        error: errorMessage(model, error instanceof Error ? error.message : 'Managed inference failed'),
      });
    });
    return output;
  };
}

function signalReason(signal: AbortSignal | undefined): 'error' | 'aborted' {
  return signal?.aborted ? 'aborted' : 'error';
}
