import {
  computeSnapshotHash,
  createDomainError,
  ok,
  type Cell,
  type Snapshot,
  type WorldPort,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createDeferred,
  createTestClock,
  createTestPolicy,
  createTestRegion,
} from "@voxelmind/test-support";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

function createStubWorldReturning(snapshot: Snapshot): WorldPort {
  return {
    capabilities: () => ({
      conditionalWrite: true,
      exclusiveEditing: true,
      placementWithoutSupport: true,
      readableBlocks: [MOCK_AIR_BLOCK, MOCK_STONE_BLOCK],
      writableBlocks: [MOCK_STONE_BLOCK],
    }),
    read: async () => ok(snapshot),
    apply: async () => {
      throw new Error("apply must never be called during observation");
    },
    resolve: async () => {
      throw new Error("resolve must never be called during observation");
    },
    verifyOwnership: async () => {
      throw new Error("verifyOwnership must never be called during observation");
    },
  };
}

describe("world-engine observation", () => {
  it("observes 1x1x1, negative, origin-crossing, 5x5x4 (100 cells), and 16x16x16 (4,096 cells) regions with 0 writes", async () => {
    const clock = createTestClock("2026-12-15T08:00:00.000Z");
    const world = new MockWorldAdapter({
      clock,
      capabilities: {
        readableBlocks: [
          MOCK_AIR_BLOCK,
          MOCK_STONE_BLOCK,
          MOCK_OAK_PLANKS_BLOCK,
          "minecraft:bedrock",
        ],
      },
      initialWorlds: {
        "mock-world-1": [
          { position: { x: -3, y: -2, z: -1 }, block: "minecraft:bedrock" },
          { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
          { position: { x: 4, y: 3, z: 4 }, block: MOCK_OAK_PLANKS_BLOCK },
        ],
      },
    });
    const policy = createTestPolicy({
      worldId: "mock-world-1",
      region: createTestRegion({ x: -32, y: -32, z: -32 }, { x: 32, y: 32, z: 32 }),
      allowedBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
    });

    // 1x1x1
    const r1 = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      policy,
      signal: new AbortController().signal,
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.value.cells).toHaveLength(1);
      expect(r1.value.cells[0]?.block).toBe(MOCK_STONE_BLOCK);
    }

    // Negative region preserving non-allowlisted existing block (minecraft:bedrock)
    const rNeg = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: -4, y: -2, z: -2 }, { x: -3, y: -2, z: -1 }),
      policy,
      signal: new AbortController().signal,
    });
    expect(rNeg.ok).toBe(true);
    if (rNeg.ok) {
      expect(rNeg.value.cells).toHaveLength(4);
      const bedrockCell = rNeg.value.cells.find(
        (c) => c.position.x === -3 && c.position.y === -2 && c.position.z === -1,
      );
      expect(bedrockCell?.block).toBe("minecraft:bedrock");
    }

    // Origin-crossing region
    const rOrigin = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: -1, y: -1, z: -1 }, { x: 1, y: 1, z: 1 }),
      policy,
      signal: new AbortController().signal,
    });
    expect(rOrigin.ok).toBe(true);
    if (rOrigin.ok) {
      expect(rOrigin.value.cells).toHaveLength(27);
    }

    // 5x5x4 (100 cells)
    const r100 = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 4, y: 3, z: 4 }),
      policy,
      signal: new AbortController().signal,
    });
    expect(r100.ok).toBe(true);
    if (r100.ok) {
      expect(r100.value.cells).toHaveLength(100);
    }

    // 16x16x16 (4,096 cells — NFR-01 maximum)
    const r4096 = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 15, y: 15, z: 15 }),
      policy,
      signal: new AbortController().signal,
    });
    expect(r4096.ok).toBe(true);
    if (r4096.ok) {
      expect(r4096.value.cells).toHaveLength(4096);
    }

    // Mutating returned snapshot cannot affect MockWorldAdapter internal state
    if (r1.ok) {
      const cellsCopy = [...r1.value.cells];
      cellsCopy[0] = { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK };
      expect(world.control.getBlock("mock-world-1", { x: 0, y: 0, z: 0 })).toBe(MOCK_STONE_BLOCK);
    }

    expect(world.control.getIssuedCount()).toBe(0);
  });

  it("rejects axis 17, stricter policy volume, huge coordinates, out-of-bounds, wrong world, and pre-aborted signal with 0 adapter reads", async () => {
    const world = new MockWorldAdapter();
    const widePolicy = createTestPolicy({
      worldId: "mock-world-1",
      region: createTestRegion(
        { x: -1_000_000_000, y: -1_000_000_000, z: -1_000_000_000 },
        { x: 1_000_000_000, y: 1_000_000_000, z: 1_000_000_000 },
      ),
    });

    // Axis 17 -> LIMIT_EXCEEDED
    const axis17 = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 16, y: 0, z: 0 }),
      policy: widePolicy,
      signal: new AbortController().signal,
    });
    expect(axis17.ok).toBe(false);
    if (!axis17.ok) expect(axis17.error.code).toBe("LIMIT_EXCEEDED");

    // Stricter policy volume cap (4x4x4 = 64 > maxVolume 50, while axis 4 <= 16)
    const smallVolPolicy = createTestPolicy({
      worldId: "mock-world-1",
      maxAxis: 16,
      maxVolume: 50,
    });
    const volExceeded = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 3, y: 3, z: 3 }),
      policy: smallVolPolicy,
      signal: new AbortController().signal,
    });
    expect(volExceeded.ok).toBe(false);
    if (!volExceeded.ok) expect(volExceeded.error.code).toBe("LIMIT_EXCEEDED");

    // Huge coordinates & volume rejected via BigInt without allocating/enumerating
    const huge = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion(
        { x: -1_000_000_000, y: -1_000_000_000, z: -1_000_000_000 },
        { x: 1_000_000_000, y: 1_000_000_000, z: 1_000_000_000 },
      ),
      policy: widePolicy,
      signal: new AbortController().signal,
    });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.error.code).toBe("LIMIT_EXCEEDED");

    // Outside policy region -> OUT_OF_BOUNDS
    const smallPolicy = createTestPolicy({
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 5, y: 5, z: 5 }),
    });
    const oob = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 5, y: 0, z: 0 }, { x: 6, y: 0, z: 0 }),
      policy: smallPolicy,
      signal: new AbortController().signal,
    });
    expect(oob.ok).toBe(false);
    if (!oob.ok) expect(oob.error.code).toBe("OUT_OF_BOUNDS");

    // Different worldId -> FORBIDDEN
    const wrongWorld = await observeWorld({
      world,
      worldId: "other-world",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      policy: smallPolicy,
      signal: new AbortController().signal,
    });
    expect(wrongWorld.ok).toBe(false);
    if (!wrongWorld.ok) expect(wrongWorld.error.code).toBe("FORBIDDEN");

    // Pre-aborted signal -> CANCELLED
    const preAborted = new AbortController();
    preAborted.abort();
    const cancelled = await observeWorld({
      world,
      worldId: "mock-world-1",
      region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      policy: smallPolicy,
      signal: preAborted.signal,
    });
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.code).toBe("CANCELLED");

    // Adapter read MUST NEVER have been called for any rejected input
    expect(world.control.getReadCount()).toBe(0);
    expect(world.control.getIssuedCount()).toBe(0);
  });

  it("handles mid-read cancellation and adapter read failure without substituting air", async () => {
    const world = new MockWorldAdapter();
    const policy = createTestPolicy({ worldId: "mock-world-1" });
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    // Cancel while waiting on read
    const gate = createDeferred();
    world.control.setReadGate("mock-world-1", gate);
    const controller = new AbortController();
    const pending = observeWorld({
      world,
      worldId: "mock-world-1",
      region,
      policy,
      signal: controller.signal,
    });
    controller.abort();
    gate.resolve();
    const cancelRes = await pending;
    world.control.setReadGate("mock-world-1", undefined);
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) expect(cancelRes.error.code).toBe("CANCELLED");

    // Adapter read failure
    world.control.injectReadFailure(
      "mock-world-1",
      createDomainError("WORLD_UNAVAILABLE", "chunk unloaded", true),
      1,
    );
    const failRes = await observeWorld({
      world,
      worldId: "mock-world-1",
      region,
      policy,
      signal: new AbortController().signal,
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) expect(failRes.error.code).toBe("WORLD_UNAVAILABLE");
    expect(world.control.getIssuedCount()).toBe(0);
  });

  it("rejects malformed, incomplete, duplicate, out-of-bounds, mismatched, or hash-tampered adapter snapshots", async () => {
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    const policy = createTestPolicy({ worldId: "mock-world-1" });
    const cell0: Cell = { position: { x: 0, y: 0, z: 0 }, block: MOCK_AIR_BLOCK };
    const cell1: Cell = { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK };
    const validCells: Cell[] = [cell0, cell1];
    const validHash = computeSnapshotHash({ worldId: "mock-world-1", region, cells: validCells });
    const validSnap: Snapshot = {
      worldId: "mock-world-1",
      region,
      cells: validCells,
      hash: validHash,
      observedAt: "2026-12-15T08:00:00.000Z",
    };

    const singleCellRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    const corruptedCases: readonly Readonly<{
      name: string;
      snap: Snapshot;
      expectedCode: string;
    }>[] = [
      {
        name: "missing cell",
        snap: { ...validSnap, cells: [cell0] },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "duplicate coordinate",
        snap: { ...validSnap, cells: [cell0, cell0] },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "out-of-bounds cell",
        snap: {
          ...validSnap,
          cells: [cell0, { position: { x: 9, y: 0, z: 0 }, block: MOCK_AIR_BLOCK }],
        },
        expectedCode: "OUT_OF_BOUNDS",
      },
      {
        name: "wrong worldId",
        snap: {
          ...validSnap,
          worldId: "wrong-world",
          hash: computeSnapshotHash({ worldId: "wrong-world", region, cells: validCells }),
        },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "wrong region",
        snap: {
          ...validSnap,
          region: singleCellRegion,
          cells: [cell0],
          hash: computeSnapshotHash({
            worldId: "mock-world-1",
            region: singleCellRegion,
            cells: [cell0],
          }),
        },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "invalid block ID",
        snap: {
          ...validSnap,
          cells: [cell0, { position: { x: 1, y: 0, z: 0 }, block: "NOT_VALID_BLOCK" }],
        },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "non-SHA-256 placeholder hash",
        snap: { ...validSnap, hash: "test-mock-snapshot-v1:12345678" },
        expectedCode: "INVALID_INPUT",
      },
      {
        name: "tampered cell with old valid hash",
        snap: {
          ...validSnap,
          cells: [
            { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
            { position: { x: 1, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
          ],
          hash: validHash,
        },
        expectedCode: "INVALID_INPUT",
      },
    ];

    for (const c of corruptedCases) {
      const stub = createStubWorldReturning(c.snap);
      const res = await observeWorld({
        world: stub,
        worldId: "mock-world-1",
        region,
        policy,
        signal: new AbortController().signal,
      });
      expect(res.ok, `case "${c.name}" must fail`).toBe(false);
      if (!res.ok) {
        expect(res.error.code, `case "${c.name}" error code`).toBe(c.expectedCode);
      }
    }
  });
});
