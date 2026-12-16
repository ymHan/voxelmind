import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTestClock, createTestTaskRequest } from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDir, makeTempDataDir, openTestFileJournal } from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir("voxelmind-child-crash-");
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

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distEntryUrl = pathToFileURL(path.join(pkgRoot, "dist", "index.js")).href;
const testingEntryUrl = pathToFileURL(path.join(pkgRoot, "dist", "testing.js")).href;
const sharedDistUrl = pathToFileURL(path.resolve(pkgRoot, "..", "shared", "dist", "index.js")).href;

function runChildCrashScenario(
  scenario: string,
  dataDir: string,
  worldId: string,
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const workerScript = `
    import { createNodeStorageIo } from ${JSON.stringify(distEntryUrl)};
    import { createIsolatedTestFileJournal, createIsolatedTestLease } from ${JSON.stringify(testingEntryUrl)};
    import {
      BUILD_PLAN_SCHEMA_VERSION,
      JOURNAL_EVENT_SCHEMA_VERSION,
      computeBuildPlanHash,
      computeSnapshotHash,
    } from ${JSON.stringify(sharedDistUrl)};

    const scenario = process.argv[1];
    const dataDir = process.argv[2];
    const worldId = process.argv[3];

    let nowMs = Date.parse("2026-12-15T00:00:00.000Z");
    const clock = {
      now: () => new Date(nowMs).toISOString(),
      nowMs: () => nowMs,
    };
    const tick = () => { nowMs += 1000; };

    const leaseRes = createIsolatedTestLease(worldId, clock.now());
    if (!leaseRes.ok) process.exit(2);

    const baseIo = createNodeStorageIo();
    let killBeforeStartWrite = false;
    const io = {
      ...baseIo,
      write(fd, buf, off, len, pos) {
        if (killBeforeStartWrite && buf.byteLength > 12 && buf.readUInt16BE(6) === 3) {
          // Simulate abrupt process termination BEFORE START_EXECUTION bytes reach disk
          process.exit(137);
        }
        return baseIo.write(fd, buf, off, len, pos);
      },
    };

    const journal = createIsolatedTestFileJournal({
      dataDir,
      canonicalWorldId: worldId,
      ownership: leaseRes.value,
      clock,
      io,
    });
    const opened = await journal.open();
    if (!opened.ok) { console.error(opened.error); process.exit(3); }

    const req = {
      goal: "Child crash house",
      worldId,
      region: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
    };
    const reg = await journal.register({ kind: "BUILD", request: req }, "child-op", "child-req-1");
    if (!reg.ok) process.exit(4);
    const taskId = reg.value.taskId;
    let rev = reg.value.revision;

    if (scenario === "AFTER_REGISTER") {
      console.log(JSON.stringify({ taskId }));
      process.exit(137);
    }

    const phases = [
      ["CREATED", "OBSERVING"],
      ["OBSERVING", "PLANNING"],
      ["PLANNING", "VALIDATING"],
      ["VALIDATING", "AWAITING_APPROVAL"],
    ];
    for (let i = 0; i < phases.length; i += 1) {
      tick();
      const r = await journal.append(taskId, rev, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: "c-phase-" + i,
        at: clock.now(),
        kind: "TASK",
        payload: { eventType: "PHASE_CHANGED", fromPhase: phases[i][0], toPhase: phases[i][1] },
      });
      if (!r.ok) process.exit(5);
      rev = r.value.revision;
      if (scenario === "AFTER_APPEND" && i === 0) {
        console.log(JSON.stringify({ taskId, rev }));
        process.exit(137);
      }
    }

    const region = req.region;
    const snapHash = computeSnapshotHash({
      worldId,
      region,
      cells: [
        { position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" },
        { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
      ],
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
      target: [
        { position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" },
        { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
      ],
      operations: [op0],
    };
    const plan = { ...planBase, hash: computeBuildPlanHash(planBase) };
    tick();
    const pRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-plan",
      at: clock.now(),
      kind: "PLAN",
      payload: { plan },
    });
    if (!pRes.ok) process.exit(6);
    rev = pRes.value.revision;

    tick();
    const aRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-appr",
      at: clock.now(),
      kind: "APPROVAL",
      payload: {
        approvalId: "child-appr-1",
        approval: {
          taskId,
          planHash: plan.hash,
          worldId,
          region,
          snapshotHash: snapHash,
          policyVersion: "policy-v1",
          principalId: "child-op",
          expiresAt: "2026-12-15T00:05:00.000Z",
        },
      },
    });
    if (!aRes.ok) process.exit(7);
    rev = aRes.value.revision;

    if (scenario === "BEFORE_START_COMMIT") {
      console.log(JSON.stringify({ taskId, rev }));
      killBeforeStartWrite = true;
      await journal.startExecution({
        taskId,
        approvalId: "child-appr-1",
        principalId: "child-op",
        expectedRevision: rev,
      });
      process.exit(8);
    }

    const startRes = await journal.startExecution({
      taskId,
      approvalId: "child-appr-1",
      principalId: "child-op",
      expectedRevision: rev,
    });
    if (!startRes.ok) process.exit(9);
    rev = startRes.value.revision;
    const executionId = startRes.value.executionId;

    if (scenario === "AFTER_START_COMMIT") {
      console.log(JSON.stringify({ taskId, rev, executionId }));
      process.exit(137);
    }

    tick();
    const execPhase = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-exec",
      at: clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
    });
    if (!execPhase.ok) process.exit(10);
    rev = execPhase.value.revision;

    tick();
    const intentRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-intent",
      at: clock.now(),
      kind: "WRITE_INTENT",
      payload: {
        worldId,
        executionId,
        operationId: op0.operationId,
        position: op0.position,
        before: op0.before,
        after: op0.after,
        planHash: plan.hash,
      },
    });
    if (!intentRes.ok) process.exit(11);
    rev = intentRes.value.revision;

    if (scenario === "AFTER_WRITE_INTENT") {
      console.log(JSON.stringify({ taskId, rev, opId: op0.operationId }));
      process.exit(137);
    }

    tick();
    const unkRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-unknown",
      at: clock.now(),
      kind: "WRITE_RESULT",
      payload: {
        executionId,
        operationId: op0.operationId,
        outcome: "UNKNOWN",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!unkRes.ok) process.exit(12);
    rev = unkRes.value.revision;

    tick();
    const partialRes = await journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: "c-partial",
      at: clock.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: "EXECUTING",
        toPhase: "PARTIAL",
        reason: "WRITE_UNKNOWN",
      },
    });
    if (!partialRes.ok) process.exit(13);
    console.log(JSON.stringify({ taskId, rev: partialRes.value.revision, opId: op0.operationId }));
    process.exit(137);
  `;

  const proc = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", workerScript, scenario, dataDir, worldId],
    { encoding: "utf8", timeout: 10_000 },
  );
  return {
    status: proc.status,
    stdout: proc.stdout.trim(),
    stderr: proc.stderr.trim(),
  };
}

describe("Child-process abrupt termination and fresh-process journal recovery", () => {
  it("recovers committed register, append, before/after startExecution, missing-result WRITE_INTENT, and UNKNOWN quarantine across separate OS processes", async () => {
    const clock = createTestClock("2026-12-15T00:00:00.000Z");

    // 1. After register commit
    {
      const dir = trackDir();
      const res = runChildCrashScenario("AFTER_REGISTER", dir, "crash-w1");
      expect(res.status).toBe(137);
      const { taskId } = JSON.parse(res.stdout) as { taskId: string };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w1", clock });
      const retry = await journal.register(
        {
          kind: "BUILD",
          request: createTestTaskRequest({ worldId: "crash-w1", goal: "Child crash house" }),
        },
        "child-op",
        "child-req-1",
      );
      expect(retry).toEqual({ ok: true, value: { taskId, revision: 1 } });
      expect(await journal.listUnfinished("crash-w1")).toEqual({ ok: true, value: [taskId] });
      await journal.close();
    }

    // 2. After append commit
    {
      const dir = trackDir();
      const res = runChildCrashScenario("AFTER_APPEND", dir, "crash-w2");
      expect(res.status).toBe(137);
      const { taskId, rev } = JSON.parse(res.stdout) as { taskId: string; rev: number };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w2", clock });
      const log = await journal.read(taskId);
      expect(log.ok).toBe(true);
      if (log.ok) {
        expect(log.value).toHaveLength(rev);
      }
      await journal.close();
    }

    // 3. Before START_EXECUTION commit -> approval still unconsumed, 0 EXECUTION_STARTED
    {
      const dir = trackDir();
      const res = runChildCrashScenario("BEFORE_START_COMMIT", dir, "crash-w3");
      expect(res.status).toBe(137);
      const { taskId, rev } = JSON.parse(res.stdout) as { taskId: string; rev: number };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w3", clock });
      const log = await journal.read(taskId);
      expect(log.ok).toBe(true);
      if (log.ok) {
        expect(log.value.filter((e) => e.kind === "EXECUTION_STARTED")).toHaveLength(0);
      }
      // Approval is still unconsumed -> starting now succeeds!
      const startNow = await journal.startExecution({
        taskId,
        approvalId: "child-appr-1",
        principalId: "child-op",
        expectedRevision: rev,
      });
      expect(startNow.ok).toBe(true);
      await journal.close();
    }

    // 4. Immediately after START_EXECUTION commit -> approval consumed, 1 EXECUTION_STARTED
    {
      const dir = trackDir();
      const res = runChildCrashScenario("AFTER_START_COMMIT", dir, "crash-w4");
      expect(res.status).toBe(137);
      const { taskId, rev, executionId } = JSON.parse(res.stdout) as {
        taskId: string;
        rev: number;
        executionId: string;
      };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w4", clock });
      const log = await journal.read(taskId);
      expect(log.ok).toBe(true);
      if (log.ok) {
        const starts = log.value.filter((e) => e.kind === "EXECUTION_STARTED");
        expect(starts).toHaveLength(1);
        expect(starts[0]?.kind === "EXECUTION_STARTED" && starts[0].payload.executionId).toBe(
          executionId,
        );
      }
      // Reusing approval fails (already consumed)
      const secondStart = await journal.startExecution({
        taskId,
        approvalId: "child-appr-1",
        principalId: "child-op",
        expectedRevision: rev,
      });
      expect(secondStart.ok).toBe(false);
      await journal.close();
    }

    // 5. After WRITE_INTENT (no WRITE_RESULT) -> unfinished AND quarantined on reopen
    {
      const dir = trackDir();
      const res = runChildCrashScenario("AFTER_WRITE_INTENT", dir, "crash-w5");
      expect(res.status).toBe(137);
      const { taskId, opId } = JSON.parse(res.stdout) as { taskId: string; opId: string };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w5", clock });
      expect(await journal.listUnfinished("crash-w5")).toEqual({ ok: true, value: [taskId] });
      expect(await journal.listQuarantined("crash-w5")).toEqual({
        ok: true,
        value: [{ taskId, operationId: opId }],
      });
      await journal.close();
    }

    // 6. After WRITE_RESULT(UNKNOWN) + PARTIAL termination -> finished, yet STILL quarantined on reopen!
    {
      const dir = trackDir();
      const res = runChildCrashScenario("AFTER_UNKNOWN_RESULT", dir, "crash-w6");
      expect(res.status).toBe(137);
      const { taskId, opId } = JSON.parse(res.stdout) as { taskId: string; opId: string };

      const { journal } = await openTestFileJournal({ dataDir: dir, worldId: "crash-w6", clock });
      expect(await journal.listUnfinished("crash-w6")).toEqual({ ok: true, value: [] });
      expect(await journal.listQuarantined("crash-w6")).toEqual({
        ok: true,
        value: [{ taskId, operationId: opId }],
      });
      await journal.close();
    }
  });
});
