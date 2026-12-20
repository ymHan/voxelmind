import {
  AIR_BLOCK_ID,
  BUILD_PLAN_SCHEMA_VERSION,
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeBuildPlanHash,
  computeOperationId,
  computeSnapshotHash,
  sortCellsCanonical,
  type BuildPlan,
  type Cell,
  type JournalEvent,
  type Operation,
  type Policy,
  type Region,
  type Snapshot,
  type Vec3,
} from "@voxelmind/shared";
import { MockWorldAdapter, createSmallHousePolicy } from "@voxelmind/test-support";
import { describe, expect, it } from "vitest";
import {
  extractRecoverySourceRecords,
  planRecoveryFromSourceTask,
  validateRecoveryPlan,
} from "../src/index.js";

const WORLD_ID = "mc:recovery-unit-world";
const PRINCIPAL = "uid-1000";
const REGION: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 1, z: 1 } };

function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    ...createSmallHousePolicy({ worldId: WORLD_ID }),
    region: REGION,
    ...overrides,
  };
}

function makeFullSnapshot(
  worldId: string,
  region: Region,
  overrides: readonly Cell[] = [],
): Snapshot {
  const overrideMap = new Map<string, Cell["block"]>();
  for (const c of overrides) {
    overrideMap.set(`${c.position.x},${c.position.y},${c.position.z}`, c.block);
  }
  const cells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const key = `${x},${y},${z}`;
        cells.push({
          position: { x, y, z },
          block: overrideMap.get(key) ?? AIR_BLOCK_ID,
        });
      }
    }
  }
  const sorted = sortCellsCanonical(cells);
  return {
    worldId,
    region,
    cells: sorted,
    observedAt: "2026-12-20T00:00:00.000Z",
    hash: computeSnapshotHash({ worldId, region, cells: sorted }),
  };
}

function makeBuildPlan(
  taskId: string,
  worldId: string,
  positions: readonly { pos: Vec3; block: Cell["block"] }[],
  policy: Policy,
): { plan: BuildPlan; snapshot: Snapshot } {
  const snapshot = makeFullSnapshot(worldId, policy.region);
  const operations: Operation[] = positions.map(({ pos, block }) => ({
    operationId: computeOperationId({
      kind: "BUILD",
      worldId,
      taskId,
      position: pos,
      before: AIR_BLOCK_ID,
      after: block,
    }),
    position: { ...pos },
    before: AIR_BLOCK_ID,
    after: block,
  }));
  const target = sortCellsCanonical(
    positions.map(({ pos, block }) => ({ position: { ...pos }, block })),
  );
  const body = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    kind: "BUILD" as const,
    taskId,
    worldId,
    region: policy.region,
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    target,
    operations,
  };
  const plan: BuildPlan = { ...body, hash: computeBuildPlanHash(body) };
  return { plan, snapshot };
}

function makeBaseSourceEvents(
  taskId: string,
  worldId: string,
  plan: BuildPlan,
  snapshot: Snapshot,
  extraEvents: readonly Omit<JournalEvent, "taskId" | "sequence">[],
): JournalEvent[] {
  const raw: Omit<JournalEvent, "taskId" | "sequence">[] = [
    {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-reg",
      at: "2026-12-20T00:00:00.000Z",
      kind: "TASK",
      payload: {
        eventType: "REGISTERED",
        kind: "BUILD",
        worldId,
        principalId: PRINCIPAL,
        requestId: `req-${taskId}`,
        inputDigest: "0".repeat(64),
        phase: "CREATED",
      },
    },
    {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-plan",
      at: "2026-12-20T00:00:01.000Z",
      kind: "PLAN",
      payload: { plan, snapshot },
    },
    ...extraEvents,
  ];
  return raw.map((ev, i) => ({ ...ev, taskId, sequence: i + 1 }) as JournalEvent);
}

describe("M2 10 Build Engine: RECOVERY candidate extraction, reverse-order planning, exclusions, and validation", () => {
  it("extracts confirmed applied placements in actual durable commit order and classifies UNRESOLVED_WRITE, OWNERSHIP_UNPROVEN, NOT_APPLIED, and NOT_ISSUED accurately", () => {
    const policy = makePolicy();
    const sourceTaskId = "task-build-extract";
    const { plan, snapshot } = makeBuildPlan(
      sourceTaskId,
      WORLD_ID,
      [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // op0: APPLIED (commit 2nd!)
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:cobblestone" }, // op1: APPLIED (commit 1st!)
        { pos: { x: 2, y: 0, z: 0 }, block: "minecraft:stone_bricks" }, // op2: WRITE_INTENT only (missing result) -> UNRESOLVED_WRITE
        { pos: { x: 3, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // op3: CLOSED with outcome UNKNOWN -> OWNERSHIP_UNPROVEN
        { pos: { x: 0, y: 0, z: 1 }, block: "minecraft:oak_planks" }, // op4: NOT_APPLIED -> omitted (not candidate, not exclusion)
        { pos: { x: 1, y: 0, z: 1 }, block: "minecraft:oak_planks" }, // op5: NOT_ISSUED -> omitted
        { pos: { x: 2, y: 0, z: 1 }, block: "minecraft:oak_planks" }, // op6: APPLIED without ownershipEvidence -> OWNERSHIP_UNPROVEN
        { pos: { x: 3, y: 0, z: 1 }, block: "minecraft:oak_planks" }, // op7: UNKNOWN -> CLOSURE_VERIFIED(APPLIED with evidence) -> candidate!
      ],
      policy,
    );
    const ops = plan.operations;
    const op = (i: number): Operation => {
      const found = ops[i];
      if (found === undefined) throw new Error(`Missing op ${i}`);
      return found;
    };

    const intentEv = (idx: number): Omit<JournalEvent, "taskId" | "sequence"> => ({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `ev-int-${idx}`,
      at: `2026-12-20T00:00:0${idx + 2}.000Z`,
      kind: "WRITE_INTENT",
      payload: {
        worldId: WORLD_ID,
        executionId: "exec-1",
        operationId: op(idx).operationId,
        position: op(idx).position,
        before: op(idx).before,
        after: op(idx).after,
        planHash: plan.hash,
      },
    });

    const events = makeBaseSourceEvents(sourceTaskId, WORLD_ID, plan, snapshot, [
      // op1 committed APPLIED first
      intentEv(1),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-1",
        at: "2026-12-20T00:00:10.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(1).operationId,
          outcome: "APPLIED",
          ownershipEvidence: "mock-own-1",
        },
      },
      // op0 committed APPLIED second (reverse of plan array order!)
      intentEv(0),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-0",
        at: "2026-12-20T00:00:11.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(0).operationId,
          outcome: "APPLIED",
          ownershipEvidence: "mock-own-0",
        },
      },
      // op2 intent with no result -> UNRESOLVED_WRITE
      intentEv(2),
      // op3 UNKNOWN then CLOSED with outcome UNKNOWN -> OWNERSHIP_UNPROVEN (never inferred applied!)
      intentEv(3),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-3",
        at: "2026-12-20T00:00:12.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(3).operationId,
          outcome: "UNKNOWN",
          reason: "WRITE_UNKNOWN",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-cls-3",
        at: "2026-12-20T00:00:13.000Z",
        kind: "CLOSURE_VERIFIED",
        payload: {
          worldId: WORLD_ID,
          operationId: op(3).operationId,
          closureCommitSeq: 12,
          closed: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            worldId: WORLD_ID,
            operationId: op(3).operationId,
            processing: "CLOSED",
            outcome: "UNKNOWN",
            closureEvidence: "cls-proof-3",
            closedAt: "2026-12-20T00:00:13.000Z",
          },
        },
      },
      // op4 NOT_APPLIED
      intentEv(4),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-4",
        at: "2026-12-20T00:00:14.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(4).operationId,
          outcome: "NOT_APPLIED",
          reason: "WORLD_CONFLICT",
        },
      },
      // op5 NOT_ISSUED
      intentEv(5),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-5",
        at: "2026-12-20T00:00:15.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(5).operationId,
          outcome: "NOT_ISSUED",
          reason: "CANCELLED",
        },
      },
      // op6 APPLIED without ownershipEvidence -> OWNERSHIP_UNPROVEN
      intentEv(6),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-6",
        at: "2026-12-20T00:00:16.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(6).operationId,
          outcome: "APPLIED",
        },
      },
      // op7 UNKNOWN -> CLOSURE_VERIFIED(APPLIED with ownershipEvidence) -> valid candidate!
      intentEv(7),
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-res-7",
        at: "2026-12-20T00:00:17.000Z",
        kind: "WRITE_RESULT",
        payload: {
          executionId: "exec-1",
          operationId: op(7).operationId,
          outcome: "UNKNOWN",
          reason: "WRITE_UNKNOWN",
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-cls-7",
        at: "2026-12-20T00:00:18.000Z",
        kind: "CLOSURE_VERIFIED",
        payload: {
          worldId: WORLD_ID,
          operationId: op(7).operationId,
          closureCommitSeq: 18,
          closed: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            worldId: WORLD_ID,
            operationId: op(7).operationId,
            processing: "CLOSED",
            outcome: "APPLIED",
            closureEvidence: "cls-proof-7",
            closedAt: "2026-12-20T00:00:18.000Z",
            ownershipEvidence: "mock-own-7",
          },
        },
      },
      {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-part",
        at: "2026-12-20T00:00:19.000Z",
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "PARTIAL" },
      },
    ]);

    const res = extractRecoverySourceRecords(events);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Durable applied order: op1 (0), op0 (1), op7 (2)
    expect(res.value.appliedRecords.map((r) => r.sourceOperationId)).toEqual([
      op(1).operationId,
      op(0).operationId,
      op(7).operationId,
    ]);
    expect(res.value.appliedRecords.map((r) => r.appliedOrderIndex)).toEqual([0, 1, 2]);

    // Exclusions: op2 (UNRESOLVED_WRITE), op3 (OWNERSHIP_UNPROVEN), op6 (OWNERSHIP_UNPROVEN)
    // op4 (NOT_APPLIED) and op5 (NOT_ISSUED) are omitted
    const exclByOp = new Map(
      res.value.journalExclusions.map((e) => [e.sourceOperationId, e.reason]),
    );
    expect(exclByOp.get(op(2).operationId)).toBe("UNRESOLVED_WRITE");
    expect(exclByOp.get(op(3).operationId)).toBe("OWNERSHIP_UNPROVEN");
    expect(exclByOp.get(op(6).operationId)).toBe("OWNERSHIP_UNPROVEN");
    expect(exclByOp.has(op(4).operationId)).toBe(false);
    expect(exclByOp.has(op(5).operationId)).toBe(false);
  });

  it("plans deterministic reverse-applied-order RECOVERY plan, excludes external edits (different block & same BlockId), and rejects 0-candidate with RECOVERY_UNAVAILABLE", async () => {
    const policy = makePolicy();
    const world = new MockWorldAdapter();
    const sourceTaskId = "task-build-plan-1";
    const { plan: buildPlan, snapshot: initialSnap } = makeBuildPlan(
      sourceTaskId,
      WORLD_ID,
      [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // op0: untouched -> candidate
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // op1: external edit different block -> WORLD_CONFLICT
        { pos: { x: 2, y: 0, z: 0 }, block: "minecraft:oak_planks" }, // op2: external edit SAME BlockId -> OWNERSHIP_UNPROVEN
        { pos: { x: 3, y: 0, z: 0 }, block: "minecraft:stone" }, // op3: untouched -> candidate
      ],
      policy,
    );

    const extraEvents: Omit<JournalEvent, "taskId" | "sequence">[] = [];
    for (let i = 0; i < buildPlan.operations.length; i += 1) {
      const op = buildPlan.operations[i];
      if (op === undefined) continue;
      const applyRes = await world.apply(
        WORLD_ID,
        op,
        (send) => {
          send();
          return { ok: true, value: { issued: true } };
        },
        new AbortController().signal,
      );
      expect(applyRes.ok).toBe(true);
      if (!applyRes.ok || applyRes.value.outcome !== "APPLIED") return;
      extraEvents.push(
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-i-${i}`,
          at: "2026-12-20T00:00:02.000Z",
          kind: "WRITE_INTENT",
          payload: {
            worldId: WORLD_ID,
            executionId: "exec-1",
            operationId: op.operationId,
            position: op.position,
            before: op.before,
            after: op.after,
            planHash: buildPlan.hash,
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-r-${i}`,
          at: "2026-12-20T00:00:03.000Z",
          kind: "WRITE_RESULT",
          payload: {
            executionId: "exec-1",
            operationId: op.operationId,
            outcome: "APPLIED",
            ...(applyRes.value.ownershipEvidence !== undefined
              ? { ownershipEvidence: applyRes.value.ownershipEvidence }
              : {}),
          },
        },
      );
    }
    extraEvents.push({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-done",
      at: "2026-12-20T00:00:04.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "COMPLETED" },
    });

    const sourceEvents = makeBaseSourceEvents(
      sourceTaskId,
      WORLD_ID,
      buildPlan,
      initialSnap,
      extraEvents,
    );

    // External edits: op1 -> different block, op2 -> SAME block (oak_planks)!
    world.control.externalEdit(WORLD_ID, { x: 1, y: 0, z: 0 }, "minecraft:stone");
    world.control.externalEdit(WORLD_ID, { x: 2, y: 0, z: 0 }, "minecraft:oak_planks");

    const curSnapRes = await world.read(WORLD_ID, REGION, new AbortController().signal);
    expect(curSnapRes.ok).toBe(true);
    if (!curSnapRes.ok) return;

    // Plan twice with identical inputs -> 100% deterministic planHash & operationIds
    const rec1 = await planRecoveryFromSourceTask({
      recoveryTaskId: "task-rec-1",
      canonicalWorldId: WORLD_ID,
      sourceEvents,
      currentSnapshot: curSnapRes.value,
      policy,
      capabilities: world.capabilities(),
      worldPort: world,
      signal: new AbortController().signal,
    });
    const rec2 = await planRecoveryFromSourceTask({
      recoveryTaskId: "task-rec-1",
      canonicalWorldId: WORLD_ID,
      sourceEvents,
      currentSnapshot: curSnapRes.value,
      policy,
      capabilities: world.capabilities(),
      worldPort: world,
      signal: new AbortController().signal,
    });

    expect(rec1.ok).toBe(true);
    expect(rec2.ok).toBe(true);
    if (!rec1.ok || !rec2.ok) return;
    expect(rec1.value.status).toBe("AVAILABLE");
    expect(rec2.value.status).toBe("AVAILABLE");
    if (rec1.value.status !== "AVAILABLE" || rec2.value.status !== "AVAILABLE") return;

    const rPlan = rec1.value.plan;
    expect(rPlan).toEqual(rec2.value.plan);
    expect(rPlan.kind).toBe("RECOVERY");
    expect(rPlan.sourceTaskId).toBe(sourceTaskId);
    // Strict reverse applied order: op3 then op0
    expect(rPlan.operations.map((o) => o.sourceOperationId)).toEqual([
      buildPlan.operations[3]?.operationId,
      buildPlan.operations[0]?.operationId,
    ]);
    expect(rPlan.operations.every((o) => o.after === AIR_BLOCK_ID)).toBe(true);
    // Target contains ONLY the 2 recovery coordinates mapped to air (NEVER the externally edited op1/op2!)
    expect(rPlan.target).toHaveLength(2);
    expect(rPlan.target.every((c) => c.block === AIR_BLOCK_ID)).toBe(true);

    // Exclusions: op1 WORLD_CONFLICT, op2 OWNERSHIP_UNPROVEN
    const exclMap = new Map(
      rec1.value.recoveryExcluded.map((e) => [e.sourceOperationId, e.reason]),
    );
    expect(exclMap.get(buildPlan.operations[1]?.operationId ?? "")).toBe("WORLD_CONFLICT");
    expect(exclMap.get(buildPlan.operations[2]?.operationId ?? "")).toBe("OWNERSHIP_UNPROVEN");

    // Independent validator accepts valid plan
    const validRes = validateRecoveryPlan({
      expectedTaskId: "task-rec-1",
      expectedWorldId: WORLD_ID,
      plan: rPlan,
      sourceEvents,
      snapshot: curSnapRes.value,
      policy,
      capabilities: world.capabilities(),
    });
    expect(validRes.ok).toBe(true);

    // If remaining 2 blocks are also externally edited -> 0 candidates -> UNAVAILABLE (RECOVERY_UNAVAILABLE)
    world.control.externalEdit(WORLD_ID, { x: 0, y: 0, z: 0 }, "minecraft:oak_planks");
    world.control.externalEdit(WORLD_ID, { x: 3, y: 0, z: 0 }, AIR_BLOCK_ID);
    const snapAllEdited = await world.read(WORLD_ID, REGION, new AbortController().signal);
    expect(snapAllEdited.ok).toBe(true);
    if (!snapAllEdited.ok) return;

    const emptyRec = await planRecoveryFromSourceTask({
      recoveryTaskId: "task-rec-empty",
      canonicalWorldId: WORLD_ID,
      sourceEvents,
      currentSnapshot: snapAllEdited.value,
      policy,
      capabilities: world.capabilities(),
      worldPort: world,
      signal: new AbortController().signal,
    });
    expect(emptyRec.ok).toBe(true);
    if (!emptyRec.ok) return;
    expect(emptyRec.value.status).toBe("UNAVAILABLE");
    if (emptyRec.value.status === "UNAVAILABLE") {
      expect(emptyRec.value.reason.code).toBe("RECOVERY_UNAVAILABLE");
      expect(emptyRec.value.recoveryExcluded).toHaveLength(4);
    }
  });

  it("rejects every Section 8 invalid or tampered RECOVERY plan (missing refs, self-ref, wrong order, cross-task op, arbitrary target, tampered hash, limit exceeded)", async () => {
    const policy = makePolicy();
    const world = new MockWorldAdapter();
    const sourceTaskId = "task-build-val";
    const { plan: buildPlan, snapshot: initSnap } = makeBuildPlan(
      sourceTaskId,
      WORLD_ID,
      [
        { pos: { x: 0, y: 0, z: 0 }, block: "minecraft:oak_planks" },
        { pos: { x: 1, y: 0, z: 0 }, block: "minecraft:stone" },
      ],
      policy,
    );

    const extra: Omit<JournalEvent, "taskId" | "sequence">[] = [];
    for (let i = 0; i < buildPlan.operations.length; i += 1) {
      const op = buildPlan.operations[i];
      if (op === undefined) continue;
      const r = await world.apply(
        WORLD_ID,
        op,
        (send) => {
          send();
          return { ok: true, value: { issued: true } };
        },
        new AbortController().signal,
      );
      if (!r.ok || r.value.outcome !== "APPLIED") throw new Error("apply failed");
      extra.push(
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `i-${i}`,
          at: "2026-12-20T00:00:02.000Z",
          kind: "WRITE_INTENT",
          payload: {
            worldId: WORLD_ID,
            executionId: "exec-1",
            operationId: op.operationId,
            position: op.position,
            before: op.before,
            after: op.after,
            planHash: buildPlan.hash,
          },
        },
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `r-${i}`,
          at: "2026-12-20T00:00:03.000Z",
          kind: "WRITE_RESULT",
          payload: {
            executionId: "exec-1",
            operationId: op.operationId,
            outcome: "APPLIED",
            ...(r.value.ownershipEvidence !== undefined
              ? { ownershipEvidence: r.value.ownershipEvidence }
              : {}),
          },
        },
      );
    }
    extra.push({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "done",
      at: "2026-12-20T00:00:04.000Z",
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "COMPLETED" },
    });
    const sourceEvents = makeBaseSourceEvents(sourceTaskId, WORLD_ID, buildPlan, initSnap, extra);
    const snapRes = await world.read(WORLD_ID, REGION, new AbortController().signal);
    if (!snapRes.ok) throw new Error("read failed");
    const snap = snapRes.value;

    const planned = await planRecoveryFromSourceTask({
      recoveryTaskId: "task-rec-val",
      canonicalWorldId: WORLD_ID,
      sourceEvents,
      currentSnapshot: snap,
      policy,
      capabilities: world.capabilities(),
      worldPort: world,
      signal: new AbortController().signal,
    });
    if (!planned.ok || planned.value.status !== "AVAILABLE") {
      throw new Error("expected available plan");
    }
    const validPlan = planned.value.plan;
    const rehash = (p: Omit<BuildPlan, "hash">): BuildPlan => ({
      ...p,
      hash: computeBuildPlanHash(p),
    });

    // 1. Tampered planHash
    expect(
      validateRecoveryPlan({
        expectedTaskId: "task-rec-val",
        expectedWorldId: WORLD_ID,
        plan: { ...validPlan, hash: "0".repeat(64) },
        sourceEvents,
        snapshot: snap,
        policy,
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 2. Self-referencing sourceTaskId === taskId
    expect(
      validateRecoveryPlan({
        expectedTaskId: sourceTaskId,
        expectedWorldId: WORLD_ID,
        plan: rehash({ ...validPlan, taskId: sourceTaskId, sourceTaskId }),
        sourceEvents,
        snapshot: snap,
        policy,
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 3. Wrong (forward instead of reverse) operation order
    const forwardOps = [...validPlan.operations].reverse();
    const wrongOrderPlan = rehash({ ...validPlan, operations: forwardOps });
    expect(
      validateRecoveryPlan({
        expectedTaskId: "task-rec-val",
        expectedWorldId: WORLD_ID,
        plan: wrongOrderPlan,
        sourceEvents,
        snapshot: snap,
        policy,
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 4. Other task's operationId mixed in
    const foreignOp: Operation = {
      ...(validPlan.operations[0] as Operation),
      sourceOperationId: "op-v1-ffffffffffffffffffffffffffffffff",
    };
    const foreignPlan = rehash({
      ...validPlan,
      operations: [foreignOp, validPlan.operations[1] as Operation],
    });
    const foreignRes = validateRecoveryPlan({
      expectedTaskId: "task-rec-val",
      expectedWorldId: WORLD_ID,
      plan: foreignPlan,
      sourceEvents,
      snapshot: snap,
      policy,
      capabilities: world.capabilities(),
    });
    expect(foreignRes.ok).toBe(false);

    // 5. Extra unauthorized coordinate added to target (attempting arbitrary removal!)
    const extraTargetPlan = rehash({
      ...validPlan,
      target: sortCellsCanonical([
        ...validPlan.target,
        { position: { x: 2, y: 0, z: 0 }, block: AIR_BLOCK_ID },
      ]),
    });
    expect(
      validateRecoveryPlan({
        expectedTaskId: "task-rec-val",
        expectedWorldId: WORLD_ID,
        plan: extraTargetPlan,
        sourceEvents,
        snapshot: snap,
        policy,
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 6. Non-air after block (trying to turn RECOVERY into solid placement)
    const solidAfterOp: Operation = {
      ...(validPlan.operations[0] as Operation),
      after: "minecraft:stone_bricks",
    };
    const solidAfterPlan = rehash({
      ...validPlan,
      operations: [solidAfterOp, validPlan.operations[1] as Operation],
    });
    expect(
      validateRecoveryPlan({
        expectedTaskId: "task-rec-val",
        expectedWorldId: WORLD_ID,
        plan: solidAfterPlan,
        sourceEvents,
        snapshot: snap,
        policy,
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 7. Policy maxChanges exceeded
    expect(
      validateRecoveryPlan({
        expectedTaskId: "task-rec-val",
        expectedWorldId: WORLD_ID,
        plan: validPlan,
        sourceEvents,
        snapshot: snap,
        policy: makePolicy({ maxChanges: 1 }),
        capabilities: world.capabilities(),
      }).ok,
    ).toBe(false);

    // 8. Policy version changed
    const polChanged = validateRecoveryPlan({
      expectedTaskId: "task-rec-val",
      expectedWorldId: WORLD_ID,
      plan: validPlan,
      sourceEvents,
      snapshot: snap,
      policy: makePolicy({ version: "policy-v99" }),
      capabilities: world.capabilities(),
    });
    expect(polChanged.ok).toBe(false);
    if (!polChanged.ok) expect(polChanged.error.code).toBe("POLICY_CHANGED");

    // 9. PlanHash changes when sourceTaskId or sourceOperationId changes
    const altHash = computeBuildPlanHash({
      ...validPlan,
      sourceTaskId: "other-source-task",
    });
    expect(altHash).not.toBe(validPlan.hash);
  });
});
