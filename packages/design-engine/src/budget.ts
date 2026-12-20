import {
  errFrom,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  ok,
  validateTokenUsage,
  type Policy,
  type Result,
  type TokenUsage,
} from "@voxelmind/shared";

/** NFR-03 default maximum model calls per task (including failures & retries). */
export const NFR03_DEFAULT_MAX_MODEL_CALLS = 2;

/** NFR-03 provisional default maximum combined input+output tokens per task. */
export const NFR03_DEFAULT_MAX_TOKENS = 8_000;

/** NFR-04 maximum retries for transient model calls. */
export const NFR04_MAX_MODEL_RETRIES = 1;

/** NFR-04 maximum retries for transient world reads. */
export const NFR04_MAX_READ_RETRIES = 1;

export type ModelBudgetLimits = Readonly<{
  maxCalls: number;
  maxTokens: number;
}>;

export type ModelBudgetSnapshot = Readonly<{
  maxCalls: number;
  maxTokens: number;
  callsUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  totalTokensUsed: number;
  remainingCalls: number;
  remainingTokens: number;
  usageUncertain: boolean;
}>;

export type DesignCallBudgetView = Readonly<{
  remainingCalls: number;
  remainingTokens: number;
  usageUncertain?: boolean;
  reservation?: TokenUsage;
}>;

/**
 * Resolves the authoritative model budget for a task using the stricter of
 * trusted Policy limits and NFR-03 hard defaults.
 */
export function resolveEffectiveModelBudget(policy: Policy): ModelBudgetLimits {
  return {
    maxCalls: Math.min(policy.maxModelCalls, NFR03_DEFAULT_MAX_MODEL_CALLS),
    maxTokens: Math.min(policy.maxTokens, NFR03_DEFAULT_MAX_TOKENS),
  };
}

/**
 * Single authoritative per-task model call and token budget tracker.
 *
 * Guarantees:
 * - Every attempted model call (success, failure, or retry) consumes 1 call slot.
 * - Pre-call reservation (input + reserved output) is checked BEFORE dispatch.
 * - Unknown or malformed usage on ANY call marks `usageUncertain = true` (NEVER treated as 0)
 *   and blocks all subsequent model calls on this task.
 * - Dynamically tightening limits (e.g., policy change) immediately reduces remaining budget.
 */
export class TaskModelBudgetTracker {
  private maxCalls: number;
  private maxTokens: number;
  private callsUsed = 0;
  private inputTokensUsed = 0;
  private outputTokensUsed = 0;
  private usageUncertain = false;

  constructor(limits: ModelBudgetLimits) {
    if (!isPositiveSafeInteger(limits.maxCalls) || !isPositiveSafeInteger(limits.maxTokens)) {
      throw new Error("ModelBudgetLimits maxCalls and maxTokens must be positive safe integers");
    }
    this.maxCalls = limits.maxCalls;
    this.maxTokens = limits.maxTokens;
  }

  static fromPolicy(policy: Policy): TaskModelBudgetTracker {
    return new TaskModelBudgetTracker(resolveEffectiveModelBudget(policy));
  }

  getRemainingCalls(): number {
    return Math.max(0, this.maxCalls - this.callsUsed);
  }

  getTotalTokensUsed(): number {
    return this.inputTokensUsed + this.outputTokensUsed;
  }

  getRemainingTokens(): number {
    return Math.max(0, this.maxTokens - this.getTotalTokensUsed());
  }

  isUsageUncertain(): boolean {
    return this.usageUncertain;
  }

  getSnapshot(): ModelBudgetSnapshot {
    const totalTokensUsed = this.getTotalTokensUsed();
    return {
      maxCalls: this.maxCalls,
      maxTokens: this.maxTokens,
      callsUsed: this.callsUsed,
      inputTokensUsed: this.inputTokensUsed,
      outputTokensUsed: this.outputTokensUsed,
      totalTokensUsed,
      remainingCalls: this.getRemainingCalls(),
      remainingTokens: this.getRemainingTokens(),
      usageUncertain: this.usageUncertain,
    };
  }

  toDesignCallBudget(reservation?: TokenUsage): DesignCallBudgetView {
    return {
      remainingCalls: this.getRemainingCalls(),
      remainingTokens: this.getRemainingTokens(),
      usageUncertain: this.usageUncertain,
      ...(reservation !== undefined ? { reservation } : {}),
    };
  }

  /**
   * Tightens limits if policy changed to a smaller budget mid-task.
   */
  applyPolicyLimits(policy: Policy): void {
    const effective = resolveEffectiveModelBudget(policy);
    this.maxCalls = Math.min(this.maxCalls, effective.maxCalls);
    this.maxTokens = Math.min(this.maxTokens, effective.maxTokens);
  }

  /**
   * Pre-call gate verifying call count, token budget, reservation fit, and usage certainty.
   */
  canReserveCall(reservation?: TokenUsage): Result<true> {
    if (this.usageUncertain) {
      return errFrom(
        "LIMIT_EXCEEDED",
        "Previous model call token usage is unknown; refusing further model calls",
        false,
      );
    }

    const remainingCalls = this.getRemainingCalls();
    if (remainingCalls <= 0) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `Model call budget exhausted (${this.callsUsed}/${this.maxCalls} calls used)`,
        false,
      );
    }

    const remainingTokens = this.getRemainingTokens();
    if (remainingTokens <= 0) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `Model token budget exhausted (${this.getTotalTokensUsed()}/${this.maxTokens} tokens used)`,
        false,
      );
    }

    if (reservation !== undefined) {
      const resCheck = validateTokenUsage(reservation, "reservation");
      if (!resCheck.ok) {
        return resCheck;
      }
      const reservedTotal = resCheck.value.inputTokens + resCheck.value.outputTokens;
      if (reservedTotal > remainingTokens) {
        return errFrom(
          "LIMIT_EXCEEDED",
          `Reserved input+output tokens (${reservedTotal}) exceed remaining token budget (${remainingTokens})`,
          false,
        );
      }
    }

    return ok(true);
  }

  /**
   * Records a dispatched model call attempt.
   * Passing `usage: undefined` marks usage as uncertain and blocks all subsequent model calls.
   */
  recordDispatchedCall(rawUsage: unknown | undefined): Result<ModelBudgetSnapshot> {
    this.callsUsed += 1;

    if (rawUsage === undefined) {
      this.usageUncertain = true;
      return ok(this.getSnapshot());
    }

    const validUsage = validateTokenUsage(rawUsage, "usage");
    if (!validUsage.ok) {
      this.usageUncertain = true;
      return errFrom(
        "PROVIDER_ERROR",
        `Invalid token usage reported by model provider: ${validUsage.error.message}`,
        false,
      );
    }

    const callTotal = validUsage.value.inputTokens + validUsage.value.outputTokens;
    this.inputTokensUsed += validUsage.value.inputTokens;
    this.outputTokensUsed += validUsage.value.outputTokens;

    if (this.getTotalTokensUsed() > this.maxTokens) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `Model token usage (${this.getTotalTokensUsed()}, last call ${callTotal}) exceeded max token budget (${this.maxTokens})`,
        false,
      );
    }

    return ok(this.getSnapshot());
  }
}

export function validateDesignCallBudgetView(
  budget: DesignCallBudgetView,
  label = "budget",
): Result<DesignCallBudgetView> {
  if (typeof budget !== "object" || budget === null || Array.isArray(budget)) {
    return errFrom("INVALID_INPUT", `${label} must be an object`);
  }
  if (!isNonNegativeSafeInteger(budget.remainingCalls)) {
    return errFrom("INVALID_INPUT", `${label}.remainingCalls must be a non-negative integer`);
  }
  if (!isNonNegativeSafeInteger(budget.remainingTokens)) {
    return errFrom("INVALID_INPUT", `${label}.remainingTokens must be a non-negative integer`);
  }
  if (budget.usageUncertain !== undefined && typeof budget.usageUncertain !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.usageUncertain must be a boolean`);
  }
  if (budget.reservation !== undefined) {
    const resCheck = validateTokenUsage(budget.reservation, `${label}.reservation`);
    if (!resCheck.ok) {
      return resCheck;
    }
  }
  return ok(budget);
}
