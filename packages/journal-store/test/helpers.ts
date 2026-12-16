import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  ok,
  type BuildPlan,
  type ClosureProofVerifier,
  type DomainError,
  type JournalPort,
  type ObservationProvenanceVerifier,
  type Operation,
  type Region,
  type Result,
  type VerifiedObservation,
} from "@voxelmind/shared";
import {
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  type MockWorldAdapter,
  createTestApproval,
  createTestBuildPlan,
  createTestClock,
  createTestOperation,
  createTestRegion,
  createTestTaskRequest,
  type TestClock,
} from "@voxelmind/test-support";
import {
  FileJournal,
  createNodeStorageIo,
  type FilesystemTypeInfo,
  type StorageIo,
} from "@voxelmind/journal-store";
import {
  createIsolatedTestFileJournal,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";

export function makeTempDataDir(prefix = "voxelmind-journal-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function makeErrnoError(
  code: string,
  message = `Injected ${code}`,
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export interface FaultIoController {
  readonly io: StorageIo;
  getOpenFdCount(): number;
  getFsyncCount(): number;
  setFsTypeOverride(info: FilesystemTypeInfo | undefined): void;
  setMaxWriteChunk(bytes: number | undefined): void;
  failNextOpen(code: string): void;
  failNextWrite(
    mode: "BEFORE_ANY_BYTE" | "AFTER_PARTIAL_BYTES" | "STALL_ZERO",
    code?: string,
  ): void;
  failNextFsync(mode: "AFTER_WRITE" | "DROP_UNFLUSHED_ON_FAIL", code?: string): void;
  failNextDirFsync(code: string): void;
  failNextFtruncate(code: string): void;
  failNextRename(code: string): void;
  failNextBackupOpen(code: string): void;
}

export function createFaultInjectableIo(): FaultIoController {
  const base = createNodeStorageIo();
  const openFds = new Map<number, string>();
  let fsyncCount = 0;
  let fsTypeOverride: FilesystemTypeInfo | undefined;
  let maxWriteChunk: number | undefined;
  let nextOpenError: string | undefined;
  let nextBackupOpenError: string | undefined;
  let nextWriteFault:
    { mode: "BEFORE_ANY_BYTE" | "AFTER_PARTIAL_BYTES" | "STALL_ZERO"; code: string } | undefined;
  let nextFsyncFault: { mode: "AFTER_WRITE" | "DROP_UNFLUSHED_ON_FAIL"; code: string } | undefined;
  let nextDirFsyncError: string | undefined;
  let nextFtruncateError: string | undefined;
  let nextRenameError: string | undefined;
  const lastWriteOffsetByFd = new Map<number, number>();

  const io: StorageIo = {
    open(filePath, flags, mode) {
      if (nextBackupOpenError !== undefined && filePath.includes(".tail-")) {
        const code = nextBackupOpenError;
        nextBackupOpenError = undefined;
        throw makeErrnoError(code, `Injected backup open ${code}`);
      }
      if (nextOpenError !== undefined) {
        const code = nextOpenError;
        nextOpenError = undefined;
        throw makeErrnoError(code, `Injected open ${code}`);
      }
      const fd = base.open(filePath, flags, mode);
      openFds.set(fd, filePath);
      return fd;
    },
    close(fd) {
      openFds.delete(fd);
      lastWriteOffsetByFd.delete(fd);
      base.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      return base.read(fd, buffer, offset, length, position);
    },
    write(fd, buffer, offset, length, position) {
      const targetPath = openFds.get(fd) ?? "";
      const isJournal = targetPath.endsWith("world.journal");
      if (isJournal && offset === 0 && typeof position === "number") {
        lastWriteOffsetByFd.set(fd, position);
      }

      if (isJournal && nextWriteFault !== undefined) {
        const fault = nextWriteFault;
        if (fault.mode === "BEFORE_ANY_BYTE") {
          nextWriteFault = undefined;
          throw makeErrnoError(fault.code, `Injected pre-write ${fault.code}`);
        }
        if (fault.mode === "AFTER_PARTIAL_BYTES") {
          if (offset === 0 && length > 10) {
            return base.write(fd, buffer, offset, 10, position);
          }
          nextWriteFault = undefined;
          throw makeErrnoError(fault.code, `Injected mid-write ${fault.code}`);
        }
        if (fault.mode === "STALL_ZERO") {
          return 0;
        }
      }

      const effectiveLen =
        maxWriteChunk !== undefined && length > maxWriteChunk ? maxWriteChunk : length;
      return base.write(fd, buffer, offset, effectiveLen, position);
    },
    fstat(fd) {
      return base.fstat(fd);
    },
    lstat(targetPath) {
      return base.lstat(targetPath);
    },
    mkdir(dirPath, mode) {
      base.mkdir(dirPath, mode);
    },
    chmod(targetPath, mode) {
      base.chmod(targetPath, mode);
    },
    ftruncate(fd, len) {
      if (nextFtruncateError !== undefined) {
        const code = nextFtruncateError;
        nextFtruncateError = undefined;
        throw makeErrnoError(code, `Injected ftruncate ${code}`);
      }
      base.ftruncate(fd, len);
    },
    fsync(fd) {
      const targetPath = openFds.get(fd) ?? "";
      const st = base.fstat(fd);
      if (st.isDirectory()) {
        if (nextDirFsyncError !== undefined) {
          const code = nextDirFsyncError;
          nextDirFsyncError = undefined;
          throw makeErrnoError(code, `Injected dir fsync ${code}`);
        }
        fsyncCount += 1;
        base.fsync(fd);
        return;
      }

      if (targetPath.endsWith("world.journal") && nextFsyncFault !== undefined) {
        const fault = nextFsyncFault;
        nextFsyncFault = undefined;
        if (fault.mode === "DROP_UNFLUSHED_ON_FAIL") {
          const prevOffset = lastWriteOffsetByFd.get(fd);
          if (prevOffset !== undefined) {
            base.ftruncate(fd, prevOffset);
          }
        }
        throw makeErrnoError(fault.code, `Injected journal fsync ${fault.code}`);
      }

      fsyncCount += 1;
      base.fsync(fd);
    },
    fdatasync(fd) {
      fsyncCount += 1;
      base.fdatasync(fd);
    },
    rename(oldPath, newPath) {
      if (nextRenameError !== undefined) {
        const code = nextRenameError;
        nextRenameError = undefined;
        throw makeErrnoError(code, `Injected rename ${code}`);
      }
      base.rename(oldPath, newPath);
    },
    unlink(targetPath) {
      base.unlink(targetPath);
    },
    realpath(targetPath) {
      return base.realpath(targetPath);
    },
    detectFilesystemType(targetPath): Result<FilesystemTypeInfo> {
      if (fsTypeOverride !== undefined) {
        return ok(fsTypeOverride);
      }
      return base.detectFilesystemType(targetPath);
    },
  };

  return {
    io,
    getOpenFdCount: () => openFds.size,
    getFsyncCount: () => fsyncCount,
    setFsTypeOverride: (info) => {
      fsTypeOverride = info;
    },
    setMaxWriteChunk: (bytes) => {
      maxWriteChunk = bytes;
    },
    failNextOpen: (code) => {
      nextOpenError = code;
    },
    failNextWrite: (mode, code = "EIO") => {
      nextWriteFault = { mode, code };
    },
    failNextFsync: (mode, code = "EIO") => {
      nextFsyncFault = { mode, code };
    },
    failNextDirFsync: (code) => {
      nextDirFsyncError = code;
    },
    failNextFtruncate: (code) => {
      nextFtruncateError = code;
    },
    failNextRename: (code) => {
      nextRenameError = code;
    },
    failNextBackupOpen: (code) => {
      nextBackupOpenError = code;
    },
  };
}

export async function openTestFileJournal(
  params: Readonly<{
    dataDir: string;
    worldId: string;
    clock?: TestClock;
    io?: StorageIo;
    closureProofVerifier?: ClosureProofVerifier;
    observationProvenanceVerifier?: ObservationProvenanceVerifier;
    onAfterCommit?: (commitSeq: number) => DomainError | undefined;
  }>,
): Promise<{ journal: FileJournal; clock: TestClock; releaseLease: () => void }> {
  const clock = params.clock ?? createTestClock("2026-12-15T00:00:00.000Z");
  const leaseRes = createIsolatedTestLease(params.worldId, clock.now());
  if (!leaseRes.ok) {
    throw new Error(leaseRes.error.message);
  }
  const journal = createIsolatedTestFileJournal({
    dataDir: params.dataDir,
    canonicalWorldId: params.worldId,
    ownership: leaseRes.value,
    clock,
    ...(params.io !== undefined ? { io: params.io } : {}),
    ...(params.closureProofVerifier !== undefined
      ? { closureProofVerifier: params.closureProofVerifier }
      : {}),
    ...(params.observationProvenanceVerifier !== undefined
      ? { observationProvenanceVerifier: params.observationProvenanceVerifier }
      : {}),
    ...(params.onAfterCommit !== undefined ? { onAfterCommit: params.onAfterCommit } : {}),
  });
  const opened = await journal.open();
  if (!opened.ok) {
    throw new Error(`Failed to open test journal: ${opened.error.code} ${opened.error.message}`);
  }
  return { journal, clock, releaseLease: leaseRes.value.release };
}

export async function readVerifiedObservationForTest(
  journal: JournalPort,
  world: MockWorldAdapter,
  worldId: string,
  region: Region,
): Promise<VerifiedObservation> {
  const seqRes = await journal.getCommitSeq(worldId);
  if (!seqRes.ok) {
    throw new Error(`getCommitSeq failed: ${seqRes.error.code} ${seqRes.error.message}`);
  }
  const readRes = await world.readWithEvidence(worldId, region, new AbortController().signal);
  if (!readRes.ok) {
    throw new Error(`readWithEvidence failed: ${readRes.error.code} ${readRes.error.message}`);
  }
  const raw = readRes.value;
  return {
    snapshot: raw.snapshot,
    receipt: {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: raw.observationId,
      worldId: raw.snapshot.worldId,
      region: raw.snapshot.region,
      snapshotHash: raw.snapshot.hash,
      startedAt: raw.startedAt,
      observedAt: raw.snapshot.observedAt,
      startedAfterCommitSeq: seqRes.value,
      adapterProvenance: raw.adapterProvenance,
      ...(raw.causalSeq !== undefined ? { causalSeq: raw.causalSeq } : {}),
    },
  };
}

export async function setupTaskToAwaitingApproval(
  params: Readonly<{
    journal: JournalPort;
    worldId: string;
    principalId: string;
    requestId: string;
    approvalId: string;
    clock: TestClock;
    operations?: readonly Operation[];
    approvalExpiresAt?: string;
  }>,
): Promise<{ taskId: string; revision: number; plan: BuildPlan }> {
  const reg = await params.journal.register(
    {
      kind: "BUILD",
      request: createTestTaskRequest({
        worldId: params.worldId,
        region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
      }),
    },
    params.principalId,
    params.requestId,
  );
  if (!reg.ok) {
    throw new Error(`register failed: ${reg.error.code} ${reg.error.message}`);
  }
  const { taskId } = reg.value;
  let rev = reg.value.revision;

  const steps: readonly (readonly [
    "CREATED" | "OBSERVING" | "PLANNING" | "VALIDATING",
    "OBSERVING" | "PLANNING" | "VALIDATING" | "AWAITING_APPROVAL",
  ])[] = [
    ["CREATED", "OBSERVING"],
    ["OBSERVING", "PLANNING"],
    ["PLANNING", "VALIDATING"],
    ["VALIDATING", "AWAITING_APPROVAL"],
  ];

  for (let i = 0; i < steps.length; i += 1) {
    const pair = steps[i];
    if (pair === undefined) continue;
    params.clock.advanceMs(1_000);
    const res = await params.journal.append(taskId, rev, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: `${taskId}-phase-${i}`,
      at: params.clock.now(),
      kind: "TASK",
      payload: { eventType: "PHASE_CHANGED", fromPhase: pair[0], toPhase: pair[1] },
    });
    if (!res.ok) {
      throw new Error(`phase step ${i} failed: ${res.error.code} ${res.error.message}`);
    }
    rev = res.value.revision;
  }

  const ops = params.operations ?? [
    createTestOperation({
      operationId: `${taskId}:op-0`,
      position: { x: 0, y: 0, z: 0 },
      before: MOCK_AIR_BLOCK,
      after: MOCK_STONE_BLOCK,
    }),
  ];
  const plan = createTestBuildPlan({
    taskId,
    worldId: params.worldId,
    region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
    target: [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
    ],
    operations: ops,
  });

  params.clock.advanceMs(1_000);
  const planRes = await params.journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${taskId}-plan`,
    at: params.clock.now(),
    kind: "PLAN",
    payload: { plan },
  });
  if (!planRes.ok) {
    throw new Error(`plan append failed: ${planRes.error.code} ${planRes.error.message}`);
  }
  rev = planRes.value.revision;

  const approval = createTestApproval(plan, {
    principalId: params.principalId,
    expiresAt:
      params.approvalExpiresAt ?? new Date(params.clock.nowMs() + 5 * 60_000).toISOString(),
  });
  params.clock.advanceMs(1_000);
  const apprRes = await params.journal.append(taskId, rev, {
    schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
    eventId: `${taskId}-approval`,
    at: params.clock.now(),
    kind: "APPROVAL",
    payload: { approvalId: params.approvalId, approval },
  });
  if (!apprRes.ok) {
    throw new Error(`approval append failed: ${apprRes.error.code} ${apprRes.error.message}`);
  }

  return { taskId, revision: apprRes.value.revision, plan };
}
