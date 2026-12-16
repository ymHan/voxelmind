import fs from "node:fs";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  computeSnapshotHash,
} from "@voxelmind/shared";
import {
  EVENT_SCHEMA_VERSION_V2,
  FILE_HEADER_SIZE,
  FILE_MODE,
  MAX_RECORD_BYTES,
  RECORD_HEADER_SIZE,
  RECORD_TYPE_CODES,
  encodeCommitRecord,
  encodeRecordFrame,
  resolveStorePaths,
  type AppendCommitRecord,
} from "@voxelmind/journal-store";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import { createTestClock, createTestTaskRequest } from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupTempDir,
  createFaultInjectableIo,
  makeTempDataDir,
  openTestFileJournal,
  setupTaskToAwaitingApproval,
} from "./helpers.js";

const tempDirs: string[] = [];

function trackDir(): string {
  const dir = makeTempDataDir();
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

async function createBaselineWorld(worldId: string): Promise<{
  dataDir: string;
  journalPath: string;
  worldMetaPath: string;
  worldDir: string;
  taskId: string;
  lastRevision: number;
  planHash: string;
  opId: string;
  executionId: string;
}> {
  const dataDir = trackDir();
  const { journal, clock } = await openTestFileJournal({ dataDir, worldId });
  const setup = await setupTaskToAwaitingApproval({
    journal,
    worldId,
    principalId: "op-1",
    requestId: "req-base",
    approvalId: "appr-base",
    clock,
  });
  const started = await journal.startExecution({
    taskId: setup.taskId,
    approvalId: "appr-base",
    principalId: "op-1",
    expectedRevision: setup.revision,
  });
  if (!started.ok) throw new Error(started.error.message);
  let rev = started.value.revision;

  const toExec = await journal.append(setup.taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "base-exec",
    at: clock.now(),
    kind: "TASK",
    payload: { eventType: "PHASE_CHANGED", fromPhase: "REVALIDATING", toPhase: "EXECUTING" },
  });
  if (!toExec.ok) throw new Error(toExec.error.message);
  rev = toExec.value.revision;

  const op0 = setup.plan.operations[0];
  if (op0 === undefined) throw new Error("missing op0");
  const intent = await journal.append(setup.taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: "base-intent",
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
  if (!intent.ok) throw new Error(intent.error.message);
  rev = intent.value.revision;

  await journal.close();

  const pathsRes = resolveStorePaths(dataDir, worldId);
  if (!pathsRes.ok) throw new Error(pathsRes.error.message);

  return {
    dataDir,
    journalPath: pathsRes.value.journalPath,
    worldMetaPath: pathsRes.value.worldMetaPath,
    worldDir: pathsRes.value.worldDir,
    taskId: setup.taskId,
    lastRevision: rev,
    planHash: setup.plan.hash,
    opId: op0.operationId,
    executionId: started.value.executionId,
  };
}

describe("ADR-0006 Corruption categories A through H", () => {
  it("Type A: recovers physically truncated EOF tail at every cut point (1B..N-1B), preserves forensic backup, and refuses auto-truncate if highWaterCommitSeq indicates missing commits", async () => {
    const worldId = "corrupt-type-a";
    const base = await createBaselineWorld(worldId);
    const validBytes = fs.readFileSync(base.journalPath);

    // Encode a fresh uncommitted next record to simulate crash mid-write after validBytes
    const extraRecord: AppendCommitRecord = {
      recordType: RECORD_TYPE_CODES.APPEND,
      commitSeq: base.lastRevision + 1,
      recordedAt: "2026-12-15T00:01:00.000Z",
      worldId,
      taskId: base.taskId,
      expectedRevision: base.lastRevision,
      resultingRevision: base.lastRevision + 1,
      eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
      events: [
        {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: "ev-tail-partial",
          taskId: base.taskId,
          sequence: base.lastRevision + 1,
          at: "2026-12-15T00:01:00.000Z",
          kind: "WRITE_RESULT",
          payload: {
            executionId: base.executionId,
            operationId: base.opId,
            outcome: "APPLIED",
          },
        },
      ],
    };
    const encodedTail = encodeCommitRecord(extraRecord);
    expect(encodedTail.ok).toBe(true);
    if (!encodedTail.ok) return;
    const fullTail = encodedTail.value;

    // Test every single cut point 1..fullTail.length - 1 on isolated copies!
    const cutPoints: number[] = [];
    for (let cut = 1; cut < fullTail.byteLength; cut += 1) {
      cutPoints.push(cut);
    }

    for (const cut of cutPoints) {
      const copyDir = trackDir();
      fs.cpSync(base.dataDir, copyDir, { recursive: true });
      const copyPaths = resolveStorePaths(copyDir, worldId);
      if (!copyPaths.ok) return;
      fs.chmodSync(copyPaths.value.dataDir, 0o700);
      fs.chmodSync(copyPaths.value.worldsDir, 0o700);
      fs.chmodSync(copyPaths.value.worldDir, 0o700);

      const truncatedTail = fullTail.subarray(0, cut);
      fs.writeFileSync(copyPaths.value.journalPath, Buffer.concat([validBytes, truncatedTail]), {
        mode: FILE_MODE,
      });

      const { journal } = await openTestFileJournal({ dataDir: copyDir, worldId });
      const health = journal.getHealth();
      expect(health.status).toBe("READY");
      expect(health.lastValidOffset).toBe(validBytes.byteLength);
      expect(health.recoveredTailBackups).toHaveLength(1);
      const backupPath = health.recoveredTailBackups[0];
      expect(backupPath).toBeDefined();
      if (backupPath !== undefined) {
        expect(fs.readFileSync(backupPath).equals(truncatedTail)).toBe(true);
      }
      // Truncated file now equals exact validBytes and quarantined WRITE_INTENT is preserved!
      expect(fs.readFileSync(copyPaths.value.journalPath).equals(validBytes)).toBe(true);
      expect(await journal.listQuarantined(worldId)).toEqual({
        ok: true,
        value: [{ taskId: base.taskId, operationId: base.opId }],
      });
      await journal.close();
    }

    // Guard: if highWaterCommitSeq indicates the truncated record was ALREADY committed (e.g., corrupted length),
    // MUST refuse auto-truncation and enter READ_ONLY_CORRUPTED!
    const guardDir = trackDir();
    fs.cpSync(base.dataDir, guardDir, { recursive: true });
    const guardPaths = resolveStorePaths(guardDir, worldId);
    if (!guardPaths.ok) return;
    fs.chmodSync(guardPaths.value.worldsDir, 0o700);
    fs.chmodSync(guardPaths.value.worldDir, 0o700);
    const meta = JSON.parse(fs.readFileSync(guardPaths.value.worldMetaPath, "utf8")) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(
      guardPaths.value.worldMetaPath,
      JSON.stringify({ ...meta, highWaterCommitSeq: base.lastRevision + 1 }),
      { mode: FILE_MODE },
    );
    const partialBytes = Buffer.concat([validBytes, fullTail.subarray(0, 20)]);
    fs.writeFileSync(guardPaths.value.journalPath, partialBytes, { mode: FILE_MODE });

    const lease = createIsolatedTestLease(worldId);
    if (!lease.ok) return;
    const jGuard = createIsolatedTestFileJournal({
      dataDir: guardDir,
      canonicalWorldId: worldId,
      ownership: lease.value,
      clock: createTestClock(),
    });
    expect((await jGuard.open()).ok).toBe(false);
    expect(jGuard.getHealth().status).toBe("READ_ONLY_CORRUPTED");
    expect(fs.readFileSync(guardPaths.value.journalPath).equals(partialBytes)).toBe(true);
  }, 30_000);

  it("Type B: NEVER auto-truncates a complete last record with 1-bit checksum or payload flip (preserves WRITE_INTENT/UNKNOWN evidence)", async () => {
    const worldId = "corrupt-type-b";
    const base = await createBaselineWorld(worldId);

    for (const flipMode of ["CHECKSUM_BIT", "PAYLOAD_BIT"] as const) {
      const copyDir = trackDir();
      fs.cpSync(base.dataDir, copyDir, { recursive: true });
      const copyPaths = resolveStorePaths(copyDir, worldId);
      if (!copyPaths.ok) return;
      fs.chmodSync(copyPaths.value.worldsDir, 0o700);
      fs.chmodSync(copyPaths.value.worldDir, 0o700);

      const bytes = Buffer.from(fs.readFileSync(copyPaths.value.journalPath));
      const flipOffset = flipMode === "CHECKSUM_BIT" ? bytes.byteLength - 6 : bytes.byteLength - 45;
      bytes[flipOffset] = (bytes[flipOffset] ?? 0) ^ 0x01;
      fs.writeFileSync(copyPaths.value.journalPath, bytes, { mode: FILE_MODE });

      const lease = createIsolatedTestLease(worldId);
      if (!lease.ok) return;
      const journal = createIsolatedTestFileJournal({
        dataDir: copyDir,
        canonicalWorldId: worldId,
        ownership: lease.value,
        clock: createTestClock(),
      });
      const res = await journal.open();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("JOURNAL_ERROR");
      }
      expect(journal.getHealth().status).toBe("READ_ONLY_CORRUPTED");
      // Original file bytes MUST be 100% untouched (zero auto-truncation!)
      expect(fs.readFileSync(copyPaths.value.journalPath).equals(bytes)).toBe(true);
      // No backup file created
      const files = fs.readdirSync(copyPaths.value.worldDir);
      expect(files.some((f) => f.includes(".tail-"))).toBe(false);
    }
  });

  it("Types C, D, E, G: rejects mid-file corruption, invalid lengths (0 and >4MiB), corrupted markers (VMJ1/REC1/END1), and unsupported versions/types", async () => {
    const worldId = "corrupt-cdeg";
    const base = await createBaselineWorld(worldId);

    const mutateAndExpectCorrupt = async (mutator: (buf: Buffer) => Buffer): Promise<void> => {
      const copyDir = trackDir();
      fs.cpSync(base.dataDir, copyDir, { recursive: true });
      const copyPaths = resolveStorePaths(copyDir, worldId);
      if (!copyPaths.ok) return;
      fs.chmodSync(copyPaths.value.worldsDir, 0o700);
      fs.chmodSync(copyPaths.value.worldDir, 0o700);

      const orig = Buffer.from(fs.readFileSync(copyPaths.value.journalPath));
      const mutated = mutator(orig);
      fs.writeFileSync(copyPaths.value.journalPath, mutated, { mode: FILE_MODE });

      const lease = createIsolatedTestLease(worldId);
      if (!lease.ok) return;
      const journal = createIsolatedTestFileJournal({
        dataDir: copyDir,
        canonicalWorldId: worldId,
        ownership: lease.value,
        clock: createTestClock(),
      });
      const res = await journal.open();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("JOURNAL_ERROR");
      }
      expect(journal.getHealth().status).toBe("READ_ONLY_CORRUPTED");
      expect(fs.readFileSync(copyPaths.value.journalPath).equals(mutated)).toBe(true);
    };

    // Type C: mid-file payload 1-bit flip & mid-record deletion
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c[FILE_HEADER_SIZE + RECORD_HEADER_SIZE + 5] =
        (c[FILE_HEADER_SIZE + RECORD_HEADER_SIZE + 5] ?? 0) ^ 0x01;
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      // Delete the second record cleanly while leaving first and third+ records intact -> commitSeq/revision gap!
      const firstLen = b.readUInt32BE(FILE_HEADER_SIZE + 8) + 48;
      const secondOffset = FILE_HEADER_SIZE + firstLen;
      const secondLen = b.readUInt32BE(secondOffset + 8) + 48;
      return Buffer.concat([b.subarray(0, secondOffset), b.subarray(secondOffset + secondLen)]);
    });

    // Type D: payloadLength = 0 and payloadLength = 4MiB + 1
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c.writeUInt32BE(0, FILE_HEADER_SIZE + 8);
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c.writeUInt32BE(MAX_RECORD_BYTES + 1, FILE_HEADER_SIZE + 8);
      return c;
    });

    // Type E: VMJ1, REC1, END1 marker corruption
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c[0] = 0x58; // 'X'
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c[FILE_HEADER_SIZE] = 0x58;
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c[c.byteLength - 1] = 0x58;
      return c;
    });

    // Type G: formatVersion = 2, recordVersion = 2, unknown recordType = 99, legacy v1 eventSchemaVersion
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c.writeUInt16BE(2, 4);
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c.writeUInt16BE(2, FILE_HEADER_SIZE + 4);
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const c = Buffer.from(b);
      c.writeUInt16BE(99, FILE_HEADER_SIZE + 6);
      return c;
    });
    await mutateAndExpectCorrupt((b) => {
      const legacyV1Frame = encodeRecordFrame(
        RECORD_TYPE_CODES.APPEND,
        Buffer.from(
          JSON.stringify({
            commitSeq: base.lastRevision + 1,
            recordedAt: "2026-12-15T00:01:00.000Z",
            worldId,
            taskId: base.taskId,
            expectedRevision: base.lastRevision,
            resultingRevision: base.lastRevision + 1,
            eventSchemaVersion: "1",
            events: [
              {
                schemaVersion: "1",
                eventId: "legacy-v1-event",
                taskId: base.taskId,
                sequence: base.lastRevision + 1,
                at: "2026-12-15T00:01:00.000Z",
                kind: "TASK",
                payload: {
                  eventType: "PHASE_CHANGED",
                  fromPhase: "EXECUTING",
                  toPhase: "EVALUATING",
                },
              },
            ],
          }),
          "utf8",
        ),
      );
      if (!legacyV1Frame.ok) throw new Error(legacyV1Frame.error.message);
      return Buffer.concat([b, legacyV1Frame.value]);
    });
  });

  it("Type F: rejects logical log corruption even when frame SHA-256 checksum is freshly recomputed", async () => {
    const worldId = "corrupt-type-f";
    const base = await createBaselineWorld(worldId);

    const appendForgedRecord = async (
      rawPayloadObj: Record<string, unknown>,
      typeCode: 2 | 3 | 4 | 5,
    ) => {
      const copyDir = trackDir();
      fs.cpSync(base.dataDir, copyDir, { recursive: true });
      const copyPaths = resolveStorePaths(copyDir, worldId);
      if (!copyPaths.ok) return;
      fs.chmodSync(copyPaths.value.worldsDir, 0o700);
      fs.chmodSync(copyPaths.value.worldDir, 0o700);

      const frameRes = encodeRecordFrame(
        typeCode,
        Buffer.from(JSON.stringify(rawPayloadObj), "utf8"),
      );
      expect(frameRes.ok).toBe(true);
      if (!frameRes.ok) return;

      const orig = fs.readFileSync(copyPaths.value.journalPath);
      fs.writeFileSync(copyPaths.value.journalPath, Buffer.concat([orig, frameRes.value]), {
        mode: FILE_MODE,
      });

      const lease = createIsolatedTestLease(worldId);
      if (!lease.ok) return;
      const journal = createIsolatedTestFileJournal({
        dataDir: copyDir,
        canonicalWorldId: worldId,
        ownership: lease.value,
        clock: createTestClock(),
      });
      const res = await journal.open();
      expect(res.ok).toBe(false);
      expect(journal.getHealth().status).toBe("READ_ONLY_CORRUPTED");
    };

    // 1. Skipped commitSeq (+2 instead of +1)
    await appendForgedRecord(
      {
        commitSeq: base.lastRevision + 2,
        recordedAt: "2026-12-15T00:01:00.000Z",
        worldId,
        taskId: base.taskId,
        expectedRevision: base.lastRevision,
        resultingRevision: base.lastRevision + 1,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
        events: [
          {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: "forged-skip-seq",
            taskId: base.taskId,
            sequence: base.lastRevision + 1,
            at: "2026-12-15T00:01:00.000Z",
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "EVALUATING" },
          },
        ],
      },
      RECORD_TYPE_CODES.APPEND,
    );

    // 2. Illegal TaskPhase transition (EXECUTING -> COMPLETED directly, skipping EVALUATING)
    await appendForgedRecord(
      {
        commitSeq: base.lastRevision + 1,
        recordedAt: "2026-12-15T00:01:00.000Z",
        worldId,
        taskId: base.taskId,
        expectedRevision: base.lastRevision,
        resultingRevision: base.lastRevision + 1,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
        events: [
          {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: "forged-bad-phase",
            taskId: base.taskId,
            sequence: base.lastRevision + 1,
            at: "2026-12-15T00:01:00.000Z",
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "COMPLETED" },
          },
        ],
      },
      RECORD_TYPE_CODES.APPEND,
    );

    // 3. Revision regression (expectedRevision = 1 instead of base.lastRevision)
    await appendForgedRecord(
      {
        commitSeq: base.lastRevision + 1,
        recordedAt: "2026-12-15T00:01:00.000Z",
        worldId,
        taskId: base.taskId,
        expectedRevision: 1,
        resultingRevision: 2,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
        events: [
          {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: "forged-rev-reg",
            taskId: base.taskId,
            sequence: 2,
            at: "2026-12-15T00:01:00.000Z",
            kind: "TASK",
            payload: { eventType: "PHASE_CHANGED", fromPhase: "EXECUTING", toPhase: "EVALUATING" },
          },
        ],
      },
      RECORD_TYPE_CODES.APPEND,
    );

    // 4. Forged RELEASE_QUARANTINE without prior CLOSURE_VERIFIED (even with freshly recomputed binary checksum)
    const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } };
    const cells = [
      { position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" },
      { position: { x: 1, y: 0, z: 0 }, block: "minecraft:air" },
    ];
    const hash = computeSnapshotHash({ worldId, region, cells });
    await appendForgedRecord(
      {
        commitSeq: base.lastRevision + 1,
        recordedAt: "2026-12-15T00:01:00.000Z",
        worldId,
        taskRevisions: [
          {
            taskId: base.taskId,
            expectedRevision: base.lastRevision,
            resultingRevision: base.lastRevision + 1,
          },
        ],
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V2,
        events: [
          {
            schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
            eventId: "forged-release-no-closure",
            taskId: base.taskId,
            sequence: base.lastRevision + 1,
            at: "2026-12-15T00:01:00.000Z",
            kind: "WORLD_GATE",
            payload: {
              action: "RELEASED",
              worldId,
              closed: [
                {
                  evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                  worldId,
                  operationId: base.opId,
                  processing: "CLOSED",
                  outcome: "NOT_APPLIED",
                  closureEvidence: "forged-proof",
                  closedAt: "2026-12-15T00:01:00.000Z",
                },
              ],
              observations: [
                {
                  snapshot: {
                    worldId,
                    region,
                    cells,
                    hash,
                    observedAt: "2026-12-15T00:01:00.000Z",
                  },
                  receipt: {
                    evidenceVersion: EVIDENCE_CONTRACT_VERSION,
                    observationId: "obs-forged",
                    worldId,
                    region,
                    snapshotHash: hash,
                    startedAt: "2026-12-15T00:01:00.000Z",
                    observedAt: "2026-12-15T00:01:00.000Z",
                    startedAfterCommitSeq: base.lastRevision,
                    adapterProvenance: "forged-prov",
                  },
                },
              ],
            },
          },
        ],
      },
      RECORD_TYPE_CODES.RELEASE_QUARANTINE,
    );
  });

  it("Type H: detects journal rollback below highWaterCommitSeq and missing world.journal when metadata exists; enters READ_ONLY_CORRUPTED on backup/truncate failure", async () => {
    const worldId = "corrupt-type-h";
    const base = await createBaselineWorld(worldId);

    // 1. Journal rolled back to empty 16-byte header while world.meta.json has highWaterCommitSeq > 0
    const rollbackDir = trackDir();
    fs.cpSync(base.dataDir, rollbackDir, { recursive: true });
    const rbPaths = resolveStorePaths(rollbackDir, worldId);
    if (!rbPaths.ok) return;
    fs.chmodSync(rbPaths.value.worldsDir, 0o700);
    fs.chmodSync(rbPaths.value.worldDir, 0o700);
    fs.truncateSync(rbPaths.value.journalPath, FILE_HEADER_SIZE);

    const lease1 = createIsolatedTestLease(worldId);
    if (!lease1.ok) return;
    const jRb = createIsolatedTestFileJournal({
      dataDir: rollbackDir,
      canonicalWorldId: worldId,
      ownership: lease1.value,
      clock: createTestClock(),
    });
    expect((await jRb.open()).ok).toBe(false);
    expect(jRb.getHealth().status).toBe("READ_ONLY_CORRUPTED");

    // 2. Missing world.journal while world.meta.json exists -> MUST NOT initialize fresh empty world
    const missingDir = trackDir();
    fs.cpSync(base.dataDir, missingDir, { recursive: true });
    const mPaths = resolveStorePaths(missingDir, worldId);
    if (!mPaths.ok) return;
    fs.chmodSync(mPaths.value.worldsDir, 0o700);
    fs.chmodSync(mPaths.value.worldDir, 0o700);
    fs.unlinkSync(mPaths.value.journalPath);

    const lease2 = createIsolatedTestLease(worldId);
    if (!lease2.ok) return;
    const jMissing = createIsolatedTestFileJournal({
      dataDir: missingDir,
      canonicalWorldId: worldId,
      ownership: lease2.value,
      clock: createTestClock(),
    });
    expect((await jMissing.open()).ok).toBe(false);
    expect(jMissing.getHealth().status).toBe("READ_ONLY_CORRUPTED");
    expect(fs.existsSync(mPaths.value.journalPath)).toBe(false);

    // 3. Type A tail recovery backup failure and ftruncate failure -> READ_ONLY_CORRUPTED
    for (const failStep of ["BACKUP", "TRUNCATE"] as const) {
      const failDir = trackDir();
      const { journal: jSeed } = await openTestFileJournal({ dataDir: failDir, worldId });
      expect(
        (
          await jSeed.register(
            { kind: "BUILD", request: createTestTaskRequest({ worldId }) },
            "op-1",
            "req-seed",
          )
        ).ok,
      ).toBe(true);
      await jSeed.close();

      const fPaths = resolveStorePaths(failDir, worldId);
      if (!fPaths.ok) return;
      const valid = fs.readFileSync(fPaths.value.journalPath);
      fs.writeFileSync(
        fPaths.value.journalPath,
        Buffer.concat([valid, Buffer.from("REC", "ascii")]),
        { mode: FILE_MODE },
      );

      const faultIo = createFaultInjectableIo();
      if (failStep === "BACKUP") {
        faultIo.failNextBackupOpen("ENOSPC");
      } else {
        faultIo.failNextFtruncate("EIO");
      }
      const lease = createIsolatedTestLease(worldId);
      if (!lease.ok) return;
      const jFail = createIsolatedTestFileJournal({
        dataDir: failDir,
        canonicalWorldId: worldId,
        ownership: lease.value,
        io: faultIo.io,
        clock: createTestClock(),
      });
      expect((await jFail.open()).ok).toBe(false);
      expect(jFail.getHealth().status).toBe("READ_ONLY_CORRUPTED");
      expect(faultIo.getOpenFdCount()).toBe(0);
    }
  });
});
