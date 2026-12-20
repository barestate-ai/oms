import type { BudgetLedger } from '@oms/core';
import {
  managedReceiptUsage,
  managedReconciliationIds,
  type ManagedModelProxy,
  type UsageTotals,
} from './managed-model-proxy.ts';

export type ManagedRecoveryAction = 'retry-later' | 'start-new-task' | 'restore-gateway-access';

export interface ManagedRecoveryBlock {
  readonly dispatchId: string;
  readonly detail: string;
  readonly action: ManagedRecoveryAction;
}

export interface ManagedBudgetRecovery {
  readonly confirmed: readonly string[];
  readonly blocked: readonly ManagedRecoveryBlock[];
}

export interface ManagedBudgetRecoveryOptions {
  /** Durable budget_reserve timestamps. Missing or expired history never proves non-arrival. */
  readonly reservationTimes?: ReadonlyMap<string, number>;
  readonly now?: () => number;
}

/** Server-side settled dispatch rows are retained for 30 days; stay one day inside that contract. */
const MISSING_DISPATCH_PROOF_MS = 29 * 86_400_000;

type PhaseResolution =
  | { readonly state: 'zero' }
  | { readonly state: 'used'; readonly usage: UsageTotals }
  | { readonly state: 'blocked'; readonly detail: string; readonly action: ManagedRecoveryAction };

const phases = ['router', 'planner', 'worker'] as const;

function zeroUsage(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, spendMicroUsd: 0 };
}

function addUsage(left: UsageTotals, right: UsageTotals): UsageTotals {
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

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function untrustworthy(role: string): PhaseResolution {
  return {
    state: 'blocked',
    detail: `The managed gateway did not return a trustworthy ${role} receipt. Start a new task; OMS will not guess or clear it.`,
    action: 'start-new-task',
  };
}

function parseReceipt(
  body: unknown,
  status: string,
  expected: { dispatchId: string; logicalTurnId: string; role: (typeof phases)[number] },
): PhaseResolution {
  if (!body || typeof body !== 'object') return untrustworthy(expected.role);
  const receipt = (body as { receipt?: unknown }).receipt;
  if (!receipt || typeof receipt !== 'object') {
    if (status === 'reserved' || status === 'dispatched') {
      return {
        state: 'blocked',
        detail: `The managed ${expected.role} dispatch is still active. Wait for it to finish, then retry this checkpoint.`,
        action: 'retry-later',
      };
    }
    return untrustworthy(expected.role);
  }
  const value = receipt as Record<string, unknown>;
  if (
    value.version !== 1 ||
    value.durable !== true ||
    value.dispatchId !== expected.dispatchId ||
    value.logicalTurnId !== expected.logicalTurnId ||
    value.role !== expected.role ||
    !integer(value.attempt) ||
    value.attempt === 0 ||
    !text(value.sessionId) ||
    !text(value.provider) ||
    !text(value.modelId) ||
    !text(value.endpointId) ||
    !text(value.policyVersion)
  ) {
    return untrustworthy(expected.role);
  }
  if (value.outcome === 'unknown') {
    return {
      state: 'blocked',
      detail: `The managed gateway reports ${expected.role} usage as unknown. Start a new task; OMS will not guess or clear it.`,
      action: 'start-new-task',
    };
  }
  if (value.outcome === 'not_dispatched') {
    const usageCounters = [value.inputTokens, value.outputTokens, value.cacheReadTokens, value.cacheWriteTokens];
    if (
      status !== 'expired_not_dispatched' ||
      value.tokens !== 0 ||
      value.spendMicroUsd !== 0 ||
      usageCounters.some((counter) => counter !== undefined && counter !== 0)
    ) {
      return untrustworthy(expected.role);
    }
    return { state: 'zero' };
  }
  if (value.outcome !== 'known' || status !== 'settled') return untrustworthy(expected.role);
  const usage = managedReceiptUsage(value);
  if (!usage) return untrustworthy(expected.role);
  return { state: 'used', usage };
}

async function reconcilePhase(
  proxy: ManagedModelProxy,
  ids: ReturnType<typeof managedReconciliationIds>,
  role: (typeof phases)[number],
  signal: AbortSignal | undefined,
  missingIsProof: boolean,
): Promise<PhaseResolution> {
  const transport = proxy.fetch ?? globalThis.fetch;
  const dispatchId = ids[role];
  let response: Response;
  try {
    response = await transport(
      `${proxy.baseUrl.replace(/\/$/, '')}/api/managed/dispatches/${encodeURIComponent(dispatchId)}`,
      {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal,
        headers: { accept: 'application/json', authorization: `Bearer ${proxy.token}` },
      },
    );
  } catch {
    return {
      state: 'blocked',
      detail: 'The managed gateway could not be reached. Restore access, then retry this checkpoint.',
      action: 'restore-gateway-access',
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return untrustworthy(role);
  }
  // Admission creates the durable row before any upstream call, and these IDs are client-generated.
  // Only the admission store's exact dispatch-absence answer proves non-arrival; a missing route,
  // proxy 404, or older gateway deployment is not evidence of zero use.
  if (response.status === 404) {
    const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    const detail = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : undefined;
    if (detail?.code !== 'NOT_FOUND' || detail.message !== 'Managed dispatch not found.') return untrustworthy(role);
    if (missingIsProof) return { state: 'zero' };
    return {
      state: 'blocked',
      detail: `The managed ${role} dispatch is too old for non-arrival proof. Start a new task; OMS will not guess or clear it.`,
      action: 'start-new-task',
    };
  }
  if (!response.ok) {
    return {
      state: 'blocked',
      detail: `The managed gateway could not confirm ${role} usage (HTTP ${response.status}). Restore access, then retry this checkpoint.`,
      action: 'restore-gateway-access',
    };
  }
  const status = body && typeof body === 'object' ? (body as { status?: unknown }).status : undefined;
  if (
    status !== 'reserved' &&
    status !== 'dispatched' &&
    status !== 'settled' &&
    status !== 'unknown' &&
    status !== 'expired_not_dispatched'
  ) {
    return untrustworthy(role);
  }
  if (status === 'unknown') {
    return {
      state: 'blocked',
      detail: `The managed gateway reports ${role} usage as unknown. Start a new task; OMS will not guess or clear it.`,
      action: 'start-new-task',
    };
  }
  return parseReceipt(body, status, { dispatchId, logicalTurnId: ids.logicalTurnId, role });
}

/** Reconciles one durable local admission against the managed gateway, or explains why that is impossible. */
async function reconcileManagedDispatch(
  proxy: ManagedModelProxy,
  ledger: BudgetLedger,
  dispatchId: string,
  signal?: AbortSignal,
  missingIsProof = false,
): Promise<{ confirmed: true } | { confirmed: false; block: ManagedRecoveryBlock }> {
  const ids = managedReconciliationIds(dispatchId);
  const results = await Promise.all(phases.map((role) => reconcilePhase(proxy, ids, role, signal, missingIsProof)));
  const blocked = results.find((result) => result.state === 'blocked');
  if (blocked) {
    return {
      confirmed: false,
      block: { dispatchId, detail: blocked.detail, action: blocked.action },
    };
  }
  const [router, planner, worker] = results;
  if (router?.state === 'zero' && (planner?.state === 'used' || worker?.state === 'used')) {
    return {
      confirmed: false,
      block: {
        dispatchId,
        detail:
          'The managed gateway has downstream usage but no durable router receipt, so the control-plane charge cannot be confirmed. Start a new task; OMS will not guess or clear it.',
        action: 'start-new-task',
      },
    };
  }
  let usage = zeroUsage();
  let providerReached = false;
  for (const result of results) {
    if (result.state !== 'used') continue;
    providerReached = true;
    usage = addUsage(usage, result.usage);
  }
  const outcome = providerReached ? ('known' as const) : ('not_dispatched' as const);
  const settled = ledger.settle({
    dispatchId,
    receiptId: `managed-reconcile:${dispatchId}`,
    outcome,
    tokens: outcome === 'known' ? usage.tokens : 0,
    spendMicroUsd: outcome === 'known' ? usage.spendMicroUsd : 0,
    ...(outcome === 'known'
      ? {
          usage: {
            inputTokens: usage.input,
            outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
          },
        }
      : {}),
  });
  if (!settled.ok) {
    return {
      confirmed: false,
      block: {
        dispatchId,
        detail: `Confirmed usage could not be written to the budget journal: ${settled.message}`,
        action: 'restore-gateway-access',
      },
    };
  }
  return { confirmed: true };
}

/** Settles every marked managed admission it can prove, while leaving genuinely unresolved usage intact. */
export async function reconcileManagedBudget(
  proxy: ManagedModelProxy,
  ledger: BudgetLedger,
  signal?: AbortSignal,
  options: ManagedBudgetRecoveryOptions = {},
): Promise<ManagedBudgetRecovery> {
  const reservations = new Map(ledger.reservations().map((reservation) => [reservation.dispatchId, reservation]));
  const confirmed: string[] = [];
  const blocked: ManagedRecoveryBlock[] = [];
  const pending = ledger.snapshot().pendingDispatchIds;
  const timeout = pending.length ? AbortSignal.timeout(10_000) : undefined;
  const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const now = options.now?.() ?? Date.now();
  for (const dispatchId of pending) {
    const reservation = reservations.get(dispatchId);
    if (reservation?.provenance?.reconciliation !== 'managed-v1') {
      blocked.push({
        dispatchId,
        detail:
          'This checkpoint was written before managed dispatch identities were durable, so its provider usage cannot be matched authoritatively. Start a new task; OMS will not guess or clear it.',
        action: 'start-new-task',
      });
      continue;
    }
    const reservedAt = options.reservationTimes?.get(dispatchId);
    const missingIsProof = reservedAt !== undefined && now - reservedAt < MISSING_DISPATCH_PROOF_MS;
    const result = await reconcileManagedDispatch(proxy, ledger, dispatchId, combined, missingIsProof);
    if (result.confirmed) confirmed.push(dispatchId);
    else blocked.push(result.block);
  }
  return { confirmed, blocked };
}
