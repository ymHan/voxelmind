import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVerifiedPlanPreview, createSignedConfirmationBoundary } from "@voxelmind/agent-core";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import {
  AIR_BLOCK_ID,
  IPC_PROTOCOL_VERSION,
  ok,
  validateIpcRequestEnvelope,
  type ExecutionSummary,
  type TaskView,
} from "@voxelmind/shared";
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
const crashWorkerPath = path.resolve(here, "helpers/recovery-crash-worker.mjs");

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-m210-"): string {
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

interface RecoveryCrashReadyMsg {
  readonly type: "READY_SIGKILL";
  readonly pid: number;
  readonly mode: string;
  readonly buildTaskId: string;
  readonly recoveryTaskId: string;
  readonly recoveryOpId: string;
}

function runRecoveryCrashWorker(params: {
  mode: string;
  dataDir: string;
  runtimeDir: string;
  worldId: string;
  externalLedgerPath: string;
  provenanceSecret: string;
}): Promise<{ ready: RecoveryCrashReadyMsg; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = fork(crashWorkerPath, [JSON.stringify(params)], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let readyMsg: RecoveryCrashReadyMsg | undefined;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Recovery crash worker mode="${params.mode}" timed out; stderr=${stderr}`));
    }, 15_000);

    child.on("message", (msg: unknown) => {
      if (typeof msg === "object" && msg !== null && "type" in msg) {
        const typed = msg as { type: string };
        if (typed.type === "READY_SIGKILL") {
          readyMsg = msg as RecoveryCrashReadyMsg;
          child.kill("SIGKILL");
        } else if (typed.type === "ERROR" || typed.type === "UNEXPECTED_EXIT") {
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(
            new Error(`Recovery crash worker mode="${params.mode}" failed: ${JSON.stringify(msg)}`),
          );
        }
      }
    });

    child.on("exit", (_code, signal) => {
      clearTimeout(timer);
      if (readyMsg === undefined) {
        reject(
          new Error(
            `Recovery crash worker mode="${params.mode}" exited early (sig=${signal}); ${stderr}`,
          ),
        );
        return;
      }
      resolve({ ready: readyMsg, signal });
    });
  });
}

describe("M2 10 End-to-End: Real FileJournal + LinuxFlock + UDS IPC 80-block house recovery, dual-CLI BUSY competition, and 10 real OS SIGKILL crash-recovery points", () => {
  it("AT-05 A & E: executes 80-block house BUILD -> UDS IPC prepareRecovery (with dual-CLI BUSY competition) -> reverse-order RECOVERY COMPLETED -> restart persistence", async () => {
    const dataDir = makeTempDir("vm-10-e2e-d-");
    const runtimeDir1 = makeTempDir("vm-10-e2e-r1-");
    const runtimeDir2 = makeTempDir("vm-10-e2e-r2-");
    const worldId = "mc:m210-house-e2e";
    const provenanceSecret = "m210-e2e-provenance-secret";
    const world = new MockWorldAdapter({ provenanceSecret });
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();
    const design = createSmallHouseDesign({ x: 0, y: 0, z: 0 });
    const region = createSmallHouseRegion();

    // Verify IPC schema rejects client-forged coordinates/ownershipEvidence in task.prepareRecovery
    const forgedIpc = validateIpcRequestEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "ipc-forged-1",
      method: "task.prepareRecovery",
      payload: {
        taskId: "task-src",
        requestId: "req-1",
        coordinates: [{ x: 0, y: 0, z: 0 }],
      },
    });
    expect(forgedIpc.ok).toBe(false);
    if (!forgedIpc.ok) expect(forgedIpc.error.code).toBe("FORBIDDEN");

    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir1,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 300, outputTokens: 200 } }],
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

    const cliARes = await LocalServiceIpcClient.connect({
      runtimeDir: runtimeDir1,
      requestTimeoutMs: 30_000,
    });
    const cliBRes = await LocalServiceIpcClient.connect({
      runtimeDir: runtimeDir1,
      requestTimeoutMs: 30_000,
    });
    expect(cliARes.ok && cliBRes.ok).toBe(true);
    if (!cliARes.ok || !cliBRes.ok) return;
    const cliA = cliARes.value;
    const cliB = cliBRes.value;

    // 1. CLI A builds 80-block reference house -> COMPLETED
    const buildPrep = await cliA.prepare(
      { goal: "build reference house", worldId, region },
      "ipc-build-1",
    );
    expect(buildPrep.ok).toBe(true);
    if (!buildPrep.ok) return;
    const buildTaskId = buildPrep.value.taskId;
    await host1.getAgentCore()?.waitForPreparationIdle(buildTaskId);

    const buildViewRes = await cliA.getTask(buildTaskId);
    expect(buildViewRes.ok).toBe(true);
    if (!buildViewRes.ok) return;
    const buildPrev = buildVerifiedPlanPreview(buildViewRes.value);
    if (!buildPrev.ok) throw new Error(buildPrev.error.message);
    const buildProof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: buildPrev.value,
      confirmedAt: new Date().toISOString(),
    });
    const buildAppr = await cliA.approveTask({
      taskId: buildTaskId,
      planHash: buildPrev.value.planHash,
      expectedRevision: buildPrev.value.revision,
      confirmation: buildProof,
    });
    expect(buildAppr.ok).toBe(true);
    if (!buildAppr.ok) return;

    const buildExec = await cliA.executeTask(buildTaskId, buildAppr.value.approvalId);
    expect(buildExec.ok).toBe(true);
    if (!buildExec.ok) return;
    expect((buildExec.value as ExecutionSummary).status).toBe("COMPLETED");
    expect(world.control.getIssuedCount(worldId)).toBe(80);

    // 2. CLI A calls prepareRecovery over UDS IPC -> separate RECOVERY plan in AWAITING_APPROVAL
    const recPrep = await cliA.prepareRecovery(buildTaskId, "ipc-rec-1");
    expect(recPrep.ok).toBe(true);
    if (!recPrep.ok) return;
    const recTaskId = recPrep.value.taskId;
    await host1.getAgentCore()?.waitForPreparationIdle(recTaskId);
    expect(world.control.getIssuedCount(worldId)).toBe(80);

    // Dual-CLI competition: while RECOVERY task is active (AWAITING_APPROVAL), CLI B new BUILD -> BUSY!
    const cliBBuild = await cliB.prepare(
      { goal: "competing build", worldId, region },
      "ipc-competing-build",
    );
    expect(cliBBuild.ok).toBe(false);
    if (!cliBBuild.ok) expect(cliBBuild.error.code).toBe("BUSY");

    // Meanwhile CLI B read-only getTask() on active recovery task IS permitted!
    const cliBGet = await cliB.getTask(recTaskId);
    expect(cliBGet.ok).toBe(true);
    if (!cliBGet.ok) return;
    expect(cliBGet.value.phase).toBe("AWAITING_APPROVAL");
    expect(cliBGet.value.plan?.kind).toBe("RECOVERY");
    expect(cliBGet.value.plan?.sourceTaskId).toBe(buildTaskId);
    expect(cliBGet.value.plan?.operations).toHaveLength(80);

    // 3. CLI A approves & executes RECOVERY -> COMPLETED, all 80 blocks restored to air in reverse order!
    const recPrev = buildVerifiedPlanPreview(cliBGet.value);
    if (!recPrev.ok) throw new Error(recPrev.error.message);
    const recProof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: recPrev.value,
      confirmedAt: new Date().toISOString(),
    });
    const recAppr = await cliA.approveTask({
      taskId: recTaskId,
      planHash: recPrev.value.planHash,
      expectedRevision: recPrev.value.revision,
      confirmation: recProof,
    });
    expect(recAppr.ok).toBe(true);
    if (!recAppr.ok) return;

    const recExec = await cliA.executeTask(recTaskId, recAppr.value.approvalId);
    expect(recExec.ok).toBe(true);
    if (!recExec.ok) return;
    const recSum = recExec.value as ExecutionSummary;
    expect(recSum.status).toBe("COMPLETED");
    expect(recSum.confirmedApplied).toHaveLength(80);
    expect(recSum.recoveryExcluded).toEqual([]);
    expect(recSum.targetMismatches).toEqual([]);
    expect(recSum.targetUnverified).toEqual([]);

    // Every single placed cell is back to minecraft:air
    for (const op of buildPrev.value.operations) {
      expect(world.control.getBlock(worldId, op.position)).toBe(AIR_BLOCK_ID);
    }

    await cliA.close();
    await cliB.close();
    await host1.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);

    // 4. Restart host2 on same FileJournal dataDir -> both BUILD & RECOVERY tasks restore identically!
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir2,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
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
    expect(core2).toBeDefined();
    if (!core2) return;
    const restoredBuild = await core2.get(buildTaskId);
    const restoredRec = await core2.get(recTaskId);
    expect(restoredBuild.ok && restoredRec.ok).toBe(true);
    if (restoredBuild.ok && restoredRec.ok) {
      expect(restoredBuild.value.phase).toBe("COMPLETED");
      expect(restoredBuild.value.result?.confirmedApplied).toHaveLength(80);
      expect(restoredRec.value.phase).toBe("COMPLETED");
      expect(restoredRec.value.plan?.kind).toBe("RECOVERY");
      expect(restoredRec.value.plan?.sourceTaskId).toBe(buildTaskId);
      expect(restoredRec.value.result?.confirmedApplied).toHaveLength(80);
    }
    expect(world.control.getIssuedCount(worldId)).toBe(160); // 80 BUILD + 80 RECOVERY, 0 re-executions!

    await host2.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);
  }, 30_000);

  it("Section 14: recovers all 10 real OS child-process SIGKILL crash points across BUILD partial restart and RECOVERY lifecycle with 0 auto-reissue and exact quarantine restoration", async () => {
    const cases: readonly Readonly<{
      mode: string;
      expectTaskInterrupted: "BUILD" | "RECOVERY";
      expectQuarantined: boolean;
      expectRecoveryPlanPersisted?: boolean;
      checkBrokenHistoryAfterPartialBuild?: boolean;
    }>[] = [
      {
        mode: "partial-build-restart",
        expectTaskInterrupted: "BUILD",
        expectQuarantined: false,
        checkBrokenHistoryAfterPartialBuild: true,
      },
      {
        mode: "during-recovery-candidate-extraction",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
      },
      {
        mode: "after-recovery-plan-save",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "during-recovery-approval-wait",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "after-recovery-approval-consume",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "after-recovery-write-intent",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: true,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "after-recovery-apply-before-write-result",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: true,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "after-recovery-write-result",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "during-recovery-evaluating",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: false,
        expectRecoveryPlanPersisted: true,
      },
      {
        mode: "after-recovery-unknown-write",
        expectTaskInterrupted: "RECOVERY",
        expectQuarantined: true,
        expectRecoveryPlanPersisted: true,
      },
    ];

    for (const c of cases) {
      const dataDir = makeTempDir(`vm-10-crash-${c.mode.slice(0, 12)}-d-`);
      const runtimeDir1 = makeTempDir(`vm-10-crash-r1-`);
      const runtimeDir2 = makeTempDir(`vm-10-crash-r2-`);
      const externalLedgerPath = path.join(dataDir, "external-world-ledger.ndjson");
      const worldId = `mc:crash-${c.mode}`;
      const provenanceSecret = `secret-${c.mode}`;

      const { ready, signal } = await runRecoveryCrashWorker({
        mode: c.mode,
        dataDir,
        runtimeDir: runtimeDir1,
        worldId,
        externalLedgerPath,
        provenanceSecret,
      });
      expect(signal).toBe("SIGKILL");

      // Restart fresh LocalTaskServiceHost on the exact crashed FileJournal dataDir!
      const freshWorld = new MockWorldAdapter({ provenanceSecret });
      const boundary = createSignedConfirmationBoundary();
      const policy = createSmallHousePolicy({ worldId });
      const host2 = new LocalTaskServiceHost({
        dataDir,
        runtimeDir: runtimeDir2,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: freshWorld,
        policyProvider: () => ok(policy),
        userConfirmationVerifier: boundary.verifier,
        closureProofVerifier: freshWorld.control.verifyClosureProof,
        observationProvenanceVerifier: freshWorld.control.verifyObservationProvenance,
        enableSequentialExecution: true,
        enableFinalEvaluation: true,
      });
      activeHosts.push(host2);
      const started = await host2.start();
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      // Zero automatic re-execution / re-issue on restart!
      expect(freshWorld.control.getIssuedCount(worldId)).toBe(0);

      const core2 = host2.getAgentCore();
      expect(core2).toBeDefined();
      if (!core2) return;

      const targetTaskId =
        c.expectTaskInterrupted === "BUILD" ? ready.buildTaskId : ready.recoveryTaskId;
      const viewRes = await core2.get(targetTaskId);
      expect(viewRes.ok).toBe(true);
      if (!viewRes.ok) return;
      const view: TaskView = viewRes.value;

      // Never fabricated COMPLETED; cleanly marked INTERRUPTED!
      expect(view.phase).toBe("INTERRUPTED");
      if (c.expectRecoveryPlanPersisted === true) {
        expect(view.plan?.kind).toBe("RECOVERY");
        expect(view.plan?.sourceTaskId).toBe(ready.buildTaskId);
      }

      if (c.expectQuarantined) {
        expect(view.worldGate.status).toBe("QUARANTINED");
        expect(view.worldGate.unresolvedOperationIds).toContain(ready.recoveryOpId);
        // Quarantined world blocks new BUILD and new RECOVERY with 0 writes!
        const blockedRec = await core2.prepareRecovery(
          ready.buildTaskId,
          `req-blocked-${c.mode}`,
          new AbortController().signal,
        );
        expect(blockedRec.ok).toBe(false);
        if (!blockedRec.ok) expect(blockedRec.error.code).toBe("WORLD_QUARANTINED");
      } else {
        expect(view.worldGate.status).toBe("AVAILABLE");
      }

      // For partial-build-restart: verify broken exclusive-editing history rejects with OWNERSHIP_UNPROVEN
      if (c.checkBrokenHistoryAfterPartialBuild === true) {
        // Seed the 3 applied blocks from the external ledger into freshWorld (without ownership history!)
        const ledgerLines = fs
          .readFileSync(externalLedgerPath, "utf8")
          .trim()
          .split("\n")
          .filter((l) => l.length > 0)
          .map(
            (l) =>
              JSON.parse(l) as { position: { x: number; y: number; z: number }; after: string },
          );
        expect(ledgerLines.length).toBeGreaterThanOrEqual(3);
        freshWorld.control.seedBlocks(
          worldId,
          ledgerLines.map((e) => ({
            position: e.position,
            block: e.after as "minecraft:stone",
          })),
        );

        const recAfterCrash = await core2.prepareRecovery(
          ready.buildTaskId,
          "req-rec-after-sigkill-broken",
          new AbortController().signal,
        );
        expect(recAfterCrash.ok).toBe(true);
        if (recAfterCrash.ok) {
          await core2.waitForPreparationIdle(recAfterCrash.value.taskId);
          const recView = await core2.get(recAfterCrash.value.taskId);
          expect(recView.ok).toBe(true);
          if (recView.ok) {
            expect(recView.value.phase).toBe("REJECTED");
            expect(recView.value.latestError?.code).toBe("RECOVERY_UNAVAILABLE");
            expect(recView.value.recoveryExcluded?.length).toBe(3);
            expect(
              recView.value.recoveryExcluded?.every((e) => e.reason === "OWNERSHIP_UNPROVEN"),
            ).toBe(true);
          }
        }
        expect(freshWorld.control.getIssuedCount(worldId)).toBe(0);
      }

      await host2.shutdown();
      activeHosts.pop();
    }

    expect(getActiveOsLockCount()).toBe(0);
  }, 60_000);
});
