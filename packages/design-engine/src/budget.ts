import {
  errFrom,
  ok,
  isNonNegativeSafeInteger,
  validateTokenUsage,
  type Result,
  type DesignCallBudgetView,
} from "@voxelmind/shared";
export {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  NFR04_MAX_MODEL_RETRIES,
  NFR04_MAX_READ_RETRIES,
  TaskModelBudgetTracker,
  resolveEffectiveModelBudget,
  type ModelBudgetLimits,
  type ModelBudgetSnapshot,
  type DesignCallBudgetView,
} from "@voxelmind/shared";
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
