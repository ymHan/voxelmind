import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVerifiedPlanPreview, createSignedConfirmationBoundary } from "@voxelmind/agent-core";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import { ok, type ExecutionSummary, type TaskView } from "@voxelmind/shared";
import {
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { getActiveOsLockCount } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const crashWorkerPath = path.resolve(here, "helpers/evaluation-crash-worker.mjs");

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-m209-"): string {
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
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

interface CrashWorkerReadyMsg {
  readonly type: "READY_SIGKILL";
  readonly pid: number;
  readonly mode: string;
  readonly taskId: string;
  readonly approvalId: string;
  readonly executionId: string;
  readonly unknownOpId: string;
}

function runCrashWorkerUntilSigkill(params: {
  mode: string;
  dataDir: string;
  runtimeDir: string;
  worldId: string;
  externalLedgerPath: string;
  provenanceSecret: string;
}): Promise<{ ready: CrashWorkerReadyMsg; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = fork(crashWorkerPath, [JSON.stringify(params)], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let readyMsg: CrashWorkerReadyMsg | undefined;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Crash worker mode="${params.mode}" timed out; stderr=${stderr}`));
    }, 15_000);

    child.on("message", (msg: unknown) => {
      if (typeof msg === "object" && msg !== null && "type" in msg) {
        const typed = msg as { type: string };
        if (typed.type === "READY_SIGKILL") {
          readyMsg = msg as CrashWorkerReadyMsg;
          child.kill("SIGKILL");
        } else if (typed.type === "ERROR" || typed.type === "UNEXPECTED_EXIT") {
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(new Error(`Crash worker mode="${params.mode}" failed: ${JSON.stringify(msg)}`));
        }
      }
    });

    child.on("exit", (_code, signal) => {
      clearTimeout(timer);
      if (readyMsg === undefined) {
        reject(
          new Error(`Crash worker mode="${params.mode}" exited early (sig=${signal}); ${stderr}`),
        );
        return;
      }
      resolve({ ready: readyMsg, signal });
    });
  });
}

describe("M2 09 End-to-End: Real FileJournal + LinuxFlock + UDS IPC full-target COMPLETED, AT-10 quarantine release, and 10 real SIGKILL crash-recovery points", () => {
  it("AT-01: completes 80-block small house (100/100 cells) to durable COMPLETED over UDS IPC and restores COMPLETED identically after service restart with 0 re-executions", async () => {
    const dataDir = makeTempDir("vm-09-at01-d-");
    const runtimeDir1 = makeTempDir("vm-09-at01-r1-");
    const runtimeDir2 = makeTempDir("vm-09-at01-r2-");
    const worldId = "mc:m209-house-at01";
    const provenanceSecret = "m209-at01-provenance-secret";
    const world = new MockWorldAdapter({ provenanceSecret });
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();

    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir1,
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
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    activeHosts.push(host1);
    expect((await host1.start()).ok).toBe(true);

    const client1Res = await LocalServiceIpcClient.connect({
      runtimeDir: runtimeDir1,
      requestTimeoutMs: 30_000,
    });
    expect(client1Res.ok).toBe(true);
    if (!client1Res.ok) return;
    const client1 = client1Res.value;

    const prep = await client1.prepare(
      {
        goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        worldId,
        region: createSmallHouseRegion(),
      },
      "req-m209-at01-house",
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const taskId = prep.value.taskId;
    const core1 = host1.getAgentCore();
    if (core1 === undefined) throw new Error("core1 missing");
    await core1.waitForPreparationIdle(taskId);
    expect(world.control.getIssuedCount(worldId)).toBe(0);

    const v1 = await client1.getTask(taskId);
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    const preview = buildVerifiedPlanPreview(v1.value);
    if (!preview.ok) throw new Error(preview.error.message);
    const proof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: preview.value,
      confirmedAt: new Date().toISOString(),
    });
    const appr = await client1.approveTask({
      taskId,
      planHash: preview.value.planHash,
      expectedRevision: preview.value.revision,
      confirmation: proof,
    });
    expect(appr.ok).toBe(true);
    if (!appr.ok) return;

    const execRes = await client1.executeTask(taskId, appr.value.approvalId);
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      expect(sum.status).toBe("COMPLETED");
      expect(sum.confirmedApplied.length).toBe(80);
      expect(sum.targetMismatches).toEqual([]);
      expect(sum.targetUnverified).toEqual([]);
      expect(sum.errors).toEqual([]);
    }
    expect(world.control.getIssuedCount(worldId)).toBe(80);

    await client1.close();
    await host1.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);

    // Restart Service 2 on same dataDir -> COMPLETED is durably restored (NOT INTERRUPTED, 0 writes!)
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir2,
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
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    activeHosts.push(host2);
    expect((await host2.start()).ok).toBe(true);

    const core2 = host2.getAgentCore();
    if (core2 === undefined) throw new Error("core2 missing");
    const viewAfterRestart = await core2.get(taskId);
    expect(viewAfterRestart.ok).toBe(true);
    if (viewAfterRestart.ok) {
      expect(viewAfterRestart.value.phase).toBe("COMPLETED");
      expect(viewAfterRestart.value.result?.status).toBe("COMPLETED");
      expect(viewAfterRestart.value.result?.confirmedApplied.length).toBe(80);
      expect(viewAfterRestart.value.result?.targetMismatches).toEqual([]);
      expect(viewAfterRestart.value.result?.targetUnverified).toEqual([]);
      expect(viewAfterRestart.value.worldGate.status).toBe("AVAILABLE");
    }
    expect(world.control.getIssuedCount(worldId)).toBe(80);

    await host2.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("AT-10: real FileJournal + LinuxFlock quarantine blocks BUILD/RECOVERY across restart, preserves PARTIAL, and releases atomically via product reconcileWorldQuarantine()", async () => {
    const dataDir = makeTempDir("vm-09-at10-d-");
    const runtimeDir1 = makeTempDir("vm-09-at10-r1-");
    const runtimeDir2 = makeTempDir("vm-09-at10-r2-");
    const runtimeDir3 = makeTempDir("vm-09-at10-r3-");
    const worldId = "mc:m209-at10-world";
    const provenanceSecret = "m209-at10-secret";
    const world = new MockWorldAdapter({ provenanceSecret });
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();

    const makeHost = (runtimeDir: string, enableRestartReconciliation = false) =>
      new LocalTaskServiceHost({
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
        closureProofVerifier: world.control.verifyClosureProof,
        observationProvenanceVerifier: world.control.verifyObservationProvenance,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
        enableRestartReconciliation,
      });

    const host1 = makeHost(runtimeDir1);
    activeHosts.push(host1);
    expect((await host1.start()).ok).toBe(true);
    const core1 = host1.getAgentCore();
    if (core1 === undefined) throw new Error("core1 missing");

    const prep = await core1.prepare(
      { goal: "house", worldId, region: createSmallHouseRegion() },
      "req-at10-1",
      new AbortController().signal,
    );
    if (!prep.ok) throw new Error(prep.error.message);
    const taskId = prep.value.taskId;
    await core1.waitForPreparationIdle(taskId);
    const v1 = await core1.get(taskId);
    if (!v1.ok || !v1.value.plan) throw new Error("plan missing");
    const op5 = v1.value.plan.operations[5];
    if (op5 === undefined) throw new Error("missing op5");
    world.control.injectWriteFault(worldId, op5.operationId, { kind: "DELAYED_APPLY" });

    const preview = buildVerifiedPlanPreview(v1.value);
    if (!preview.ok) throw new Error(preview.error.message);
    const proof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: preview.value,
      confirmedAt: new Date().toISOString(),
    });
    const appr = await core1.issueApproval({
      taskId,
      planHash: preview.value.planHash,
      expectedRevision: preview.value.revision,
      confirmation: proof,
    });
    if (!appr.ok) throw new Error(appr.error.message);

    const execRes = await core1.execute(
      taskId,
      appr.value.approvalId,
      new AbortController().signal,
    );
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect((execRes.value as ExecutionSummary).status).toBe("PARTIAL");
      expect((execRes.value as ExecutionSummary).unknown).toEqual([op5.operationId]);
    }
    expect(world.control.getIssuedCount(worldId)).toBe(6);

    await host1.shutdown();
    activeHosts.pop();

    // Restart Service 2 with automatic read-only post-restart reconciliation enabled!
    const host2 = makeHost(runtimeDir2, true);
    activeHosts.push(host2);
    expect((await host2.start()).ok).toBe(true);
    const core2 = host2.getAgentCore();
    if (core2 === undefined) throw new Error("core2 missing");

    // Quarantine preserved across restart; new BUILD blocked; prepareRecovery blocked; 0 writes!
    const ws2 = await core2.getWorldStatus(worldId);
    expect(ws2.ok && ws2.value.gate.status).toBe("QUARANTINED");
    const blockedBuild = await core2.prepare(
      { goal: "blocked", worldId, region: createSmallHouseRegion() },
      "req-at10-blocked",
      new AbortController().signal,
    );
    expect(blockedBuild.ok).toBe(false);
    if (!blockedBuild.ok) expect(blockedBuild.error.code).toBe("WORLD_QUARANTINED");
    const blockedRecovery = await core2.prepareRecovery(
      taskId,
      "req-at10-rec-blocked",
      new AbortController().signal,
    );
    expect(blockedRecovery.ok).toBe(false);

    // Post-restart reconciliation recorded UNRESOLVED_WRITE while keeping PARTIAL intact
    const v2 = await core2.get(taskId);
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.value.phase).toBe("PARTIAL");
      expect(v2.value.reconciliation?.writes).toEqual([
        { operationId: op5.operationId, processing: "PENDING", outcome: "UNKNOWN" },
      ]);
      expect(v2.value.recoveryExcluded?.[0]?.reason).toBe("UNRESOLVED_WRITE");
    }

    // Apply delayed write & close on adapter -> product reconcileWorldQuarantine releases atomically!
    world.control.applyDelayedWrite(worldId, op5.operationId);
    world.control.closeWrite(worldId, op5.operationId, "APPLIED");
    const relRes = await core2.reconcileWorldQuarantine(worldId, { reason: "RESTART_RECOVERY" });
    expect(relRes.ok && relRes.value.released).toBe(true);
    expect(world.control.getIssuedCount(worldId)).toBe(6);

    await host2.shutdown();
    activeHosts.pop();

    // Restart Service 3 -> AVAILABLE persists on disk, original task stays PARTIAL!
    const host3 = makeHost(runtimeDir3);
    activeHosts.push(host3);
    expect((await host3.start()).ok).toBe(true);
    const core3 = host3.getAgentCore();
    if (core3 === undefined) throw new Error("core3 missing");
    const ws3 = await core3.getWorldStatus(worldId);
    expect(ws3.ok && ws3.value.gate.status).toBe("AVAILABLE");
    const v3 = await core3.get(taskId);
    expect(v3.ok && v3.value.phase).toBe("PARTIAL");
    expect(v3.ok && v3.value.result?.status).toBe("PARTIAL");

    await host3.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("Section 11: recovers all 10 real OS child-process SIGKILL crash points across WRITE_RESULT, EVALUATING, COMPLETED commit, CLOSURE_VERIFIED, re-observation, and releaseQuarantine with 0 auto-reissue", async () => {
    const cases: readonly Readonly<{
      mode: string;
      expectedPhase: "INTERRUPTED" | "COMPLETED" | "PARTIAL";
      expectedQuarantined: boolean;
      expectClosureEvidenceBeforeRelease?: boolean;
      expectReconcileReleaseAfterRestart?: boolean;
    }>[] = [
      { mode: "before-last-write-result", expectedPhase: "INTERRUPTED", expectedQuarantined: true },
      { mode: "after-last-write-result", expectedPhase: "INTERRUPTED", expectedQuarantined: false },
      {
        mode: "after-evaluating-entered",
        expectedPhase: "INTERRUPTED",
        expectedQuarantined: false,
      },
      { mode: "during-target-reobserve", expectedPhase: "INTERRUPTED", expectedQuarantined: false },
      {
        mode: "after-eval-before-final-commit",
        expectedPhase: "INTERRUPTED",
        expectedQuarantined: false,
      },
      {
        mode: "after-final-commit-lost-response",
        expectedPhase: "COMPLETED",
        expectedQuarantined: false,
      },
      { mode: "during-closure-verified", expectedPhase: "PARTIAL", expectedQuarantined: true },
      {
        mode: "after-closure-verified-before-reobserve",
        expectedPhase: "PARTIAL",
        expectedQuarantined: true,
        expectClosureEvidenceBeforeRelease: true,
        expectReconcileReleaseAfterRestart: true,
      },
      {
        mode: "after-reobserve-before-release-commit",
        expectedPhase: "PARTIAL",
        expectedQuarantined: true,
        expectClosureEvidenceBeforeRelease: true,
        expectReconcileReleaseAfterRestart: true,
      },
      { mode: "after-release-commit", expectedPhase: "PARTIAL", expectedQuarantined: false },
    ];

    for (const c of cases) {
      const dataDir = makeTempDir(`vm-09-k-${c.mode.slice(0, 10)}-d-`);
      const runtimeDir1 = makeTempDir(`vm-09-k-${c.mode.slice(0, 10)}-r1-`);
      const runtimeDir2 = makeTempDir(`vm-09-k-${c.mode.slice(0, 10)}-r2-`);
      const ledgerPath = path.join(dataDir, "external-world-ledger.ndjson");
      const worldId = `mc:crash-${c.mode}`;
      const provenanceSecret = `secret-${c.mode}`;

      const { ready, signal } = await runCrashWorkerUntilSigkill({
        mode: c.mode,
        dataDir,
        runtimeDir: runtimeDir1,
        worldId,
        externalLedgerPath: ledgerPath,
        provenanceSecret,
      });
      expect(signal).toBe("SIGKILL");

      // Restart Service 2 on the SAME dataDir with the SAME provenanceSecret
      const restartWorld = new MockWorldAdapter({ provenanceSecret });
      const policy = createSmallHousePolicy({ worldId });
      const boundary = createSignedConfirmationBoundary();

      const host2 = new LocalTaskServiceHost({
        dataDir,
        runtimeDir: runtimeDir2,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: restartWorld,
        llmPort: new MockLlmProvider({
          defaultResponse: {
            kind: "DESIGN",
            design: createSmallHouseDesign(),
            usage: { inputTokens: 420, outputTokens: 310 },
          },
        }),
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        closureProofVerifier: restartWorld.control.verifyClosureProof,
        observationProvenanceVerifier: restartWorld.control.verifyObservationProvenance,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
      });
      activeHosts.push(host2);
      const start2 = await host2.start();
      expect(start2.ok).toBe(true);
      const core2 = host2.getAgentCore();
      if (core2 === undefined) throw new Error("core2 missing");

      // 0 automatic writes after restart!
      expect(restartWorld.control.getIssuedCount(worldId)).toBe(0);

      const view = await core2.get(ready.taskId);
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.phase).toBe(c.expectedPhase);
        if (c.expectedPhase === "COMPLETED") {
          expect(view.value.result?.status).toBe("COMPLETED");
          // Re-querying execute with consumed approvalId returns cached COMPLETED (0 writes!)
          const replayExec = await core2.execute(
            ready.taskId,
            ready.approvalId,
            new AbortController().signal,
          );
          expect(replayExec.ok).toBe(true);
          if (replayExec.ok) {
            expect((replayExec.value as ExecutionSummary).status).toBe("COMPLETED");
          }
        } else if (c.expectedPhase === "INTERRUPTED") {
          expect(view.value.result?.status).not.toBe("COMPLETED");
          // Read-only reconciliation after INTERRUPTED keeps phase INTERRUPTED (NEVER COMPLETED!)
          const rec = await core2.reconcileTask(ready.taskId, { reason: "RESTART_RECOVERY" });
          expect(rec.ok).toBe(true);
          const vAfterRec = await core2.get(ready.taskId);
          expect(vAfterRec.ok && vAfterRec.value.phase).toBe("INTERRUPTED");
          expect(vAfterRec.ok && vAfterRec.value.reconciliation).toBeDefined();
        }
      }

      const ws = await core2.getWorldStatus(worldId);
      expect(ws.ok).toBe(true);
      if (ws.ok) {
        expect(ws.value.gate.status).toBe(c.expectedQuarantined ? "QUARANTINED" : "AVAILABLE");
        if (c.expectClosureEvidenceBeforeRelease) {
          expect(ws.value.gate.closureEvidence.length).toBeGreaterThan(0);
        }
      }

      // If CLOSURE_VERIFIED survived SIGKILL, verify stale causalSeq is rejected first, then
      // advance surviving server causalSeq past the child's closure causalSeq and release cleanly!
      if (c.expectReconcileReleaseAfterRestart) {
        const staleRel = await core2.reconcileWorldQuarantine(worldId, {
          reason: "RESTART_RECOVERY",
        });
        expect(staleRel.ok && staleRel.value.released).toBe(false);

        // Simulate surviving external Minecraft server's monotonic causalSeq > child's closed.causalSeq
        for (let tick = 0; tick < 16; tick += 1) {
          await restartWorld.readWithEvidence(
            worldId,
            { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
            new AbortController().signal,
          );
        }

        const rel = await core2.reconcileWorldQuarantine(worldId, { reason: "RESTART_RECOVERY" });
        expect(rel.ok && rel.value.released).toBe(true);
        const wsAfter = await core2.getWorldStatus(worldId);
        expect(wsAfter.ok && wsAfter.value.gate.status).toBe("AVAILABLE");
        const vStillPartial = await core2.get(ready.taskId);
        expect(vStillPartial.ok && vStillPartial.value.phase).toBe("PARTIAL");
      }

      expect(restartWorld.control.getIssuedCount(worldId)).toBe(0);
      await host2.shutdown();
      activeHosts.pop();
    }

    // Keep TaskView import check clean
    const _tv: TaskView | undefined = undefined;
    expect(_tv).toBeUndefined();
    expect(getActiveOsLockCount()).toBe(0);
  }, 60_000);
});
