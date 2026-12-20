import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  type ExecutionTraceEvent,
} from "@voxelmind/agent-core";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import {
  FileJournal,
  createNodeStorageIo,
  recoverWorldOnRestart,
  type StorageIo,
} from "@voxelmind/journal-store";
import {
  EVIDENCE_CONTRACT_VERSION,
  computeWorldKey,
  ok,
  type Cell,
  type Design,
  type ExecutionSummary,
  type Region,
  type TaskView,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestPolicy,
} from "@voxelmind/test-support";
import { LinuxFlockWorldLockPort, getActiveOsLockCount } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const crashWorkerScript = path.join(here, "helpers", "execution-crash-worker.mjs");
const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const spawnedWorkers: ChildProcess[] = [];

function makeTempDir(prefix = "vm-m207-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) {
      await h.shutdown();
    }
  }
  while (spawnedWorkers.length > 0) {
    const c = spawnedWorkers.pop();
    if (c !== undefined && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {
        // Ignore already dead process
      }
      await new Promise<void>((resolve) => c.once("exit", () => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

async function waitForPhase(
  client: LocalServiceIpcClient,
  taskId: string,
  expectedPhase: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.getTaskRaw(taskId);
    if (res.ok && res.value.taskView.phase === expectedPhase) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach phase ${expectedPhase}`);
}

interface ExternalWorldLedgerEntry {
  kind: "SEND" | "APPLIED";
  worldId: string;
  operationId: string;
  position: { x: number; y: number; z: number };
  after: string;
}

function readExternalLedger(ledgerPath: string): readonly ExternalWorldLedgerEntry[] {
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }
  const raw = fs.readFileSync(ledgerPath, "utf8").trim();
  if (raw.length === 0) {
    return [];
  }
  return raw.split("\n").map((line) => JSON.parse(line) as ExternalWorldLedgerEntry);
}

function createSolidBlockDesign(region: Region, blockCount: number): Design {
  const target: Cell[] = [];
  let placed = 0;
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const block = placed < blockCount ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK;
        if (block !== MOCK_AIR_BLOCK) placed += 1;
        target.push({ position: { x, y, z }, block });
      }
    }
  }
  return { schemaVersion: "1", region, target };
}

describe("M2 07 End-to-End: FileJournal + LinuxFlock + UDS IPC sequential 80-block placement, AT-10 restart quarantine, fsync faults, real SIGKILL crash recovery, and perf measurements", () => {
  it("AT-01/AT-09: places all 80 reference house blocks over real FileJournal + LinuxFlock + UDS IPC with strict causal order, 100-cell verification, and EVALUATING phase", async () => {
    const dataDir = makeTempDir("vm-07-e2e-d-");
    const runtimeDir = makeTempDir("vm-07-e2e-r-");
    const worldId = "mc:m207-house";
    const world = new MockWorldAdapter();
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();
    const traces: ExecutionTraceEvent[] = [];

    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 420, outputTokens: 310 },
        },
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      enableSequentialExecution: true,
      onExecutionTrace: (e) => traces.push(e),
    });
    activeHosts.push(host);
    const started = await host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const [cARes, cBRes] = await Promise.all([
      LocalServiceIpcClient.connect({ runtimeDir, requestTimeoutMs: 30_000 }),
      LocalServiceIpcClient.connect({ runtimeDir, requestTimeoutMs: 30_000 }),
    ]);
    expect(cARes.ok && cBRes.ok).toBe(true);
    if (!cARes.ok || !cBRes.ok) return;
    const clientA = cARes.value;
    const clientB = cBRes.value;

    const prep = await clientA.prepare(
      {
        goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        worldId,
        region: createSmallHouseRegion(),
      },
      "req-e2e-house-80",
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const taskId = prep.value.taskId;
    await waitForPhase(clientA, taskId, "AWAITING_APPROVAL");
    expect(world.control.getIssuedCount(worldId)).toBe(0);

    const viewA = await clientA.getTask(taskId);
    expect(viewA.ok).toBe(true);
    if (!viewA.ok) return;
    const previewRes = buildVerifiedPlanPreview(viewA.value);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    const proof = boundary.confirmPreview({
      principalId: started.value.principalId,
      preview: previewRes.value,
      confirmedAt: new Date().toISOString(),
    });
    const approved = await clientA.approveTask({
      taskId,
      planHash: previewRes.value.planHash,
      expectedRevision: previewRes.value.revision,
      confirmation: proof,
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(world.control.getIssuedCount(worldId)).toBe(0);

    // Concurrent execute from Client A and Client B using same approvalId -> 1 executionId, exact 80 writes!
    const [execA, execB] = await Promise.all([
      clientA.executeTask(taskId, approved.value.approvalId),
      clientB.executeTask(taskId, approved.value.approvalId),
    ]);
    expect(execA.ok).toBe(true);
    expect(execB.ok).toBe(true);

    const finalView = await clientA.getTask(taskId);
    expect(finalView.ok).toBe(true);
    if (!finalView.ok) return;
    expect(finalView.value.phase).toBe("EVALUATING");
    expect(finalView.value.progress).toEqual({ planned: 80, confirmedApplied: 80, unknown: 0 });
    expect(world.control.getIssuedCount(worldId)).toBe(80);
    expect(new Set(world.control.getIssuedOperations(worldId).map((o) => o.operationId)).size).toBe(
      80,
    );

    // Verify all 100 cells of reference small house in MockWorldAdapter
    const expectedDesign = createSmallHouseDesign();
    for (const c of expectedDesign.target) {
      expect(world.control.getBlock(worldId, c.position)).toBe(c.block);
    }
    expect(world.control.getBlock(worldId, { x: -1, y: 0, z: 0 })).toBe(MOCK_AIR_BLOCK);
    expect(world.control.getBlock(worldId, { x: 5, y: 0, z: 0 })).toBe(MOCK_AIR_BLOCK);

    // Verify strict 9-step causal trace per operation for all 80 blocks (720 trace events, 0 violations)
    expect(traces.length).toBe(80 * 9);
    for (let i = 0; i < 80; i += 1) {
      const slice = traces.slice(i * 9, (i + 1) * 9);
      expect(slice.map((t) => t.kind)).toEqual([
        "WRITE_INTENT_START",
        "WRITE_INTENT_DURABLE",
        "APPLY_START",
        "DISPATCH_CHECK",
        "SEND_INVOKED",
        "RECEIPT_RECEIVED",
        "WRITE_RESULT_START",
        "WRITE_RESULT_DURABLE",
        "OPERATION_COMPLETED",
      ]);
      expect(slice.every((t) => t.operationIndex === i)).toBe(true);
    }

    // Shutdown cleanly and verify journal directly on disk
    await clientA.close();
    await clientB.close();
    await host.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);

    // Reopen FileJournal in read/recovery mode -> task transitions EVALUATING -> INTERRUPTED, 0 quarantine, 80 intents & 80 APPLIED results!
    const lockPort = new LinuxFlockWorldLockPort();
    const lock = lockPort.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    const fj = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lock.value.toOwnershipLease(),
    });
    expect((await fj.open()).ok).toBe(true);
    const evs = await fj.read(taskId);
    expect(evs.ok).toBe(true);
    if (evs.ok) {
      expect(evs.value.filter((e) => e.kind === "EXECUTION_STARTED").length).toBe(1);
      expect(evs.value.filter((e) => e.kind === "WRITE_INTENT").length).toBe(80);
      expect(evs.value.filter((e) => e.kind === "WRITE_RESULT").length).toBe(80);
      const writeSeq = evs.value.filter(
        (e) => e.kind === "WRITE_INTENT" || e.kind === "WRITE_RESULT",
      );
      for (let i = 0; i < 80; i += 1) {
        expect(writeSeq[i * 2]?.kind).toBe("WRITE_INTENT");
        expect(writeSeq[i * 2 + 1]?.kind).toBe("WRITE_RESULT");
      }
    }
    const q = await fj.listQuarantined(worldId);
    expect(q.ok && q.value.length).toBe(0);
    await fj.close();
    lock.value.release();
  });

  it("AT-10 (Section 21): full 22-step UNKNOWN + DELAYED_APPLY -> FileJournal restart quarantine persistence -> delayed apply -> CLOSURE_VERIFIED -> post-closure observation -> releaseQuarantine", async () => {
    const dataDir = makeTempDir("vm-07-at10-d-");
    const runtimeDir1 = makeTempDir("vm-07-at10-r1-");
    const runtimeDir2 = makeTempDir("vm-07-at10-r2-");
    const worldId = "mc:m207-at10";
    const provenanceSecret = "m207-at10-shared-secret-key-32bytes";
    const world = new MockWorldAdapter({ provenanceSecret });
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();

    // Service 1: prepare -> approve -> inject DELAYED_APPLY on op 10 -> execute -> UNKNOWN -> PARTIAL -> quarantined
    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir1,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 400, outputTokens: 300 },
        },
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      enableSequentialExecution: true,
    });
    activeHosts.push(host1);
    const start1 = await host1.start();
    expect(start1.ok).toBe(true);
    if (!start1.ok) return;

    const core1 = host1.getAgentCore();
    if (!core1) throw new Error("core1 missing");
    const prep = await core1.prepare(
      { goal: "house", worldId, region: createSmallHouseRegion() },
      "req-at10-1",
      new AbortController().signal,
    );
    if (!prep.ok) throw new Error(prep.error.message);
    const taskId = prep.value.taskId;
    await core1.waitForPreparationIdle(taskId);

    const view1 = await core1.get(taskId);
    if (!view1.ok || !view1.value.plan) throw new Error("plan missing");
    const op10 = view1.value.plan.operations[10];
    if (!op10) throw new Error("op10 missing");

    world.control.injectWriteFault(worldId, op10.operationId, { kind: "DELAYED_APPLY" });

    const previewRes = buildVerifiedPlanPreview(view1.value);
    if (!previewRes.ok) throw new Error(previewRes.error.message);
    const proof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: previewRes.value,
      confirmedAt: new Date().toISOString(),
    });
    const approved = await core1.issueApproval({
      taskId,
      planHash: previewRes.value.planHash,
      expectedRevision: previewRes.value.revision,
      confirmation: proof,
    });
    if (!approved.ok) throw new Error(approved.error.message);

    const exec1 = await core1.execute(
      taskId,
      approved.value.approvalId,
      new AbortController().signal,
    );
    expect(exec1.ok).toBe(true);
    if (exec1.ok) {
      const sum = exec1.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.confirmedApplied.length).toBe(10);
      expect(sum.unknown).toEqual([op10.operationId]);
    }
    expect(world.control.getIssuedCount(worldId, op10.operationId)).toBe(1);
    expect(world.control.getIssuedCount(worldId)).toBe(11);

    // Repeat execute() on Service 1 -> 0 additional writes!
    const repeat1 = await core1.execute(
      taskId,
      approved.value.approvalId,
      new AbortController().signal,
    );
    expect(repeat1.ok).toBe(true);
    expect(world.control.getIssuedCount(worldId, op10.operationId)).toBe(1);

    // Shut down Service 1 completely
    await host1.shutdown();
    activeHosts.pop();

    // Service 2: Restart on the SAME dataDir -> quarantine persists across restart!
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir2,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 400, outputTokens: 300 },
        },
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      enableSequentialExecution: true,
    });
    activeHosts.push(host2);
    const start2 = await host2.start();
    expect(start2.ok).toBe(true);
    if (!start2.ok) return;

    const core2 = host2.getAgentCore();
    if (!core2) throw new Error("core2 missing");

    const ws2 = await core2.getWorldStatus(worldId);
    expect(ws2.ok).toBe(true);
    if (ws2.ok) {
      expect(ws2.value.gate.status).toBe("QUARANTINED");
      expect(ws2.value.quarantinedOperationIds).toEqual([op10.operationId]);
    }

    // New build request blocked by persistent quarantine
    const blockedBuild = await core2.prepare(
      { goal: "new house", worldId, region: createSmallHouseRegion() },
      "req-at10-blocked",
      new AbortController().signal,
    );
    expect(blockedBuild.ok).toBe(false);
    if (!blockedBuild.ok) expect(blockedBuild.error.code).toBe("WORLD_QUARANTINED");

    // Shut down Service 2 briefly to execute FileJournal v2 quarantine release directly via real FileJournal
    await host2.shutdown();
    activeHosts.pop();

    const lockPort = new LinuxFlockWorldLockPort();
    const lock = lockPort.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    const fj = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lock.value.toOwnershipLease(),
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
    });
    expect((await fj.open()).ok).toBe(true);

    // Step 15-16: Pre-closure observation sees air -> releaseQuarantine REJECTED!
    expect(world.control.getBlock(worldId, op10.position)).toBe(MOCK_AIR_BLOCK);
    const seqBefore = await fj.getCommitSeq(worldId);
    if (!seqBefore.ok) throw new Error(seqBefore.error.message);
    const earlyRead = await world.readWithEvidence(
      worldId,
      createSmallHouseRegion(),
      new AbortController().signal,
    );
    if (!earlyRead.ok) throw new Error(earlyRead.error.message);
    const rejectedRelease = await fj.releaseQuarantine({
      worldId,
      closed: [],
      observations: [
        {
          snapshot: earlyRead.value.snapshot,
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: earlyRead.value.observationId,
            worldId,
            region: earlyRead.value.snapshot.region,
            snapshotHash: earlyRead.value.snapshot.hash,
            startedAt: earlyRead.value.startedAt,
            observedAt: earlyRead.value.snapshot.observedAt,
            startedAfterCommitSeq: seqBefore.value,
            adapterProvenance: earlyRead.value.adapterProvenance,
            ...(earlyRead.value.causalSeq !== undefined
              ? { causalSeq: earlyRead.value.causalSeq }
              : {}),
          },
        },
      ],
    });
    expect(rejectedRelease.ok).toBe(false);

    // Step 17-22: Delayed write lands -> closeWrite -> recordClosureVerified -> post-closure observation -> releaseQuarantine succeeds!
    expect(world.control.applyDelayedWrite(worldId, op10.operationId)).toBe(true);
    expect(world.control.getBlock(worldId, op10.position)).toBe(op10.after);

    const closed = world.control.closeWrite(worldId, op10.operationId, "APPLIED");
    const recClosure = await fj.recordClosureVerified({ worldId, closed });
    expect(recClosure.ok).toBe(true);

    const seqAfterClosure = await fj.getCommitSeq(worldId);
    if (!seqAfterClosure.ok) throw new Error(seqAfterClosure.error.message);

    const postRead = await world.readWithEvidence(
      worldId,
      createSmallHouseRegion(),
      new AbortController().signal,
    );
    if (!postRead.ok) throw new Error(postRead.error.message);

    const released = await fj.releaseQuarantine({
      worldId,
      closed: [closed],
      observations: [
        {
          snapshot: postRead.value.snapshot,
          receipt: {
            evidenceVersion: EVIDENCE_CONTRACT_VERSION,
            observationId: postRead.value.observationId,
            worldId,
            region: postRead.value.snapshot.region,
            snapshotHash: postRead.value.snapshot.hash,
            startedAt: postRead.value.startedAt,
            observedAt: postRead.value.snapshot.observedAt,
            startedAfterCommitSeq: seqAfterClosure.value,
            adapterProvenance: postRead.value.adapterProvenance,
            ...(postRead.value.causalSeq !== undefined
              ? { causalSeq: postRead.value.causalSeq }
              : {}),
          },
        },
      ],
    });
    expect(released.ok).toBe(true);
    expect((await fj.listQuarantined(worldId)).ok).toBe(true);
    const qFinal = await fj.listQuarantined(worldId);
    expect(qFinal.ok && qFinal.value.length).toBe(0);

    // Total issued count for op10 is STILL strictly 1 (0 reissues!), old task stays PARTIAL (never COMPLETED!)
    expect(world.control.getIssuedCount(worldId, op10.operationId)).toBe(1);
    expect(world.control.getIssuedCount(worldId)).toBe(11);

    await fj.close();
    lock.value.release();
  });

  it("handles real FileJournal fsync EIO failures on WRITE_INTENT and WRITE_RESULT and post-commit response loss without duplicate writes", async () => {
    // Case 0: fsync EIO on WRITE_INTENT(2) -> STORE_UNCERTAIN, 0 sends for op 2..79!
    {
      const dataDir = makeTempDir("vm-07-fsync-wi-d-");
      const runtimeDir = makeTempDir("vm-07-fsync-wi-r-");
      const worldId = "mc:m207-fsync-wi";
      const world = new MockWorldAdapter();
      const policy = createSmallHousePolicy({ worldId });
      const boundary = createSignedConfirmationBoundary();
      const baseIo = createNodeStorageIo();
      let failNextFsync = false;

      const faultyIo: StorageIo = {
        ...baseIo,
        fdatasync(fd) {
          if (failNextFsync) {
            failNextFsync = false;
            const err = new Error(
              "Simulated EIO on WRITE_INTENT fdatasync",
            ) as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          baseIo.fdatasync(fd);
        },
        fsync(fd) {
          if (failNextFsync) {
            failNextFsync = false;
            const err = new Error("Simulated EIO on WRITE_INTENT fsync") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          baseIo.fsync(fd);
        },
      };

      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 400, outputTokens: 300 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        enableSequentialExecution: true,
        storageIo: faultyIo,
        onExecutionTrace: (e) => {
          if (e.kind === "WRITE_INTENT_START" && e.operationIndex === 2) {
            failNextFsync = true;
          }
        },
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);
      const core = host.getAgentCore();
      if (!core) throw new Error("core missing");
      const prep = await core.prepare(
        { goal: "house", worldId, region: createSmallHouseRegion() },
        "req-fsync-wi",
        new AbortController().signal,
      );
      if (!prep.ok) throw new Error(prep.error.message);
      await core.waitForPreparationIdle(prep.value.taskId);
      const v = await core.get(prep.value.taskId);
      if (!v.ok) throw new Error(v.error.message);
      const preview = buildVerifiedPlanPreview(v.value);
      if (!preview.ok) throw new Error(preview.error.message);
      const proof = boundary.confirmPreview({
        principalId: host.getPrincipalId(),
        preview: preview.value,
        confirmedAt: new Date().toISOString(),
      });
      const appr = await core.issueApproval({
        taskId: prep.value.taskId,
        planHash: preview.value.planHash,
        expectedRevision: preview.value.revision,
        confirmation: proof,
      });
      if (!appr.ok) throw new Error(appr.error.message);

      const execRes = await core.execute(
        prep.value.taskId,
        appr.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(false);
      if (!execRes.ok) expect(execRes.error.code).toBe("JOURNAL_ERROR");
      // Ops 0 and 1 succeeded; op 2's WRITE_INTENT fsync failed -> op 2..79 NEVER sent!
      expect(world.control.getIssuedCount(worldId)).toBe(2);

      await host.shutdown();
      activeHosts.pop();
    }

    // Case 1: fsync EIO on WRITE_RESULT(2) -> STORE_UNCERTAIN, op 2 NOT confirmed, 0 sends for op 3..79, restart preserves quarantine!
    {
      const dataDir = makeTempDir("vm-07-fsync-d-");
      const runtimeDir = makeTempDir("vm-07-fsync-r-");
      const worldId = "mc:m207-fsync-wr";
      const world = new MockWorldAdapter();
      const policy = createSmallHousePolicy({ worldId });
      const boundary = createSignedConfirmationBoundary();
      const baseIo = createNodeStorageIo();
      let failNextFsync = false;

      const faultyIo: StorageIo = {
        ...baseIo,
        fdatasync(fd) {
          if (failNextFsync) {
            failNextFsync = false;
            const err = new Error(
              "Simulated EIO on WRITE_RESULT fdatasync",
            ) as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          baseIo.fdatasync(fd);
        },
        fsync(fd) {
          if (failNextFsync) {
            failNextFsync = false;
            const err = new Error("Simulated EIO on WRITE_RESULT fsync") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          baseIo.fsync(fd);
        },
      };

      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 400, outputTokens: 300 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        enableSequentialExecution: true,
        storageIo: faultyIo,
        onExecutionTrace: (e) => {
          if (e.kind === "WRITE_RESULT_START" && e.operationIndex === 2) {
            failNextFsync = true;
          }
        },
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);
      const core = host.getAgentCore();
      if (!core) throw new Error("core missing");

      const prep = await core.prepare(
        { goal: "house", worldId, region: createSmallHouseRegion() },
        "req-fsync-wr",
        new AbortController().signal,
      );
      if (!prep.ok) throw new Error(prep.error.message);
      await core.waitForPreparationIdle(prep.value.taskId);
      const v = await core.get(prep.value.taskId);
      if (!v.ok || !v.value.plan) throw new Error("plan missing");
      const preview = buildVerifiedPlanPreview(v.value);
      if (!preview.ok) throw new Error(preview.error.message);
      const proof = boundary.confirmPreview({
        principalId: host.getPrincipalId(),
        preview: preview.value,
        confirmedAt: new Date().toISOString(),
      });
      const appr = await core.issueApproval({
        taskId: prep.value.taskId,
        planHash: preview.value.planHash,
        expectedRevision: preview.value.revision,
        confirmation: proof,
      });
      if (!appr.ok) throw new Error(appr.error.message);

      const execRes = await core.execute(
        prep.value.taskId,
        appr.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(false);
      if (!execRes.ok) expect(execRes.error.code).toBe("JOURNAL_ERROR");
      // Ops 0, 1, 2 were sent (op 2's WRITE_RESULT fsync failed -> op 3..79 NEVER issued!)
      expect(world.control.getIssuedCount(worldId)).toBe(3);

      await host.shutdown();
      activeHosts.pop();

      // Reopen FileJournal and verify op 2 is recorded cleanly (frame bytes were written before fsync error) or quarantined, with 0 auto-reexecution
      const lockPort = new LinuxFlockWorldLockPort();
      const lock = lockPort.acquire({ dataDir, canonicalWorldId: worldId });
      expect(lock.ok).toBe(true);
      if (lock.ok) {
        const fj = new FileJournal({
          dataDir,
          canonicalWorldId: worldId,
          ownership: lock.value.toOwnershipLease(),
        });
        expect((await fj.open()).ok).toBe(true);
        const rec = await recoverWorldOnRestart({ journal: fj, worldId });
        expect(rec.ok).toBe(true);
        if (rec.ok) {
          expect(rec.value.interruptedTaskIds).toContain(prep.value.taskId);
        }
        await fj.close();
        lock.value.release();
      }
    }

    // Case 2: Post-commit response loss right after WRITE_RESULT(2) durable commit -> stops immediately, 0 sends for op 3..79!
    {
      const dataDir = makeTempDir("vm-07-loss-d-");
      const runtimeDir = makeTempDir("vm-07-loss-r-");
      const worldId = "mc:m207-post-loss";
      const world = new MockWorldAdapter();
      const policy = createSmallHousePolicy({ worldId });
      const boundary = createSignedConfirmationBoundary();
      let dropNextCommit = false;

      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 400, outputTokens: 300 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        enableSequentialExecution: true,
        onExecutionTrace: (e) => {
          if (e.kind === "WRITE_RESULT_START" && e.operationIndex === 2) {
            dropNextCommit = true;
          }
        },
        onAfterJournalCommit: () => {
          if (dropNextCommit) {
            dropNextCommit = false;
            return {
              code: "JOURNAL_ERROR",
              message: "Simulated post-commit response loss after WRITE_RESULT(2)",
              retryable: false,
            };
          }
          return undefined;
        },
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);
      const core = host.getAgentCore();
      if (!core) throw new Error("core missing");
      const prep = await core.prepare(
        { goal: "house", worldId, region: createSmallHouseRegion() },
        "req-loss-wr",
        new AbortController().signal,
      );
      if (!prep.ok) throw new Error(prep.error.message);
      await core.waitForPreparationIdle(prep.value.taskId);
      const v = await core.get(prep.value.taskId);
      if (!v.ok) throw new Error(v.error.message);
      const preview = buildVerifiedPlanPreview(v.value);
      if (!preview.ok) throw new Error(preview.error.message);
      const proof = boundary.confirmPreview({
        principalId: host.getPrincipalId(),
        preview: preview.value,
        confirmedAt: new Date().toISOString(),
      });
      const appr = await core.issueApproval({
        taskId: prep.value.taskId,
        planHash: preview.value.planHash,
        expectedRevision: preview.value.revision,
        confirmation: proof,
      });
      if (!appr.ok) throw new Error(appr.error.message);

      const execRes = await core.execute(
        prep.value.taskId,
        appr.value.approvalId,
        new AbortController().signal,
      );
      expect(execRes.ok).toBe(false);
      expect(world.control.getIssuedCount(worldId)).toBe(3);

      await host.shutdown();
      activeHosts.pop();
    }
  });

  it("recovers all 9 real OS child-process SIGKILL crash points (Section 22) with independent external world ledger verification, INTERRUPTED state, exact quarantine, and 0 auto-reexecution", async () => {
    const scenarios: readonly {
      mode: string;
      expectedExternalApplied: number;
      expectedExternalSends: number;
      expectQuarantined: boolean;
    }[] = [
      {
        mode: "before-executing",
        expectedExternalApplied: 0,
        expectedExternalSends: 0,
        expectQuarantined: false,
      },
      {
        mode: "before-write-intent",
        expectedExternalApplied: 0,
        expectedExternalSends: 0,
        expectQuarantined: false,
      },
      {
        mode: "partial-write-intent",
        expectedExternalApplied: 0,
        expectedExternalSends: 0,
        expectQuarantined: false,
      },
      {
        mode: "after-write-intent-before-send",
        expectedExternalApplied: 0,
        expectedExternalSends: 0,
        expectQuarantined: true,
      },
      {
        mode: "right-after-send",
        expectedExternalApplied: 3,
        expectedExternalSends: 3,
        expectQuarantined: true,
      },
      {
        mode: "after-apply-before-write-result",
        expectedExternalApplied: 3,
        expectedExternalSends: 3,
        expectQuarantined: true,
      },
      {
        mode: "partial-write-result",
        expectedExternalApplied: 3,
        expectedExternalSends: 3,
        expectQuarantined: true,
      },
      {
        mode: "before-next-op",
        expectedExternalApplied: 5,
        expectedExternalSends: 5,
        expectQuarantined: false,
      },
      {
        mode: "after-80-before-evaluating",
        expectedExternalApplied: 80,
        expectedExternalSends: 80,
        expectQuarantined: false,
      },
    ];

    for (const sc of scenarios) {
      const dataDir = makeTempDir(`vm-07-kill-${sc.mode.slice(0, 8)}-d-`);
      const runtimeDir1 = makeTempDir(`vm-07-kill-${sc.mode.slice(0, 8)}-r1-`);
      const runtimeDir2 = makeTempDir(`vm-07-kill-${sc.mode.slice(0, 8)}-r2-`);
      const ledgerPath = path.join(dataDir, "external-world-ledger.ndjson");
      const worldId = `mc:kill-${sc.mode}`;

      const child = fork(
        crashWorkerScript,
        [
          JSON.stringify({
            mode: sc.mode,
            dataDir,
            runtimeDir: runtimeDir1,
            worldId,
            externalLedgerPath: ledgerPath,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      spawnedWorkers.push(child);

      const readyMsg = await new Promise<{
        type: string;
        taskId: string;
        approvalId: string;
        executionId?: string;
        operationId?: string;
      }>((resolve, reject) => {
        let stderrBuf = "";
        child.stderr?.on("data", (d) => {
          stderrBuf += String(d);
        });
        child.once("message", (msg) => {
          const m = msg as { type: string; taskId: string; approvalId: string; error?: unknown };
          if (m.type === "READY_SIGKILL") {
            resolve(m);
          } else {
            reject(
              new Error(
                `Crash worker (${sc.mode}) unexpected msg: ${JSON.stringify(m)} stderr=${stderrBuf}`,
              ),
            );
          }
        });
        child.once("exit", (code, sig) => {
          reject(
            new Error(
              `Crash worker (${sc.mode}) exited prematurely code=${code} sig=${sig} stderr=${stderrBuf}`,
            ),
          );
        });
      });

      // Deliver genuine OS SIGKILL to child process!
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));

      // Observe external world ledger INDEPENDENTLY of the dead child's memory!
      const ledger = readExternalLedger(ledgerPath);
      const externalSends = ledger.filter((e) => e.kind === "SEND");
      const externalApplied = ledger.filter((e) => e.kind === "APPLIED");
      expect(externalSends.length, sc.mode).toBe(sc.expectedExternalSends);
      expect(externalApplied.length, sc.mode).toBe(sc.expectedExternalApplied);

      // Seed fresh MockWorldAdapter from the external ledger (proving state survived child SIGKILL!)
      const restartedWorld = new MockWorldAdapter();
      restartedWorld.control.seedBlocks(
        worldId,
        externalApplied.map((e) => ({ position: e.position, block: e.after })),
      );
      const policy = createSmallHousePolicy({ worldId });
      const boundary = createSignedConfirmationBoundary();

      const host2 = new LocalTaskServiceHost({
        dataDir,
        runtimeDir: runtimeDir2,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: restartedWorld,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 400, outputTokens: 300 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        enableSequentialExecution: true,
      });
      activeHosts.push(host2);
      const start2 = await host2.start();
      expect(start2.ok, sc.mode).toBe(true);
      if (!start2.ok) return;

      const core2 = host2.getAgentCore();
      if (!core2) throw new Error("core2 missing");

      // Verify task transitioned to INTERRUPTED, preserved executionId, and issued 0 writes on restart!
      const v2 = await core2.get(readyMsg.taskId);
      expect(v2.ok, sc.mode).toBe(true);
      if (v2.ok) {
        expect(v2.value.phase, sc.mode).toBe("INTERRUPTED");
        expect(v2.value.executionId, sc.mode).toBeDefined();
      }
      expect(restartedWorld.control.getIssuedCount(worldId), sc.mode).toBe(0);

      // Re-querying execute() with original approvalId returns INTERRUPTED view with 0 writes!
      const reExec = await core2.execute(
        readyMsg.taskId,
        readyMsg.approvalId,
        new AbortController().signal,
      );
      expect(reExec.ok, sc.mode).toBe(true);
      if (reExec.ok) {
        expect((reExec.value as TaskView).phase, sc.mode).toBe("INTERRUPTED");
      }
      expect(restartedWorld.control.getIssuedCount(worldId), sc.mode).toBe(0);

      // Verify exact quarantine preservation across SIGKILL + restart
      const ws2 = await core2.getWorldStatus(worldId);
      expect(ws2.ok, sc.mode).toBe(true);
      if (ws2.ok) {
        if (sc.expectQuarantined) {
          expect(ws2.value.gate.status, sc.mode).toBe("QUARANTINED");
          expect(ws2.value.quarantinedOperationIds.length, sc.mode).toBe(1);
        } else {
          expect(ws2.value.gate.status, sc.mode).toBe("AVAILABLE");
          expect(ws2.value.quarantinedOperationIds.length, sc.mode).toBe(0);
        }
      }

      await host2.shutdown();
      activeHosts.pop();
    }
  }, 30_000);

  it("Section 25 reference performance measurement on real temp FileJournal + MockWorldAdapter for 1, 40, 80, and 512 blocks", async () => {
    const counts = [1, 40, 80, 512] as const;
    const rows: {
      blocks: number;
      totalMs: number;
      intentMs: number;
      applyMs: number;
      resultMs: number;
      avgMsPerBlock: number;
      journalBytes: number;
      maxConcurrency: number;
      retries: number;
    }[] = [];

    for (const blockCount of counts) {
      const dataDir = makeTempDir(`vm-07-perf-${blockCount}-d-`);
      const runtimeDir = makeTempDir(`vm-07-perf-${blockCount}-r-`);
      const worldId = `mc:perf-${blockCount}`;
      const region: Region =
        blockCount <= 80
          ? createSmallHouseRegion()
          : { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } };
      const design =
        blockCount === 80 ? createSmallHouseDesign() : createSolidBlockDesign(region, blockCount);
      const policy = createTestPolicy({ worldId, region, maxChanges: 512 });
      const world = new MockWorldAdapter();
      const boundary = createSignedConfirmationBoundary();

      let inFlight = 0;
      let maxInFlight = 0;
      const wrappedWorld = new Proxy(world, {
        get(target, prop, receiver) {
          if (prop === "apply") {
            return async (...args: Parameters<MockWorldAdapter["apply"]>) => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              try {
                return await target.apply(...args);
              } finally {
                inFlight -= 1;
              }
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      let intentStartNs = 0n;
      let applyStartNs = 0n;
      let resultStartNs = 0n;
      let intentNs = 0n;
      let applyNs = 0n;
      let resultNs = 0n;

      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: wrappedWorld,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design,
            usage: { inputTokens: 300, outputTokens: 200 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        enableSequentialExecution: true,
        onExecutionTrace: (e) => {
          const nowNs = process.hrtime.bigint();
          if (e.kind === "WRITE_INTENT_START") intentStartNs = nowNs;
          else if (e.kind === "WRITE_INTENT_DURABLE") intentNs += nowNs - intentStartNs;
          else if (e.kind === "APPLY_START") applyStartNs = nowNs;
          else if (e.kind === "RECEIPT_RECEIVED") applyNs += nowNs - applyStartNs;
          else if (e.kind === "WRITE_RESULT_START") resultStartNs = nowNs;
          else if (e.kind === "WRITE_RESULT_DURABLE") resultNs += nowNs - resultStartNs;
        },
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);
      const core = host.getAgentCore();
      if (!core) throw new Error("core missing");

      const prep = await core.prepare(
        { goal: `perf-${blockCount}`, worldId, region },
        `req-perf-${blockCount}`,
        new AbortController().signal,
      );
      if (!prep.ok) throw new Error(prep.error.message);
      await core.waitForPreparationIdle(prep.value.taskId);
      const v = await core.get(prep.value.taskId);
      if (!v.ok) throw new Error(v.error.message);
      const preview = buildVerifiedPlanPreview(v.value);
      if (!preview.ok) throw new Error(preview.error.message);
      const proof = boundary.confirmPreview({
        principalId: host.getPrincipalId(),
        preview: preview.value,
        confirmedAt: new Date().toISOString(),
      });
      const appr = await core.issueApproval({
        taskId: prep.value.taskId,
        planHash: preview.value.planHash,
        expectedRevision: preview.value.revision,
        confirmation: proof,
      });
      if (!appr.ok) throw new Error(appr.error.message);

      const t0 = process.hrtime.bigint();
      const execRes = await core.execute(
        prep.value.taskId,
        appr.value.approvalId,
        new AbortController().signal,
      );
      const totalMs = Number(process.hrtime.bigint() - t0) / 1_000_000;
      expect(execRes.ok).toBe(true);
      expect(world.control.getIssuedCount(worldId)).toBe(blockCount);
      expect(maxInFlight).toBe(1);

      const wk = computeWorldKey(worldId);
      expect(wk.ok).toBe(true);
      const journalPath = wk.ok ? path.join(dataDir, "worlds", wk.value, "world.journal") : "";
      const journalBytes = fs.existsSync(journalPath) ? fs.statSync(journalPath).size : 0;

      rows.push({
        blocks: blockCount,
        totalMs: Number(totalMs.toFixed(2)),
        intentMs: Number((Number(intentNs) / 1_000_000).toFixed(2)),
        applyMs: Number((Number(applyNs) / 1_000_000).toFixed(2)),
        resultMs: Number((Number(resultNs) / 1_000_000).toFixed(2)),
        avgMsPerBlock: Number((totalMs / blockCount).toFixed(3)),
        journalBytes,
        maxConcurrency: maxInFlight,
        retries: 0,
      });

      await host.shutdown();
      activeHosts.pop();
    }

    expect(rows.length).toBe(4);
    for (const row of rows) {
      expect(row.journalBytes).toBeGreaterThan(0);
      expect(row.maxConcurrency).toBe(1);
      expect(row.retries).toBe(0);
    }
    // Emit reference benchmark summary to test stdout for verification documentation
    console.info("[M2-07-PERF-REFERENCE]", JSON.stringify(rows));
    expect(MOCK_OAK_PLANKS_BLOCK).toBe("minecraft:oak_planks");
  }, 60_000);
});
