import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  type MonotonicWallClock,
  type TaskAuditEvent,
  type TimerHandle,
  type TimerScheduler,
} from "@voxelmind/agent-core";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import { errFrom, ok, type ExecutionSummary, type WorldPort } from "@voxelmind/shared";
import {
  MockLlmProvider,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { getActiveOsLockCount } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-m208-"): string {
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

function createVirtualClockAndScheduler(initialIso = "2026-12-20T10:00:00.000Z") {
  let wallMs = Date.parse(initialIso);
  let monoMs = 1_000_000;
  let nextId = 1;
  const timers = new Map<
    number,
    { id: number; fireAt: number; cb: () => void; cancelled: boolean }
  >();

  const clock: MonotonicWallClock & { advanceMs(deltaMs: number): void } = {
    nowIso: () => new Date(wallMs).toISOString(),
    nowWallMs: () => wallMs,
    nowMonoMs: () => monoMs,
    advanceMs(deltaMs: number) {
      wallMs += deltaMs;
      monoMs += deltaMs;
    },
  };

  const scheduler: TimerScheduler & {
    getPendingCount(): number;
    advanceAndFlush(deltaMs: number): Promise<void>;
  } = {
    schedule(delayMs, callback): TimerHandle {
      const id = nextId;
      nextId += 1;
      const entry = {
        id,
        fireAt: monoMs + Math.max(0, Math.floor(delayMs)),
        cb: callback,
        cancelled: false,
      };
      timers.set(id, entry);
      return {
        cancel() {
          entry.cancelled = true;
          timers.delete(id);
        },
      };
    },
    getPendingCount: () => timers.size,
    async advanceAndFlush(deltaMs: number) {
      clock.advanceMs(deltaMs);
      for (;;) {
        const due = [...timers.values()]
          .filter((t) => !t.cancelled && t.fireAt <= monoMs)
          .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
        if (due.length === 0) break;
        for (const entry of due) {
          if (entry.cancelled) continue;
          timers.delete(entry.id);
          entry.cb();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
    },
  };

  return { clock, scheduler };
}

describe("M2 08 End-to-End: Dual-CLI BUSY/cancel, requestId idempotency, UDS session token redaction, and FileJournal post-send TIMEOUT quarantine + reconciliation budget", () => {
  it("AT-08/AT-11/NFR-05/NFR-07: dual UDS CLI clients enforce BUSY on new prepare while allowing get/cancel, preserve requestId idempotency, and redact live session.token & fake API keys", async () => {
    const dataDir = makeTempDir("vm-08-ipc-d-");
    const runtimeDir = makeTempDir("vm-08-ipc-r-");
    const worldId = "mc:m208-dual-cli";
    const FAKE_SECRET = "VOXELMIND_ENV_API_SECRET_555666";
    const FAKE_KEY = "sk-live-CLIREDACTION99999999";
    const world = new MockWorldAdapter();
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();
    const auditEvents: TaskAuditEvent[] = [];

    // Gate LLM so task stays in PLANNING while Client B tests BUSY, get, and cancel!
    const llmGate = createDeferred();
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 400, outputTokens: 280 },
          gate: llmGate,
          ignoreAbort: true,
        },
      ],
    });

    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: llm,
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      enableSequentialExecution: true,
      onAuditLog: (e) => auditEvents.push(e),
      secretValuesToRedact: [FAKE_SECRET],
    });
    activeHosts.push(host);
    const started = await host.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const liveSessionToken = fs.readFileSync(started.value.runtimePaths.tokenPath, "utf8").trim();
    expect(liveSessionToken.length).toBeGreaterThan(16);

    const [cARes, cBRes] = await Promise.all([
      LocalServiceIpcClient.connect({ runtimeDir }),
      LocalServiceIpcClient.connect({ runtimeDir }),
    ]);
    expect(cARes.ok && cBRes.ok).toBe(true);
    if (!cARes.ok || !cBRes.ok) return;
    const clientA = cARes.value;
    const clientB = cBRes.value;

    const req = {
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      worldId,
      region: createSmallHouseRegion(),
    };

    // 1. Client A registers task
    const prepA = await clientA.prepare(req, "req-m208-idemp-1");
    expect(prepA.ok).toBe(true);
    if (!prepA.ok) return;
    const taskId = prepA.value.taskId;

    // 2. Identical requestId re-submission returns the exact same taskId (even while BUSY!)
    const prepRetry = await clientA.prepare(req, "req-m208-idemp-1");
    expect(prepRetry.ok).toBe(true);
    if (prepRetry.ok) expect(prepRetry.value.taskId).toBe(taskId);

    // 3. Same requestId with different input is rejected with INVALID_INPUT
    const prepMismatch = await clientA.prepare(
      { ...req, goal: "다른 집을 지어줘" },
      "req-m208-idemp-1",
    );
    expect(prepMismatch.ok).toBe(false);
    if (!prepMismatch.ok) expect(prepMismatch.error.code).toBe("INVALID_INPUT");

    // 4. Client B submitting a NEW task gets BUSY
    const prepB = await clientB.prepare(req, "req-m208-client-b-new");
    expect(prepB.ok).toBe(false);
    if (!prepB.ok) expect(prepB.error.code).toBe("BUSY");

    // 5. Client B IS allowed to inspect (getTask) and cancel (cancelTask) the active task!
    const viewB = await clientB.getTask(taskId);
    expect(viewB.ok).toBe(true);
    if (viewB.ok) expect(viewB.value.taskId).toBe(taskId);

    const cancelB = await clientB.cancelTask(taskId);
    expect(cancelB.ok && cancelB.value.accepted).toBe(true);

    // Release LLM gate so late model response arrives AFTER cancellation -> MUST NOT revert CANCELLED!
    llmGate.resolve();
    const core = host.getAgentCore();
    if (!core) throw new Error("core missing");
    await core.waitForPreparationIdle(taskId);

    const finalView = await clientA.getTask(taskId);
    expect(finalView.ok && finalView.value.phase).toBe("CANCELLED");
    expect(world.control.getIssuedCount(worldId)).toBe(0);

    // 6. Verify a leaky LLM error containing the live UDS session.token + API key + custom secret is 100% redacted!
    llm.control.enqueue({
      kind: "ERROR",
      error: {
        code: "PROVIDER_ERROR",
        message: `Auth failed token=${liveSessionToken} key=${FAKE_KEY} env=${FAKE_SECRET}`,
        retryable: false,
      },
      usage: { inputTokens: 80, outputTokens: 0 },
    });
    const prepLeaky = await clientA.prepare(req, "req-m208-leaky-err");
    expect(prepLeaky.ok).toBe(true);
    if (prepLeaky.ok) {
      await core.waitForPreparationIdle(prepLeaky.value.taskId);
      const leakyView = await clientA.getTask(prepLeaky.value.taskId);
      const serializedAll = JSON.stringify({
        leakyView,
        auditEvents,
        taskAudit: core.getTaskAuditLog(prepLeaky.value.taskId),
      });
      expect(serializedAll.includes(liveSessionToken)).toBe(false);
      expect(serializedAll.includes(FAKE_KEY)).toBe(false);
      expect(serializedAll.includes(FAKE_SECRET)).toBe(false);
      expect(serializedAll.includes("[REDACTED]")).toBe(true);
    }

    await clientA.close();
    await clientB.close();
    await host.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("AT-04/AT-10/NFR-02: post-send TIMEOUT on real FileJournal keeps UNKNOWN quarantine across service restart and provides independent 30s/10s read-only ReconciliationBudget", async () => {
    const dataDir = makeTempDir("vm-08-q-d-");
    const runtimeDir1 = makeTempDir("vm-08-q-r1-");
    const runtimeDir2 = makeTempDir("vm-08-q-r2-");
    const worldId = "mc:m208-timeout-q";
    const { clock, scheduler } = createVirtualClockAndScheduler();
    const baseWorld = new MockWorldAdapter();
    const policy = createSmallHousePolicy({ worldId });
    const boundary = createSignedConfirmationBoundary();

    const postSendEntered = createDeferred();
    let sentOpId = "";
    const hangAfterSendWorld: WorldPort = {
      capabilities: () => baseWorld.capabilities(),
      read: (...a) => baseWorld.read(...a),
      resolve: (...a) => baseWorld.resolve(...a),
      verifyOwnership: (...a) => baseWorld.verifyOwnership(...a),
      apply(_w, op, dispatch) {
        sentOpId = op.operationId;
        const dRes = dispatch(() => undefined);
        if (!dRes.ok) return Promise.resolve(errFrom(dRes.error.code, dRes.error.message));
        postSendEntered.resolve();
        return new Promise<never>(() => {
          // Simulates unresponsive server after send()
        });
      },
    };

    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir1,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: hangAfterSendWorld,
      llmPort: new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 350, outputTokens: 250 },
        },
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      clock,
      timerScheduler: scheduler,
      enableSequentialExecution: true,
    });
    activeHosts.push(host1);
    expect((await host1.start()).ok).toBe(true);
    const core1 = host1.getAgentCore();
    if (!core1) throw new Error("core1 missing");

    const prep = await core1.prepare(
      { goal: "house", worldId, region: createSmallHouseRegion() },
      "req-m208-post-send-timeout",
      new AbortController().signal,
    );
    if (!prep.ok) throw new Error(prep.error.message);
    const taskId = prep.value.taskId;
    await core1.waitForPreparationIdle(taskId);
    const v1 = await core1.get(taskId);
    if (!v1.ok) throw new Error(v1.error.message);
    const preview = buildVerifiedPlanPreview(v1.value);
    if (!preview.ok) throw new Error(preview.error.message);
    const proof = boundary.confirmPreview({
      principalId: host1.getPrincipalId(),
      preview: preview.value,
      confirmedAt: clock.nowIso(),
    });
    const appr = await core1.issueApproval({
      taskId,
      planHash: preview.value.planHash,
      expectedRevision: preview.value.revision,
      confirmation: proof,
    });
    if (!appr.ok) throw new Error(appr.error.message);

    const execPromise = core1.execute(taskId, appr.value.approvalId, new AbortController().signal);
    await postSendEntered.promise;
    // Advance past 10s per-call timeout -> UNKNOWN(TIMEOUT), PARTIAL, world QUARANTINED!
    await scheduler.advanceAndFlush(10_000);

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      const sum = execRes.value as ExecutionSummary;
      expect(sum.status).toBe("PARTIAL");
      expect(sum.unknown).toEqual([sentOpId]);
    }
    expect(scheduler.getPendingCount()).toBe(0);

    await host1.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);

    // Restart Service 2 on the SAME dataDir -> quarantine persists on disk!
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir: runtimeDir2,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: baseWorld,
      llmPort: new MockLlmProvider({
        defaultResponse: {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 350, outputTokens: 250 },
        },
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      clock,
      timerScheduler: scheduler,
      enableSequentialExecution: true,
    });
    activeHosts.push(host2);
    expect((await host2.start()).ok).toBe(true);
    const core2 = host2.getAgentCore();
    if (!core2) throw new Error("core2 missing");

    const ws2 = await core2.getWorldStatus(worldId);
    expect(ws2.ok).toBe(true);
    if (ws2.ok) {
      expect(ws2.value.gate.status).toBe("QUARANTINED");
      expect(ws2.value.quarantinedOperationIds).toEqual([sentOpId]);
    }

    // New build blocked while quarantined
    const blocked = await core2.prepare(
      { goal: "blocked", worldId, region: createSmallHouseRegion() },
      "req-m208-blocked",
      new AbortController().signal,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("WORLD_QUARANTINED");

    // Independent 30s/10s read-only reconciliation budget succeeds cleanly while quarantined (0 writes!)
    const recBudgetRes = core2.createReconciliationBudget(worldId, taskId, "RESTART_RECOVERY");
    expect(recBudgetRes.ok).toBe(true);
    if (recBudgetRes.ok) {
      expect(recBudgetRes.value.maxTotalMs).toBe(30_000);
      expect(recBudgetRes.value.maxCallMs).toBe(10_000);
      expect(recBudgetRes.value.allowWorldWrites).toBe(false);

      const readRes = await recBudgetRes.value.runReadCall(
        (sig) => baseWorld.read(worldId, createSmallHouseRegion(), sig),
        { label: "post-restart-inspect" },
      );
      expect(readRes.ok).toBe(true);
    }
    expect(baseWorld.control.getIssuedCount(worldId)).toBe(0);

    await host2.shutdown();
    activeHosts.pop();
    expect(getActiveOsLockCount()).toBe(0);
    expect(scheduler.getPendingCount()).toBe(0);
  });
});
