import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalServiceIpcClient, LocalTaskServiceHost } from "@voxelmind/cli";
import { FileJournal } from "@voxelmind/journal-store";
import {
  AIR_BLOCK_ID,
  IPC_MAX_MESSAGE_BYTES,
  IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS,
  IPC_MAX_PLAN_TARGET_PAGE_ITEMS,
  IPC_PROTOCOL_VERSION,
  SCHEMA_VERSION,
  ok,
  verifyBuildPlanIntegrity,
  type Cell,
  type Design,
  type Policy,
  type Region,
} from "@voxelmind/shared";
import {
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_STONE_BLOCK,
  MockLlmProvider,
  MockWorldAdapter,
  createDeferred,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { LinuxFlockWorldLockPort, getActiveOsLockCount } from "@voxelmind/world-lock";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(here, "helpers", "service-worker.mjs");
const tempDirs: string[] = [];
const activeHosts: LocalTaskServiceHost[] = [];
const spawnedWorkers: ChildProcess[] = [];

function makeTempDir(prefix = "vm-prep-"): string {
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
        // Ignore already-dead process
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

function createLargeGridDesign(region: Region, solidCount: number): Design {
  const target: Cell[] = [];
  let placed = 0;
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const block =
          placed < solidCount
            ? placed % 2 === 0
              ? MOCK_STONE_BLOCK
              : MOCK_OAK_PLANKS_BLOCK
            : AIR_BLOCK_ID;
        if (block !== AIR_BLOCK_ID) {
          placed += 1;
        }
        target.push({ position: { x, y, z }, block });
      }
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    region,
    target,
  };
}

function makeLargePolicy(worldId: string, region: Region): Policy {
  return {
    version: "policy-large-v1",
    worldId,
    region,
    allowedBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
  };
}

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

describe("M2 05 End-to-End: LocalTaskServiceHost (OS flock + FileJournal + UDS IPC) preparation, TaskView sizing, and restart recovery", () => {
  it("runs reference small house over UDS IPC with 2 concurrent CLI clients, durable FileJournal, restart INTERRUPTED recovery, and 0 auto-reexecution", async () => {
    const dataDir = makeTempDir("vm-p5-d-");
    const runtimeDir = makeTempDir("vm-p5-r-");
    const worldId = "mc:house-ipc";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const world = new MockWorldAdapter();
    const llmGate = createDeferred();
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: createSmallHouseDesign(),
          usage: { inputTokens: 430, outputTokens: 320 },
          gate: llmGate,
        },
      ],
    });

    const host1 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId, aliases: ["localhost:25565"] }],
      worldPort: world,
      llmPort: llm,
      policyProvider: () => ok(policy),
    });
    activeHosts.push(host1);
    expect((await host1.start()).ok).toBe(true);

    // Connect two concurrent CLI clients over UDS
    const [c1Res, c2Res] = await Promise.all([
      LocalServiceIpcClient.connect({ runtimeDir }),
      LocalServiceIpcClient.connect({ runtimeDir }),
    ]);
    expect(c1Res.ok).toBe(true);
    expect(c2Res.ok).toBe(true);
    if (!c1Res.ok || !c2Res.ok) return;
    const c1 = c1Res.value;
    const c2 = c2Res.value;

    const houseReq = {
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      worldId: "LOCALHOST:25565",
      region,
    };

    // Client 1 submits prepare -> immediate TaskReceipt { phase: "CREATED" } while LLM is gated!
    const receiptRes = await c1.prepare(houseReq, "req-ipc-house-1");
    expect(receiptRes.ok).toBe(true);
    if (!receiptRes.ok) return;
    expect(receiptRes.value.phase).toBe("CREATED");
    const taskId = receiptRes.value.taskId;

    // Client 2 submitting a NEW prepare on same world gets BUSY, while getTask() succeeds immediately!
    const busyRes = await c2.prepare({ ...houseReq, goal: "Another house" }, "req-ipc-house-2");
    expect(busyRes.ok).toBe(false);
    if (!busyRes.ok) expect(busyRes.error.code).toBe("BUSY");

    await waitForPhase(c2, taskId, "PLANNING");
    const midView = await c2.getTask(taskId);
    expect(midView.ok).toBe(true);
    if (midView.ok) {
      expect(midView.value.phase).toBe("PLANNING");
      expect(midView.value.progress.planned).toBe(0);
    }

    // Release LLM -> reaches AWAITING_APPROVAL
    llmGate.resolve();
    await waitForPhase(c1, taskId, "AWAITING_APPROVAL");

    // Verify 100-cell / 80-op reference house fits INLINE inside 64 KiB frame!
    const rawHouse = await c1.getTaskRaw(taskId);
    expect(rawHouse.ok).toBe(true);
    if (!rawHouse.ok) return;
    expect(rawHouse.value.planInline).toBe(true);
    const houseInlineBytes = Buffer.byteLength(JSON.stringify(rawHouse.value.taskView), "utf8");
    expect(houseInlineBytes).toBeLessThan(IPC_MAX_MESSAGE_BYTES);
    expect(rawHouse.value.taskView.plan?.target).toHaveLength(100);
    expect(rawHouse.value.taskView.plan?.operations).toHaveLength(80);
    const savedPlanHash = rawHouse.value.taskView.planHash;
    expect(savedPlanHash).toBeDefined();
    if (savedPlanHash === undefined) return;

    expect(llm.control.getCallCount()).toBe(1);
    expect(world.control.getIssuedCount()).toBe(0);

    // Reject principalId injection inside task.prepare payload
    const rawInjectReply = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(path.join(runtimeDir, "service.sock"));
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
        sock.write(
          JSON.stringify({
            protocolVersion: IPC_PROTOCOL_VERSION,
            requestId: "inj-prep",
            method: "task.prepare",
            payload: {
              request: { ...houseReq, principalId: "spoofed-root" },
              requestId: "req-inj",
            },
          }) + "\n",
        );
      });
    });
    const parsedInj = JSON.parse(rawInjectReply) as {
      result: { ok: boolean; error: { code: string } };
    };
    expect(parsedInj.result.ok).toBe(false);
    expect(parsedInj.result.error.code).toBe("FORBIDDEN");

    await c1.close();
    await c2.close();
    await host1.shutdown();

    // Restart Service 2 on the SAME durable dataDir with a fresh LLM that MUST NOT be called!
    const llmAfterRestart = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 100, outputTokens: 100 },
      },
    });
    const host2 = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId, aliases: ["localhost:25565"] }],
      worldPort: world,
      llmPort: llmAfterRestart,
      policyProvider: () => ok(policy),
    });
    activeHosts.push(host2);
    const start2 = await host2.start();
    expect(start2.ok).toBe(true);
    if (!start2.ok) return;
    expect(start2.value.report.worlds[0]?.recovery?.interruptedTaskIds).toEqual([taskId]);

    const cAfterRes = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(cAfterRes.ok).toBe(true);
    if (!cAfterRes.ok) return;
    const cAfter = cAfterRes.value;

    // Durable planHash, 100 target cells, 80 operations preserved; phase is INTERRUPTED; 0 LLM calls!
    const restoredView = await cAfter.getTask(taskId);
    expect(restoredView.ok).toBe(true);
    if (restoredView.ok) {
      expect(restoredView.value.taskId).toBe(taskId);
      expect(restoredView.value.phase).toBe("INTERRUPTED");
      expect(restoredView.value.planHash).toBe(savedPlanHash);
      expect(restoredView.value.executionId).toBeUndefined();
      expect(restoredView.value.plan?.target).toHaveLength(100);
      expect(restoredView.value.plan?.operations).toHaveLength(80);
    }

    // Retrying prepare with same requestId after restart restores original receipt with 0 auto re-execution!
    const retryAfterRestart = await cAfter.prepare(houseReq, "req-ipc-house-1");
    expect(retryAfterRestart).toEqual(ok({ taskId, phase: "CREATED" }));
    expect(llmAfterRestart.control.getCallCount()).toBe(0);
    expect(world.control.getIssuedCount()).toBe(0);

    await cAfter.close();
    await host2.shutdown();

    // Direct FileJournal inspection confirms 0 APPROVAL, 0 EXECUTION_STARTED, 0 WRITE_INTENT, 0 WRITE_RESULT
    const lp = new LinuxFlockWorldLockPort();
    const lk = lp.acquire({ dataDir, canonicalWorldId: worldId });
    expect(lk.ok).toBe(true);
    if (!lk.ok) return;
    const fj = new FileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: lk.value.toOwnershipLease(),
    });
    expect((await fj.open()).ok).toBe(true);
    const evs = await fj.read(taskId);
    expect(evs.ok).toBe(true);
    if (evs.ok) {
      expect(evs.value.filter((e) => e.kind === "PLAN")).toHaveLength(1);
      expect(evs.value.filter((e) => e.kind === "APPROVAL")).toHaveLength(0);
      expect(evs.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(0);
      expect(evs.value.filter((e) => e.kind === "WRITE_INTENT")).toHaveLength(0);
      expect(evs.value.filter((e) => e.kind === "WRITE_RESULT")).toHaveLength(0);
    }
    await fj.close();
    expect(lk.value.release().ok).toBe(true);
    expect(getActiveOsLockCount()).toBe(0);
  });

  it("measures real UTF-8 JSON TaskView sizes (100/80 inline < 64KiB; 1,000/512 and 4,096/512 > 64KiB), paginates safely within 64KiB frames, and blocks cross-plan/revision page mixing", async () => {
    const scenarios: readonly {
      name: string;
      region: Region;
      solidCount: number;
      expectedCells: number;
      expectedInline: boolean;
    }[] = [
      {
        name: "100 cells / 80 ops (small house)",
        region: createSmallHouseRegion(),
        solidCount: 80,
        expectedCells: 100,
        expectedInline: true,
      },
      {
        name: "1,000 cells / 512 ops (10x10x10)",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 9, y: 9, z: 9 } },
        solidCount: 512,
        expectedCells: 1_000,
        expectedInline: false,
      },
      {
        name: "4,096 cells / 512 ops (16x16x16 NFR-01 max)",
        region: { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } },
        solidCount: 512,
        expectedCells: 4_096,
        expectedInline: false,
      },
    ];

    for (const sc of scenarios) {
      const dataDir = makeTempDir("vm-sz-d-");
      const runtimeDir = makeTempDir("vm-sz-r-");
      const worldId = "mc:size-world";
      const design =
        sc.expectedCells === 100
          ? createSmallHouseDesign()
          : createLargeGridDesign(sc.region, sc.solidCount);
      const policy = makeLargePolicy(worldId, sc.region);
      const world = new MockWorldAdapter();
      const llm = new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 600, outputTokens: 1_200 } }],
      });

      const host = new LocalTaskServiceHost({
        dataDir,
        runtimeDir,
        worlds: [{ canonicalWorldId: worldId }],
        worldPort: world,
        llmPort: llm,
        policyProvider: () => ok(policy),
      });
      activeHosts.push(host);
      expect((await host.start()).ok).toBe(true);

      const clientRes = await LocalServiceIpcClient.connect({ runtimeDir });
      expect(clientRes.ok).toBe(true);
      if (!clientRes.ok) return;
      const client = clientRes.value;

      const prepRes = await client.prepare(
        { goal: sc.name, worldId, region: sc.region },
        `req-${sc.expectedCells}`,
      );
      expect(prepRes.ok, sc.name).toBe(true);
      if (!prepRes.ok) return;
      const taskId = prepRes.value.taskId;

      await waitForPhase(client, taskId, "AWAITING_APPROVAL");

      // Inspect raw task.get frame behavior
      const rawRes = await client.getTaskRaw(taskId);
      expect(rawRes.ok, sc.name).toBe(true);
      if (!rawRes.ok) return;
      expect(rawRes.value.planInline, sc.name).toBe(sc.expectedInline);

      // Reassemble complete TaskView via LocalServiceIpcClient.getTask() (inline or paginated)
      const fullRes = await client.getTask(taskId);
      expect(fullRes.ok, sc.name).toBe(true);
      if (!fullRes.ok) return;
      const fullView = fullRes.value;
      expect(fullView.plan).toBeDefined();
      if (fullView.plan === undefined) return;

      const serializedBytes = Buffer.byteLength(JSON.stringify(fullView), "utf8");
      if (sc.expectedInline) {
        expect(serializedBytes).toBeLessThan(IPC_MAX_MESSAGE_BYTES);
      } else {
        expect(serializedBytes).toBeGreaterThan(IPC_MAX_MESSAGE_BYTES);
        expect(rawRes.value.planPreview).toBeDefined();
        expect(rawRes.value.planPreview?.totalTargetCells).toBe(sc.expectedCells);
        expect(rawRes.value.planPreview?.totalOperations).toBe(sc.solidCount);

        // Verify cross-plan/revision mixing protections on task.getPlanPage
        const wrongHashPage = await client.getPlanPage({
          taskId,
          planHash: "f".repeat(64),
          revision: fullView.revision,
          section: "target",
          offset: 0,
          limit: 10,
        });
        expect(wrongHashPage.ok).toBe(false);
        if (!wrongHashPage.ok) expect(wrongHashPage.error.code).toBe("STALE_PLAN");

        const wrongRevPage = await client.getPlanPage({
          taskId,
          planHash: fullView.plan.hash,
          revision: fullView.revision + 99,
          section: "operations",
          offset: 0,
          limit: 10,
        });
        expect(wrongRevPage.ok).toBe(false);
        if (!wrongRevPage.ok) expect(wrongRevPage.error.code).toBe("REVISION_CONFLICT");

        const overLimitPage = await client.getPlanPage({
          taskId,
          planHash: fullView.plan.hash,
          revision: fullView.revision,
          section: "target",
          offset: 0,
          limit: IPC_MAX_PLAN_TARGET_PAGE_ITEMS + 1,
        });
        expect(overLimitPage.ok).toBe(false);
        if (!overLimitPage.ok) expect(overLimitPage.error.code).toBe("LIMIT_EXCEEDED");

        const overOpsLimit = await client.getPlanPage({
          taskId,
          planHash: fullView.plan.hash,
          revision: fullView.revision,
          section: "operations",
          offset: 0,
          limit: IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS + 1,
        });
        expect(overOpsLimit.ok).toBe(false);
        if (!overOpsLimit.ok) expect(overOpsLimit.error.code).toBe("LIMIT_EXCEEDED");
      }

      // Zero dropped cells or operations and intact SHA-256 plan hash!
      expect(fullView.plan.target).toHaveLength(sc.expectedCells);
      expect(fullView.plan.operations).toHaveLength(sc.solidCount);
      expect(verifyBuildPlanIntegrity(fullView.plan).ok).toBe(true);

      // Cancel over IPC transitions cleanly to CANCELLED
      const cancelRes = await client.cancelTask(taskId);
      expect(cancelRes).toEqual(ok({ accepted: true }));
      const afterCancel = await client.getTask(taskId);
      expect(afterCancel.ok && afterCancel.value.phase).toBe("CANCELLED");

      await client.close();
      await host.shutdown();
    }
  });

  it("recovers a separate OS process SIGKILLed mid-PLANNING to INTERRUPTED on restart with 0 auto-reexecution and 0 LLM calls, then allows new work", async () => {
    const dataDir = makeTempDir("vm-mid-d-");
    const runtimeDir = makeTempDir("vm-mid-r-");
    const worldId = "mc:mid-crash";
    const region = createSmallHouseRegion();

    const worker = fork(
      workerScript,
      [
        JSON.stringify({
          action: "prepare-midflight-and-wait-sigkill",
          dataDir,
          runtimeDir,
          worldId,
          region,
          requestId: "req-mid-crash-1",
        }),
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    spawnedWorkers.push(worker);

    const planningMsg = await new Promise<{ taskId: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for IN_PLANNING")), 8_000);
      worker.on("message", (m: unknown) => {
        if (
          typeof m === "object" &&
          m !== null &&
          (m as { type?: unknown }).type === "IN_PLANNING_READY_FOR_SIGKILL"
        ) {
          clearTimeout(timer);
          resolve(m as { taskId: string });
        }
      });
      worker.once("exit", (c, s) => {
        clearTimeout(timer);
        reject(new Error(`Worker exited early code=${c} sig=${s}`));
      });
    });

    // SIGKILL service mid-PLANNING!
    worker.kill("SIGKILL");
    await new Promise<void>((resolve) => worker.once("exit", () => resolve()));

    // Restart new LocalTaskServiceHost -> reacquires OS flock, recovers task to INTERRUPTED, 0 LLM calls!
    const world = new MockWorldAdapter();
    const llm = new MockLlmProvider({
      defaultResponse: {
        kind: "DESIGN",
        design: createSmallHouseDesign(),
        usage: { inputTokens: 250, outputTokens: 200 },
      },
    });
    const policy = createSmallHousePolicy({ worldId });
    const hostB = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: llm,
      policyProvider: () => ok(policy),
    });
    activeHosts.push(hostB);
    const startB = await hostB.start();
    expect(startB.ok).toBe(true);
    if (!startB.ok) return;
    expect(startB.value.report.worlds[0]?.recovery?.interruptedTaskIds).toEqual([
      planningMsg.taskId,
    ]);
    expect(llm.control.getCallCount()).toBe(0);

    const clientRes = await LocalServiceIpcClient.connect({ runtimeDir });
    expect(clientRes.ok).toBe(true);
    if (!clientRes.ok) return;
    const client = clientRes.value;

    // Retrying same requestId returns original receipt without re-running the INTERRUPTED task!
    const retry = await client.prepare(
      { goal: "Midflight crash house", worldId, region },
      "req-mid-crash-1",
    );
    expect(retry).toEqual(ok({ taskId: planningMsg.taskId, phase: "CREATED" }));
    expect(llm.control.getCallCount()).toBe(0);

    const view = await client.getTask(planningMsg.taskId);
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.value.phase).toBe("INTERRUPTED");
      expect(view.value.plan).toBeUndefined();
    }

    // World is NOT quarantined (0 writes happened) -> fresh task succeeds!
    const fresh = await client.prepare(
      { goal: "Fresh house after crash", worldId, region },
      "req-fresh-after-mid-crash",
    );
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      await waitForPhase(client, fresh.value.taskId, "AWAITING_APPROVAL");
      expect(llm.control.getCallCount()).toBe(1);
    }

    await client.close();
    await hostB.shutdown();
  });
});
