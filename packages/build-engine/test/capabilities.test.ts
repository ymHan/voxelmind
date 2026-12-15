import { MOCK_AIR_BLOCK, MOCK_OAK_PLANKS_BLOCK, MOCK_STONE_BLOCK } from "@voxelmind/test-support";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { describe, expect, it } from "vitest";
import { createSmallHouseValidationBundle } from "./helpers.js";

describe("build-engine WorldCapabilities matrix verification", () => {
  it.each([
    { conditionalWrite: true, exclusiveEditing: false, expectedOk: true },
    { conditionalWrite: false, exclusiveEditing: true, expectedOk: true },
    { conditionalWrite: true, exclusiveEditing: true, expectedOk: true },
    { conditionalWrite: false, exclusiveEditing: false, expectedOk: false },
  ])(
    "evaluates (conditionalWrite=$conditionalWrite, exclusiveEditing=$exclusiveEditing) -> ok=$expectedOk",
    ({ conditionalWrite, exclusiveEditing, expectedOk }) => {
      const bundle = createSmallHouseValidationBundle("task-cap-matrix");
      const res = validateBuildPlanForPolicy({
        ...bundle,
        capabilities: {
          ...bundle.capabilities,
          conditionalWrite,
          exclusiveEditing,
        },
      });
      expect(res.ok).toBe(expectedOk);
      if (!expectedOk && !res.ok) {
        expect(res.error.code).toBe("UNSUPPORTED");
      }
    },
  );

  it("allows unsupported roof placement when placementWithoutSupport=true and rejects when false", () => {
    const bundle = createSmallHouseValidationBundle("task-cap-support");

    expect(
      validateBuildPlanForPolicy({
        ...bundle,
        capabilities: { ...bundle.capabilities, placementWithoutSupport: true },
      }).ok,
    ).toBe(true);

    const noSupport = validateBuildPlanForPolicy({
      ...bundle,
      capabilities: { ...bundle.capabilities, placementWithoutSupport: false },
    });
    expect(noSupport.ok).toBe(false);
    if (!noSupport.ok) {
      expect(noSupport.error.code).toBe("UNSUPPORTED");
    }
  });

  it("rejects adapters that cannot read air, cannot read target blocks, or cannot write required blocks", () => {
    const bundle = createSmallHouseValidationBundle("task-cap-rw");

    // Cannot read minecraft:air
    const noAirRead = validateBuildPlanForPolicy({
      ...bundle,
      capabilities: {
        ...bundle.capabilities,
        readableBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
      },
    });
    expect(noAirRead.ok).toBe(false);
    if (!noAirRead.ok) expect(noAirRead.error.code).toBe("UNSUPPORTED");

    // Cannot read target block minecraft:oak_planks
    const noOakRead = validateBuildPlanForPolicy({
      ...bundle,
      capabilities: {
        ...bundle.capabilities,
        readableBlocks: [MOCK_AIR_BLOCK, MOCK_STONE_BLOCK],
      },
    });
    expect(noOakRead.ok).toBe(false);
    if (!noOakRead.ok) expect(noOakRead.error.code).toBe("UNSUPPORTED");

    // Cannot write required block minecraft:oak_planks
    const noOakWrite = validateBuildPlanForPolicy({
      ...bundle,
      capabilities: {
        ...bundle.capabilities,
        writableBlocks: [MOCK_STONE_BLOCK],
      },
    });
    expect(noOakWrite.ok).toBe(false);
    if (!noOakWrite.ok) expect(noOakWrite.error.code).toBe("UNSUPPORTED");
  });
});
