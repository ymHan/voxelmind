import { createDomainError, type LlmPort } from "@voxelmind/shared";
import {
  MockLlmProvider,
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { TaskModelBudgetTracker, generateDesign } from "@voxelmind/design-engine";
import { describe, expect, it } from "vitest";

describe("@voxelmind/design-engine generateDesign", () => {
  it("compresses Snapshot, invokes LlmPort with minimal data, validates output, and returns Design + TokenUsage", async () => {
    const worldId = "mock-world-1";
    const policy = createSmallHousePolicy({ worldId });
    const snapshot = createEmptyHouseSnapshot({ worldId });
    const houseDesign = createSmallHouseDesign();
    const tracker = TaskModelBudgetTracker.fromPolicy(policy);

    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: houseDesign,
          usage: { inputTokens: 450, outputTokens: 350 },
        },
      ],
    });

    const res = await generateDesign({
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      snapshot,
      policy,
      llm,
      budget: tracker.toDesignCallBudget(),
      signal: new AbortController().signal,
    });

    expect(res.ok).toBe(true);
    expect(res.callDispatched).toBe(true);
    if (!res.ok) return;

    expect(res.value.design).toEqual(houseDesign);
    expect(res.value.usage).toEqual({ inputTokens: 450, outputTokens: 350 });
    expect(res.value.worldState.defaultBlock).toBe("minecraft:air");
    expect(res.value.worldState.exceptions).toEqual([]);
    // Does not fabricate operations or BuildPlan
    expect("operations" in res.value).toBe(false);
    expect("plan" in res.value).toBe(false);

    // Minimal payload sent to LlmPort (no secrets/approvals/journal/paths)
    const sent = llm.control.getRecordedRequests()[0];
    expect(sent).toBeDefined();
    if (sent !== undefined) {
      expect(Object.keys(sent).sort()).toEqual([
        "allowedBlocks",
        "goal",
        "remainingCalls",
        "remainingTokens",
        "worldState",
      ]);
      expect(sent.allowedBlocks).toEqual(policy.allowedBlocks);
      expect(sent.remainingCalls).toBe(2);
      expect(sent.remainingTokens).toBe(8_000);
    }
  });

  it("blocks dispatch before calling LlmPort on abort, exhausted budget, usageUncertain, or reservation overflow", async () => {
    const worldId = "mock-world-1";
    const policy = createSmallHousePolicy({ worldId });
    const snapshot = createEmptyHouseSnapshot({ worldId });
    const llm = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 100, outputTokens: 100 },
      },
    });

    // 1. Pre-aborted signal -> 0 calls
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 2, remainingTokens: 8_000 },
      signal: ac.signal,
    });
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.callDispatched).toBe(false);
    if (!abortedRes.ok) expect(abortedRes.error.code).toBe("CANCELLED");

    // 2. Remaining calls = 0 -> 0 calls
    const noCalls = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 0, remainingTokens: 8_000 },
      signal: new AbortController().signal,
    });
    expect(noCalls.ok).toBe(false);
    expect(noCalls.callDispatched).toBe(false);
    if (!noCalls.ok) expect(noCalls.error.code).toBe("LIMIT_EXCEEDED");

    // 3. usageUncertain = true -> 0 calls
    const uncertain = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 1, remainingTokens: 8_000, usageUncertain: true },
      signal: new AbortController().signal,
    });
    expect(uncertain.ok).toBe(false);
    expect(uncertain.callDispatched).toBe(false);
    if (!uncertain.ok) expect(uncertain.error.code).toBe("LIMIT_EXCEEDED");

    // 4. Provider estimateReservation exceeds remainingTokens -> 0 calls
    llm.control.setReservation({ inputTokens: 5_000, outputTokens: 3_500 });
    const overReserved = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 2, remainingTokens: 8_000 },
      signal: new AbortController().signal,
    });
    expect(overReserved.ok).toBe(false);
    expect(overReserved.callDispatched).toBe(false);
    if (!overReserved.ok) expect(overReserved.error.code).toBe("LIMIT_EXCEEDED");

    expect(llm.control.getCallCount()).toBe(0);
  });

  it("propagates confirmed usage on failed call, leaves usage undefined when unknown, and safely catches thrown provider exceptions", async () => {
    const worldId = "mock-world-1";
    const policy = createSmallHousePolicy({ worldId });
    const snapshot = createEmptyHouseSnapshot({ worldId });

    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "ERROR",
          error: createDomainError("PROVIDER_ERROR", "transient 503", true),
          usage: { inputTokens: 250, outputTokens: 0 },
        },
        {
          kind: "ERROR",
          error: createDomainError("PROVIDER_ERROR", "timeout with unknown usage", true),
        },
      ],
    });

    // Error with confirmed usage
    const r1 = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 2, remainingTokens: 8_000 },
      signal: new AbortController().signal,
    });
    expect(r1.ok).toBe(false);
    expect(r1.callDispatched).toBe(true);
    if (!r1.ok) {
      expect(r1.error.code).toBe("PROVIDER_ERROR");
      expect(r1.usage).toEqual({ inputTokens: 250, outputTokens: 0 });
    }

    // Error with unknown usage -> usage is undefined (never 0)
    const r2 = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm,
      budget: { remainingCalls: 1, remainingTokens: 7_750 },
      signal: new AbortController().signal,
    });
    expect(r2.ok).toBe(false);
    expect(r2.callDispatched).toBe(true);
    if (!r2.ok) {
      expect(r2.error.code).toBe("PROVIDER_ERROR");
      expect(r2.usage).toBeUndefined();
    }

    // Throwing LlmPort -> safely caught as PROVIDER_ERROR with unknown usage
    const throwingLlm: LlmPort = {
      async generateDesign() {
        throw new Error("socket hang up");
      },
    };
    const r3 = await generateDesign({
      goal: "house",
      snapshot,
      policy,
      llm: throwingLlm,
      budget: { remainingCalls: 2, remainingTokens: 8_000 },
      signal: new AbortController().signal,
    });
    expect(r3.ok).toBe(false);
    expect(r3.callDispatched).toBe(true);
    if (!r3.ok) {
      expect(r3.error.code).toBe("PROVIDER_ERROR");
      expect(r3.usage).toBeUndefined();
    }
  });
});
