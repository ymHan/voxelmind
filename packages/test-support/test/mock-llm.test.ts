import {
  MODEL_WORLD_STATE_ENCODING,
  createDomainError,
  type LlmGenerateDesignInput,
} from "@voxelmind/shared";
import {
  LLM_PORT_CONFORMANCE_CASES,
  MOCK_AIR_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  MockLlmProvider,
  createDeferred,
  createTestDesign,
  createTestRegion,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

function createSampleInput(
  signal: AbortSignal = new AbortController().signal,
  overrides: Partial<LlmGenerateDesignInput> = {},
): LlmGenerateDesignInput {
  const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  return {
    goal: "Build a stone pad",
    worldState: {
      encoding: MODEL_WORLD_STATE_ENCODING,
      worldId: "mock-world-1",
      region,
      defaultBlock: MOCK_AIR_BLOCK,
      exceptions: [],
    },
    allowedBlocks: MOCK_WRITABLE_BLOCKS,
    remainingTokens: 8_000,
    remainingCalls: 2,
    signal,
    ...overrides,
  };
}

describe("MockLlmProvider", () => {
  describe("LlmPort conformance suite", () => {
    for (const testCase of LLM_PORT_CONFORMANCE_CASES) {
      it(testCase.name, async () => {
        const llm = new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createTestDesign(),
            usage: { inputTokens: 150, outputTokens: 90 },
          },
        });
        await testCase.run(llm);
      });
    }
  });

  it("returns scripted designs in deterministic order and tracks requests, calls, and token usage", async () => {
    const design = createTestDesign();
    const llm = new MockLlmProvider({
      responses: [
        { kind: "DESIGN", design, usage: { inputTokens: 200, outputTokens: 120 } },
        {
          kind: "ERROR",
          error: createDomainError("UNSUPPORTED", "Moving entities are out of scope", false),
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      ],
    });

    const r1 = await llm.generateDesign(createSampleInput());
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.value.design).toEqual(design);
      expect(r1.value.usage).toEqual({ inputTokens: 200, outputTokens: 120 });
    }

    const r2 = await llm.generateDesign(createSampleInput(undefined, { goal: "Spawn a villager" }));
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.code).toBe("UNSUPPORTED");
    }

    expect(llm.control.getCallCount()).toBe(2);
    expect(llm.control.getTotalTokenUsage()).toEqual({ inputTokens: 300, outputTokens: 140 });
    expect(llm.control.getRecordedRequests().map((req) => req.goal)).toEqual([
      "Build a stone pad",
      "Spawn a villager",
    ]);

    llm.control.reset();
    expect(llm.control.getCallCount()).toBe(0);
    expect(llm.control.getRecordedRequests()).toEqual([]);
  });

  it("rejects malformed raw model output at the LlmPort boundary without type bypasses", async () => {
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "RAW_UNTRUSTED_OUTPUT",
          rawOutput: {
            design: { schemaVersion: "999", region: "not-a-region", target: [] },
            usage: { inputTokens: 50, outputTokens: 10 },
          },
        },
      ],
    });

    const res = await llm.generateDesign(createSampleInput());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("PROVIDER_ERROR");
    }
    expect(llm.control.getCallCount()).toBe(1);
  });

  it("supports provider errors, budget exhaustion, and deterministic delayed cancellation", async () => {
    const gate = createDeferred();
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "ERROR",
          error: createDomainError("PROVIDER_ERROR", "upstream 503", true),
        },
        {
          kind: "DESIGN",
          design: createTestDesign(),
          usage: { inputTokens: 100, outputTokens: 50 },
          gate,
        },
      ],
    });

    // Budget exhausted -> 0 calls made
    const exhausted = await llm.generateDesign(createSampleInput(undefined, { remainingCalls: 0 }));
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.error.code).toBe("LIMIT_EXCEEDED");
    }
    expect(llm.control.getCallCount()).toBe(0);

    // Provider error
    const errRes = await llm.generateDesign(createSampleInput());
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error.code).toBe("PROVIDER_ERROR");
    }

    // Delayed response cancelled via AbortSignal
    const controller = new AbortController();
    const pending = llm.generateDesign(createSampleInput(controller.signal));
    controller.abort();
    gate.resolve();
    const cancelRes = await pending;
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.error.code).toBe("CANCELLED");
    }
  });
});
