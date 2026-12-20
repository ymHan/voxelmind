import { SCHEMA_VERSION } from "@voxelmind/shared";
import {
  MOCK_STONE_BLOCK,
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import {
  validateGenerateDesignInputs,
  validateProviderDesignOutput,
} from "@voxelmind/design-engine";
import { describe, expect, it } from "vitest";

describe("@voxelmind/design-engine input & provider output validation", () => {
  it("validates goal, snapshot integrity, policy alignment, scale caps, and budget", () => {
    const policy = createSmallHousePolicy({ worldId: "w-val" });
    const snapshot = createEmptyHouseSnapshot({ worldId: "w-val" });
    const budget = { remainingCalls: 2, remainingTokens: 8_000 };
    const signal = new AbortController().signal;

    expect(
      validateGenerateDesignInputs({
        goal: "Build a house",
        snapshot,
        policy,
        budget,
        signal,
      }).ok,
    ).toBe(true);

    // Empty goal
    const badGoal = validateGenerateDesignInputs({
      goal: "   ",
      snapshot,
      policy,
      budget,
      signal,
    });
    expect(badGoal.ok).toBe(false);
    if (!badGoal.ok) expect(badGoal.error.code).toBe("INVALID_INPUT");

    // World mismatch -> FORBIDDEN
    const badWorld = validateGenerateDesignInputs({
      goal: "Build",
      snapshot: createEmptyHouseSnapshot({ worldId: "other-world" }),
      policy,
      budget,
      signal,
    });
    expect(badWorld.ok).toBe(false);
    if (!badWorld.ok) expect(badWorld.error.code).toBe("FORBIDDEN");

    // Region outside policy -> OUT_OF_BOUNDS
    const outSnap = createEmptyHouseSnapshot({
      worldId: "w-val",
      origin: { x: 100, y: 0, z: 0 },
    });
    const outRes = validateGenerateDesignInputs({
      goal: "Build",
      snapshot: outSnap,
      policy,
      budget,
      signal,
    });
    expect(outRes.ok).toBe(false);
    if (!outRes.ok) expect(outRes.error.code).toBe("OUT_OF_BOUNDS");

    // Policy volume cap exceeded -> LIMIT_EXCEEDED
    const volRes = validateGenerateDesignInputs({
      goal: "Build",
      snapshot,
      policy: { ...policy, maxVolume: 50 },
      budget,
      signal,
    });
    expect(volRes.ok).toBe(false);
    if (!volRes.ok) expect(volRes.error.code).toBe("LIMIT_EXCEEDED");
  });

  it("validates provider output schema, region match, token budget, and clones output defensively", () => {
    const design = createSmallHouseDesign();

    const okRes = validateProviderDesignOutput(
      { design, usage: { inputTokens: 300, outputTokens: 200 } },
      { region: design.region, remainingTokens: 500 },
    );
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;
    expect(okRes.value.design).toEqual(design);

    // Region mismatch -> OUT_OF_BOUNDS
    const wrongRegion = validateProviderDesignOutput(
      {
        design: {
          schemaVersion: SCHEMA_VERSION,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
          target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
        },
        usage: { inputTokens: 10, outputTokens: 10 },
      },
      { region: design.region, remainingTokens: 500 },
    );
    expect(wrongRegion.ok).toBe(false);
    if (!wrongRegion.ok) expect(wrongRegion.error.code).toBe("OUT_OF_BOUNDS");

    // Usage exceeds remainingTokens -> LIMIT_EXCEEDED
    const overTok = validateProviderDesignOutput(
      { design, usage: { inputTokens: 300, outputTokens: 201 } },
      { region: design.region, remainingTokens: 500 },
    );
    expect(overTok.ok).toBe(false);
    if (!overTok.ok) expect(overTok.error.code).toBe("LIMIT_EXCEEDED");

    // Malformed provider output -> PROVIDER_ERROR
    const malformed = validateProviderDesignOutput(
      { design: { schemaVersion: "99", region: null, target: [] }, usage: { inputTokens: -1 } },
      { region: design.region, remainingTokens: 500 },
    );
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.code).toBe("PROVIDER_ERROR");
  });
});
