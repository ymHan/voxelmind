import { createDomainError, errFrom, ok, type WriteDispatch } from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  WORLD_PORT_CONFORMANCE_CASES,
  createDeferred,
  createTestClock,
  createTestOperation,
  createTestRegion,
} from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

describe("MockWorldAdapter", () => {
  describe("WorldPort conformance suite", () => {
    for (const testCase of WORLD_PORT_CONFORMANCE_CASES) {
      it(testCase.name, async () => {
        const world = new MockWorldAdapter();
        await testCase.run(world);
      });
    }
  });

  it("reads inclusive regions with negative coordinates, isolates worlds, and protects internal state", async () => {
    const clock = createTestClock("2026-12-15T01:00:00.000Z");
    const world = new MockWorldAdapter({
      clock,
      initialWorlds: {
        "world-a": [{ position: { x: -2, y: -1, z: 0 }, block: MOCK_STONE_BLOCK }],
        "world-b": [{ position: { x: -2, y: -1, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK }],
      },
    });

    const region = createTestRegion({ x: -2, y: -1, z: 0 }, { x: -1, y: -1, z: 0 });
    const snapA = await world.read("world-a", region, new AbortController().signal);
    const snapB = await world.read("world-b", region, new AbortController().signal);

    expect(snapA.ok).toBe(true);
    expect(snapB.ok).toBe(true);
    if (!snapA.ok || !snapB.ok) return;

    expect(snapA.value.cells).toEqual([
      { position: { x: -2, y: -1, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: -1, y: -1, z: 0 }, block: MOCK_AIR_BLOCK },
    ]);
    expect(snapB.value.cells).toEqual([
      { position: { x: -2, y: -1, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK },
      { position: { x: -1, y: -1, z: 0 }, block: MOCK_AIR_BLOCK },
    ]);

    // Mutating returned snapshot must not affect internal world state
    const mutableCells = [...snapA.value.cells];
    mutableCells[0] = { position: { x: -2, y: -1, z: 0 }, block: MOCK_AIR_BLOCK };
    expect(world.control.getBlock("world-a", { x: -2, y: -1, z: 0 })).toBe(MOCK_STONE_BLOCK);
  });

  it("supports configurable capabilities and injected read failures", async () => {
    const world = new MockWorldAdapter({
      capabilities: { placementWithoutSupport: false },
    });
    expect(world.capabilities().placementWithoutSupport).toBe(false);

    world.control.setCapabilities({ placementWithoutSupport: true });
    expect(world.capabilities().placementWithoutSupport).toBe(true);

    world.control.injectReadFailure(
      "world-a",
      createDomainError("WORLD_UNAVAILABLE", "simulated disconnect", true),
      1,
    );
    const failRes = await world.read(
      "world-a",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      new AbortController().signal,
    );
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.error.code).toBe("WORLD_UNAVAILABLE");
    }

    // One-shot failure cleared automatically on next read
    const okRes = await world.read(
      "world-a",
      createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
      new AbortController().signal,
    );
    expect(okRes.ok).toBe(true);
  });

  it("issues 0 writes when cancelled during prepare, failing before dispatch, or rejected by WriteDispatch", async () => {
    const world = new MockWorldAdapter();
    const pos = { x: 1, y: 2, z: 3 };

    // 1. Pre-write failure
    const opFail = createTestOperation({ operationId: "op-pre-fail", position: pos });
    world.control.injectWriteFault("world-a", "op-pre-fail", {
      kind: "FAIL_BEFORE_DISPATCH",
      error: createDomainError("WORLD_UNAVAILABLE", "connection lost before send", true),
    });
    const res1 = await world.apply("world-a", opFail, allowDispatch, new AbortController().signal);
    expect(res1.ok).toBe(false);
    expect(world.control.getIssuedCount("world-a")).toBe(0);

    // 2. Abort during async prepare before dispatch
    const gate = createDeferred();
    const opPrep = createTestOperation({ operationId: "op-prep-cancel", position: pos });
    world.control.injectWriteFault("world-a", "op-prep-cancel", { kind: "PREPARE_GATE", gate });
    const controller = new AbortController();
    const pendingApply = world.apply("world-a", opPrep, allowDispatch, controller.signal);
    controller.abort();
    gate.resolve();
    const res2 = await pendingApply;
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error.code).toBe("CANCELLED");
    }
    expect(world.control.getIssuedCount("world-a")).toBe(0);

    // 3. Rejection at WriteDispatch boundary
    const opDispatchReject = createTestOperation({
      operationId: "op-dispatch-reject",
      position: pos,
    });
    const res3 = await world.apply(
      "world-a",
      opDispatchReject,
      () => errFrom("POLICY_CHANGED", "policy changed before send"),
      new AbortController().signal,
    );
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.error.code).toBe("POLICY_CHANGED");
    }
    expect(world.control.getIssuedCount("world-a")).toBe(0);
    expect(world.control.getBlock("world-a", pos)).toBe(MOCK_AIR_BLOCK);
  });

  it("prevents re-issuance after UNKNOWN and supports delayed apply and closure evidence", async () => {
    const clock = createTestClock("2026-12-15T02:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const pos = { x: 0, y: 0, z: 0 };
    const op = createTestOperation({ operationId: "op-delayed", position: pos });

    world.control.injectWriteFault("world-a", "op-delayed", { kind: "DELAYED_APPLY" });
    const first = await world.apply("world-a", op, allowDispatch, new AbortController().signal);
    expect(first).toEqual(ok({ operationId: "op-delayed", outcome: "UNKNOWN" }));
    expect(world.control.getIssuedCount("world-a", "op-delayed")).toBe(1);
    expect(world.control.getBlock("world-a", pos)).toBe(MOCK_AIR_BLOCK);

    // Re-issuing same operationId must be blocked with 0 additional issues
    const retry = await world.apply("world-a", op, allowDispatch, new AbortController().signal);
    expect(retry.ok).toBe(false);
    if (!retry.ok) {
      expect(retry.error.code).toBe("WRITE_UNKNOWN");
    }
    expect(world.control.getIssuedCount("world-a", "op-delayed")).toBe(1);

    // Before closure, resolve returns PENDING / UNKNOWN
    const pendingRes = await world.resolve("world-a", "op-delayed", new AbortController().signal);
    expect(pendingRes).toEqual(
      ok({ operationId: "op-delayed", processing: "PENDING", outcome: "UNKNOWN" }),
    );

    // Delayed apply takes effect, then server closes processing
    expect(world.control.applyDelayedWrite("world-a", "op-delayed")).toBe(true);
    expect(world.control.getBlock("world-a", pos)).toBe(MOCK_STONE_BLOCK);

    clock.advanceMs(5_000);
    const closed = world.control.closeWrite("world-a", "op-delayed");
    const closedRes = await world.resolve("world-a", "op-delayed", new AbortController().signal);
    expect(closedRes.ok).toBe(true);
    if (closedRes.ok) {
      expect(closedRes.value.processing).toBe("CLOSED");
      if (closedRes.value.processing === "CLOSED") {
        expect(closedRes.value.outcome).toBe("APPLIED");
        expect(closedRes.value.worldId).toBe("world-a");
        expect(closedRes.value.closedAt).toBe(closed.closedAt);
        expect(closedRes.value.closureEvidence).toBe(closed.closureEvidence);
        expect(world.control.verifyClosureProof(closedRes.value)).toEqual({
          valid: true,
          closedAt: closed.closedAt,
          ...(closed.causalSeq !== undefined ? { causalSeq: closed.causalSeq } : {}),
          worldId: "world-a",
          operationId: "op-delayed",
        });
      }
    }
  });

  it("invalidates ownership on external edit even when external block value is identical", async () => {
    const world = new MockWorldAdapter();
    const pos = { x: 2, y: 1, z: -3 };
    const buildOp = createTestOperation({
      operationId: "build-op-1",
      position: pos,
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    });

    const applied = await world.apply(
      "world-a",
      buildOp,
      allowDispatch,
      new AbortController().signal,
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok || applied.value.outcome !== "APPLIED" || !applied.value.ownershipEvidence) {
      throw new Error("expected applied receipt with ownershipEvidence");
    }
    const evidence = applied.value.ownershipEvidence;

    const beforeEdit = await world.verifyOwnership(
      "world-a",
      buildOp,
      evidence,
      new AbortController().signal,
    );
    expect(beforeEdit).toEqual(ok({ owned: true }));

    // External actor replaces with the exact same block (minecraft:stone)
    world.control.externalEdit("world-a", pos, MOCK_STONE_BLOCK);
    expect(world.control.getBlock("world-a", pos)).toBe(MOCK_STONE_BLOCK);

    const afterEdit = await world.verifyOwnership(
      "world-a",
      buildOp,
      evidence,
      new AbortController().signal,
    );
    expect(afterEdit).toEqual(ok({ owned: false }));

    // Recovery attempt using invalidated ownershipEvidence must fail and not mutate block
    const recoveryOp = createTestOperation({
      operationId: "rec-op-1",
      position: pos,
      before: MOCK_STONE_BLOCK,
      after: MOCK_AIR_BLOCK,
      sourceOperationId: "build-op-1",
    });
    const recRes = await world.apply(
      "world-a",
      recoveryOp,
      allowDispatch,
      new AbortController().signal,
      {
        sourceTaskId: "task-1",
        sourceOperationId: "build-op-1",
        ownershipEvidence: evidence,
      },
    );
    expect(recRes.ok).toBe(false);
    if (!recRes.ok) {
      expect(recRes.error.code).toBe("OWNERSHIP_UNPROVEN");
    }
    expect(world.control.getBlock("world-a", pos)).toBe(MOCK_STONE_BLOCK);
  });
});
