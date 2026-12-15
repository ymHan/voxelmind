import {
  SCHEMA_VERSION,
  computeSnapshotHash,
  type Cell,
  type Design,
  type Region,
  type Snapshot,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  createTestPolicy,
  createTestRegion,
} from "@voxelmind/test-support";
import {
  compileBuildPlan,
  validateCompileInput,
  verifyBuildPlanIntegrity,
} from "@voxelmind/voxel-engine";
import { describe, expect, it } from "vitest";

function buildSnapshot(worldId: string, region: Region, overrides: readonly Cell[] = []): Snapshot {
  const overrideMap = new Map(
    overrides.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c.block]),
  );
  const cells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const key = `${x},${y},${z}`;
        cells.push({
          position: { x, y, z },
          block: overrideMap.get(key) ?? MOCK_AIR_BLOCK,
        });
      }
    }
  }
  return {
    worldId,
    region,
    cells,
    hash: computeSnapshotHash({ worldId, region, cells }),
    observedAt: "2026-12-15T11:00:00.000Z",
  };
}

describe("voxel-engine compileBuildPlan: basic compilation and immutability", () => {
  it("compiles single/multiple placements, omits matched cells, preserves explicit air, leaves unspecified coords untouched, and does not mutate inputs", () => {
    const region = createTestRegion({ x: -2, y: -1, z: -1 }, { x: 0, y: 0, z: 0 });
    const policy = createTestPolicy({ worldId: "mock-world-1" });
    const snapshot = buildSnapshot("mock-world-1", region, [
      { position: { x: -2, y: -1, z: -1 }, block: MOCK_STONE_BLOCK }, // already matches target
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK }, // unspecified in target -> untouched
    ]);

    const targetCells: Cell[] = [
      { position: { x: -1, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: -2, y: -1, z: -1 }, block: MOCK_STONE_BLOCK },
      { position: { x: -1, y: -1, z: -1 }, block: MOCK_AIR_BLOCK },
      { position: { x: -2, y: 0, z: -1 }, block: MOCK_STONE_BLOCK },
    ];
    const design: Design = {
      schemaVersion: SCHEMA_VERSION,
      region,
      target: targetCells,
    };

    const designBefore = structuredClone(design);
    const snapshotBefore = structuredClone(snapshot);

    const res = compileBuildPlan({ taskId: "task-basic-1", design, snapshot, policy });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const plan = res.value;
    expect(plan.kind).toBe("BUILD");
    expect(plan.target).toHaveLength(4); // all 4 explicit targets preserved (including matched & air)
    expect(plan.operations).toHaveLength(2); // only the 2 air->solid placements
    expect(plan.operations.map((op) => op.position)).toEqual([
      { x: -2, y: 0, z: -1 },
      { x: -1, y: 0, z: 0 },
    ]);
    expect(plan.operations.every((op) => op.before === MOCK_AIR_BLOCK)).toBe(true);
    expect(verifyBuildPlanIntegrity(plan).ok).toBe(true);

    // Input objects remain completely unmutated
    expect(design).toEqual(designBefore);
    expect(snapshot).toEqual(snapshotBefore);
  });

  it("produces a valid 0-operation BUILD plan when all target cells already match", () => {
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    const policy = createTestPolicy({ worldId: "mock-world-1" });
    const snapshot = buildSnapshot("mock-world-1", region, [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
    ]);
    const design: Design = {
      schemaVersion: SCHEMA_VERSION,
      region,
      target: [
        { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
      ],
    };

    const res = compileBuildPlan({ taskId: "task-noop", design, snapshot, policy });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.operations).toEqual([]);
    expect(res.value.target).toHaveLength(2);
    expect(verifyBuildPlanIntegrity(res.value).ok).toBe(true);
  });
});

describe("voxel-engine compileBuildPlan: invalid inputs and non-destructive rules", () => {
  const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  const policy = createTestPolicy({ worldId: "mock-world-1" });

  it("rejects solid replacement, solid destruction, forbidden blocks, and gravity/fluid blocks atomically", () => {
    const snapshotWithSolid = buildSnapshot("mock-world-1", region, [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
    ]);

    // Replacement: stone -> oak_planks (even if another cell is valid air->stone, whole plan is rejected)
    const replaceRes = compileBuildPlan({
      taskId: "t-replace",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region,
        target: [
          { position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
          { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
        ],
      },
      snapshot: snapshotWithSolid,
      policy,
    });
    expect(replaceRes.ok).toBe(false);
    if (!replaceRes.ok) expect(replaceRes.error.code).toBe("UNSUPPORTED");

    // Destruction: stone -> air
    const destroyRes = compileBuildPlan({
      taskId: "t-destroy",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }],
      },
      snapshot: snapshotWithSolid,
      policy,
    });
    expect(destroyRes.ok).toBe(false);
    if (!destroyRes.ok) expect(destroyRes.error.code).toBe("UNSUPPORTED");

    const emptySnap = buildSnapshot("mock-world-1", region);

    // Un-allowlisted solid block -> FORBIDDEN
    const forbiddenBlock = compileBuildPlan({
      taskId: "t-forbidden",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:diamond_block" }],
      },
      snapshot: emptySnap,
      policy,
    });
    expect(forbiddenBlock.ok).toBe(false);
    if (!forbiddenBlock.ok) expect(forbiddenBlock.error.code).toBe("FORBIDDEN");

    // Gravity, fluid, interactive, and custom unsupported blocks -> UNSUPPORTED (even if mistakenly listed in policy)
    for (const block of [
      "minecraft:sand",
      "minecraft:gravel",
      "minecraft:water",
      "minecraft:lava",
      "minecraft:oak_button",
      "minecraft:white_concrete_powder",
      "custom:magic_block",
    ]) {
      const dynamicRes = compileBuildPlan({
        taskId: `t-dyn-${block}`,
        design: {
          schemaVersion: SCHEMA_VERSION,
          region,
          target: [{ position: { x: 0, y: 0, z: 0 }, block }],
        },
        snapshot: emptySnap,
        policy: createTestPolicy({
          worldId: "mock-world-1",
          allowedBlocks: [MOCK_STONE_BLOCK, block],
        }),
      });
      expect(dynamicRes.ok).toBe(false);
      if (!dynamicRes.ok) expect(dynamicRes.error.code).toBe("UNSUPPORTED");
    }
  });

  it("rejects malformed taskId, schemaVersion, duplicates, OOB, mismatched region/world, tampered snapshot, unknown fields, and recovery refs", () => {
    const emptySnap = buildSnapshot("mock-world-1", region);
    const validDesign: Design = {
      schemaVersion: SCHEMA_VERSION,
      region,
      target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
    };

    // Empty taskId
    expect(
      compileBuildPlan({ taskId: "   ", design: validDesign, snapshot: emptySnap, policy }).ok,
    ).toBe(false);

    // Unknown field / recovery reference injection on input
    expect(
      validateCompileInput({
        taskId: "t-1",
        design: validDesign,
        snapshot: emptySnap,
        policy,
        sourceTaskId: "orig-task",
      }).ok,
    ).toBe(false);

    // Wrong schemaVersion
    expect(
      validateCompileInput({
        taskId: "t-1",
        design: { ...validDesign, schemaVersion: "2" },
        snapshot: emptySnap,
        policy,
      }).ok,
    ).toBe(false);

    // Duplicate target coords
    expect(
      compileBuildPlan({
        taskId: "t-dup",
        design: {
          schemaVersion: SCHEMA_VERSION,
          region,
          target: [
            { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
            { position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
          ],
        },
        snapshot: emptySnap,
        policy,
      }).ok,
    ).toBe(false);

    // Out-of-bounds target
    const oob = compileBuildPlan({
      taskId: "t-oob",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region,
        target: [{ position: { x: 9, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      },
      snapshot: emptySnap,
      policy,
    });
    expect(oob.ok).toBe(false);
    if (!oob.ok) expect(oob.error.code).toBe("OUT_OF_BOUNDS");

    // Design region != snapshot region
    const regionMismatch = compileBuildPlan({
      taskId: "t-reg",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
        target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      },
      snapshot: emptySnap,
      policy,
    });
    expect(regionMismatch.ok).toBe(false);
    if (!regionMismatch.ok) expect(regionMismatch.error.code).toBe("INVALID_INPUT");

    // Policy world mismatch -> FORBIDDEN
    const worldMismatch = compileBuildPlan({
      taskId: "t-world",
      design: validDesign,
      snapshot: emptySnap,
      policy: createTestPolicy({ worldId: "other-world" }),
    });
    expect(worldMismatch.ok).toBe(false);
    if (!worldMismatch.ok) expect(worldMismatch.error.code).toBe("FORBIDDEN");

    // Incomplete snapshot
    expect(
      compileBuildPlan({
        taskId: "t-missing-snap",
        design: validDesign,
        snapshot: { ...emptySnap, cells: emptySnap.cells.slice(0, 1) },
        policy,
      }).ok,
    ).toBe(false);

    // Tampered snapshot hash
    expect(
      compileBuildPlan({
        taskId: "t-bad-hash",
        design: validDesign,
        snapshot: { ...emptySnap, hash: "0".repeat(64) },
        policy,
      }).ok,
    ).toBe(false);
  });
});

describe("voxel-engine compileBuildPlan: NFR-01 and policy scale boundaries", () => {
  it("allows 512 changes and rejects 513 changes, allows axis 16/volume 4096 and rejects axis 17 or stricter policy limits", () => {
    const widePolicy = createTestPolicy({
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 31, y: 31, z: 31 }),
    });

    // 16x16x16 = 4,096 cells snapshot (axis 16, volume 4,096)
    const maxRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 15, y: 15, z: 15 });
    const maxSnap = buildSnapshot("mock-world-1", maxRegion);

    // Exactly 512 placements -> PASS
    const target512: Cell[] = maxSnap.cells
      .slice(0, 512)
      .map((c) => ({ position: c.position, block: MOCK_STONE_BLOCK }));
    const res512 = compileBuildPlan({
      taskId: "task-512",
      design: { schemaVersion: SCHEMA_VERSION, region: maxRegion, target: target512 },
      snapshot: maxSnap,
      policy: widePolicy,
    });
    expect(res512.ok).toBe(true);
    if (res512.ok) {
      expect(res512.value.operations).toHaveLength(512);
    }

    // 513 placements -> LIMIT_EXCEEDED
    const target513: Cell[] = maxSnap.cells
      .slice(0, 513)
      .map((c) => ({ position: c.position, block: MOCK_STONE_BLOCK }));
    const res513 = compileBuildPlan({
      taskId: "task-513",
      design: { schemaVersion: SCHEMA_VERSION, region: maxRegion, target: target513 },
      snapshot: maxSnap,
      policy: widePolicy,
    });
    expect(res513.ok).toBe(false);
    if (!res513.ok) expect(res513.error.code).toBe("LIMIT_EXCEEDED");

    // Axis 17 -> LIMIT_EXCEEDED
    const axis17Region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 16, y: 0, z: 0 });
    const axis17Snap = buildSnapshot("mock-world-1", axis17Region);
    const resAxis17 = compileBuildPlan({
      taskId: "task-axis-17",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region: axis17Region,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      },
      snapshot: axis17Snap,
      policy: widePolicy,
    });
    expect(resAxis17.ok).toBe(false);
    if (!resAxis17.ok) expect(resAxis17.error.code).toBe("LIMIT_EXCEEDED");

    // Stricter policy volume cap (4x4x4 = 64 > maxVolume 50) -> LIMIT_EXCEEDED
    const region64 = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 3, y: 3, z: 3 });
    const snap64 = buildSnapshot("mock-world-1", region64);
    const resSmallVol = compileBuildPlan({
      taskId: "task-small-vol",
      design: {
        schemaVersion: SCHEMA_VERSION,
        region: region64,
        target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      },
      snapshot: snap64,
      policy: createTestPolicy({ worldId: "mock-world-1", maxVolume: 50 }),
    });
    expect(resSmallVol.ok).toBe(false);
    if (!resSmallVol.ok) expect(resSmallVol.error.code).toBe("LIMIT_EXCEEDED");
  });
});
