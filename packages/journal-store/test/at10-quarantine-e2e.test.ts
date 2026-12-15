import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
  createDomainError,
  ok,
  type ClosedWrite,
  type VerifiedObservation,
  type WriteDispatch,
} from "@voxelmind/shared";
import {
  EVENT_SCHEMA_VERSION_V2,
  FILE_MODE,
  FileJournal,
  RECORD_TYPE_CODES,
  encodeCommitRecord,
  recoverWorldOnRestart,
  resolveStorePaths,
  type AppendCommitRecord,
} from "@voxelmind/journal-store";
import { createIsolatedTestLease } from "@voxelmind/journal-store/testing";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MockWorldAdapter,
  createDeferred,
  createMockClosureProofVerifier,
  createMockObservationProvenanceVerifier,
  createTestClock,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
} from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupTempDir,
  createFaultInjectableIo,
  makeTempDataDir,
  openTestFileJournal,
  readVerifiedObservationForTest,
  setupTaskToAwaitingApproval,
} from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir("voxelmind-at10-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      cleanupTempDir(dir);
    }
  }
});

const allowDispatch: WriteDispatch = (send) => {
  send();
  return ok({ issued: true });
};

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distEntryUrl = pathToFileURL(path.join(pkgRoot, "dist", "index.js")).href;
const testingEntryUrl = pathToFileURL(path.join(pkgRoot, "dist", "testing.js")).href;
const sharedDistUrl = pathToFileURL(path.resolve(pkgRoot, "..", "shared", "dist", "index.js")).href;
const testSupportDistUrl = pathToFileURL(
  path.resolve(pkgRoot, "..", "test-support", "dist", "index.js"),
).href;

describe("AT-10 Durable Restart, Persistent Quarantine, ADR-0008 Causal Ordering, and Fault Injection", () => {
  it("AT-10 Scenario A: delayed apply across restart, 30s air observation, CLOSURE_VERIFIED, post-closure re-observation, atomic release, and exactly 1 total write", async () => {
    const dataDir = trackDir();
    const worldId = "at10-scenario-a";
    const secret = "at10-scenario-a-secret";
    const clock = createTestClock("2026-12-15T10:00:00.000Z");
    const world = new MockWorldAdapter({ clock, provenanceSecret: secret });
    const closureVerifier = createMockClosureProofVerifier(secret);
    const obsVerifier = createMockObservationProvenanceVerifier(secret);

    const pos = { x: 0, y: 0, z: 0 };
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

    const { journal: j1 } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: closureVerifier,
      observationProvenanceVerifier: obsVerifier,
    });

    const setup = await setupTaskToAwaitingApproval({
      journal: j1,
      worldId,
      principalId: "operator-a",
      requestId: "req-at10-a",
      approvalId: "appr-at10-a",
      clock,
    });
    const op0 = setup.plan.operations[0];
    if (op0 === undefined) return;

    const started = await j1.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-at10-a",
      principalId: "operator-a",
      expectedRevision: setup.revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    let rev = started.value.revision;
    const { executionId } = started.value;

    const toExec = await j1.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "a-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    rev = toExec.value.revision;

    // 1. Durable WRITE_INTENT before issuing write
    const intent = await j1.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "a-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(intent.ok).toBe(true);
    if (!intent.ok) return;
    rev = intent.value.revision;

    // 2. Issue DELAYED_APPLY write -> UNKNOWN
    world.control.injectWriteFault(worldId, op0.operationId, { kind: "DELAYED_APPLY" });
    const applied = await world.apply(worldId, op0, allowDispatch, new AbortController().signal);
    expect(applied).toEqual(ok({ operationId: op0.operationId, outcome: "UNKNOWN" }));
    expect(world.control.getIssuedCount(worldId)).toBe(1);

    const unkRes = await j1.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "a-unk",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(unkRes.ok).toBe(true);
    if (!unkRes.ok) return;
    rev = unkRes.value.revision;

    const toPartial = await j1.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "a-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    expect(toPartial.ok).toBe(true);
    if (!toPartial.ok) return;

    // Simulate service restart: close & open brand new FileJournal
    await j1.close();
    const { journal: j2 } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: closureVerifier,
      observationProvenanceVerifier: obsVerifier,
    });

    const restartReport = await recoverWorldOnRestart({ journal: j2, worldId, clock });
    expect(restartReport.ok).toBe(true);
    if (restartReport.ok) {
      expect(restartReport.value.interruptedTaskIds).toEqual([]);
      expect(restartReport.value.worldQuarantined).toBe(true);
      expect(restartReport.value.quarantinedWrites).toEqual([
        { taskId: setup.taskId, operationId: op0.operationId },
      ]);
    }

    // Re-issuing on world or registering new task blocked
    expect(
      (
        await j2.register(
          { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
          "operator-a",
          "req-blocked-a",
        )
      ).ok,
    ).toBe(false);

    // 30s passes + air read while PENDING -> quarantine stays
    clock.advanceMs(30_000);
    const earlyObs = await readVerifiedObservationForTest(j2, world, worldId, region);
    expect(earlyObs.snapshot.cells[0]?.block).toBe(MOCK_AIR_BLOCK);
    expect(await world.resolve(worldId, op0.operationId, new AbortController().signal)).toEqual(
      ok({ operationId: op0.operationId, processing: "PENDING", outcome: "UNKNOWN" }),
    );

    // Delayed write finally applies late!
    clock.advanceMs(5_000);
    expect(world.control.applyDelayedWrite(worldId, op0.operationId)).toBe(true);
    expect(world.control.getBlock(worldId, pos)).toBe(MOCK_STONE_BLOCK);

    // Server closes write -> resolve returns v2 ClosedWrite -> durable CLOSURE_VERIFIED persisted!
    clock.advanceMs(1_000);
    world.control.closeWrite(worldId, op0.operationId, "APPLIED");
    const resolved = await world.resolve(worldId, op0.operationId, new AbortController().signal);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.value.processing !== "CLOSED") return;

    const closureCommit = await j2.recordClosureVerified({ worldId, closed: resolved.value });
    expect(closureCommit.ok).toBe(true);
    if (!closureCommit.ok) return;
    rev = closureCommit.value.revision;

    // Idempotent duplicate recordClosureVerified returns exact same closureCommitSeq
    const closureDup = await j2.recordClosureVerified({ worldId, closed: resolved.value });
    expect(closureDup).toEqual(closureCommit);

    // Pre-closure earlyObs MUST be rejected!
    expect(
      (
        await j2.releaseQuarantine({
          worldId,
          closed: [resolved.value],
          observations: [earlyObs],
        })
      ).ok,
    ).toBe(false);

    // Transient read failure preserves quarantine
    world.control.injectReadFailure(
      worldId,
      createDomainError("WORLD_UNAVAILABLE", "transient error", true),
      1,
    );
    expect((await world.readWithEvidence(worldId, region, new AbortController().signal)).ok).toBe(
      false,
    );
    expect(await j2.listQuarantined(worldId)).toEqual(
      ok([{ taskId: setup.taskId, operationId: op0.operationId }]),
    );

    // Post-closure re-observation sees stone block -> RECONCILIATION -> atomic RELEASE_QUARANTINE
    clock.advanceMs(1_000);
    const postObs = await readVerifiedObservationForTest(j2, world, worldId, region);
    expect(postObs.snapshot.cells[0]?.block).toBe(MOCK_STONE_BLOCK);

    const recon = await j2.append(setup.taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "a-recon",
      at: clock.now(),
      kind: "RECONCILIATION",
      payload: {
        reconciliation: {
          checkedAt: postObs.snapshot.observedAt,
          writes: [
            {
              operationId: resolved.value.operationId,
              processing: resolved.value.processing,
              outcome: resolved.value.outcome,
            },
          ],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [],
          errors: [],
        },
      },
    });
    expect(recon.ok).toBe(true);

    const releaseRes = await j2.releaseQuarantine({
      worldId,
      closed: [resolved.value],
      observations: [postObs],
    });
    expect(releaseRes).toEqual(ok({ released: true }));
    expect(await j2.listQuarantined(worldId)).toEqual(ok([]));

    // Restart AGAIN -> quarantine remains cleared and WORLD_GATE(RELEASED) survives replay!
    await j2.close();
    const { journal: j3 } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: closureVerifier,
      observationProvenanceVerifier: obsVerifier,
    });
    expect(await j3.listQuarantined(worldId)).toEqual(ok([]));
    const taskLog = await j3.read(setup.taskId);
    expect(taskLog.ok).toBe(true);
    if (taskLog.ok) {
      expect(taskLog.value.filter((e) => e.kind === "CLOSURE_VERIFIED")).toHaveLength(1);
      expect(taskLog.value.filter((e) => e.kind === "WORLD_GATE")).toHaveLength(1);
    }

    // New task registration succeeds after release
    expect(
      (
        await j3.register(
          { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
          "operator-a",
          "req-after-at10-a",
        )
      ).ok,
    ).toBe(true);

    // Total write issuance count across entire scenario MUST be exactly 1
    expect(world.control.getIssuedCount(worldId)).toBe(1);
    await j3.close();
  });

  it("AT-10 Scenario B: crash right after WRITE_INTENT (no WRITE_RESULT) -> restart marks INTERRUPTED -> quarantine stays -> 0 reissue -> release", async () => {
    const dataDir = trackDir();
    const worldId = "at10-scenario-b";
    const clock = createTestClock("2026-12-15T11:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

    const { journal: j1 } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const setup = await setupTaskToAwaitingApproval({
      journal: j1,
      worldId,
      principalId: "op-b",
      requestId: "req-b",
      approvalId: "appr-b",
      clock,
    });
    const op0 = setup.plan.operations[0];
    if (op0 === undefined) return;
    const started = await j1.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-b",
      principalId: "op-b",
      expectedRevision: setup.revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const toExec = await j1.append(setup.taskId, started.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;

    // Persist WRITE_INTENT, issue write, then CRASH before WRITE_RESULT is written
    const intent = await j1.append(setup.taskId, toExec.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "b-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId: started.value.executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(intent.ok).toBe(true);
    world.control.injectWriteFault(worldId, op0.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    await world.apply(worldId, op0, allowDispatch, new AbortController().signal);
    await j1.close();

    // Restart & recoverWorldOnRestart
    const { journal: j2 } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const recReport = await recoverWorldOnRestart({ journal: j2, worldId, clock });
    expect(recReport.ok).toBe(true);
    if (recReport.ok) {
      expect(recReport.value.interruptedTaskIds).toEqual([setup.taskId]);
      expect(recReport.value.remainingUnfinishedTaskIds).toEqual([]);
      expect(recReport.value.worldQuarantined).toBe(true);
      expect(recReport.value.quarantinedWrites).toEqual([
        { taskId: setup.taskId, operationId: op0.operationId },
      ]);
    }
    expect(world.control.getIssuedCount(worldId)).toBe(1);

    const closed = world.control.closeWrite(worldId, op0.operationId, "NOT_APPLIED");
    expect((await j2.recordClosureVerified({ worldId, closed })).ok).toBe(true);
    const postObs = await readVerifiedObservationForTest(j2, world, worldId, region);
    expect(
      await j2.releaseQuarantine({ worldId, closed: [closed], observations: [postObs] }),
    ).toEqual(ok({ released: true }));
    expect(await j2.listQuarantined(worldId)).toEqual(ok([]));
    expect(world.control.getIssuedCount(worldId)).toBe(1);
    await j2.close();
  });

  it("AT-10 Scenario C: rejects read started BEFORE closure that finishes AFTER closure (both with and without adapter causalSeq)", async () => {
    for (const emitCausalSeq of [true, false] as const) {
      const dataDir = trackDir();
      const worldId = `at10-scenario-c-${String(emitCausalSeq)}`;
      const clock = createTestClock("2026-12-15T12:00:00.000Z");
      const world = new MockWorldAdapter({ clock, emitCausalSeq });
      const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

      const { journal } = await openTestFileJournal({
        dataDir,
        worldId,
        clock,
        closureProofVerifier: world.control.verifyClosureProof,
        observationProvenanceVerifier: world.control.verifyObservationProvenance,
      });

      const setup = await setupTaskToAwaitingApproval({
        journal,
        worldId,
        principalId: "op-c",
        requestId: "req-c",
        approvalId: "appr-c",
        clock,
      });
      const op0 = setup.plan.operations[0];
      if (op0 === undefined) return;
      const started = await journal.startExecution({
        taskId: setup.taskId,
        approvalId: "appr-c",
        principalId: "op-c",
        expectedRevision: setup.revision,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const toExec = await journal.append(setup.taskId, started.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "c-exec",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
      });
      expect(toExec.ok).toBe(true);
      if (!toExec.ok) return;
      const intent = await journal.append(setup.taskId, toExec.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "c-intent",
        at: clock.now(),
        kind: "WRITE_INTENT",
        payload: {
          worldId,
          executionId: started.value.executionId,
          operationId: op0.operationId,
          position: op0.position,
          before: op0.before,
          after: op0.after,
          planHash: setup.plan.hash,
        },
      });
      expect(intent.ok).toBe(true);
      if (!intent.ok) return;
      world.control.injectWriteFault(worldId, op0.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
      await world.apply(worldId, op0, allowDispatch, new AbortController().signal);
      await journal.append(setup.taskId, intent.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "c-unk",
        at: clock.now(),
        kind: "WRITE_RESULT",
        payload: {
          executionId: started.value.executionId,
          operationId: op0.operationId,
          outcome: "UNKNOWN",
          reason: "WRITE_UNKNOWN",
        },
      });

      // Start read BEFORE closure and hold at readGate
      const gate = createDeferred();
      world.control.setReadGate(worldId, gate);
      const seqBeforeClosure = await journal.getCommitSeq(worldId);
      expect(seqBeforeClosure.ok).toBe(true);
      if (!seqBeforeClosure.ok) return;

      const staleReadPromise = world.readWithEvidence(
        worldId,
        region,
        new AbortController().signal,
      );

      // Now close write and commit CLOSURE_VERIFIED while read is paused
      clock.advanceMs(2_000);
      const closed = world.control.closeWrite(worldId, op0.operationId, "NOT_APPLIED");
      const closureRec = await journal.recordClosureVerified({ worldId, closed });
      expect(closureRec.ok).toBe(true);
      if (!closureRec.ok) return;

      // Advance clock so stale read completes strictly AFTER closedAt, then release gate
      clock.advanceMs(2_000);
      gate.resolve();
      world.control.setReadGate(worldId, undefined);
      const staleRaw = await staleReadPromise;
      expect(staleRaw.ok).toBe(true);
      if (!staleRaw.ok) return;

      const staleObs: VerifiedObservation = {
        snapshot: staleRaw.value.snapshot,
        receipt: {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          observationId: staleRaw.value.observationId,
          worldId,
          region,
          snapshotHash: staleRaw.value.snapshot.hash,
          startedAt: staleRaw.value.startedAt,
          observedAt: staleRaw.value.snapshot.observedAt,
          startedAfterCommitSeq: seqBeforeClosure.value,
          adapterProvenance: staleRaw.value.adapterProvenance,
          ...(staleRaw.value.causalSeq !== undefined
            ? { causalSeq: staleRaw.value.causalSeq }
            : {}),
        },
      };
      expect(Date.parse(staleObs.snapshot.observedAt)).toBeGreaterThan(Date.parse(closed.closedAt));

      // Stale read MUST be rejected!
      expect(
        (await journal.releaseQuarantine({ worldId, closed: [closed], observations: [staleObs] }))
          .ok,
      ).toBe(false);

      // Even if a malicious caller lies about startedAfterCommitSeq when emitCausalSeq=true,
      // causalSeq <= closed.causalSeq STILL catches it!
      if (emitCausalSeq) {
        const spoofedSeqObs: VerifiedObservation = {
          ...staleObs,
          receipt: {
            ...staleObs.receipt,
            startedAfterCommitSeq: closureRec.value.closureCommitSeq,
          },
        };
        expect(
          (
            await journal.releaseQuarantine({
              worldId,
              closed: [closed],
              observations: [spoofedSeqObs],
            })
          ).ok,
        ).toBe(false);
      }

      // Fresh read started AFTER closureCommitSeq releases quarantine!
      const freshObs = await readVerifiedObservationForTest(journal, world, worldId, region);
      expect(
        await journal.releaseQuarantine({ worldId, closed: [closed], observations: [freshObs] }),
      ).toEqual(ok({ released: true }));
      await journal.close();
    }
  });

  it("AT-10 Scenario D: multi-cause quarantine replay fixture enforces complete closure, complete coordinate coverage, causal max(C_i), cross-world rejection, and atomic release", async () => {
    const dataDir = trackDir();
    const worldId = "at10-scenario-d";
    const clock = createTestClock("2026-12-15T13:00:00.000Z");
    const world = new MockWorldAdapter({ clock });

    const ops = [
      createTestOperation({
        operationId: "d-op-0",
        position: { x: 0, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      }),
      createTestOperation({
        operationId: "d-op-1",
        position: { x: 1, y: 0, z: 0 },
        before: MOCK_AIR_BLOCK,
        after: MOCK_STONE_BLOCK,
      }),
    ];
    const op0 = ops[0];
    const op1 = ops[1];
    if (op0 === undefined || op1 === undefined) return;

    // Step 1: Create first quarantined write via normal live path
    const { journal: jSeed } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    const setup = await setupTaskToAwaitingApproval({
      journal: jSeed,
      worldId,
      principalId: "op-d",
      requestId: "req-d",
      approvalId: "appr-d",
      clock,
      operations: ops,
    });
    const started = await jSeed.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-d",
      principalId: "op-d",
      expectedRevision: setup.revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const toExec = await jSeed.append(setup.taskId, started.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "d-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    const i0 = await jSeed.append(setup.taskId, toExec.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "d-intent-0",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId: started.value.executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(i0.ok).toBe(true);
    if (!i0.ok) return;
    const lastRev = i0.value.revision;
    const lastCommitSeqRes = await jSeed.getCommitSeq(worldId);
    if (!lastCommitSeqRes.ok) return;
    await jSeed.close();

    // Step 2: Append 2nd valid plan operation WRITE_INTENT directly to persisted fixture log
    // (preserving strict live WRITE_INTENT quarantine guard while testing multi-cause recovery!)
    const secondIntentRecord: AppendCommitRecord = {
      recordType: RECORD_TYPE_CODES.APPEND,
      commitSeq: lastCommitSeqRes.value + 1,
      recordedAt: clock.now(),
      worldId,
      taskId: setup.taskId,
      expectedRevision: lastRev,
      resultingRevision: lastRev + 1,
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "d-intent-1",
          taskId: setup.taskId,
          sequence: lastRev + 1,
          at: clock.now(),
          kind: "WRITE_INTENT",
          payload: {
            worldId,
            executionId: started.value.executionId,
            operationId: op1.operationId,
            position: op1.position,
            before: op1.before,
            after: op1.after,
            planHash: setup.plan.hash,
          },
        },
      ],
    };
    const encodedSecond = encodeCommitRecord(secondIntentRecord);
    expect(encodedSecond.ok).toBe(true);
    if (!encodedSecond.ok) return;

    const paths = resolveStorePaths(dataDir, worldId);
    if (!paths.ok) return;
    const origBytes = fs.readFileSync(paths.value.journalPath);
    fs.writeFileSync(paths.value.journalPath, Buffer.concat([origBytes, encodedSecond.value]), {
      mode: FILE_MODE,
    });

    // Issue matching writes on mock world to generate authentic v2 closure proofs
    world.control.injectWriteFault(worldId, op0.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    world.control.injectWriteFault(worldId, op1.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    await world.apply(worldId, op0, allowDispatch, new AbortController().signal);
    await world.apply(worldId, op1, allowDispatch, new AbortController().signal);

    // Step 3: Reopen multi-cause world
    const { journal } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([
        { taskId: setup.taskId, operationId: op0.operationId },
        { taskId: setup.taskId, operationId: op1.operationId },
      ]),
    );

    const fullRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    const halfRegion = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });

    // Close op0 & record CLOSURE_VERIFIED, then take mid-observation BEFORE op1 closes
    const c0 = world.control.closeWrite(worldId, op0.operationId, "NOT_APPLIED");
    expect((await journal.recordClosureVerified({ worldId, closed: c0 })).ok).toBe(true);
    const midObs = await readVerifiedObservationForTest(journal, world, worldId, fullRegion);

    // Close op1 (not yet persisted via CLOSURE_VERIFIED) -> release must fail
    const c1 = world.control.closeWrite(worldId, op1.operationId, "NOT_APPLIED");
    expect(
      (await journal.releaseQuarantine({ worldId, closed: [c0, c1], observations: [midObs] })).ok,
    ).toBe(false);

    // Persist CLOSURE_VERIFIED for op1
    const cv1 = await journal.recordClosureVerified({ worldId, closed: c1 });
    expect(cv1.ok).toBe(true);
    if (!cv1.ok) return;

    // 1. Mid observation precedes C_2 -> rejected
    expect(
      (await journal.releaseQuarantine({ worldId, closed: [c0, c1], observations: [midObs] })).ok,
    ).toBe(false);

    // 2. Post-closure observation covering ONLY (0,0,0) -> missing (1,0,0) -> rejected
    const halfObs = await readVerifiedObservationForTest(journal, world, worldId, halfRegion);
    expect(
      (await journal.releaseQuarantine({ worldId, closed: [c0, c1], observations: [halfObs] })).ok,
    ).toBe(false);

    // 3. Cross-world observation mixed in -> FORBIDDEN
    const otherWorldObs = await world.readWithEvidence(
      "other-world-x",
      fullRegion,
      new AbortController().signal,
    );
    if (otherWorldObs.ok) {
      const crossObs: VerifiedObservation = {
        snapshot: otherWorldObs.value.snapshot,
        receipt: {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          observationId: otherWorldObs.value.observationId,
          worldId: "other-world-x",
          region: fullRegion,
          snapshotHash: otherWorldObs.value.snapshot.hash,
          startedAt: otherWorldObs.value.startedAt,
          observedAt: otherWorldObs.value.snapshot.observedAt,
          startedAfterCommitSeq: cv1.value.closureCommitSeq,
          adapterProvenance: otherWorldObs.value.adapterProvenance,
          ...(otherWorldObs.value.causalSeq !== undefined
            ? { causalSeq: otherWorldObs.value.causalSeq }
            : {}),
        },
      };
      const crossRes = await journal.releaseQuarantine({
        worldId,
        closed: [c0, c1],
        observations: [crossObs],
      });
      expect(crossRes.ok).toBe(false);
      if (!crossRes.ok) {
        expect(crossRes.error.code).toBe("INVALID_INPUT");
      }

      // Cross-world call targeting another worldId on this journal -> FORBIDDEN
      const wrongWorldCall = await journal.releaseQuarantine({
        worldId: "other-world-x",
        closed: [{ ...c0, worldId: "other-world-x" }],
        observations: [crossObs],
      });
      expect(wrongWorldCall.ok).toBe(false);
      if (!wrongWorldCall.ok) {
        expect(wrongWorldCall.error.code).toBe("FORBIDDEN");
      }
    }

    // 4. Future startedAfterCommitSeq (> current commitSeq) -> FORBIDDEN
    const fullPostObs = await readVerifiedObservationForTest(journal, world, worldId, fullRegion);
    const futureSeqObs: VerifiedObservation = {
      ...fullPostObs,
      receipt: {
        ...fullPostObs.receipt,
        startedAfterCommitSeq: cv1.value.closureCommitSeq + 99,
      },
    };
    const futureRes = await journal.releaseQuarantine({
      worldId,
      closed: [c0, c1],
      observations: [futureSeqObs],
    });
    expect(futureRes.ok).toBe(false);
    if (!futureRes.ok) {
      expect(futureRes.error.code).toBe("FORBIDDEN");
    }

    // 5. Provenance verifier fault -> FORBIDDEN, quarantine preserved
    world.control.setRejectProvenance(true);
    const rejProv = await journal.releaseQuarantine({
      worldId,
      closed: [c0, c1],
      observations: [fullPostObs],
    });
    expect(rejProv.ok).toBe(false);
    if (!rejProv.ok) {
      expect(rejProv.error.code).toBe("FORBIDDEN");
    }
    world.control.setRejectProvenance(false);

    // 6. All 9 ADR-0008 conditions satisfied -> single atomic RELEASE_QUARANTINE clears BOTH causes!
    const released = await journal.releaseQuarantine({
      worldId,
      closed: [c0, c1],
      observations: [fullPostObs],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));

    // Reopen confirms atomic release persisted cleanly
    await journal.close();
    const { journal: jReopened } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect(await jReopened.listQuarantined(worldId)).toEqual(ok([]));
    await jReopened.close();
  });

  it("handles fsync faults on CLOSURE_VERIFIED and RELEASE_QUARANTINE without prematurely releasing quarantine", async () => {
    const dataDir = trackDir();
    const worldId = "at10-fsync-faults";
    const clock = createTestClock("2026-12-15T14:00:00.000Z");
    const world = new MockWorldAdapter({ clock });
    const faultIo = createFaultInjectableIo();
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

    const lease = createIsolatedTestLease(worldId, clock.now());
    if (!lease.ok) return;

    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock,
      io: faultIo.io,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect((await journal.open()).ok).toBe(true);

    const setup = await setupTaskToAwaitingApproval({
      journal,
      worldId,
      principalId: "op-f",
      requestId: "req-f",
      approvalId: "appr-f",
      clock,
    });
    const op0 = setup.plan.operations[0];
    if (op0 === undefined) return;
    const started = await journal.startExecution({
      taskId: setup.taskId,
      approvalId: "appr-f",
      principalId: "op-f",
      expectedRevision: setup.revision,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const toExec = await journal.append(setup.taskId, started.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "f-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    expect(toExec.ok).toBe(true);
    if (!toExec.ok) return;
    const intent = await journal.append(setup.taskId, toExec.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "f-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId: started.value.executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: setup.plan.hash,
      },
    });
    expect(intent.ok).toBe(true);
    if (!intent.ok) return;
    world.control.injectWriteFault(worldId, op0.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
    await world.apply(worldId, op0, allowDispatch, new AbortController().signal);

    const closed = world.control.closeWrite(worldId, op0.operationId, "NOT_APPLIED");

    // 1. fsync fail (dropped) on CLOSURE_VERIFIED -> STORE_UNCERTAIN -> reopen -> retry succeeds
    faultIo.failNextFsync("DROP_UNFLUSHED_ON_FAIL", "EIO");
    expect((await journal.recordClosureVerified({ worldId, closed })).ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect((await journal.reopen()).ok).toBe(true);

    // 2. fsync fail (flushed) on CLOSURE_VERIFIED -> STORE_UNCERTAIN -> reopen -> idempotent retry returns original seq
    faultIo.failNextFsync("AFTER_WRITE", "EIO");
    expect((await journal.recordClosureVerified({ worldId, closed })).ok).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");
    expect((await journal.reopen()).ok).toBe(true);

    const idempotentClosure = await journal.recordClosureVerified({ worldId, closed });
    expect(idempotentClosure.ok).toBe(true);

    // 3. fsync fail (dropped) on RELEASE_QUARANTINE -> STORE_UNCERTAIN -> quarantine MUST stay active after reopen!
    const postObs = await readVerifiedObservationForTest(journal, world, worldId, region);
    faultIo.failNextFsync("DROP_UNFLUSHED_ON_FAIL", "EIO");
    expect(
      (await journal.releaseQuarantine({ worldId, closed: [closed], observations: [postObs] })).ok,
    ).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");

    expect((await journal.reopen()).ok).toBe(true);
    expect(await journal.listQuarantined(worldId)).toEqual(
      ok([{ taskId: setup.taskId, operationId: op0.operationId }]),
    );

    // 4. fsync fail (flushed) on RELEASE_QUARANTINE -> STORE_UNCERTAIN -> reopen reflects durable release
    faultIo.failNextFsync("AFTER_WRITE", "EIO");
    expect(
      (await journal.releaseQuarantine({ worldId, closed: [closed], observations: [postObs] })).ok,
    ).toBe(false);
    expect(journal.getHealth().status).toBe("STORE_UNCERTAIN");

    expect((await journal.reopen()).ok).toBe(true);
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));

    await journal.close();
    expect(faultIo.getOpenFdCount()).toBe(0);
  });

  it("verifies value-based ClosedWrite and ObservationReceipt across real OS child-process crash and restart without WeakMap", async () => {
    const dataDir = trackDir();
    const worldId = "at10-child-proc-v2";
    const secret = "child-proc-shared-secret-v2";

    const workerScript = `
      import { FileJournal } from ${JSON.stringify(distEntryUrl)};
      import { createIsolatedTestLease } from ${JSON.stringify(testingEntryUrl)};
      import {
        BUILD_PLAN_SCHEMA_VERSION,
        EVIDENCE_CONTRACT_VERSION,
        JOURNAL_EVENT_SCHEMA_VERSION,
        computeBuildPlanHash,
        computeSnapshotHash,
        ok,
      } from ${JSON.stringify(sharedDistUrl)};
      import {
        MockWorldAdapter,
        createMockClosureProofVerifier,
        createMockObservationProvenanceVerifier,
        createTestClock,
      } from ${JSON.stringify(testSupportDistUrl)};

      const dataDir = process.argv[1];
      const worldId = process.argv[2];
      const secret = process.argv[3];
      const clock = createTestClock("2026-12-15T15:00:00.000Z");
      const world = new MockWorldAdapter({ clock, provenanceSecret: secret });
      const lease = createIsolatedTestLease(worldId, clock.now());
      if (!lease.ok) process.exit(2);

      const journal = new FileJournal({
        dataDir,
        canonicalWorldId: worldId,
        ownership: lease.value,
        clock,
        closureProofVerifier: createMockClosureProofVerifier(secret),
        observationProvenanceVerifier: createMockObservationProvenanceVerifier(secret),
      });
      if (!(await journal.open()).ok) process.exit(3);

      const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
      const reg = await journal.register(
        { kind: "BUILD", request: { goal: "Child v2 test", worldId, region } },
        "child-op",
        "child-v2-req-1",
      );
      if (!reg.ok) process.exit(4);
      const taskId = reg.value.taskId;
      let rev = reg.value.revision;

      for (const [idx, pair] of [
        ["CREATED", "OBSERVING"],
        ["OBSERVING", "PLANNING"],
        ["PLANNING", "VALIDATING"],
        ["VALIDATING", "AWAITING_APPROVAL"],
      ].entries()) {
        const r = await journal.append(taskId, rev, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "cp-" + idx,
          at: clock.now(),
          kind: "TASK",
          payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
        });
        if (!r.ok) process.exit(5);
        rev = r.value.revision;
      }

      const snapHash = computeSnapshotHash({
        worldId,
        region,
        cells: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" }],
      });
      const op0 = {
        operationId: taskId + ":op-0",
        position: { x: 0, y: 0, z: 0 },
        before: "minecraft:air",
        after: "minecraft:stone",
      };
      const planBase = {
        schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
        kind: "BUILD",
        taskId,
        worldId,
        region,
        snapshotHash: snapHash,
        policyVersion: "policy-v1",
        target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" }],
        operations: [op0],
      };
      const plan = { ...planBase, hash: computeBuildPlanHash(planBase) };

      const pRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "cp-plan",
        at: clock.now(),
        kind: "PLAN",
        payload: { plan },
      });
      if (!pRes.ok) process.exit(6);
      rev = pRes.value.revision;

      const aRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "cp-appr",
        at: clock.now(),
        kind: "APPROVAL",
        payload: {
          approvalId: "cp-appr-1",
          approval: {
            taskId,
            planHash: plan.hash,
            worldId,
            region,
            snapshotHash: snapHash,
            policyVersion: "policy-v1",
            principalId: "child-op",
            expiresAt: "2026-12-15T16:00:00.000Z",
          },
        },
      });
      if (!aRes.ok) process.exit(7);
      rev = aRes.value.revision;

      const startRes = await journal.startExecution({
        taskId,
        approvalId: "cp-appr-1",
        principalId: "child-op",
        expectedRevision: rev,
      });
      if (!startRes.ok) process.exit(8);
      rev = startRes.value.revision;

      const execRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "cp-exec",
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
      });
      if (!execRes.ok) process.exit(9);
      rev = execRes.value.revision;

      const intentRes = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "cp-intent",
        at: clock.now(),
        kind: "WRITE_INTENT",
        payload: {
          worldId,
          executionId: startRes.value.executionId,
          operationId: op0.operationId,
          position: op0.position,
          before: op0.before,
          after: op0.after,
          planHash: plan.hash,
        },
      });
      if (!intentRes.ok) process.exit(10);

      world.control.injectWriteFault(worldId, op0.operationId, { kind: "UNKNOWN_LOST_RESPONSE" });
      await world.apply(worldId, op0, (send) => { send(); return ok({ issued: true }); }, new AbortController().signal);

      // Capture a pre-closure observation before closing
      const seqBefore = await journal.getCommitSeq(worldId);
      const preRead = await world.readWithEvidence(worldId, region, new AbortController().signal);
      if (!seqBefore.ok || !preRead.ok) process.exit(11);
      const preObs = {
        snapshot: preRead.value.snapshot,
        receipt: {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          observationId: preRead.value.observationId,
          worldId,
          region,
          snapshotHash: preRead.value.snapshot.hash,
          startedAt: preRead.value.startedAt,
          observedAt: preRead.value.snapshot.observedAt,
          startedAfterCommitSeq: seqBefore.value,
          adapterProvenance: preRead.value.adapterProvenance,
          ...(preRead.value.causalSeq !== undefined ? { causalSeq: preRead.value.causalSeq } : {}),
        },
      };

      const closed = world.control.closeWrite(worldId, op0.operationId, "NOT_APPLIED");
      const cv = await journal.recordClosureVerified({ worldId, closed });
      if (!cv.ok) process.exit(12);

      // Emit serialized JSON and abruptly terminate child process!
      console.log(JSON.stringify({ taskId, opId: op0.operationId, closed, preObs, closureCommitSeq: cv.value.closureCommitSeq }));
      process.exit(137);
    `;

    const proc = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", workerScript, dataDir, worldId, secret],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(proc.status).toBe(137);

    const parsed = JSON.parse(proc.stdout.trim()) as {
      taskId: string;
      opId: string;
      closed: ClosedWrite;
      preObs: VerifiedObservation;
      closureCommitSeq: number;
    };

    // Fresh parent process opens journal with stateless verifiers (zero shared in-memory objects!)
    const clock = createTestClock("2026-12-15T15:05:00.000Z");
    const freshWorld = new MockWorldAdapter({
      clock,
      provenanceSecret: secret,
      emitCausalSeq: false,
    });
    const { journal } = await openTestFileJournal({
      dataDir,
      worldId,
      clock,
      closureProofVerifier: createMockClosureProofVerifier(secret),
      observationProvenanceVerifier: createMockObservationProvenanceVerifier(secret),
    });

    const restartReport = await recoverWorldOnRestart({ journal, worldId, clock });
    expect(restartReport.ok).toBe(true);
    if (restartReport.ok) {
      expect(restartReport.value.interruptedTaskIds).toEqual([parsed.taskId]);
      expect(restartReport.value.worldQuarantined).toBe(true);
    }

    // 1. Pre-closure serialized observation from crashed child MUST still be rejected after restart!
    const preRejected = await journal.releaseQuarantine({
      worldId,
      closed: [parsed.closed],
      observations: [parsed.preObs],
    });
    expect(preRejected.ok).toBe(false);

    // 2. Fresh post-restart observation (serialized via JSON round-trip!) releases quarantine cleanly!
    const region = createTestRegion({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    const freshObs = await readVerifiedObservationForTest(journal, freshWorld, worldId, region);
    const jsonRoundTrippedObs = JSON.parse(JSON.stringify(freshObs)) as VerifiedObservation;
    const jsonRoundTrippedClosed = JSON.parse(JSON.stringify(parsed.closed)) as ClosedWrite;

    const released = await journal.releaseQuarantine({
      worldId,
      closed: [jsonRoundTrippedClosed],
      observations: [jsonRoundTrippedObs],
    });
    expect(released).toEqual(ok({ released: true }));
    expect(await journal.listQuarantined(worldId)).toEqual(ok([]));
    await journal.close();
  });
});

export { computeSnapshotHash };
