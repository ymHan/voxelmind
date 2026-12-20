import { createSmallHousePolicy } from "@voxelmind/test-support";
import {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  TaskModelBudgetTracker,
  resolveEffectiveModelBudget,
} from "@voxelmind/design-engine";
import { describe, expect, it } from "vitest";

describe("@voxelmind/design-engine TaskModelBudgetTracker (NFR-03)", () => {
  it("resolves effective limits as the stricter of Policy and NFR-03 defaults", () => {
    const base = createSmallHousePolicy();
    expect(resolveEffectiveModelBudget(base)).toEqual({
      maxCalls: NFR03_DEFAULT_MAX_MODEL_CALLS,
      maxTokens: NFR03_DEFAULT_MAX_TOKENS,
    });

    // Policy attempting larger limits is clamped to NFR-03 defaults
    expect(resolveEffectiveModelBudget({ ...base, maxModelCalls: 10, maxTokens: 50_000 })).toEqual({
      maxCalls: 2,
      maxTokens: 8_000,
    });

    // Policy specifying stricter limits is honored
    expect(resolveEffectiveModelBudget({ ...base, maxModelCalls: 1, maxTokens: 1_500 })).toEqual({
      maxCalls: 1,
      maxTokens: 1_500,
    });
  });

  it("enforces call count boundaries (2 -> 1 -> 0 -> 3rd attempt rejected) including failed attempts", () => {
    const tracker = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    expect(tracker.getRemainingCalls()).toBe(2);
    expect(tracker.canReserveCall().ok).toBe(true);

    // 1st call fails with confirmed usage -> consumes 1 call and tokens
    expect(tracker.recordDispatchedCall({ inputTokens: 300, outputTokens: 100 }).ok).toBe(true);
    expect(tracker.getRemainingCalls()).toBe(1);
    expect(tracker.getRemainingTokens()).toBe(7_600);
    expect(tracker.canReserveCall().ok).toBe(true);

    // 2nd call succeeds -> 0 calls remaining
    expect(tracker.recordDispatchedCall({ inputTokens: 400, outputTokens: 200 }).ok).toBe(true);
    expect(tracker.getRemainingCalls()).toBe(0);
    expect(tracker.getRemainingTokens()).toBe(7_000);

    // 3rd call attempt -> LIMIT_EXCEEDED
    const third = tracker.canReserveCall();
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error.code).toBe("LIMIT_EXCEEDED");
    }
  });

  it("enforces exact token boundaries: 7,999 ok, 8,000 ok (exhausted), 8,001 LIMIT_EXCEEDED, and pre-call reservation overflow", () => {
    // 7,999 tokens -> ok, 1 token left
    const t7999 = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    expect(t7999.recordDispatchedCall({ inputTokens: 4_000, outputTokens: 3_999 }).ok).toBe(true);
    expect(t7999.getRemainingTokens()).toBe(1);
    expect(t7999.canReserveCall({ inputTokens: 1, outputTokens: 0 }).ok).toBe(true);
    const overRes = t7999.canReserveCall({ inputTokens: 1, outputTokens: 1 });
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.error.code).toBe("LIMIT_EXCEEDED");
    }

    // 8,000 tokens -> ok, 0 left, next call blocked
    const t8000 = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    expect(t8000.recordDispatchedCall({ inputTokens: 5_000, outputTokens: 3_000 }).ok).toBe(true);
    expect(t8000.getRemainingTokens()).toBe(0);
    const after8000 = t8000.canReserveCall();
    expect(after8000.ok).toBe(false);
    if (!after8000.ok) {
      expect(after8000.error.code).toBe("LIMIT_EXCEEDED");
    }

    // 8,001 tokens -> rejected immediately with LIMIT_EXCEEDED
    const t8001 = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    const over = t8001.recordDispatchedCall({ inputTokens: 5_000, outputTokens: 3_001 });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.code).toBe("LIMIT_EXCEEDED");
    }
  });

  it("never treats unknown or malformed usage as 0 tokens and blocks all subsequent calls", () => {
    // Unknown usage on failed call -> usageUncertain = true -> blocks retry!
    const tUnknown = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    expect(tUnknown.recordDispatchedCall(undefined).ok).toBe(true);
    expect(tUnknown.isUsageUncertain()).toBe(true);
    expect(tUnknown.getRemainingCalls()).toBe(1);
    const retryAfterUnknown = tUnknown.canReserveCall();
    expect(retryAfterUnknown.ok).toBe(false);
    if (!retryAfterUnknown.ok) {
      expect(retryAfterUnknown.error.code).toBe("LIMIT_EXCEEDED");
    }

    // Malformed usage data (negative / NaN) -> PROVIDER_ERROR + usageUncertain = true
    const tBad = new TaskModelBudgetTracker({ maxCalls: 2, maxTokens: 8_000 });
    const badRes = tBad.recordDispatchedCall({ inputTokens: -10, outputTokens: 5 });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.code).toBe("PROVIDER_ERROR");
    }
    expect(tBad.isUsageUncertain()).toBe(true);
    expect(tBad.canReserveCall().ok).toBe(false);
  });

  it("tightens remaining budget immediately when policy limits shrink mid-task", () => {
    const basePolicy = createSmallHousePolicy();
    const tracker = TaskModelBudgetTracker.fromPolicy(basePolicy);
    expect(tracker.recordDispatchedCall({ inputTokens: 600, outputTokens: 400 }).ok).toBe(true);
    expect(tracker.getRemainingTokens()).toBe(7_000);

    tracker.applyPolicyLimits({ ...basePolicy, maxTokens: 1_000 });
    expect(tracker.getRemainingTokens()).toBe(0);
    expect(tracker.canReserveCall().ok).toBe(false);
  });
});
