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

export const MANAGED_CHECKPOINT_RECOVERY_BLOCKED = 'managed_checkpoint_recovery_blocked' as const;

/** Bounded startup refusal whose detail and next action are safe to expose through structured task events. */
export class ManagedCheckpointRecoveryBlockedError extends Error {
  readonly kind = MANAGED_CHECKPOINT_RECOVERY_BLOCKED;
  readonly detail: string;
  readonly action: ManagedRecoveryAction;

  constructor(detail: string, action: ManagedRecoveryAction) {
    super(`Saved usage is unresolved; checkpoint recovery is blocked. ${detail}`);
    this.name = 'ManagedCheckpointRecoveryBlockedError';
    this.detail = detail;
    this.action = action;
  }
}

export interface ManagedBudgetRecovery {
  readonly confirmed: readonly string[];
  readonly blocked: readonly ManagedRecoveryBlock[];
}

export interface ManagedBudgetRecoveryOptions {
  /** Durable budget_reserve timestamps used only to distinguish an unused optional planner from purged history. */
  readonly reservationTimes?: ReadonlyMap<string, number>;
  readonly now?: () => number;
}

/** Server-side settled dispatch rows are retained for 30 days; stay one day inside that contract. */
const PLANNER_ABSENCE_PROOF_MS = 29 * 86_400_000;

type PhaseResolution =
  | { readonly state: 'missing' }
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

function missingDispatch(role: string, action: ManagedRecoveryAction = 'restore-gateway-access'): PhaseResolution {
  return {
    state: 'blocked',
    detail: `The managed gateway has no durable ${role} dispatch record. The crashed request may never have reached admission, its admission may still be in flight, or this may be the wrong gateway. Restore the original gateway and retry this checkpoint; if the record remains absent, start a new task. OMS will not guess or clear it.`,
    action,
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
  // A missing row is not proof of non-arrival: the crashed request may still be ahead of durable
  // admission, or this may be a different gateway store. Phase-order receipts below decide what
  // a missing row can and cannot prove.
  if (response.status === 404) {
    const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    const detail = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : undefined;
    if (detail?.code === 'NOT_FOUND' && detail.message === 'Managed dispatch not found.') return { state: 'missing' };
    return {
      state: 'blocked',
      detail: `The managed gateway did not expose dispatch reconciliation for ${role}. Restore the original gateway, then retry this checkpoint.`,
      action: 'restore-gateway-access',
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
  missingPlannerIsProof = false,
): Promise<{ confirmed: true } | { confirmed: false; block: ManagedRecoveryBlock }> {
  const ids = managedReconciliationIds(dispatchId);
  const results = await Promise.all(phases.map((role) => reconcilePhase(proxy, ids, role, signal)));
  const blocked = results.find((result) => result.state === 'blocked');
  if (blocked) {
    return {
      confirmed: false,
      block: { dispatchId, detail: blocked.detail, action: blocked.action },
    };
  }
  const [router, planner, worker] = results as [PhaseResolution, PhaseResolution, PhaseResolution];
  const inconsistent = (detail: string) => ({
    confirmed: false as const,
    block: { dispatchId, detail, action: 'start-new-task' as const },
  });
  if (router.state === 'missing') {
    const missing = missingDispatch('router');
    if (missing.state !== 'blocked') throw new Error('unreachable');
    return { confirmed: false, block: { dispatchId, detail: missing.detail, action: missing.action } };
  }
  if (router.state === 'zero') {
    if (planner.state !== 'missing' || worker.state !== 'missing') {
      return inconsistent(
        'The managed gateway has downstream usage but an authoritative not-dispatched router receipt, so the phase history is inconsistent. Start a new task; OMS will not guess or clear it.',
      );
    }
  } else if (planner.state === 'missing') {
    if (worker.state === 'missing') {
      const missing = missingDispatch('worker');
      if (missing.state !== 'blocked') throw new Error('unreachable');
      return { confirmed: false, block: { dispatchId, detail: missing.detail, action: missing.action } };
    }
    if (!missingPlannerIsProof) {
      return inconsistent(
        'The managed planner dispatch is too old to distinguish an unused planner from purged gateway history. Start a new task; OMS will not guess or clear it.',
      );
    }
  } else if (planner.state === 'zero') {
    if (worker.state !== 'missing') {
      return inconsistent(
        'The managed gateway has worker usage after an authoritative not-dispatched planner receipt, so the phase history is inconsistent. Start a new task; OMS will not guess or clear it.',
      );
    }
  } else if (worker.state === 'missing') {
    const missing = missingDispatch('worker');
    if (missing.state !== 'blocked') throw new Error('unreachable');
    return { confirmed: false, block: { dispatchId, detail: missing.detail, action: missing.action } };
  }
  const effectivePlanner: PhaseResolution = planner.state === 'missing' ? { state: 'zero' } : planner;
  const effectiveWorker: PhaseResolution = worker.state === 'missing' ? { state: 'zero' } : worker;
  let usage = zeroUsage();
  let providerReached = false;
  for (const result of [router, effectivePlanner, effectiveWorker]) {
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
    const missingPlannerIsProof = reservedAt !== undefined && now - reservedAt < PLANNER_ABSENCE_PROOF_MS;
    const result = await reconcileManagedDispatch(proxy, ledger, dispatchId, combined, missingPlannerIsProof);
    if (result.confirmed) confirmed.push(dispatchId);
    else blocked.push(result.block);
  }
  return { confirmed, blocked };
}
