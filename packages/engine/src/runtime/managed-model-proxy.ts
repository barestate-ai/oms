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

export type ManagedDispatchOutcome = 'no_reservation' | 'not_dispatched' | 'known' | 'known_zero' | 'unknown';
export type ManagedDispatchRole = 'planner' | 'worker';

class ManagedDispatchError extends Error {
  observedUsage?: AssistantMessage['usage'];
  outcome?: ManagedDispatchOutcome;
  role?: ManagedDispatchRole;

  constructor(
    message: string,
    observedUsage?: AssistantMessage['usage'],
    outcome?: ManagedDispatchOutcome,
    role?: ManagedDispatchRole,
  ) {
    super(message);
    this.observedUsage = observedUsage;
    this.outcome = outcome;
    this.role = role;
  }
}

export interface ManagedModelProxy {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  profile?: 'oms-pro' | 'oms-flash' | 'oms-auto';
}

/** Identity the local budget ledger durably reserved before any managed request was sent. */
export interface ManagedBudgetIdentity {
  readonly dispatchId: string;
}

/** Server identities deterministically derived from the durable local admission, never reused across retries. */
export function managedReconciliationIds(dispatchId: string): {
  logicalTurnId: string;
  router: string;
  planner: string;
  worker: string;
} {
  return {
    logicalTurnId: `${dispatchId}:turn`,
    router: `${dispatchId}:router`,
    planner: `${dispatchId}:planner`,
    worker: `${dispatchId}:worker`,
  };
}

function managedBudgetIdentity(options: SimpleStreamOptions | undefined): ManagedBudgetIdentity | undefined {
  const value = (options as (SimpleStreamOptions & { omsManagedBudget?: unknown }) | undefined)?.omsManagedBudget;
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.dispatchId === 'string' ? (candidate as unknown as ManagedBudgetIdentity) : undefined;
}

interface RouteDecision {
  workerKey: string;
  plannerKey: string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  spendMicroUsd: number;
}

type ManagedErrorMessage = AssistantMessage & {
  managedDispatchOutcome?: ManagedDispatchOutcome;
  managedDispatchRole?: ManagedDispatchRole;
};

function markManagedError(error: AssistantMessage, outcome: ManagedDispatchOutcome, role: ManagedDispatchRole): void {
  (error as ManagedErrorMessage).managedDispatchOutcome = outcome;
  (error as ManagedErrorMessage).managedDispatchRole = role;
}

function usageForTotals(totals: UsageTotals): AssistantMessage['usage'] {
  return {
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    totalTokens: totals.tokens,
    exactTokens: totals.tokens,
    exactSpendMicroUsd: totals.spendMicroUsd,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  } as AssistantMessage['usage'];
}

function dispatchOutcome(
  receiptOutcome: string | undefined,
  receiptTotals: UsageTotals | undefined,
): ManagedDispatchOutcome {
  if (receiptOutcome === 'not_dispatched') return 'not_dispatched';
  if (receiptOutcome === 'known') {
    return receiptTotals &&
      receiptTotals.input + receiptTotals.output + receiptTotals.cacheRead + receiptTotals.cacheWrite === 0 &&
      receiptTotals.tokens === 0 &&
      receiptTotals.spendMicroUsd === 0
      ? 'known_zero'
      : 'known';
  }
  return 'unknown';
}

function withDispatchContext(
  error: unknown,
  role: ManagedDispatchRole,
  priorUsage: UsageTotals | undefined,
): ManagedDispatchError {
  if (error instanceof ManagedDispatchError) {
    error.role ??= role;
    error.outcome ??= 'unknown';
    if ((error.outcome === 'no_reservation' || error.outcome === 'not_dispatched') && !error.observedUsage) {
      error.observedUsage = usageForTotals(priorUsage ?? zeroUsageTotals());
    }
    return error;
  }
  return new ManagedDispatchError(
    error instanceof Error ? error.message : 'Managed inference failed',
    undefined,
    'unknown',
    role,
  );
}

function wireUsage(usage: AssistantMessage['usage']): AssistantMessage['usage'] {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cacheWrite1h === undefined ? {} : { cacheWrite1h: usage.cacheWrite1h }),
    ...(usage.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
    totalTokens: usage.totalTokens,
    cost: {
      input: usage.cost.input,
      output: usage.cost.output,
      cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite,
      total: usage.cost.total,
    },
  };
}

function wireContext(context: Context): Context {
  return {
    ...context,
    messages: context.messages.map((message) => {
      if (message.role === 'assistant') {
        return {
          role: message.role,
          content: message.content,
          api: message.api,
          provider: message.provider,
          model: message.model,
          ...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
          ...(message.responseId === undefined ? {} : { responseId: message.responseId }),
          ...(message.providerThinkingLevel === undefined
            ? {}
            : { providerThinkingLevel: message.providerThinkingLevel }),
          ...(message.thinkingLevel === undefined ? {} : { thinkingLevel: message.thinkingLevel }),
          usage: wireUsage(message.usage),
          stopReason: message.stopReason,
          ...(message.errorMessage === undefined ? {} : { errorMessage: message.errorMessage }),
          ...(message.rawStopReason === undefined ? {} : { rawStopReason: message.rawStopReason }),
          ...(message.endTurn === undefined ? {} : { endTurn: message.endTurn }),
          timestamp: message.timestamp,
          ...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
        };
      }
      if (message.role === 'toolResult') {
        return {
          role: message.role,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          content: message.content,
          ...(message.details === undefined ? {} : { details: message.details }),
          ...(message.usage === undefined ? {} : { usage: wireUsage(message.usage) }),
          ...(message.nestedCalls === undefined ? {} : { nestedCalls: message.nestedCalls }),
          isError: message.isError,
          timestamp: message.timestamp,
          ...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
        };
      }
      return message;
    }),
  };
}

function zeroUsageTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, spendMicroUsd: 0 };
}

function addUsageTotals(left: UsageTotals, right: UsageTotals): UsageTotals {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    tokens: left.tokens + right.tokens,
    spendMicroUsd: left.spendMicroUsd + right.spendMicroUsd,
  };
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function managedReceiptUsage(value: unknown): UsageTotals | undefined {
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
      signal,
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
        signal,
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
    let response: Response;
    try {
      response = await transport(root + path, {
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
    } catch (error) {
      throw new ManagedDispatchError(
        error instanceof Error ? error.message : 'Managed inference request failed',
        undefined,
        'unknown',
      );
    }
    if (!response.ok) {
      // Only a gateway-shaped JSON rejection is authoritative pre-reservation evidence. Edge/HTML
      // failures are ambiguous: the request may already have reached the worker, so they stay unknown.
      const text = await response.text();
      let body: unknown = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = {};
      }
      const detail =
        body &&
        typeof body === 'object' &&
        typeof (body as { error?: { message?: unknown } }).error?.message === 'string'
          ? (body as { error: { message: string } }).error.message
          : undefined;
      if (detail !== undefined) {
        throw new ManagedDispatchError(`Managed inference failed: ${detail}`, undefined, 'no_reservation');
      }
      throw new ManagedDispatchError(`Managed inference failed: HTTP ${response.status}`, undefined, 'unknown');
    }
    if (!response.body) {
      throw new ManagedDispatchError('Managed inference returned no event stream', undefined, 'unknown');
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
      dispatchId?: string;
      /** Prior control-plane usage to disclose when this phase fails after a receipt. */
      failureUsage?: UsageTotals;
      thinkingLevel?: string;
    },
    signal: AbortSignal | undefined,
    emit?: (event: AssistantMessageEvent) => void,
  ): Promise<AssistantMessage> {
    const response = await openSse(
      '/api/managed/dispatches',
      {
        dispatchId: input.dispatchId ?? randomUUID(),
        sessionId: input.sessionId,
        logicalTurnId: input.logicalTurnId,
        attempt: input.attempt,
        routeId: input.routeId,
        role: input.role,
        modelKey: input.modelKey,
        context: wireContext(input.context),
        outputCap: input.outputCap,
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      },
      signal,
    );
    let terminal: AssistantMessage | undefined;
    let failure = '';
    let receipt: { tokens: number | null; spendMicroUsd: number | null } | undefined;
    let receiptTotals: UsageTotals | undefined;
    let receiptOutcome: string | undefined;
    let failureObservedUsage: AssistantMessage['usage'] | undefined;
    for await (const envelope of envelopes(response)) {
      if (envelope.type === 'receipt') {
        const value = envelope.receipt as { tokens?: unknown; spendMicroUsd?: unknown; outcome?: unknown };
        const outcome = typeof value.outcome === 'string' ? value.outcome : undefined;
        if (outcome === 'unknown') {
          const measuredKeys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
          if (
            value.tokens !== null ||
            value.spendMicroUsd !== null ||
            measuredKeys.some((key) => (value as Record<string, unknown>)[key] !== undefined)
          ) {
            failure = 'Managed inference returned untrustworthy usage';
            continue;
          }
          receipt = { tokens: null, spendMicroUsd: null };
          receiptTotals = undefined;
          receiptOutcome = outcome;
          continue;
        }
        const usage = managedReceiptUsage(envelope.receipt);
        if (
          !integer(value.tokens) ||
          !integer(value.spendMicroUsd) ||
          !usage ||
          (outcome === 'not_dispatched' && (value.tokens !== 0 || value.spendMicroUsd !== 0))
        ) {
          failure = 'Managed inference returned untrustworthy usage';
          continue;
        }
        receipt = { tokens: value.tokens, spendMicroUsd: value.spendMicroUsd };
        receiptTotals = usage;
        receiptOutcome = outcome;
        continue;
      }
      if (envelope.type !== 'event') continue;
      let event = envelope.event as AssistantMessageEvent;
      if (event.type === 'done' && !receipt) {
        failure = 'Managed inference finished without a durable usage receipt';
        continue;
      }
      if (event.type === 'done' && receipt) {
        const receiptTokens = receipt.tokens;
        const receiptSpend = receipt.spendMicroUsd;
        if (receiptTokens === null || receiptSpend === null) {
          failure = 'Managed inference returned untrustworthy usage';
          continue;
        }
        if (receiptTokens !== event.message.usage.totalTokens) {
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
              exactSpendMicroUsd: additional.spendMicroUsd + receiptSpend,
            } as typeof event.message.usage,
          },
        };
      }
      if (event.type === 'error') {
        const outcome = dispatchOutcome(receiptOutcome, receiptTotals);
        markManagedError(event.error, outcome, input.role);
        if ((receiptOutcome === 'known' || receiptOutcome === 'not_dispatched') && receiptTotals) {
          const prior = input.additionalUsage ?? input.failureUsage ?? zeroUsageTotals();
          const combined = addUsageTotals(prior, receiptTotals);
          const usage = {
            ...event.error.usage,
            input: combined.input,
            output: combined.output,
            cacheRead: combined.cacheRead,
            cacheWrite: combined.cacheWrite,
            totalTokens: combined.tokens,
            exactTokens: combined.tokens,
            exactSpendMicroUsd: combined.spendMicroUsd,
          } as typeof event.error.usage & { exactTokens: number; exactSpendMicroUsd: number };
          event = { ...event, error: { ...event.error, usage } };
          (event.error as AssistantMessage & { observedUsage?: typeof usage }).observedUsage = usage;
        }
      }
      emit?.(event);
      if (event.type === 'done') terminal = event.message;
      if (event.type === 'error') {
        failure = event.error.errorMessage || 'Managed inference failed';
        failureObservedUsage = (event.error as AssistantMessage & { observedUsage?: AssistantMessage['usage'] })
          .observedUsage;
      }
    }
    if (terminal && receipt) return terminal;
    if (!failureObservedUsage && (receiptOutcome === 'known' || receiptOutcome === 'not_dispatched') && receiptTotals) {
      const prior = input.additionalUsage ?? input.failureUsage ?? zeroUsageTotals();
      failureObservedUsage = usageForTotals(addUsageTotals(prior, receiptTotals));
    }
    throw new ManagedDispatchError(
      failure || 'Managed inference ended without a terminal event',
      failureObservedUsage,
      dispatchOutcome(receiptOutcome, receiptTotals),
      input.role,
    );
  }

  return function streamManaged(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
    const output = createAssistantMessageEventStream();
    void (async () => {
      const signal = options?.signal;
      const discovery = await managedDiscovery(signal);
      const current = await managedSession(signal, discovery.policyVersion);
      const budget = managedBudgetIdentity(options);
      const recovery = budget ? managedReconciliationIds(budget.dispatchId) : undefined;
      const logicalTurnId = recovery?.logicalTurnId ?? randomUUID();
      const latestUser = [...context.messages].reverse().find((message) => message.role === 'user');
      const outputCap = Math.max(1, options?.maxTokens ?? model.maxTokens ?? 4096);
      const route = (await request(
        '/api/managed/routes',
        {
          dispatchId: recovery?.router ?? randomUUID(),
          sessionId: current.sessionId,
          logicalTurnId,
          attempt: 1,
          profile: discovery.profile as 'oms-pro' | 'oms-flash' | 'oms-auto',
          state: { request: text(latestUser) || 'Continue the current task.' },
          policyVersion: discovery.policyVersion,
          outputCap,
        },
        signal,
      )) as {
        routeId: string;
        decision: RouteDecision;
        routerReceipt: { tokens: number; spendMicroUsd: number };
      };
      const additionalUsage = managedReceiptUsage(route.routerReceipt);
      if (!additionalUsage) throw new Error('Managed routing returned untrustworthy usage');
      let attempt = 1;
      let workerContext = context;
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
            dispatchId: recovery?.planner,
            failureUsage: { ...additionalUsage },
            ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
          },
          signal,
        ).catch((error) => {
          throw withDispatchContext(error, 'planner', { ...additionalUsage });
        });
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
        const plan = planner.content
          .flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('\n')
          .trim();
        if (plan) {
          workerContext = {
            ...context,
            messages: [
              ...context.messages,
              {
                role: 'system' as const,
                content: `Use this managed routing plan for the next implementation step:\n${plan}`,
                timestamp: Date.now(),
              },
            ],
          };
        }
      }
      await dispatch(
        {
          sessionId: current.sessionId,
          logicalTurnId,
          routeId: route.routeId,
          role: 'worker',
          modelKey: route.decision.workerKey,
          context: workerContext,
          outputCap,
          attempt: ++attempt,
          dispatchId: recovery?.worker,
          additionalUsage,
          ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
        },
        signal,
        (event) => output.push(event),
      ).catch((error) => {
        throw withDispatchContext(error, 'worker', additionalUsage);
      });
    })().catch((error) => {
      const terminal = errorMessage(model, error instanceof Error ? error.message : 'Managed inference failed');
      if (error instanceof ManagedDispatchError) {
        if (error.observedUsage) {
          (terminal as AssistantMessage & { observedUsage?: AssistantMessage['usage'] }).observedUsage =
            error.observedUsage;
        }
        if (error.outcome && error.role) markManagedError(terminal, error.outcome, error.role);
      }
      output.push({
        type: 'error',
        reason: signalReason(options?.signal),
        error: terminal,
      });
    });
    return output;
  };
}

function signalReason(signal: AbortSignal | undefined): 'error' | 'aborted' {
  return signal?.aborted ? 'aborted' : 'error';
}
