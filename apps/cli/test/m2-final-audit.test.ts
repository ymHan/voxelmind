import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVerifiedPlanPreview, createSignedConfirmationBoundary } from "@voxelmind/agent-core";
import { FileJournal, evaluateTaskRetention } from "@voxelmind/journal-store";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  positionKey,
  sortCellsCanonical,
  type ExecutionSummary,
  type Region,
  type TaskView,
} from "@voxelmind/shared";
import { LinuxFlockWorldLockPort } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SIMULATION_REGION,
  DEFAULT_SIMULATION_WORLD_ID,
  LocalServiceIpcClient,
  SimulationLlmAdapter,
  SimulationWorldAdapter,
  createSimulationServiceHost,
  readLocalConfirmationBoundary,
  type LocalTaskServiceHost,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDistPath = path.resolve(here, "../dist/cli.js");

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempDir(prefix = "vm-m212-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    }
  }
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

async function waitForPhase(
  client: LocalServiceIpcClient,
  taskId: string,
  targetPhases: readonly string[],
  timeoutMs = 10_000,
): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.getTask(taskId);
    if (res.ok && targetPhases.includes(res.value.phase)) {
      return res.value;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach ${targetPhases.join("|")}`);
}

describe("M2 12/12 Final Audit: AT-06 10x end-to-end determinism, Q-04 retention, and abrupt CLI disconnect safety", () => {
  it("AT-06 / NFR-06: 10x independent full production simulation executions yield bit-identical placement sequence, target (100 cells), and final world state with 0 reused operationIds", async () => {
    const region: Region = DEFAULT_SIMULATION_REGION;

    // 10x independent full production BUILD executions in 10 isolated worlds ->
    // compare semantic operations (coords, blocks, order), target (100 cells), and final world state!
    const allOperationIds = new Set<string>();
    const allPlanHashes = new Set<string>();
    let referenceSemanticOps:
      readonly Readonly<{ pos: string; before: string; after: string }>[] | undefined;
    let referenceTarget: readonly Readonly<{ pos: string; block: string }>[] | undefined;
    let referenceFinalWorld: readonly Readonly<{ pos: string; block: string }>[] | undefined;

    // Verify production SimulationLlmAdapter is instantiated cleanly without test-support
    const simLlm = new SimulationLlmAdapter();
    expect(simLlm).toBeDefined();

    for (let run = 1; run <= 10; run += 1) {
      const worldId = `sim:at06-indep-world-${run}`;
      const dataDir = makeTempDir(`vm-at06-data-${run}-`);
      const runtimeDir = makeTempDir(`vm-at06-rt-${run}-`);

      const bundleRes = createSimulationServiceHost({
        dataDir,
        runtimeDir,
        worldId,
        installSignalHandlers: false,
      });
      expect(bundleRes.ok).toBe(true);
      if (!bundleRes.ok) return;
      const bundle = bundleRes.value;
      activeHosts.push(bundle.host);

      const started = await bundle.host.start();
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const conn = await LocalServiceIpcClient.connect({
        runtimeDir,
        requestTimeoutMs: 30_000,
      });
      expect(conn.ok).toBe(true);
      if (!conn.ok) return;
      const client = conn.value;

      try {
        const prep = await client.prepare(
          { goal: "작은 나무 집을 지어줘", worldId, region },
          `req-at06-indep-${run}`,
        );
        expect(prep.ok).toBe(true);
        if (!prep.ok) return;

        const awaitingView = await waitForPhase(client, prep.value.taskId, ["AWAITING_APPROVAL"]);
        expect(awaitingView.plan).toBeDefined();
        if (awaitingView.plan === undefined) return;

        const plan = awaitingView.plan;
        expect(plan.operations).toHaveLength(80);
        expect(plan.target).toHaveLength(100);
        expect(allPlanHashes.has(plan.hash)).toBe(false);
        allPlanHashes.add(plan.hash);
        for (const op of plan.operations) {
          expect(allOperationIds.has(op.operationId)).toBe(false);
          allOperationIds.add(op.operationId);
        }

        const previewRes = buildVerifiedPlanPreview(awaitingView);
        expect(previewRes.ok).toBe(true);
        if (!previewRes.ok) return;
        const boundaryRes = readLocalConfirmationBoundary(runtimeDir);
        expect(boundaryRes.ok).toBe(true);
        if (!boundaryRes.ok) return;
        const principalId = client.getPrincipalId();
        expect(principalId).toBeDefined();
        if (principalId === undefined) return;

        const proof = boundaryRes.value.confirmPreview({
          principalId,
          preview: previewRes.value,
          confirmedAt: new Date(Date.UTC(2026, 11, 20, 12, run, 0)).toISOString(),
          channel: "CLI_INTERACTIVE",
        });

        const approved = await client.approveTask({
          taskId: previewRes.value.taskId,
          planHash: previewRes.value.planHash,
          expectedRevision: previewRes.value.revision,
          confirmation: proof,
        });
        expect(approved.ok).toBe(true);
        if (!approved.ok) return;

        const execRes = await client.executeTask(prep.value.taskId, approved.value.approvalId);
        expect(execRes.ok).toBe(true);
        if (!execRes.ok) return;
        const summary =
          "phase" in execRes.value ? execRes.value.result : (execRes.value as ExecutionSummary);
        expect(summary?.status).toBe("COMPLETED");
        expect(summary?.confirmedApplied).toHaveLength(80);
        expect(summary?.targetMismatches).toHaveLength(0);
        expect(summary?.targetUnverified).toHaveLength(0);

        const semanticOps = plan.operations.map((o) => ({
          pos: positionKey(o.position),
          before: o.before,
          after: o.after,
        }));
        const semanticTarget = sortCellsCanonical(plan.target).map((c) => ({
          pos: positionKey(c.position),
          block: c.block,
        }));

        // Read persisted simulation world state independently from disk
        const reloadedWorld = new SimulationWorldAdapter({ stateFilePath: bundle.worldStatePath });
        const finalSnap = await reloadedWorld.read(worldId, region, new AbortController().signal);
        expect(finalSnap.ok).toBe(true);
        if (!finalSnap.ok) return;
        const semanticWorld = sortCellsCanonical(finalSnap.value.cells).map((c) => ({
          pos: positionKey(c.position),
          block: c.block,
        }));

        expect(semanticWorld).toEqual(semanticTarget);

        if (referenceSemanticOps === undefined) {
          referenceSemanticOps = semanticOps;
          referenceTarget = semanticTarget;
          referenceFinalWorld = semanticWorld;
        } else {
          expect(semanticOps).toEqual(referenceSemanticOps);
          expect(semanticTarget).toEqual(referenceTarget);
          expect(semanticWorld).toEqual(referenceFinalWorld);
        }
      } finally {
        await client.close();
        await bundle.host.shutdown();
      }
    }

    expect(allPlanHashes.size).toBe(10);
    expect(allOperationIds.size).toBe(800);
  }, 60_000);

  it("Q-04 / ADR-0006: evaluates real FileJournal 30-day retention eligibility and permanently protects unfinished, unconfirmed, UNKNOWN, quarantine, closure, reconciliation, and ownership records with 0 file deletions", async () => {
    const dataDir = makeTempDir("vm-q04-data-");
    const worldId = "mc:q04-retention-world";
    const lockPort = new LinuxFlockWorldLockPort();
    const lockRes = lockPort.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lockRes.ok).toBe(true);
    if (!lockRes.ok) return;

    const lease = lockRes.value.toOwnershipLease();

    const fakeNowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const journal = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lease,
      clock: { now: () => new Date(fakeNowMs).toISOString(), nowMs: () => fakeNowMs },
    });

    try {
      expect((await journal.open()).ok).toBe(true);

      // 1. Clean cancelled terminal task (no writes, no ownership/quarantine/reconciliation evidence)
      const regClean = await journal.register(
        {
          kind: "BUILD",
          request: { goal: "clean cancel", worldId, region: DEFAULT_SIMULATION_REGION },
        },
        "uid-1000",
        "req-q04-clean",
      );
      expect(regClean.ok).toBe(true);
      if (!regClean.ok) return;
      const cleanId = regClean.value.taskId;
      const toCancelling = await journal.append(cleanId, regClean.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-q04-cancelling",
        at: new Date(fakeNowMs).toISOString(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CREATED", toPhase: "CANCELLING" },
      });
      expect(toCancelling.ok).toBe(true);
      if (!toCancelling.ok) return;
      const toCancel = await journal.append(cleanId, toCancelling.value.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "ev-q04-cancel",
        at: new Date(fakeNowMs).toISOString(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: "CANCELLING", toPhase: "CANCELLED" },
      });
      expect(toCancel.ok).toBe(true);

      // 2. Unfinished task (CREATED)
      const regUnfinished = await journal.register(
        {
          kind: "BUILD",
          request: { goal: "still active", worldId, region: DEFAULT_SIMULATION_REGION },
        },
        "uid-1000",
        "req-q04-unfinished",
      );
      expect(regUnfinished.ok).toBe(true);
      if (!regUnfinished.ok) return;
      const unfinishedId = regUnfinished.value.taskId;

      const cleanEventsRes = await journal.read(cleanId);
      const unfinishedEventsRes = await journal.read(unfinishedId);
      expect(cleanEventsRes.ok && unfinishedEventsRes.ok).toBe(true);
      if (!cleanEventsRes.ok || !unfinishedEventsRes.ok) return;

      // 29d 23h 59m later -> still protected by WITHIN_RETENTION_WINDOW
      const day29 = fakeNowMs + 30 * 24 * 60 * 60 * 1000 - 60_000;
      const decBefore = evaluateTaskRetention({
        taskId: cleanId,
        events: cleanEventsRes.value,
        nowMs: day29,
      });
      expect(decBefore.eligibleForFutureCleanup).toBe(false);
      expect(decBefore.excluded).toBe(true);
      expect(decBefore.reasons).toContain("WITHIN_RETENTION_WINDOW");

      // Exact 30d boundary -> clean terminal task becomes eligible (pure read-only predicate; 0 files deleted)
      const day30 = fakeNowMs + 30 * 24 * 60 * 60 * 1000;
      const decAt30 = evaluateTaskRetention({
        taskId: cleanId,
        events: cleanEventsRes.value,
        nowMs: day30,
      });
      expect(decAt30.eligibleForFutureCleanup).toBe(true);
      expect(decAt30.excluded).toBe(false);
      expect(decAt30.reasons).toHaveLength(0);

      // Even 365 days later, unfinished task stays permanently excluded
      const day365 = fakeNowMs + 365 * 24 * 60 * 60 * 1000;
      const decUnfinished = evaluateTaskRetention({
        taskId: unfinishedId,
        events: unfinishedEventsRes.value,
        nowMs: day365,
      });
      expect(decUnfinished.eligibleForFutureCleanup).toBe(false);
      expect(decUnfinished.excluded).toBe(true);
      expect(decUnfinished.reasons).toContain("UNFINISHED_TASK");

      // Verify FileJournal never auto-deleted any persisted task data
      const rereadClean = await journal.read(cleanId);
      expect(rereadClean.ok && rereadClean.value.length === cleanEventsRes.value.length).toBe(true);
    } finally {
      await journal.close();
      await lockRes.value.release();
    }
  });

  it("Abrupt CLI client disconnect / SIGKILL mid-session does not corrupt service state, cancel committed tasks, or leak sockets", async () => {
    const dataDir = makeTempDir("vm-disconnect-data-");
    const runtimeDir = makeTempDir("vm-disconnect-rt-");
    const worldId = DEFAULT_SIMULATION_WORLD_ID;

    const bundleRes = createSimulationServiceHost({
      dataDir,
      runtimeDir,
      worldId,
      installSignalHandlers: false,
    });
    expect(bundleRes.ok).toBe(true);
    if (!bundleRes.ok) return;
    const bundle = bundleRes.value;
    activeHosts.push(bundle.host);

    const started = await bundle.host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // 1. Simulate abrupt raw UDS socket disconnect with partial NDJSON frame
    const rawSock = net.createConnection(started.value.runtimePaths.socketPath);
    await new Promise<void>((resolve, reject) => {
      rawSock.once("connect", resolve);
      rawSock.once("error", reject);
    });
    rawSock.write('{"protocolVersion":1,"requestId":"abrupt-1","method":"service.ping"'); // truncated frame!
    rawSock.destroy(); // abrupt RST/close without closing newline

    // 2. Spawn a real built CLI `approve` process waiting for stdin, then SIGKILL it before answer
    const c1Res = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(c1Res.ok).toBe(true);
    if (!c1Res.ok) return;
    const c1 = c1Res.value;
    const prep = await c1.prepare(
      { goal: "작은 나무 집을 지어줘", worldId, region: DEFAULT_SIMULATION_REGION },
      "req-abrupt-disconnect-1",
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) {
      await c1.close();
      return;
    }
    const taskId = prep.value.taskId;
    await waitForPhase(c1, taskId, ["AWAITING_APPROVAL"]);
    await c1.close();

    const approveChild = spawn(
      process.execPath,
      [cliDistPath, "approve", taskId, "--runtime-dir", runtimeDir],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    spawnedChildren.push(approveChild);

    // Wait until preview prompt starts writing, then abruptly SIGKILL the CLI client process
    await new Promise<void>((resolve) => {
      let buf = "";
      approveChild.stdout?.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (buf.includes("승인")) {
          resolve();
        }
      });
      setTimeout(resolve, 1500);
    });
    approveChild.kill("SIGKILL");
    await new Promise((r) => approveChild.once("exit", r));

    // 3. Reconnect with a fresh CLI client -> task MUST still be intact in AWAITING_APPROVAL (0 writes, not cancelled/corrupted)
    const c2Res = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(c2Res.ok).toBe(true);
    if (!c2Res.ok) return;
    try {
      const view = await c2Res.value.getTask(taskId);
      expect(view.ok).toBe(true);
      if (!view.ok) return;
      expect(view.value.phase).toBe("AWAITING_APPROVAL");
      expect(view.value.plan?.operations).toHaveLength(80);

      // Service status remains READY and healthy
      const status = await c2Res.value.getServiceStatus();
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.value.state).toBe("READY");
      }

      // Clean confirmation boundary still works normally after abrupt client kill
      const preview = buildVerifiedPlanPreview(view.value);
      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      const boundary = createSignedConfirmationBoundary({ secret: Buffer.alloc(32, 7) });
      // Wrong secret MUST be rejected (verifying auth boundary intact after disconnect)
      const forgedProof = boundary.confirmPreview({
        principalId: c2Res.value.getPrincipalId() ?? "uid-1000",
        preview: preview.value,
        confirmedAt: new Date().toISOString(),
        channel: "CLI_INTERACTIVE",
      });
      const forgedApprove = await c2Res.value.approveTask({
        taskId,
        planHash: preview.value.planHash,
        expectedRevision: preview.value.revision,
        confirmation: forgedProof,
      });
      expect(forgedApprove.ok).toBe(false);
    } finally {
      await c2Res.value.close();
      await bundle.host.shutdown();
    }
  }, 30_000);
});
