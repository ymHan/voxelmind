import fs from "node:fs";
import path from "node:path";
import {
  SCHEMA_VERSION,
  err,
  errFrom,
  isNonEmptyId,
  isNonTerminalTaskPhase,
  ok,
  validateJournalAppend,
  validateRevision,
  validateStartExecutionInput,
  validateTaskRegistration,
  type AppendEventResult,
  type DomainError,
  type JournalAppend,
  type JournalEvent,
  type JournalPort,
  type QuarantinedWriteRef,
  type RegisterTaskResult,
  type ReleaseQuarantineInput,
  type ReleaseQuarantineResult,
  type Result,
  type StartExecutionInput,
  type StartExecutionResult,
  type TaskRegistration,
} from "@voxelmind/shared";
import {
  EVENT_SCHEMA_VERSION_V1,
  computeAppendContentDigest,
  computeRegistrationInputDigest,
  encodeCommitRecord,
  type AppendCommitRecord,
  type RegisterCommitRecord,
  type StartExecutionCommitRecord,
} from "./codec.js";
import { WorldWriteCoordinator, acquireProcessCoordinatorSlot } from "./coordinator.js";
import { RECORD_TYPE_CODES, encodeFileHeader } from "./framing.js";
import {
  applyAppendRecordToIndex,
  applyRegisterRecordToIndex,
  applyStartExecutionRecordToIndex,
  createEmptyWorldIndex,
  hasQuarantinedCauses,
  hasUnfinishedTasks,
  listQuarantinedRefs,
  listUnfinishedTaskIds,
  makeRegistrationKey,
  validateAppendAgainstIndex,
  validateStartExecutionAgainstIndex,
  type WorldJournalIndex,
} from "./indexes.js";
import {
  readEntireFile,
  readStoreMetadata,
  readWorldMetadata,
  syncDirectory,
  writeAllBytes,
  writeJsonMetadataAtomic,
} from "./metadata.js";
import {
  FILE_MODE,
  computeWorldKey,
  ensureSecureDirectory,
  getSafeErrorCode,
  resolveStorePaths,
  validateExistingRegularFile,
  validateFilesystemSupport,
  validateNoSymlinkPath,
} from "./paths.js";
import { replayJournalBytes } from "./replay.js";
import { appendFrameDurably, createNodeStorageIo } from "./storage.js";
import {
  JOURNAL_FORMAT_VERSION,
  STORE_FORMAT_VERSION,
  createSystemClock,
  type JournalClock,
  type JournalHealth,
  type JournalHealthStatus,
  type StorageIo,
  type StorePaths,
  type WorldMetadata,
  type WorldOwnershipLease,
} from "./types.js";

export interface FileJournalOptions {
  readonly dataDir: string;
  readonly canonicalWorldId: string;
  readonly ownership: WorldOwnershipLease;
  readonly clock?: JournalClock;
  readonly io?: StorageIo;
  /**
   * Optional test hook invoked immediately after a durable fsync commit and index update
   * to simulate post-commit response loss without corrupting disk state.
   */
  readonly onAfterCommit?: (commitSeq: number) => DomainError | undefined;
}

export class FileJournal implements JournalPort {
  private readonly dataDir: string;
  private readonly canonicalWorldId: string;
  private readonly ownership: WorldOwnershipLease;
  private readonly clock: JournalClock;
  private readonly io: StorageIo;
  private readonly onAfterCommit: ((commitSeq: number) => DomainError | undefined) | undefined;
  private readonly coordinator = new WorldWriteCoordinator();

  private status: JournalHealthStatus = "CLOSED";
  private paths: StorePaths | undefined;
  private journalFd: number | undefined;
  private releaseSlot: (() => void) | undefined;
  private index: WorldJournalIndex;
  private worldMeta: WorldMetadata | undefined;
  private lastValidOffset = 0;
  private recoveredTailBackups: string[] = [];
  private lastError: DomainError | undefined;
  private worldKey = "";

  constructor(options: FileJournalOptions) {
    this.dataDir = options.dataDir;
    this.canonicalWorldId = options.canonicalWorldId;
    this.ownership = options.ownership;
    this.clock = options.clock ?? createSystemClock();
    this.io = options.io ?? createNodeStorageIo();
    this.onAfterCommit = options.onAfterCommit;
    this.index = createEmptyWorldIndex(options.canonicalWorldId);
    const keyRes = computeWorldKey(options.canonicalWorldId);
    if (keyRes.ok) {
      this.worldKey = keyRes.value;
    }
  }

  getHealth(): JournalHealth {
    return {
      status: this.status,
      canonicalWorldId: this.canonicalWorldId,
      worldKey: this.worldKey,
      commitSeq: this.index.commitSeq,
      lastValidOffset: this.lastValidOffset,
      recoveredTailBackups: [...this.recoveredTailBackups],
      ...(this.lastError !== undefined ? { lastError: { ...this.lastError } } : {}),
    };
  }

  async open(): Promise<Result<JournalHealth>> {
    return this.coordinator.enqueue(() => this.openInternal());
  }

  async close(): Promise<Result<true>> {
    return this.coordinator.enqueue(() => {
      this.closeResources();
      this.status = "CLOSED";
      return ok(true);
    });
  }

  /**
   * Closes the current FD and safely reopens/replays the authoritative world.journal.
   * Used to resolve STORE_UNCERTAIN by inspecting what actually reached disk.
   */
  async reopen(): Promise<Result<JournalHealth>> {
    return this.coordinator.enqueue(() => {
      this.closeResources();
      this.status = "CLOSED";
      this.lastError = undefined;
      return this.openInternal();
    });
  }

  async register(
    input: TaskRegistration,
    principalId: string,
    requestId: string,
  ): Promise<Result<RegisterTaskResult>> {
    const inputCheck = validateTaskRegistration(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    if (!isNonEmptyId(principalId)) {
      return errFrom("INVALID_INPUT", "principalId must be a non-empty ID");
    }
    if (!isNonEmptyId(requestId)) {
      return errFrom("INVALID_INPUT", "requestId must be a non-empty ID");
    }

    // Defensive snapshot before entering FIFO queue so caller mutations cannot alter queued input
    const clonedInput = structuredClone(inputCheck.value);

    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForWrite();
      if (!ready.ok) {
        return ready;
      }

      if (clonedInput.kind === "BUILD" && clonedInput.request.worldId !== this.canonicalWorldId) {
        return errFrom(
          "INVALID_INPUT",
          `TaskRequest worldId "${clonedInput.request.worldId}" does not match journal world "${this.canonicalWorldId}"`,
        );
      }

      const inputDigest = computeRegistrationInputDigest(clonedInput, this.canonicalWorldId);
      const regKey = makeRegistrationKey(principalId, requestId);

      // Idempotent retry lookup takes precedence over BUSY and WORLD_QUARANTINED
      const existing = this.index.registrations.get(regKey);
      if (existing !== undefined) {
        if (existing.kind === clonedInput.kind && existing.inputDigest === inputDigest) {
          return ok({ taskId: existing.taskId, revision: existing.revision });
        }
        return errFrom(
          "INVALID_INPUT",
          `requestId "${requestId}" was already used with different registration input`,
        );
      }

      let sourceTaskId: string | undefined;
      if (clonedInput.kind === "BUILD") {
        if (clonedInput.request.sourceTaskId !== undefined) {
          sourceTaskId = clonedInput.request.sourceTaskId;
        }
      } else {
        const sourceTask = this.index.tasks.get(clonedInput.sourceTaskId);
        if (sourceTask === undefined) {
          return errFrom(
            "INVALID_INPUT",
            `Recovery sourceTaskId "${clonedInput.sourceTaskId}" does not exist`,
          );
        }
        if (sourceTask.principalId !== principalId) {
          return errFrom(
            "FORBIDDEN",
            `Principal "${principalId}" cannot recover task "${clonedInput.sourceTaskId}"`,
          );
        }
        if (isNonTerminalTaskPhase(sourceTask.phase)) {
          return errFrom(
            "INVALID_INPUT",
            `Recovery sourceTaskId "${clonedInput.sourceTaskId}" is not in a terminal phase`,
          );
        }
        sourceTaskId = clonedInput.sourceTaskId;
      }

      if (hasQuarantinedCauses(this.index)) {
        return errFrom(
          "WORLD_QUARANTINED",
          `World "${this.canonicalWorldId}" is currently quarantined`,
        );
      }

      if (hasUnfinishedTasks(this.index)) {
        return errFrom(
          "BUSY",
          `World "${this.canonicalWorldId}" already has an active unfinished task`,
        );
      }

      const nextCommitSeq = this.index.commitSeq + 1;
      const worldShort = this.worldKey.slice(2, 10);
      const taskId = `task-${worldShort}-${nextCommitSeq}`;
      const eventId = `sys-reg-${nextCommitSeq}`;
      const at = this.clock.now();

      const record: RegisterCommitRecord = {
        recordType: RECORD_TYPE_CODES.REGISTER,
        commitSeq: nextCommitSeq,
        recordedAt: at,
        worldId: this.canonicalWorldId,
        taskId,
        expectedRevision: 0,
        resultingRevision: 1,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
        events: [
          {
            schemaVersion: SCHEMA_VERSION,
            eventId,
            taskId,
            sequence: 1,
            at,
            kind: "TASK",
            payload: {
              eventType: "REGISTERED",
              phase: "CREATED",
              kind: clonedInput.kind,
              worldId: this.canonicalWorldId,
              principalId,
              requestId,
              inputDigest,
              ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
            },
          },
        ],
      };

      const commitRes = this.persistRecordAndApply(record, () =>
        applyRegisterRecordToIndex(this.index, record, false),
      );
      if (!commitRes.ok) {
        return commitRes;
      }

      return ok({ taskId, revision: 1 });
    });
  }

  async append(
    taskId: string,
    expectedRevision: number,
    event: JournalAppend,
  ): Promise<Result<AppendEventResult>> {
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }
    const revCheck = validateRevision(expectedRevision, "expectedRevision");
    if (!revCheck.ok) {
      return revCheck;
    }
    const eventCheck = validateJournalAppend(event);
    if (!eventCheck.ok) {
      return eventCheck;
    }

    const clonedEvent = structuredClone(eventCheck.value);

    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForWrite();
      if (!ready.ok) {
        return ready;
      }

      const task = this.index.tasks.get(taskId);
      if (task === undefined) {
        return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
      }

      // Idempotency check by (taskId, eventId) MUST take precedence over expectedRevision
      const contentDigest = computeAppendContentDigest(clonedEvent);
      const prevEvent = task.eventIdIndex.get(clonedEvent.eventId);
      if (prevEvent !== undefined) {
        if (prevEvent.digest === contentDigest) {
          return ok({ revision: prevEvent.revision, sequence: prevEvent.sequence });
        }
        return errFrom(
          "JOURNAL_ERROR",
          `eventId "${clonedEvent.eventId}" already exists on task "${taskId}" with different content`,
        );
      }

      if (task.revision !== revCheck.value) {
        return errFrom(
          "REVISION_CONFLICT",
          `Expected revision ${revCheck.value} for task "${taskId}" but current revision is ${task.revision}`,
        );
      }

      const domainCheck = validateAppendAgainstIndex(this.index, task, clonedEvent);
      if (!domainCheck.ok) {
        return domainCheck;
      }

      const nextCommitSeq = this.index.commitSeq + 1;
      const nextSequence = task.sequence + 1;
      const nextRevision = task.revision + 1;
      const storedEvent: Exclude<JournalEvent, { kind: "EXECUTION_STARTED" | "WORLD_GATE" }> = {
        ...clonedEvent,
        taskId,
        sequence: nextSequence,
      };

      const record: AppendCommitRecord = {
        recordType: RECORD_TYPE_CODES.APPEND,
        commitSeq: nextCommitSeq,
        recordedAt: this.clock.now(),
        worldId: this.canonicalWorldId,
        taskId,
        expectedRevision: revCheck.value,
        resultingRevision: nextRevision,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
        events: [storedEvent],
      };

      const commitRes = this.persistRecordAndApply(record, () =>
        applyAppendRecordToIndex(this.index, record, false),
      );
      if (!commitRes.ok) {
        return commitRes;
      }

      return ok({ revision: nextRevision, sequence: nextSequence });
    });
  }

  async startExecution(input: StartExecutionInput): Promise<Result<StartExecutionResult>> {
    const inputCheck = validateStartExecutionInput(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    const clonedInput = structuredClone(inputCheck.value);

    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForWrite();
      if (!ready.ok) {
        return ready;
      }

      const validation = validateStartExecutionAgainstIndex(this.index, {
        taskId: clonedInput.taskId,
        approvalId: clonedInput.approvalId,
        principalId: clonedInput.principalId,
        expectedRevision: clonedInput.expectedRevision,
        nowMs: this.clock.nowMs(),
      });
      if (!validation.ok) {
        return validation;
      }

      const { task, plan } = validation.value;
      const nextCommitSeq = this.index.commitSeq + 1;
      const nextSequence = task.sequence + 1;
      const nextRevision = task.revision + 1;
      const worldShort = this.worldKey.slice(2, 10);
      const executionId = `exec-${worldShort}-${nextCommitSeq}`;
      const eventId = `sys-start-${nextCommitSeq}`;
      const startedAt = this.clock.now();

      const record: StartExecutionCommitRecord = {
        recordType: RECORD_TYPE_CODES.START_EXECUTION,
        commitSeq: nextCommitSeq,
        recordedAt: startedAt,
        worldId: this.canonicalWorldId,
        taskId: task.taskId,
        executionId,
        expectedRevision: clonedInput.expectedRevision,
        resultingRevision: nextRevision,
        eventSchemaVersion: EVENT_SCHEMA_VERSION_V1,
        events: [
          {
            schemaVersion: SCHEMA_VERSION,
            eventId,
            taskId: task.taskId,
            sequence: nextSequence,
            at: startedAt,
            kind: "EXECUTION_STARTED",
            payload: {
              executionId,
              approvalId: clonedInput.approvalId,
              principalId: clonedInput.principalId,
              planHash: plan.hash,
              policyVersion: plan.policyVersion,
              startedAt,
              phase: "REVALIDATING",
            },
          },
        ],
      };

      const commitRes = this.persistRecordAndApply(record, () =>
        applyStartExecutionRecordToIndex(this.index, record, false),
      );
      if (!commitRes.ok) {
        return commitRes;
      }

      return ok({ executionId, revision: nextRevision });
    });
  }

  async listUnfinished(worldId: string): Promise<Result<readonly string[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForRead();
      if (!ready.ok) {
        return ready;
      }
      if (worldId !== this.canonicalWorldId) {
        return ok([]);
      }
      return ok(listUnfinishedTaskIds(this.index));
    });
  }

  async listQuarantined(worldId: string): Promise<Result<readonly QuarantinedWriteRef[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForRead();
      if (!ready.ok) {
        return ready;
      }
      if (worldId !== this.canonicalWorldId) {
        return ok([]);
      }
      return ok(listQuarantinedRefs(this.index));
    });
  }

  async releaseQuarantine(
    _input: ReleaseQuarantineInput,
  ): Promise<Result<ReleaseQuarantineResult>> {
    return this.coordinator.enqueue(() =>
      errFrom(
        "UNSUPPORTED",
        "releaseQuarantine requires ADR-0008 v2 closure/observation evidence contract and is scheduled for M2 03; existing quarantine causes are unchanged",
      ),
    );
  }

  async read(taskId: string): Promise<Result<readonly JournalEvent[]>> {
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }
    return this.coordinator.enqueue(() => {
      const ready = this.ensureReadyForRead();
      if (!ready.ok) {
        return ready;
      }
      const task = this.index.tasks.get(taskId);
      if (task === undefined) {
        return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
      }
      return ok(structuredClone(task.events));
    });
  }

  hasTask(taskId: string): boolean {
    return this.status === "READY" && this.index.tasks.has(taskId);
  }

  private openInternal(): Result<JournalHealth> {
    if (this.status === "READY") {
      return ok(this.getHealth());
    }
    if (this.status === "READ_ONLY_CORRUPTED" || this.status === "STORE_UNCERTAIN") {
      return errFrom(
        "JOURNAL_ERROR",
        `Journal is in ${this.status} state; call close() or reopen() to re-verify`,
      );
    }

    // 1. Verify ownership lease matches canonicalWorldId & worldKey and is currently held
    const pathsRes = resolveStorePaths(this.dataDir, this.canonicalWorldId);
    if (!pathsRes.ok) {
      return pathsRes;
    }
    const storePaths = pathsRes.value;
    this.worldKey = storePaths.worldKey;

    if (
      this.ownership.canonicalWorldId !== this.canonicalWorldId ||
      this.ownership.worldKey !== storePaths.worldKey
    ) {
      return errFrom(
        "FORBIDDEN",
        "WorldOwnershipLease does not match requested canonicalWorldId/worldKey",
      );
    }
    const leaseHeld = this.ownership.assertHeld();
    if (!leaseHeld.ok) {
      return leaseHeld;
    }

    // 2. Acquire process-wide coordinator slot (no duplicate coordinator for same world)
    const slotRes = acquireProcessCoordinatorSlot(storePaths.dataDir, storePaths.worldKey);
    if (!slotRes.ok) {
      return slotRes;
    }
    this.releaseSlot = slotRes.value;

    const failAndCleanup = (
      error: DomainError,
      nextStatus: JournalHealthStatus,
    ): Result<JournalHealth> => {
      this.closeResources();
      this.status = nextStatus;
      this.lastError = error;
      return err(error);
    };

    // 3. Reject unsupported filesystems (drvfs, 9p, etc.)
    const fsCheck = validateFilesystemSupport(this.io, storePaths.dataDir);
    if (!fsCheck.ok) {
      return failAndCleanup(fsCheck.error, "CLOSED");
    }

    // 4. Reject symlinks anywhere along storage hierarchy
    for (const checkPath of [
      storePaths.dataDir,
      storePaths.storeMetaPath,
      storePaths.worldsDir,
      storePaths.worldDir,
      storePaths.worldMetaPath,
      storePaths.journalPath,
    ]) {
      const symCheck = validateNoSymlinkPath(this.io, storePaths.dataDir, checkPath);
      if (!symCheck.ok) {
        return failAndCleanup(symCheck.error, "CLOSED");
      }
    }

    // 5. Ensure secure directory hierarchy (0700)
    const rootDirRes = ensureSecureDirectory(this.io, storePaths.dataDir);
    if (!rootDirRes.ok) {
      return failAndCleanup(rootDirRes.error, "CLOSED");
    }
    if (rootDirRes.value.created) {
      const parentSync = syncDirectory(this.io, path.dirname(storePaths.dataDir));
      if (!parentSync.ok) {
        return failAndCleanup(parentSync.error, "STORE_UNCERTAIN");
      }
    }

    // Check / initialize store.meta.json
    const storeMetaFile = validateExistingRegularFile(this.io, storePaths.storeMetaPath);
    if (!storeMetaFile.ok) {
      return failAndCleanup(storeMetaFile.error, "READ_ONLY_CORRUPTED");
    }
    if (storeMetaFile.value.exists) {
      const parsedStoreMeta = readStoreMetadata(this.io, storePaths.storeMetaPath);
      if (!parsedStoreMeta.ok) {
        return failAndCleanup(parsedStoreMeta.error, "READ_ONLY_CORRUPTED");
      }
    } else {
      const writeStoreMeta = writeJsonMetadataAtomic(this.io, storePaths.storeMetaPath, {
        storeFormatVersion: STORE_FORMAT_VERSION,
        createdAt: this.clock.now(),
      });
      if (!writeStoreMeta.ok) {
        return failAndCleanup(writeStoreMeta.error, "STORE_UNCERTAIN");
      }
    }

    const worldsDirRes = ensureSecureDirectory(this.io, storePaths.worldsDir);
    if (!worldsDirRes.ok) {
      return failAndCleanup(worldsDirRes.error, "CLOSED");
    }
    if (worldsDirRes.value.created) {
      const ds = syncDirectory(this.io, storePaths.dataDir);
      if (!ds.ok) {
        return failAndCleanup(ds.error, "STORE_UNCERTAIN");
      }
    }

    const worldDirRes = ensureSecureDirectory(this.io, storePaths.worldDir);
    if (!worldDirRes.ok) {
      return failAndCleanup(worldDirRes.error, "CLOSED");
    }
    if (worldDirRes.value.created) {
      const ds = syncDirectory(this.io, storePaths.worldsDir);
      if (!ds.ok) {
        return failAndCleanup(ds.error, "STORE_UNCERTAIN");
      }
    }

    // 6. Inspect world.meta.json and world.journal presence combinations (Section 7)
    const worldMetaFile = validateExistingRegularFile(this.io, storePaths.worldMetaPath);
    if (!worldMetaFile.ok) {
      return failAndCleanup(worldMetaFile.error, "READ_ONLY_CORRUPTED");
    }
    const journalFile = validateExistingRegularFile(this.io, storePaths.journalPath);
    if (!journalFile.ok) {
      return failAndCleanup(journalFile.error, "READ_ONLY_CORRUPTED");
    }

    let loadedWorldMeta: WorldMetadata | undefined;
    if (worldMetaFile.value.exists) {
      const metaRes = readWorldMetadata(
        this.io,
        storePaths.worldMetaPath,
        this.canonicalWorldId,
        storePaths.worldKey,
      );
      if (!metaRes.ok) {
        return failAndCleanup(metaRes.error, "READ_ONLY_CORRUPTED");
      }
      loadedWorldMeta = metaRes.value;
    }

    // Metadata exists but journal is missing -> Type H missing journal! NEVER create empty fresh world!
    if (loadedWorldMeta !== undefined && !journalFile.value.exists) {
      return failAndCleanup(
        errFrom(
          "JOURNAL_ERROR",
          "world.meta.json exists but authoritative world.journal is missing; refusing fresh initialization",
        ).error,
        "READ_ONLY_CORRUPTED",
      );
    }

    // Brand new world (neither meta nor journal exists)
    if (loadedWorldMeta === undefined && !journalFile.value.exists) {
      const initJournal = this.createEmptyJournalFile(storePaths);
      if (!initJournal.ok) {
        return failAndCleanup(initJournal.error, "STORE_UNCERTAIN");
      }
      const now = this.clock.now();
      const freshMeta: WorldMetadata = {
        canonicalWorldId: this.canonicalWorldId,
        worldKey: storePaths.worldKey,
        journalFormatVersion: JOURNAL_FORMAT_VERSION,
        highWaterCommitSeq: 0,
        createdAt: now,
        updatedAt: now,
      };
      const metaWrite = writeJsonMetadataAtomic(this.io, storePaths.worldMetaPath, freshMeta);
      if (!metaWrite.ok) {
        return failAndCleanup(metaWrite.error, "STORE_UNCERTAIN");
      }
      this.paths = storePaths;
      this.worldMeta = freshMeta;
      this.index = createEmptyWorldIndex(this.canonicalWorldId);
      this.lastValidOffset = encodeFileHeader().byteLength;
      this.recoveredTailBackups = [];
      this.lastError = undefined;
      this.status = "READY";
      return ok(this.getHealth());
    }

    // Existing journal (with or without world.meta.json): open RDWR, read bytes, and replay
    let fd: number;
    try {
      const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
      fd = this.io.open(storePaths.journalPath, flags, FILE_MODE);
    } catch (error) {
      return failAndCleanup(
        errFrom("JOURNAL_ERROR", `Failed to open world.journal: ${getSafeErrorCode(error)}`).error,
        "CLOSED",
      );
    }
    this.journalFd = fd;

    const bytesRes = readEntireFile(this.io, storePaths.journalPath);
    if (!bytesRes.ok) {
      return failAndCleanup(bytesRes.error, "READ_ONLY_CORRUPTED");
    }

    const replay = replayJournalBytes({
      io: this.io,
      journalFd: fd,
      fileBytes: bytesRes.value,
      worldDir: storePaths.worldDir,
      canonicalWorldId: this.canonicalWorldId,
      worldMeta: loadedWorldMeta,
      ownership: this.ownership,
      clock: this.clock,
    });

    if (!replay.ok) {
      return failAndCleanup(replay.error, "READ_ONLY_CORRUPTED");
    }

    // Reconstruct missing world.meta.json or advance lagging highWaterCommitSeq (journal is authoritative!)
    const now = this.clock.now();
    const targetMeta: WorldMetadata =
      loadedWorldMeta === undefined
        ? {
            canonicalWorldId: this.canonicalWorldId,
            worldKey: storePaths.worldKey,
            journalFormatVersion: JOURNAL_FORMAT_VERSION,
            highWaterCommitSeq: replay.index.commitSeq,
            createdAt: now,
            updatedAt: now,
          }
        : loadedWorldMeta.highWaterCommitSeq < replay.index.commitSeq
          ? {
              ...loadedWorldMeta,
              highWaterCommitSeq: replay.index.commitSeq,
              updatedAt: now,
            }
          : loadedWorldMeta;

    if (
      loadedWorldMeta === undefined ||
      loadedWorldMeta.highWaterCommitSeq < replay.index.commitSeq
    ) {
      const syncMetaRes = writeJsonMetadataAtomic(this.io, storePaths.worldMetaPath, targetMeta);
      if (!syncMetaRes.ok) {
        return failAndCleanup(syncMetaRes.error, "STORE_UNCERTAIN");
      }
    }

    this.paths = storePaths;
    this.worldMeta = targetMeta;
    this.index = replay.index;
    this.lastValidOffset = replay.lastValidOffset;
    this.recoveredTailBackups = [...replay.recoveredTailBackups];
    this.lastError = undefined;
    this.status = "READY";
    return ok(this.getHealth());
  }

  private createEmptyJournalFile(storePaths: StorePaths): Result<true> {
    const header = encodeFileHeader();
    let fd: number | undefined;
    try {
      const flags =
        fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
      fd = this.io.open(storePaths.journalPath, flags, FILE_MODE);
      const writeRes = writeAllBytes(this.io, fd, header);
      if (!writeRes.ok) {
        this.io.close(fd);
        return writeRes;
      }
      this.io.chmod(storePaths.journalPath, FILE_MODE);
      this.io.fsync(fd);
      const dirSync = syncDirectory(this.io, storePaths.worldDir);
      if (!dirSync.ok) {
        this.io.close(fd);
        return dirSync;
      }
      this.journalFd = fd;
      return ok(true);
    } catch (error) {
      if (fd !== undefined) {
        try {
          this.io.close(fd);
        } catch {
          // Ignore cleanup close error
        }
      }
      return errFrom(
        "JOURNAL_ERROR",
        `Failed to create initial world.journal: ${getSafeErrorCode(error)}`,
      );
    }
  }

  private ensureReadyForWrite(): Result<true> {
    if (this.status !== "READY") {
      return errFrom(
        "JOURNAL_ERROR",
        `Journal "${this.worldKey}" is not writable (status=${this.status})`,
      );
    }
    const leaseHeld = this.ownership.assertHeld();
    if (!leaseHeld.ok) {
      this.enterUncertainState(leaseHeld.error);
      return leaseHeld;
    }
    if (this.journalFd === undefined || this.paths === undefined) {
      const error = errFrom("JOURNAL_ERROR", "Journal file descriptor is unavailable").error;
      this.enterUncertainState(error);
      return err(error);
    }
    return ok(true);
  }

  private ensureReadyForRead(): Result<true> {
    if (this.status !== "READY") {
      return errFrom(
        "JOURNAL_ERROR",
        `Journal "${this.worldKey}" is not readable (status=${this.status})`,
      );
    }
    return ok(true);
  }

  private persistRecordAndApply(
    record: RegisterCommitRecord | AppendCommitRecord | StartExecutionCommitRecord,
    applyToIndex: () => Result<true>,
  ): Result<true> {
    if (this.journalFd === undefined || this.paths === undefined) {
      return errFrom("JOURNAL_ERROR", "Journal is not open");
    }

    const encoded = encodeCommitRecord(record);
    if (!encoded.ok) {
      return encoded;
    }

    const writeOutcome = appendFrameDurably(
      this.io,
      this.journalFd,
      encoded.value,
      this.lastValidOffset,
    );
    if (!writeOutcome.ok) {
      if (writeOutcome.uncertain) {
        this.enterUncertainState(writeOutcome.error);
      }
      return err(writeOutcome.error);
    }

    // Durable commit on world.journal succeeded -> update derived in-memory index
    const applied = applyToIndex();
    if (!applied.ok) {
      this.enterUncertainState(applied.error);
      return applied;
    }
    this.lastValidOffset += writeOutcome.bytesWritten;

    // Best-effort derived highWaterCommitSeq update in world.meta.json:
    // Failure to update derived metadata NEVER erases or invalidates the committed journal record,
    // though it transitions the store to STORE_UNCERTAIN until safe reopen reconciles metadata.
    if (this.worldMeta !== undefined) {
      const updatedMeta: WorldMetadata = {
        ...this.worldMeta,
        highWaterCommitSeq: record.commitSeq,
        updatedAt: record.recordedAt,
      };
      const metaRes = writeJsonMetadataAtomic(this.io, this.paths.worldMetaPath, updatedMeta);
      if (!metaRes.ok) {
        this.enterUncertainState(metaRes.error);
        return metaRes;
      }
      this.worldMeta = updatedMeta;
    }

    if (this.onAfterCommit !== undefined) {
      const simulatedLostResponse = this.onAfterCommit(record.commitSeq);
      if (simulatedLostResponse !== undefined) {
        return err(simulatedLostResponse);
      }
    }

    return ok(true);
  }

  private enterUncertainState(error: DomainError): void {
    this.status = "STORE_UNCERTAIN";
    this.lastError = error;
    if (this.journalFd !== undefined) {
      try {
        this.io.close(this.journalFd);
      } catch {
        // Ignore close error while entering uncertain state
      }
      this.journalFd = undefined;
    }
  }

  private closeResources(): void {
    if (this.journalFd !== undefined) {
      try {
        this.io.close(this.journalFd);
      } catch {
        // Ignore close error during shutdown
      }
      this.journalFd = undefined;
    }
    if (this.releaseSlot !== undefined) {
      this.releaseSlot();
      this.releaseSlot = undefined;
    }
  }
}

export interface FileJournalRouterOptions {
  readonly dataDir: string;
  readonly leaseFactory: (canonicalWorldId: string) => Result<WorldOwnershipLease>;
  readonly clock?: JournalClock;
  readonly io?: StorageIo;
}

/**
 * Multi-world JournalPort router that delegates each canonicalWorldId to its own
 * isolated per-world FileJournal and single storage coordinator.
 */
export class FileJournalRouter implements JournalPort {
  private readonly dataDir: string;
  private readonly leaseFactory: (canonicalWorldId: string) => Result<WorldOwnershipLease>;
  private readonly clock: JournalClock;
  private readonly io: StorageIo;
  private readonly worlds = new Map<string, FileJournal>();
  private readonly taskToWorld = new Map<string, string>();

  constructor(options: FileJournalRouterOptions) {
    this.dataDir = options.dataDir;
    this.leaseFactory = options.leaseFactory;
    this.clock = options.clock ?? createSystemClock();
    this.io = options.io ?? createNodeStorageIo();
  }

  async openWorld(canonicalWorldId: string): Promise<Result<FileJournal>> {
    const existing = this.worlds.get(canonicalWorldId);
    if (existing !== undefined) {
      return ok(existing);
    }
    const leaseRes = this.leaseFactory(canonicalWorldId);
    if (!leaseRes.ok) {
      return leaseRes;
    }
    const journal = new FileJournal({
      dataDir: this.dataDir,
      canonicalWorldId,
      ownership: leaseRes.value,
      clock: this.clock,
      io: this.io,
    });
    const opened = await journal.open();
    if (!opened.ok) {
      return opened;
    }
    this.worlds.set(canonicalWorldId, journal);
    return ok(journal);
  }

  async closeAll(): Promise<Result<true>> {
    for (const journal of this.worlds.values()) {
      await journal.close();
    }
    this.worlds.clear();
    this.taskToWorld.clear();
    return ok(true);
  }

  async register(
    input: TaskRegistration,
    principalId: string,
    requestId: string,
  ): Promise<Result<RegisterTaskResult>> {
    const check = validateTaskRegistration(input);
    if (!check.ok) {
      return check;
    }
    let worldId: string | undefined;
    if (check.value.kind === "BUILD") {
      worldId = check.value.request.worldId;
    } else {
      worldId = this.findWorldForTask(check.value.sourceTaskId);
      if (worldId === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `Recovery sourceTaskId "${check.value.sourceTaskId}" does not exist`,
        );
      }
    }

    const worldRes = await this.openWorld(worldId);
    if (!worldRes.ok) {
      return worldRes;
    }
    const reg = await worldRes.value.register(check.value, principalId, requestId);
    if (reg.ok) {
      this.taskToWorld.set(reg.value.taskId, worldId);
    }
    return reg;
  }

  async append(
    taskId: string,
    expectedRevision: number,
    event: JournalAppend,
  ): Promise<Result<AppendEventResult>> {
    const world = this.resolveJournalForTask(taskId);
    if (world === undefined) {
      return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
    }
    return world.append(taskId, expectedRevision, event);
  }

  async startExecution(input: StartExecutionInput): Promise<Result<StartExecutionResult>> {
    const check = validateStartExecutionInput(input);
    if (!check.ok) {
      return check;
    }
    const world = this.resolveJournalForTask(check.value.taskId);
    if (world === undefined) {
      return errFrom("INVALID_INPUT", `Task "${check.value.taskId}" does not exist`);
    }
    return world.startExecution(check.value);
  }

  async listUnfinished(worldId: string): Promise<Result<readonly string[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const world = this.worlds.get(worldId);
    if (world === undefined) {
      return ok([]);
    }
    return world.listUnfinished(worldId);
  }

  async listQuarantined(worldId: string): Promise<Result<readonly QuarantinedWriteRef[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const world = this.worlds.get(worldId);
    if (world === undefined) {
      return ok([]);
    }
    return world.listQuarantined(worldId);
  }

  async releaseQuarantine(
    _input: ReleaseQuarantineInput,
  ): Promise<Result<ReleaseQuarantineResult>> {
    return errFrom(
      "UNSUPPORTED",
      "releaseQuarantine requires ADR-0008 v2 closure/observation evidence contract and is scheduled for M2 03; existing quarantine causes are unchanged",
    );
  }

  async read(taskId: string): Promise<Result<readonly JournalEvent[]>> {
    const world = this.resolveJournalForTask(taskId);
    if (world === undefined) {
      return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
    }
    return world.read(taskId);
  }

  private findWorldForTask(taskId: string): string | undefined {
    const mapped = this.taskToWorld.get(taskId);
    if (mapped !== undefined) {
      return mapped;
    }
    for (const [worldId, journal] of this.worlds.entries()) {
      if (journal.hasTask(taskId)) {
        this.taskToWorld.set(taskId, worldId);
        return worldId;
      }
    }
    return undefined;
  }

  private resolveJournalForTask(taskId: string): FileJournal | undefined {
    const worldId = this.findWorldForTask(taskId);
    return worldId === undefined ? undefined : this.worlds.get(worldId);
  }
}
