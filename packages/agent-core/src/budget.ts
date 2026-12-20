import {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  NFR04_MAX_MODEL_RETRIES,
  NFR04_MAX_READ_RETRIES,
  TaskModelBudgetTracker,
  resolveEffectiveModelBudget,
} from "@voxelmind/design-engine";
import { type DomainError, type ErrorCode } from "@voxelmind/shared";

export {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  NFR04_MAX_MODEL_RETRIES,
  NFR04_MAX_READ_RETRIES,
  TaskModelBudgetTracker,
  resolveEffectiveModelBudget,
};

const NEVER_RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set([
  "INVALID_INPUT",
  "NEEDS_INPUT",
  "UNSUPPORTED",
  "OUT_OF_BOUNDS",
  "FORBIDDEN",
  "LIMIT_EXCEEDED",
  "APPROVAL_REQUIRED",
  "APPROVAL_EXPIRED",
  "APPROVAL_TIMEOUT",
  "POLICY_CHANGED",
  "REVISION_CONFLICT",
  "WORLD_QUARANTINED",
  "STALE_PLAN",
  "WORLD_CONFLICT",
  "BUSY",
  "CANCELLED",
  "WRITE_UNKNOWN",
  "JOURNAL_ERROR",
  "VERIFICATION_FAILED",
  "RECOVERY_UNAVAILABLE",
  "OWNERSHIP_UNPROVEN",
  "INTERNAL_ERROR",
]);

export type ReadRetryDecisionInput = Readonly<{
  error: DomainError;
  retriesUsed: number;
  cancelled: boolean;
  policyChanged: boolean;
}>;

/**
 * Evaluates whether a failed world read may be retried (NFR-04: max 1 retry).
 * Never relies solely on `error.retryable`.
 */
export function shouldRetryReadError(input: ReadRetryDecisionInput): boolean {
  if (input.cancelled || input.policyChanged) {
    return false;
  }
  if (input.retriesUsed >= NFR04_MAX_READ_RETRIES) {
    return false;
  }
  if (!input.error.retryable) {
    return false;
  }
  if (NEVER_RETRYABLE_CODES.has(input.error.code)) {
    return false;
  }
  return input.error.code === "WORLD_UNAVAILABLE" || input.error.code === "TIMEOUT";
}

export type ModelRetryDecisionInput = Readonly<{
  error: DomainError;
  retriesUsed: number;
  cancelled: boolean;
  policyChanged: boolean;
  budget: TaskModelBudgetTracker;
}>;

/**
 * Evaluates whether a failed model call may be retried (NFR-03 & NFR-04: max 1 retry).
 * Requires confirmed token usage (never retries if usage is unknown), remaining call/token
 * budget, no cancellation, and unchanged policy.
 */
export function shouldRetryModelError(input: ModelRetryDecisionInput): boolean {
  if (input.cancelled || input.policyChanged) {
    return false;
  }
  if (input.retriesUsed >= NFR04_MAX_MODEL_RETRIES) {
    return false;
  }
  if (!input.error.retryable) {
    return false;
  }
  if (NEVER_RETRYABLE_CODES.has(input.error.code)) {
    return false;
  }
  if (input.error.code !== "PROVIDER_ERROR" && input.error.code !== "TIMEOUT") {
    return false;
  }
  if (input.budget.isUsageUncertain()) {
    return false;
  }
  return input.budget.canReserveCall().ok;
}

export type ScopedCallSignal = Readonly<{
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}>;

/**
 * Creates a per-call AbortSignal linked to a parent cancellation signal and an optional
 * call timeout (`policy.maxCallMs`), cleaning up timers and listeners reliably.
 */
export function createScopedCallSignal(
  parentSignal: AbortSignal,
  timeoutMs: number | undefined,
): ScopedCallSignal {
  const controller = new AbortController();
  let didTimeout = false;

  const onParentAbort = (): void => {
    controller.abort(parentSignal.reason);
  };

  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort(new Error("CALL_TIMEOUT"));
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}
