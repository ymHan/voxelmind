import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentCoreService,
  WorldRegistry,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
} from "@voxelmind/agent-core";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import {
  FileJournal,
  createNodeStorageIo,
  recoverWorldOnRestart,
  type StorageIo,
} from "@voxelmind/journal-store";
import { IPC_PROTOCOL_VERSION, JOURNAL_EVENT_SCHEMA_VERSION, errFrom, ok } from "@voxelmind/shared";
import {
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { LinuxFlockWorldLockPort, getActiveOsLockCount } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const crashWorkerScript = path.join(here, "helpers", "approval-crash-worker.mjs");
const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const activeServices: AgentCoreService[] = [];
const spawnedWorkers: ChildProcess[] = [];

function makeTempDir(prefix = "vm-m206-"): string {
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
  while (activeServices.length > 0) {
    const s = activeServices.pop();
    if (s !== undefined) {
      await s.shutdown();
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
  timeoutMs = 3_000,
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

async function sendRawUdsEnvelope(
  socketPath: string,
  envelope: Record<string, unknown>,
): Promise<{ result: { ok: boolean; error?: { code: string; message: string } } }> {
  const reply = await new Promise<string>((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let out = "";
    sock.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("\n")) {
        sock.destroy();
        resolve(out.slice(0, out.indexOf("\n")));
      }
    });
    sock.on("error", reject);
    sock.once("connect", () => {
      sock.write(JSON.stringify(envelope) + "\n");
    });
  });
  return JSON.parse(reply) as {
    result: { ok: boolean; error?: { code: string; message: string } };
  };
}

describe("M2 06 End-to-End: UDS IPC multi-client approval/execute, FileJournal fault injection, and real SIGKILL crash recovery", () => {
  it("runs reference small house over UDS IPC (Client A prepare/preview/confirm/approve -> Client A & B + 10 concurrent execute) and rejects untrusted IPC attacks with 0 writes", async () => {
    const dataDir = makeTempDir("vm-06-ipc-d-");
    const runtimeDir = makeTempDir("vm-06-ipc-r-");
    const worldId = "mc:house-m206";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const world = new MockWorldAdapter();
    const llm = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 430, outputTokens: 320 },
      },
    });
    const boundary = createSignedConfirmationBoundary({ defaultChannel: "CLI_INTERACTIVE" });

    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId, aliases: ["localhost:25565"] }],
      worldPort: world,
      llmPort: llm,
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
    });
    activeHosts.push(host);
    const startRes = await host.start();
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;

    const [cARes, cBRes] = await Promise.all([
      LocalServiceIpcClient.connect({ runtimeDir }),
      LocalServiceIpcClient.connect({ runtimeDir }),
    ]);
    expect(cARes.ok && cBRes.ok).toBe(true);
    if (!cARes.ok || !cBRes.ok) return;
    const clientA = cARes.value;
    const clientB = cBRes.value;

    // Client A prepares reference small house
    const prepRes = await clientA.prepare(
      {
        goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
        worldId: "localhost:25565",
        region,
      },
      "req-m206-house-1",
    );
    expect(prepRes.ok).toBe(true);
    if (!prepRes.ok) return;
    const taskId = prepRes.value.taskId;
    await waitForPhase(clientA, taskId, "AWAITING_APPROVAL");

    // Client A gets complete plan preview & explicitly confirms via trusted boundary
    const viewA = await clientA.getTask(taskId);
    expect(viewA.ok).toBe(true);
    if (!viewA.ok) return;
    const previewRes = buildVerifiedPlanPreview(viewA.value);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;
    expect(previewRes.value.target).toHaveLength(100);
    expect(previewRes.value.operations).toHaveLength(80);
    expect(previewRes.value.target.filter((c) => c.block === "minecraft:air")).toHaveLength(20);

    // Client B reads same task
    const viewB = await clientB.getTask(taskId);
    expect(viewB.ok && viewB.value.planHash).toBe(previewRes.value.planHash);

    // Attack checks over raw UDS socket BEFORE approval:
    const socketPath = startRes.value.runtimePaths.socketPath;
    // 1. Unauthenticated task.approve -> FORBIDDEN
    const unauth = await sendRawUdsEnvelope(socketPath, {
      protocolVersion: IPC_PROTOCOL_VERSION,
      requestId: "atk-1",
      method: "task.approve",
      payload: {
        taskId,
        planHash: previewRes.value.planHash,
        expectedRevision: previewRes.value.revision,
        confirmation: boundary.confirmPreview({
          principalId: host.getPrincipalId(),
          preview: previewRes.value,
          confirmedAt: new Date().toISOString(),
        }),
      },
    });
    expect(unauth.result.ok).toBe(false);
    expect(unauth.result.error?.code).toBe("FORBIDDEN");

    // 2. Client attempting bare confirmed:true, arbitrary expiresAt, principalId, plan swap, or direct journal.append
    const attacks: Array<{
      method: string;
      payload: Record<string, unknown>;
      expectedCode: string;
    }> = [
      {
        method: "task.approve",
        payload: {
          taskId,
          planHash: previewRes.value.planHash,
          expectedRevision: 6,
          confirmed: true,
        },
        expectedCode: "FORBIDDEN",
      },
      {
        method: "task.approve",
        payload: {
          taskId,
          planHash: previewRes.value.planHash,
          expectedRevision: 6,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        expectedCode: "FORBIDDEN",
      },
      {
        method: "task.approve",
        payload: {
          taskId,
          planHash: previewRes.value.planHash,
          expectedRevision: 6,
          principalId: "spoofed-admin",
        },
        expectedCode: "FORBIDDEN",
      },
      {
        method: "task.approve",
        payload: {
          taskId,
          planHash: previewRes.value.planHash,
          expectedRevision: 6,
          plan: viewA.value.plan,
        },
        expectedCode: "FORBIDDEN",
      },
      {
        method: "journal.append",
        payload: { taskId },
        expectedCode: "UNSUPPORTED",
      },
      {
        method: "journal.startExecution",
        payload: { taskId },
        expectedCode: "UNSUPPORTED",
      },
    ];
    for (let i = 0; i < attacks.length; i += 1) {
      const a = attacks[i];
      if (a === undefined) continue;
      const resp = await sendRawUdsEnvelope(socketPath, {
        protocolVersion: IPC_PROTOCOL_VERSION,
        requestId: `atk-raw-${i}`,
        method: a.method,
        payload: a.payload,
      });
      expect(resp.result.ok).toBe(false);
      expect(resp.result.error?.code).toBe(a.expectedCode);
    }

    // Authenticated forged approvalId on task.execute -> APPROVAL_REQUIRED and approvalId is NOT echoed back!
    const forgedId = "appr_FORGED_SECRET_TOKEN_1234567890";
    const forgedExec = await clientA.executeTask(taskId, forgedId);
    expect(forgedExec.ok).toBe(false);
    if (!forgedExec.ok) {
      expect(forgedExec.error.code).toBe("APPROVAL_REQUIRED");
      expect(forgedExec.error.message.includes(forgedId)).toBe(false);
    }

    // Legitimate trusted user confirmation -> durable APPROVAL saved!
    const proof = boundary.confirmPreview({
      principalId: host.getPrincipalId(),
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
    const approvalId = approved.value.approvalId;

    // Client A and Client B + 8 more clients call executeTask CONCURRENTLY over UDS IPC!
    const extraClients = await Promise.all(
      Array.from({ length: 8 }, () => LocalServiceIpcClient.connect({ runtimeDir })),
    );
    const allClients = [clientA, clientB];
    for (const c of extraClients) {
      expect(c.ok).toBe(true);
      if (c.ok) allClients.push(c.value);
    }

    const readsBeforeExec = world.control.getReadCount();
    const execResults = await Promise.all(allClients.map((c) => c.executeTask(taskId, approvalId)));

    const execIds = new Set<string>();
    for (const r of execResults) {
      expect(r.ok).toBe(true);
      if (r.ok && "phase" in r.value) {
        expect(r.value.phase).toBe("REVALIDATING");
        expect(r.value.executionId).toBeDefined();
        if (r.value.executionId !== undefined) {
          execIds.add(r.value.executionId);
        }
      }
    }

    // Strict concurrency & reference house verification:
    expect(execIds.size).toBe(1);
    expect(world.control.getReadCount()).toBe(readsBeforeExec + 1); // Exact 1 REVALIDATING runner
    expect(world.control.getIssuedCount()).toBe(0); // 0 world writes!
    expect(host.getAgentCore()?.getActiveApprovalTimerCount()).toBe(0);
    expect(host.getAgentCore()?.getActiveExecutionCount()).toBe(0);

    for (const c of allClients) {
      await c.close();
    }
    await host.shutdown();
    expect(host.getActiveConnectionCount()).toBe(0);
    expect(getActiveOsLockCount()).toBe(0);

    // Inspect persisted FileJournal on disk to confirm exact event counts!
    const verifyLockPort = new LinuxFlockWorldLockPort();
    const lockRes = verifyLockPort.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lockRes.ok).toBe(true);
    if (!lockRes.ok) return;
    const fj = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lockRes.value.toOwnershipLease(),
    });
    expect((await fj.open()).ok).toBe(true);
    const persisted = await fj.read(taskId);
    expect(persisted.ok).toBe(true);
    if (persisted.ok) {
      expect(persisted.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(1);
      expect(persisted.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(1);
      expect(persisted.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(0);
      expect(persisted.value.filter((e) => e.kind === "WRITE_RESULT")).toHaveLength(0);
    }
    await fj.close();
    lockRes.value.release();
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("injects real FileJournal faults (APPROVAL write EIO, APPROVAL response loss, START_EXECUTION EIO, START_EXECUTION fsync failure -> STORE_UNCERTAIN -> reopen, and AT-09 eventId idempotency)", async () => {
    const dataDir = makeTempDir("vm-06-fj-fault-");
    const worldId = "mc:fault-world";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const world = new MockWorldAdapter();
    const llm = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 400, outputTokens: 300 },
      },
    });
    const boundary = createSignedConfirmationBoundary();
    const baseIo = createNodeStorageIo();

    let failNextJournalWrite = false;
    let failNextJournalFsync = false;
    let simulateAfterCommitLossOnce = false;
    let activeJournalRef: FileJournal | undefined;

    const faultIo: StorageIo = {
      ...baseIo,
      write(fd, buffer, offset, length, position) {
        if (failNextJournalWrite) {
          failNextJournalWrite = false;
          const e = new Error("Injected EIO on journal write") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return baseIo.write(fd, buffer, offset, length, position);
      },
      fsync(fd) {
        if (failNextJournalFsync) {
          failNextJournalFsync = false;
          const e = new Error("Injected EIO on journal fsync") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        baseIo.fsync(fd);
      },
    };

    const regRes = WorldRegistry.create([{ canonicalWorldId: worldId }]);
    expect(regRes.ok).toBe(true);
    if (!regRes.ok) return;

    const service = new AgentCoreService({
      dataDir,
      principalId: "local-uid-1000",
      registry: regRes.value,
      worldLockPort: new LinuxFlockWorldLockPort(),
      worldPort: world,
      llmPort: llm,
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      journalFactory: (input) => {
        const fj = new FileJournal({
          dataDir: input.dataDir,
          canonicalWorldId: input.canonicalWorldId,
          ownership: input.ownership,
          io: faultIo,
          onOwnershipLost: input.onOwnershipLost,
          onAfterCommit: () => {
            if (simulateAfterCommitLossOnce) {
              simulateAfterCommitLossOnce = false;
              return errFrom("JOURNAL_ERROR", "Simulated post-commit response loss").error;
            }
            return undefined;
          },
        });
        activeJournalRef = fj;
        return ok(fj);
      },
      restartRecoverer: async ({ journal, worldId: wId }) =>
        recoverWorldOnRestart({ journal: journal as FileJournal, worldId: wId }),
    });
    activeServices.push(service);
    expect((await service.start()).ok).toBe(true);

    const prep = await service.prepare(
      { goal: "파일 저널 장애 주입 테스트", worldId, region },
      "req-fj-fault-1",
      new AbortController().signal,
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const taskId = prep.value.taskId;
    await service.waitForPreparationIdle(taskId);

    const view1 = await service.get(taskId);
    expect(view1.ok).toBe(true);
    if (!view1.ok) return;
    const prevRes = buildVerifiedPlanPreview(view1.value);
    expect(prevRes.ok).toBe(true);
    if (!prevRes.ok) return;

    // 1. AT-09 eventId idempotency on real FileJournal: same eventId+content returns same rev/seq; different content -> JOURNAL_ERROR
    expect(activeJournalRef).toBeDefined();
    if (activeJournalRef === undefined) return;
    const fjRef = activeJournalRef;
    const sameEv = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "ev-at09-idemp-reconcile",
      at: "2026-12-20T10:00:01.000Z",
      kind: "RECONCILIATION" as const,
      payload: {
        reconciliation: {
          checkedAt: "2026-12-20T10:00:01.000Z",
          writes: [],
          targetMismatches: [],
          targetUnverified: [],
          recoveryExcluded: [],
          errors: [],
        },
      },
    };
    const r1 = await fjRef.append(taskId, view1.value.revision, sameEv);
    expect(r1.ok).toBe(true);
    const r2 = await fjRef.append(taskId, view1.value.revision, sameEv);
    expect(r2).toEqual(r1);
    const rDiff = await fjRef.append(taskId, view1.value.revision, {
      ...sameEv,
      payload: {
        reconciliation: {
          ...sameEv.payload.reconciliation,
          checkedAt: "2026-12-20T10:00:02.000Z",
        },
      },
    });
    expect(rDiff.ok).toBe(false);
    if (!rDiff.ok) expect(rDiff.error.code).toBe("JOURNAL_ERROR");

    // Re-fetch updated preview after reconciliation event bumped revision
    const view2 = await service.get(taskId);
    expect(view2.ok).toBe(true);
    if (!view2.ok) return;
    const prev2Res = buildVerifiedPlanPreview(view2.value);
    expect(prev2Res.ok).toBe(true);
    if (!prev2Res.ok) return;

    // 2. APPROVAL write failure before commit (EIO) -> STORE_UNCERTAIN -> reopen -> 0 approvals on disk!
    const proof = boundary.confirmPreview({
      principalId: "local-uid-1000",
      preview: prev2Res.value,
      confirmedAt: new Date().toISOString(),
      confirmationId: "conf-fj-1",
    });
    failNextJournalWrite = true;
    const apprFail = await service.issueApproval({
      taskId,
      planHash: prev2Res.value.planHash,
      expectedRevision: prev2Res.value.revision,
      confirmation: proof,
    });
    expect(apprFail.ok).toBe(false);
    if (!apprFail.ok) expect(apprFail.error.code).toBe("JOURNAL_ERROR");
    expect(fjRef.getHealth().status).toBe("STORE_UNCERTAIN");

    // Reopen reconciles disk -> 0 approvals persisted
    expect((await fjRef.reopen()).ok).toBe(true);
    const evAfterFail = await fjRef.read(taskId);
    expect(evAfterFail.ok && evAfterFail.value.filter((e) => e.kind === "APPROVAL").length).toBe(0);

    // 3. APPROVAL commit succeeded, response lost -> retry same confirmationId returns EXACT same approvalId!
    simulateAfterCommitLossOnce = true;
    const apprLost = await service.issueApproval({
      taskId,
      planHash: prev2Res.value.planHash,
      expectedRevision: prev2Res.value.revision,
      confirmation: proof,
    });
    expect(apprLost.ok).toBe(false);
    const apprRetry = await service.issueApproval({
      taskId,
      planHash: prev2Res.value.planHash,
      expectedRevision: prev2Res.value.revision,
      confirmation: proof,
    });
    expect(apprRetry.ok).toBe(true);
    if (!apprRetry.ok) return;
    const approvalId = apprRetry.value.approvalId;

    // 4. START_EXECUTION full write followed by fsync failure -> STORE_UNCERTAIN, 0 fabricated executionId!
    failNextJournalFsync = true;
    const fsyncFailExec = await service.execute(taskId, approvalId, new AbortController().signal);
    expect(fsyncFailExec.ok).toBe(false);
    if (!fsyncFailExec.ok) expect(fsyncFailExec.error.code).toBe("JOURNAL_ERROR");
    expect(fjRef.getHealth().status).toBe("STORE_UNCERTAIN");

    // Safe reopen replays the record that DID reach disk: BOTH approval consumption AND EXECUTION_STARTED exist!
    expect((await fjRef.reopen()).ok).toBe(true);
    const evAfterReopen = await fjRef.read(taskId);
    expect(evAfterReopen.ok).toBe(true);
    if (!evAfterReopen.ok) return;
    const startedEvs = evAfterReopen.value.filter((e) => e.kind === "EXECUTION_STARTED");
    expect(startedEvs).toHaveLength(1);
    const firstStartedEv = startedEvs[0];
    expect(firstStartedEv).toBeDefined();
    if (firstStartedEv === undefined) return;
    const durableExecId = firstStartedEv.payload.executionId;

    // Idempotent retry returns the original durable executionId without starting a second execution!
    const idempAfterReopen = await service.execute(
      taskId,
      approvalId,
      new AbortController().signal,
    );
    expect(idempAfterReopen.ok).toBe(true);
    if (idempAfterReopen.ok && "phase" in idempAfterReopen.value) {
      expect(idempAfterReopen.value.executionId).toBe(durableExecId);
      expect(idempAfterReopen.value.phase).toBe("REVALIDATING");
    }

    expect(world.control.getIssuedCount()).toBe(0);
    await service.shutdown();
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("recovers real OS child processes SIGKILLed after APPROVAL, mid-partial START_EXECUTION write, and mid-REVALIDATING with atomic all-or-nothing and 0 auto-reexecution", async () => {
    const worldId = "mc:crash-m206";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });

    // -------------------------------------------------------------------------
    // Crash Case 1: SIGKILL right after durable APPROVAL commit
    // -------------------------------------------------------------------------
    {
      const dataDir = makeTempDir("vm-06-c1-d-");
      const runtimeDir = makeTempDir("vm-06-c1-r-");
      const child = fork(
        crashWorkerScript,
        [JSON.stringify({ mode: "crash-after-approval", dataDir, runtimeDir, worldId })],
        { stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      spawnedWorkers.push(child);

      const readyMsg = await new Promise<{ taskId: string; approvalId: string }>(
        (resolve, reject) => {
          child.on("message", (m: { type?: string; taskId?: string; approvalId?: string }) => {
            if (m.type === "READY_SIGKILL" && m.taskId && m.approvalId) {
              resolve({ taskId: m.taskId, approvalId: m.approvalId });
            } else if (m.type === "ERROR") {
              reject(new Error(JSON.stringify(m)));
            }
          });
          child.once("exit", (code) => reject(new Error(`Worker exited early: ${String(code)}`)));
        },
      );

      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;

      // Restart fresh LocalTaskServiceHost -> reacquires flock, marks INTERRUPTED, old approval unusable
      const world = new MockWorldAdapter();
      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider(),
        policyProvider: () => ok(policy),
      });
      activeHosts.push(host);
      const started = await host.start();
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const core1 = host.getAgentCore();
      expect(core1).toBeDefined();
      if (core1 === undefined) return;
      const view = await core1.get(readyMsg.taskId);
      expect(view.ok && view.value.phase).toBe("INTERRUPTED");
      expect(view.ok && view.value.executionId).toBeUndefined();

      // Old unconsumed approval cannot execute after restart INTERRUPTED!
      const execOld = await core1.execute(
        readyMsg.taskId,
        readyMsg.approvalId,
        new AbortController().signal,
      );
      expect(execOld.ok).toBe(false);
      if (!execOld.ok) expect(execOld.error.code).toBe("INVALID_INPUT");
      expect(world.control.getIssuedCount()).toBe(0);
      await host.shutdown();
    }

    // -------------------------------------------------------------------------
    // Crash Case 2: Partial START_EXECUTION frame write + immediate self-SIGKILL
    // -------------------------------------------------------------------------
    {
      const dataDir = makeTempDir("vm-06-c2-d-");
      const runtimeDir = makeTempDir("vm-06-c2-r-");
      const child = fork(
        crashWorkerScript,
        [JSON.stringify({ mode: "crash-partial-start-execution", dataDir, runtimeDir, worldId })],
        { stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      spawnedWorkers.push(child);

      let taskId = "";
      let approvalId = "";
      const exited = new Promise<{ signal: NodeJS.Signals | null }>((resolve) => {
        child.on("message", (m: { type?: string; taskId?: string; approvalId?: string }) => {
          if (m.type === "ABOUT_TO_CRASH_PARTIAL_START" && m.taskId && m.approvalId) {
            taskId = m.taskId;
            approvalId = m.approvalId;
          }
        });
        child.once("exit", (_code, signal) => resolve({ signal }));
      });
      const exitInfo = await exited;
      expect(exitInfo.signal).toBe("SIGKILL");
      expect(taskId.length).toBeGreaterThan(0);

      // Restart -> FileJournal truncates incomplete tail cleanly -> BOTH approval consumption & EXECUTION_STARTED absent!
      const world = new MockWorldAdapter();
      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider(),
        policyProvider: () => ok(policy),
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);

      const core2 = host.getAgentCore();
      expect(core2).toBeDefined();
      if (core2 === undefined) return;
      const view = await core2.get(taskId);
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.phase).toBe("INTERRUPTED");
        expect(view.value.executionId).toBeUndefined();
      }
      // Re-trying execute with unconsumed approval rejected after INTERRUPTED (0 auto-reexec, 0 writes)
      const retry = await core2.execute(taskId, approvalId, new AbortController().signal);
      expect(retry.ok).toBe(false);
      expect(world.control.getIssuedCount()).toBe(0);
      await host.shutdown();
    }

    // -------------------------------------------------------------------------
    // Crash Case 3: SIGKILL after START_EXECUTION commit while mid-REVALIDATING
    // -------------------------------------------------------------------------
    {
      const dataDir = makeTempDir("vm-06-c3-d-");
      const runtimeDir = makeTempDir("vm-06-c3-r-");
      const child = fork(
        crashWorkerScript,
        [JSON.stringify({ mode: "crash-during-revalidating", dataDir, runtimeDir, worldId })],
        { stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      spawnedWorkers.push(child);

      const readyMsg = await new Promise<{
        taskId: string;
        approvalId: string;
        executionId: string;
      }>((resolve, reject) => {
        child.on(
          "message",
          (m: { type?: string; taskId?: string; approvalId?: string; executionId?: string }) => {
            if (m.type === "READY_SIGKILL" && m.taskId && m.approvalId && m.executionId) {
              resolve({
                taskId: m.taskId,
                approvalId: m.approvalId,
                executionId: m.executionId,
              });
            } else if (m.type === "ERROR") {
              reject(new Error(JSON.stringify(m)));
            }
          },
        );
        child.once("exit", (code) => reject(new Error(`Worker exited early: ${String(code)}`)));
      });

      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;

      // Restart -> reacquires flock, recovers REVALIDATING -> INTERRUPTED (0 quarantine, 0 auto-reexec, 0 writes)
      const world = new MockWorldAdapter();
      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: new MockLlmProvider(),
        policyProvider: () => ok(policy),
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);

      const core3 = host.getAgentCore();
      expect(core3).toBeDefined();
      if (core3 === undefined) return;
      const view = await core3.get(readyMsg.taskId);
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.phase).toBe("INTERRUPTED");
        expect(view.value.executionId).toBe(readyMsg.executionId);
        expect(view.value.worldGate.status).toBe("AVAILABLE");
      }

      // Re-querying with SAME consumed approvalId after restart returns original executionId & INTERRUPTED with 0 auto-reexec!
      const reQuery = await core3.execute(
        readyMsg.taskId,
        readyMsg.approvalId,
        new AbortController().signal,
      );
      expect(reQuery.ok).toBe(true);
      if (reQuery.ok && "phase" in reQuery.value) {
        expect(reQuery.value.phase).toBe("INTERRUPTED");
        expect(reQuery.value.executionId).toBe(readyMsg.executionId);
      }
      expect(world.control.getReadCount()).toBe(0); // 0 auto-revalidation on restart!
      expect(world.control.getIssuedCount()).toBe(0);
      await host.shutdown();
    }

    expect(region.max.x).toBe(4);
    expect(getActiveOsLockCount()).toBe(0);
  });
});
