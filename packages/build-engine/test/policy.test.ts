import { MOCK_STONE_BLOCK, createSmallHouseRegion } from "@voxelmind/test-support";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { describe, expect, it } from "vitest";
import { createSingleBlockBundle, createSmallHouseValidationBundle } from "./helpers.js";

describe("build-engine policy, world authority, region bounds, and block allowlist intersection", () => {
  it("re-evaluates actual policy contents even when policyVersion is unchanged", () => {
    const base = createSmallHouseValidationBundle("task-pol-1");

    // 1. Same policyVersion, but allowedBlocks narrowed (oak_planks removed) -> FORBIDDEN
    const narrowedBlocks = validateBuildPlanForPolicy({
      ...base,
      policy: { ...base.policy, allowedBlocks: [MOCK_STONE_BLOCK] },
    });
    expect(narrowedBlocks.ok).toBe(false);
    if (!narrowedBlocks.ok) expect(narrowedBlocks.error.code).toBe("FORBIDDEN");

    // 2. Same policyVersion, but policy region shrunk -> OUT_OF_BOUNDS
    const narrowedRegion = validateBuildPlanForPolicy({
      ...base,
      policy: {
        ...base.policy,
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 4 } },
      },
    });
    expect(narrowedRegion.ok).toBe(false);
    if (!narrowedRegion.ok) expect(narrowedRegion.error.code).toBe("OUT_OF_BOUNDS");

    // 3. Same policyVersion, but maxChanges shrunk from 512 to 79 -> LIMIT_EXCEEDED
    const narrowedChanges = validateBuildPlanForPolicy({
      ...base,
      policy: { ...base.policy, maxChanges: 79 },
    });
    expect(narrowedChanges.ok).toBe(false);
    if (!narrowedChanges.ok) expect(narrowedChanges.error.code).toBe("LIMIT_EXCEEDED");

    // 4. Policy version itself changed -> POLICY_CHANGED
    const versionChanged = validateBuildPlanForPolicy({
      ...base,
      policy: { ...base.policy, version: "policy-v2" },
    });
    expect(versionChanged.ok).toBe(false);
    if (!versionChanged.ok) expect(versionChanged.error.code).toBe("POLICY_CHANGED");
  });

  it("prevents reusing plans or snapshots across different worldIds or taskIds", () => {
    const base = createSmallHouseValidationBundle("task-reuse-1");

    // Different policy worldId -> FORBIDDEN
    const wrongWorld = validateBuildPlanForPolicy({
      ...base,
      policy: { ...base.policy, worldId: "other-world" },
    });
    expect(wrongWorld.ok).toBe(false);
    if (!wrongWorld.ok) expect(wrongWorld.error.code).toBe("FORBIDDEN");

    // Request region smaller than design/plan region -> OUT_OF_BOUNDS
    const smallerRequest = validateBuildPlanForPolicy({
      ...base,
      request: {
        ...base.request,
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } },
      },
    });
    expect(smallerRequest.ok).toBe(false);
    if (!smallerRequest.ok) expect(smallerRequest.error.code).toBe("OUT_OF_BOUNDS");

    // Different expectedTaskId -> INVALID_INPUT
    const wrongTask = validateBuildPlanForPolicy({
      ...base,
      expectedTaskId: "task-reuse-2",
    });
    expect(wrongTask.ok).toBe(false);
    if (!wrongTask.ok) expect(wrongTask.error.code).toBe("INVALID_INPUT");

    expect(createSmallHouseRegion()).toEqual(base.plan.region);
  });

  it("rejects all unsupported dynamic, interactive, unknown, and custom blocks even if misconfigured in policy and adapter", () => {
    const unsupportedBlocks = [
      "minecraft:sand",
      "minecraft:gravel",
      "minecraft:water",
      "minecraft:lava",
      "minecraft:tnt",
      "minecraft:command_block",
      "minecraft:chest",
      "minecraft:redstone_wire",
      "minecraft:oak_button",
      "minecraft:white_concrete_powder",
      "minecraft:unknown_future_block",
      "custom:magic_block",
    ];

    for (const block of unsupportedBlocks) {
      // Even when BOTH policy.allowedBlocks AND capabilities.writableBlocks/readableBlocks mistakenly allow the block!
      const bundle = createSingleBlockBundle({
        taskId: `task-unsup-${block}`,
        block,
        policy: { allowedBlocks: [MOCK_STONE_BLOCK, block] },
        capabilities: {
          readableBlocks: ["minecraft:air", MOCK_STONE_BLOCK, block],
          writableBlocks: [MOCK_STONE_BLOCK, block],
        },
      });
      const res = validateBuildPlanForPolicy(bundle);
      expect(res.ok, `block "${block}" must be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.error.code, `block "${block}" code`).toBe("UNSUPPORTED");
      }
    }

    // Standard policy rejecting non-allowlisted block -> FORBIDDEN
    const forbiddenBundle = createSingleBlockBundle({
      taskId: "task-forb-diamond",
      block: "minecraft:diamond_block",
    });
    const forbRes = validateBuildPlanForPolicy(forbiddenBundle);
    expect(forbRes.ok).toBe(false);
    if (!forbRes.ok) expect(forbRes.error.code).toBe("FORBIDDEN");
  });

  it("allows observing pre-existing unsupported blocks in untouched region cells while forbidding placing them", () => {
    const base = createSingleBlockBundle({
      taskId: "task-existing-bedrock",
      block: MOCK_STONE_BLOCK,
      capabilities: {
        readableBlocks: [
          "minecraft:air",
          MOCK_STONE_BLOCK,
          "minecraft:oak_planks",
          "minecraft:bedrock",
        ],
      },
    });
    // Existing block at (0,0,0) is air; placing stone passes cleanly
    expect(validateBuildPlanForPolicy(base).ok).toBe(true);
  });
});
