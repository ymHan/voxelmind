import {
  SCHEMA_VERSION,
  computeSnapshotHash,
  ok,
  type Snapshot,
  type WorldPort,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  InMemoryJournal,
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestOperation,
  createTestPolicy,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { observeWorld } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

/**
 * Test-assembly decorator that records the genuine raw Snapshot emitted by WorldPort.read()
 * without modifying WorldEngine's defensive copy or weakening MockWorldAdapter's WeakMap check.
 */
function createObservationCaptureBridge(world: WorldPort): {
  port: WorldPort;
  getLastRawSnapshot: () => Snapshot | undefined;
} {
  let lastRaw: Snapshot | undefined;
  const port: WorldPort = {
    capabilities: () => world.capabilities(),
    read: async (worldId, region, signal) => {
      const result = await world.read(worldId, region, signal);
      if (result.ok) {
        lastRaw = result.value;
      }
      return result;
    },
    apply: (worldId, op, dispatch, signal, recovery) =>
      world.apply(worldId, op, dispatch, signal, recovery),
    resolve: (worldId, opId, signal) => world.resolve(worldId, opId, signal),
    verifyOwnership: (worldId, op, evidence, signal) =>
      world.verifyOwnership(worldId, op, evidence, signal),
  };
  return {
    port,
    getLastRawSnapshot: () => lastRaw,
  };
}

describe("Step 05 integration boundary: observeWorld() defensive copy vs WeakMap observation provenance", () => {
  it("reproduces WeakMap rejection on cloned Snapshot and resolves cleanly in test assembly without weakening provenance", async () => {
    const clock = createTestClock("2026-12-15T10:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const journal = new InMemoryJournal({
      clock,
      closureEvidenceVerifier: world.control.verifyClosureEvidence,
      observationVerifier: world.control.verifyObservation,
    });

    const worldId = "boundary-world";
    const pos = { x: 0, y: 0, z: 0 };
    const region = createTestRegion(pos, pos);
    const policy = createTestPolicy({ worldId });

    // Prepare quarantined UNKNOWN write
    const reg = await journal.register(
      { kind: "BUILD", request: createTestTaskRequest({ worldId, region }) },
      "operator-1",
      "req-boundary-1",
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const { taskId } = reg.value;
    let rev = reg.value.revision;

    const phases: readonly (readonly [
      "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
      "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
    ])[] = [
      ["CREATED", "OBSERVING"],
      ["OBSERVING", "PLANNING"],
      ["PLANNING", "VALIDATING"],
      ["VALIDATING", "AWAITING_APPROVAL"],
    ];
    for (let i = 0; i < phases.length; i += 1) {
      const pair = phases[i];
      if (pair === undefined) continue;
      const r = await journal.append(taskId, rev, {
        schemaVersion: SCHEMA_VERSION,
        eventId: `b-phase-${i}`,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      rev = r.value.revision;
    }

    const op = createTestOperation({
      operationId: `${taskId}:op-0`,
      position: pos,
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    });
    const plan = createTestBuildPlan({
      taskId,
      worldId,
      region,
      target: [{ position: pos, block: MOCK_STONE_BLOCK }],
      operations: [op],
    });
    const planRes = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: "b-plan",
      at: clock.now(),
      kind: "PLAN",
      payload: { plan },
    });
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    rev = planRes.value.revision;

    const apprRes = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: "b-appr",
      at: clock.now(),
      kind: "APPROVAL",
      payload: {
        approvalId: "appr-b1",
        approval: createTestApproval(plan, {
          principalId: "operator-1",
          expiresAt: "2026-12-15T12:00:00.000Z",
        }),
      },
    });
    expect(apprRes.ok).toBe(true);
    if (!apprRes.ok) return;
    rev = apprRes.value.revision;

    const startRes = await journal.startExecution({
      taskId,
      approvalId: "appr-b1",
      principalId: "operator-1",
      expectedRevision: rev,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;
    rev = startRes.value.revision;
    const { executionId } = startRes.value;

    const execPhase = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: "b-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(execPhase.ok).toBe(true);
    if (!execPhase.ok) return;
    rev = execPhase.value.revision;

    const intentRes = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: "b-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op.operationId,
        position: pos,
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
        planHash: plan.hash,
      },
    });
    expect(intentRes.ok).toBe(true);
    if (!intentRes.ok) return;
    rev = intentRes.value.revision;

    world.control.injectWriteFault(worldId, op.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    const applied = await world.apply(worldId, op, allowDispatch, new AbortController().signal);
    expect(applied).toEqual(ok({ operationId: op.operationId, outcome: "UNKNOWN" }));

    const resultRes = await journal.append(taskId, rev, {
      schemaVersion: SCHEMA_VERSION,
      eventId: "b-res",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(resultRes.ok).toBe(true);

    // Close write at T
    const closed = world.control.closeWrite(worldId, op.operationId, "NOT_APPLIED");
    const closedWrite = {
      operationId: op.operationId,
      processing: "CLOSED" as const,
      outcome: "NOT_APPLIED" as const,
      closureEvidence: closed.closureEvidence,
    };

    // Observe through world-engine using test-assembly capture bridge
    const bridge = createObservationCaptureBridge(world);
    const observed = await observeWorld({
      world: bridge.port,
      worldId,
      region,
      policy,
      signal: new AbortController().signal,
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    const verifiedNormalizedSnap = observed.value;
    const rawAdapterSnap = bridge.getLastRawSnapshot();
    expect(rawAdapterSnap).toBeDefined();
    if (rawAdapterSnap === undefined) return;

    // 1. Reproduces boundary issue: verifySnapshotIntegrity returns a fresh defensive copy
    expect(verifiedNormalizedSnap).not.toBe(rawAdapterSnap);
    expect(verifiedNormalizedSnap.hash).toBe(rawAdapterSnap.hash);

    const directRelease = await journal.releaseQuarantine({
      worldId,
      closed: [closedWrite],
      observations: [verifiedNormalizedSnap],
    });
    expect(directRelease.ok).toBe(false);
    if (!directRelease.ok) {
      expect(directRelease.error.code).toBe("FORBIDDEN");
    }

    // 2. Forged snapshot with matching SHA-256 hash is STILL rejected
    const forgedSnap: Snapshot = {
      worldId,
      region,
      cells: [{ position: pos, block: MOCK_AIR_BLOCK }],
      hash: computeSnapshotHash({
        worldId,
        region,
        cells: [{ position: pos, block: MOCK_AIR_BLOCK }],
      }),
      observedAt: clock.now(),
    };
    const forgedRelease = await journal.releaseQuarantine({
      worldId,
      closed: [closedWrite],
      observations: [forgedSnap],
    });
    expect(forgedRelease.ok).toBe(false);
    if (!forgedRelease.ok) {
      expect(forgedRelease.error.code).toBe("FORBIDDEN");
    }

    // 3. Test assembly confirms normalized verification succeeded and submits trusted raw receipt
    expect(rawAdapterSnap.hash).toBe(verifiedNormalizedSnap.hash);
    expect(rawAdapterSnap.observedAt).toBe(verifiedNormalizedSnap.observedAt);
    const bridgedRelease = await journal.releaseQuarantine({
      worldId,
      closed: [closedWrite],
      observations: [rawAdapterSnap],
    });
    expect(bridgedRelease).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
  });
});
