import { errFrom, isNonEmptyId, ok, type Result } from "@voxelmind/shared";
import {
  createScopedCallSignalWithScheduler,
  type MonotonicWallClock,
  type TimerScheduler,
} from "./clock.js";

/**
 * NFR-02 dedicated post-execution reconciliation reading budget defaults (M2_PLAN §6.1).
 * Completely separate from the 120s execution budget and strictly READ-ONLY (0 world writes).
 */
export const NFR02_RECONCILIATION_MAX_TOTAL_MS = 30_000 as const;
export const NFR02_RECONCILIATION_MAX_CALL_MS = 10_000 as const;

export type BudgetKind = "EXECUTION" | "RECONCILIATION";

export type BudgetSnapshot = Readonly<{
  kind: BudgetKind;
  taskId: string;
  executionId?: string;
  worldId?: string;
  startedAtUtc: string;
  startedMonoMs: number;
  deadlineMonoMs: number;
  maxTotalMs: number;
  maxCallMs: number;
  elapsedMs: number;
  remainingMs: number;
  nextCallTimeoutMs: number;
  exhausted: boolean;
}>;

export type ReconciliationBudgetReason =
  "CANCELLED" | "TIMEOUT" | "CONNECTION_FAILURE" | "RESTART_RECOVERY" | "MANUAL_INSPECTION";

export interface ReconciliationBudgetContext {
  readonly kind: "RECONCILIATION";
  readonly mode: "READ_ONLY_RECONCILIATION";
  readonly allowWorldWrites: false;
  readonly taskId: string;
  readonly worldId: string;
  readonly reason: ReconciliationBudgetReason;
  readonly startedAtUtc: string;
  readonly startedMonoMs: number;
  readonly maxTotalMs: number;
  readonly maxCallMs: number;
  readonly deadlineMonoMs: number;
  elapsedMs(): number;
  remainingMs(): number;
  nextCallTimeoutMs(): number;
  isExhausted(): boolean;
  snapshot(): BudgetSnapshot;
  /**
   * Executes a single strictly read-only reconciliation call bounded by
   * `min(maxCallMs, remainingReconciliationMs)` on the monotonic clock.
   * Handles adapters that ignore AbortSignal without leaking timers or unhandled rejections.
   */
  runReadCall<T>(
    operation: (signal: AbortSignal) => Promise<Result<T>>,
    options?: Readonly<{
      parentSignal?: AbortSignal;
      scheduler?: TimerScheduler;
      label?: string;
    }>,
  ): Promise<Result<T>>;
}

export type CreateReconciliationBudgetInput = Readonly<{
  taskId: string;
  worldId: string;
  reason: ReconciliationBudgetReason;
  clock: MonotonicWallClock;
  scheduler?: TimerScheduler;
  maxTotalMs?: number;
  maxCallMs?: number;
}>;

/**
 * Races an async port call against a monotonic TimerScheduler deadline.
 *
 * Guarantees:
 * - Fires `AbortController.abort()` at the exact deadline
 * - Prevents hanging forever if a misbehaving adapter ignores `AbortSignal`
 * - Attaches a silent catch handler to the detached promise so late rejections NEVER become
 *   unhandled Promise rejections
 * - Cleans up both timer handle and parent AbortSignal listener in `finally`
 */
export async function raceWithMonotonicCallTimeout<T>(
  params: Readonly<{
    parentSignal: AbortSignal;
    timeoutMs: number;
    scheduler: TimerScheduler;
    invoke: (signal: AbortSignal) => Promise<Result<T>>;
    timeoutMessage: string;
    cancelledMessage: string;
    throwMessage: string;
  }>,
): Promise<Result<T> & { readonly timedOut?: boolean }> {
  const {
    parentSignal,
    timeoutMs,
    scheduler,
    invoke,
    timeoutMessage,
    cancelledMessage,
    throwMessage,
  } = params;

  if (parentSignal.aborted) {
    return errFrom("CANCELLED", cancelledMessage);
  }
  if (timeoutMs <= 0) {
    return errFrom("TIMEOUT", timeoutMessage, true);
  }

  const scoped = createScopedCallSignalWithScheduler(parentSignal, timeoutMs, scheduler);
  let settled = false;
  let resolveFallback: ((val: { kind: "TIMED_OUT" } | { kind: "ABORTED" }) => void) | undefined;

  const fallbackPromise = new Promise<{ kind: "TIMED_OUT" } | { kind: "ABORTED" }>((resolve) => {
    resolveFallback = resolve;
  });

  const onScopedAbort = (): void => {
    // Allow a microtask turn so well-behaved adapters that honor AbortSignal settle first.
    queueMicrotask(() => {
      if (!settled) {
        resolveFallback?.({ kind: scoped.timedOut() ? "TIMED_OUT" : "ABORTED" });
      }
    });
  };
  scoped.signal.addEventListener("abort", onScopedAbort, { once: true });

  try {
    let callPromise: Promise<Result<T>>;
    try {
      callPromise = invoke(scoped.signal);
    } catch {
      settled = true;
      return errFrom("WORLD_UNAVAILABLE", throwMessage);
    }

    // Swallow late rejections if timeout/cancel settles before an unresponsive adapter rejects.
    callPromise.catch(() => undefined);

    const raced = await Promise.race([
      callPromise.then(
        (res) => ({ kind: "SETTLED" as const, res }),
        () => ({ kind: "THREW" as const }),
      ),
      fallbackPromise,
    ]);
    settled = true;

    if (raced.kind === "SETTLED") {
      if (parentSignal.aborted) {
        return errFrom("CANCELLED", cancelledMessage);
      }
      if (!raced.res.ok && scoped.timedOut() && raced.res.error.code === "CANCELLED") {
        return errFrom("TIMEOUT", timeoutMessage, true);
      }
      return raced.res;
    }

    if (raced.kind === "THREW") {
      if (parentSignal.aborted) {
        return errFrom("CANCELLED", cancelledMessage);
      }
      if (scoped.timedOut()) {
        return errFrom("TIMEOUT", timeoutMessage, true);
      }
      return errFrom("WORLD_UNAVAILABLE", throwMessage);
    }

    if (raced.kind === "TIMED_OUT") {
      return errFrom("TIMEOUT", timeoutMessage, true);
    }

    return errFrom("CANCELLED", cancelledMessage);
  } finally {
    settled = true;
    scoped.signal.removeEventListener("abort", onScopedAbort);
    scoped.cleanup();
  }
}

/**
 * Creates a dedicated NFR-02 post-execution reconciliation budget (max 30,000ms total,
 * max 10,000ms per read call, strictly monotonic, completely isolated from the 120s
 * execution budget, and strictly read-only).
 */
export function createReconciliationBudgetContext(
  input: CreateReconciliationBudgetInput,
): Result<ReconciliationBudgetContext> {
  if (!isNonEmptyId(input.taskId) || !isNonEmptyId(input.worldId)) {
    return errFrom("INVALID_INPUT", "Reconciliation budget requires non-empty taskId and worldId");
  }

  const rawMaxTotal = input.maxTotalMs ?? NFR02_RECONCILIATION_MAX_TOTAL_MS;
  const rawMaxCall = input.maxCallMs ?? NFR02_RECONCILIATION_MAX_CALL_MS;
  if (!Number.isSafeInteger(rawMaxTotal) || rawMaxTotal <= 0) {
    return errFrom("INVALID_INPUT", "Reconciliation maxTotalMs must be a positive safe integer");
  }
  if (!Number.isSafeInteger(rawMaxCall) || rawMaxCall <= 0) {
    return errFrom("INVALID_INPUT", "Reconciliation maxCallMs must be a positive safe integer");
  }

  // Never allow exceeding NFR-02 ceilings (30s total / 10s per call)
  const maxTotalMs = Math.min(rawMaxTotal, NFR02_RECONCILIATION_MAX_TOTAL_MS);
  const maxCallMs = Math.min(rawMaxCall, NFR02_RECONCILIATION_MAX_CALL_MS);
  const startedAtUtc = input.clock.nowIso();
  const startedMonoMs = input.clock.nowMonoMs();
  const deadlineMonoMs = startedMonoMs + maxTotalMs;

  const elapsedMs = (): number => Math.max(0, input.clock.nowMonoMs() - startedMonoMs);
  const remainingMs = (): number => Math.max(0, deadlineMonoMs - input.clock.nowMonoMs());
  const isExhausted = (): boolean => input.clock.nowMonoMs() >= deadlineMonoMs;
  const nextCallTimeoutMs = (): number => Math.min(maxCallMs, remainingMs());

  const snapshot = (): BudgetSnapshot => ({
    kind: "RECONCILIATION",
    taskId: input.taskId,
    worldId: input.worldId,
    startedAtUtc,
    startedMonoMs,
    deadlineMonoMs,
    maxTotalMs,
    maxCallMs,
    elapsedMs: elapsedMs(),
    remainingMs: remainingMs(),
    nextCallTimeoutMs: nextCallTimeoutMs(),
    exhausted: isExhausted(),
  });

  const defaultScheduler: TimerScheduler = input.scheduler ?? {
    schedule(delayMs, callback) {
      const t = setTimeout(callback, Math.max(0, Math.floor(delayMs)));
      t.unref?.();
      let cancelled = false;
      return {
        cancel() {
          if (!cancelled) {
            cancelled = true;
            clearTimeout(t);
          }
        },
      };
    },
  };

  return ok({
    kind: "RECONCILIATION",
    mode: "READ_ONLY_RECONCILIATION",
    allowWorldWrites: false,
    taskId: input.taskId,
    worldId: input.worldId,
    reason: input.reason,
    startedAtUtc,
    startedMonoMs,
    maxTotalMs,
    maxCallMs,
    deadlineMonoMs,
    elapsedMs,
    remainingMs,
    nextCallTimeoutMs,
    isExhausted,
    snapshot,
    async runReadCall<T>(
      operation: (signal: AbortSignal) => Promise<Result<T>>,
      options?: Readonly<{
        parentSignal?: AbortSignal;
        scheduler?: TimerScheduler;
        label?: string;
      }>,
    ): Promise<Result<T>> {
      const parentSignal = options?.parentSignal ?? new AbortController().signal;
      const scheduler = options?.scheduler ?? defaultScheduler;
      const label = options?.label ?? "reconciliation read";

      if (parentSignal.aborted) {
        return errFrom("CANCELLED", `Reconciliation call "${label}" cancelled`);
      }
      if (isExhausted()) {
        return errFrom(
          "TIMEOUT",
          `Reconciliation budget (${maxTotalMs}ms) exhausted before "${label}"`,
          false,
        );
      }
      const callTimeoutMs = nextCallTimeoutMs();
      if (callTimeoutMs <= 0) {
        return errFrom("TIMEOUT", `No reconciliation budget remaining for "${label}"`, false);
      }

      return raceWithMonotonicCallTimeout({
        parentSignal,
        timeoutMs: callTimeoutMs,
        scheduler,
        invoke: operation,
        timeoutMessage: `Reconciliation call "${label}" exceeded call timeout (${callTimeoutMs}ms)`,
        cancelledMessage: `Reconciliation call "${label}" cancelled`,
        throwMessage: `Adapter threw an unexpected error during reconciliation "${label}"`,
      });
    },
  });
}
