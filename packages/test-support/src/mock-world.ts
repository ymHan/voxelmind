import {
  computeSnapshotHash,
  err,
  errFrom,
  isNonEmptyId,
  ok,
  positionKey,
  validateOperation,
  validateRecoveryGuard,
  validateRegion,
  validateWorldCapabilities,
  type BlockId,
  type Cell,
  type DomainError,
  type Operation,
  type OwnershipVerificationResult,
  type RecoveryGuard,
  type Region,
  type Result,
  type Snapshot,
  type Vec3,
  type WorldCapabilities,
  type WorldPort,
  type WriteDispatch,
  type WriteReceipt,
  type WriteReceiptOutcome,
  type WriteResolution,
} from "@voxelmind/shared";
import { createTestClock, type SignalGate, type TestClock } from "./clock.js";
import {
  MOCK_AIR_BLOCK,
  MOCK_READABLE_BLOCKS,
  MOCK_WRITABLE_BLOCKS,
  cloneCell,
  cloneRegion,
  cloneVec3,
} from "./fixtures/index.js";

export type MockWriteFault =
  | Readonly<{ kind: "FAIL_BEFORE_DISPATCH"; error: DomainError }>
  | Readonly<{ kind: "PREPARE_GATE"; gate: SignalGate }>
  | Readonly<{ kind: "RETURN_NOT_APPLIED" }>
  | Readonly<{ kind: "UNKNOWN_LOST_RESPONSE"; processing?: "PENDING" | "UNKNOWN" }>
  | Readonly<{ kind: "UNKNOWN_APPLIED_SILENTLY"; closed?: boolean }>
  | Readonly<{ kind: "DELAYED_APPLY" }>;

export type ClosureVerificationResult =
  | Readonly<{
      valid: true;
      closedAt: string;
      worldId: string;
      operationId: string;
      closedSeq?: number;
    }>
  | Readonly<{ valid: false }>;

export type ClosureEvidenceVerifier = (
  worldId: string,
  operationId: string,
  closureEvidence: string,
) => ClosureVerificationResult;

export type ObservationVerificationResult =
  | Readonly<{
      valid: true;
      worldId: string;
      region: Region;
      observedAt: string;
      observedSeq?: number;
    }>
  | Readonly<{ valid: false }>;

export type ObservationVerifier = (snapshot: Snapshot) => ObservationVerificationResult;

export type IssuedWriteRecord = Readonly<{
  worldId: string;
  operationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  issuedAt: string;
}>;

interface StoredOwnership {
  readonly worldId: string;
  readonly operationId: string;
  readonly position: Vec3;
  readonly block: BlockId;
  readonly evidence: string;
  valid: boolean;
}

interface StoredIssuedWrite {
  readonly worldId: string;
  readonly operation: Operation;
  readonly issuedAt: string;
  processing: "CLOSED" | "PENDING" | "UNKNOWN";
  outcome: WriteReceiptOutcome;
  closureEvidence?: string;
  closedAt?: string;
  closedSeq?: number;
  ownershipEvidence?: string;
  delayedPending: boolean;
}

interface RecordedObservation {
  readonly worldId: string;
  readonly region: Region;
  readonly hash: string;
  readonly observedAt: string;
  readonly observedSeq: number;
}

interface ReadFailureConfig {
  error: DomainError;
  remaining: number | "INFINITE";
}

export interface MockWorldOptions {
  readonly clock?: TestClock;
  readonly capabilities?: Partial<WorldCapabilities>;
  readonly defaultBlock?: BlockId;
  readonly initialWorlds?: Readonly<Record<string, readonly Cell[]>>;
}

export interface MockWorldControl {
  readonly clock: TestClock;
  setCapabilities(partial: Partial<WorldCapabilities>): void;
  seedBlocks(worldId: string, cells: readonly Cell[]): void;
  getBlock(worldId: string, position: Vec3): BlockId;
  externalEdit(worldId: string, position: Vec3, block: BlockId): void;
  invalidateOwnership(worldId: string, operationId: string): void;
  injectReadFailure(worldId: string, error: DomainError, count?: number): void;
  clearReadFailure(worldId: string): void;
  setReadGate(worldId: string, gate: SignalGate | undefined): void;
  injectWriteFault(worldId: string, operationId: string, fault: MockWriteFault): void;
  applyDelayedWrite(worldId: string, operationId: string): boolean;
  closeWrite(
    worldId: string,
    operationId: string,
    outcome?: WriteReceiptOutcome,
  ): Readonly<{ closureEvidence: string; closedAt: string; closedSeq: number }>;
  verifyClosureEvidence: ClosureEvidenceVerifier;
  verifyObservation: ObservationVerifier;
  getReadCount(worldId?: string): number;
  getIssuedCount(worldId?: string, operationId?: string): number;
  getIssuedOperations(worldId?: string): readonly IssuedWriteRecord[];
}

function opKey(worldId: string, operationId: string): string {
  return `${worldId}\u0000${operationId}`;
}

function isSameRegion(a: Region, b: Region): boolean {
  return (
    a.min.x === b.min.x &&
    a.min.y === b.min.y &&
    a.min.z === b.min.z &&
    a.max.x === b.max.x &&
    a.max.y === b.max.y &&
    a.max.z === b.max.z
  );
}

function waitForGateOrAbort(gate: SignalGate, signal: AbortSignal): Promise<"OPEN" | "ABORTED"> {
  if (signal.aborted) {
    return Promise.resolve("ABORTED");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      resolve("ABORTED");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void gate.promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? "ABORTED" : "OPEN");
    });
  });
}

export class MockWorldAdapter implements WorldPort {
  readonly control: MockWorldControl;

  private readonly clock: TestClock;
  private readonly defaultBlock: BlockId;
  private currentCapabilities: WorldCapabilities;
  private readonly worlds = new Map<string, Map<string, BlockId>>();
  private readonly activeOwnershipByPos = new Map<string, StoredOwnership>();
  private readonly ownershipByEvidence = new Map<string, StoredOwnership>();
  private readonly ownershipByOp = new Map<string, StoredOwnership>();
  private readonly issuedByOp = new Map<string, StoredIssuedWrite>();
  private readonly issuedHistory: IssuedWriteRecord[] = [];
  private readonly readHistory: string[] = [];
  private readonly closureRegistry = new Map<
    string,
    Readonly<{ worldId: string; operationId: string; closedAt: string; closedSeq: number }>
  >();
  private readonly observationReceipts = new WeakMap<Snapshot, RecordedObservation>();
  private readonly readFailures = new Map<string, ReadFailureConfig>();
  private readonly readGates = new Map<string, SignalGate>();
  private readonly writeFaults = new Map<string, MockWriteFault>();
  private evidenceCounter = 0;
  private adapterEventSeq = 0;

  constructor(options: MockWorldOptions = {}) {
    this.clock = options.clock ?? createTestClock();
    this.defaultBlock = options.defaultBlock ?? MOCK_AIR_BLOCK;
    const baseCaps: WorldCapabilities = {
      conditionalWrite: true,
      exclusiveEditing: true,
      placementWithoutSupport: true,
      readableBlocks: [...MOCK_READABLE_BLOCKS],
      writableBlocks: [...MOCK_WRITABLE_BLOCKS],
      ...options.capabilities,
    };
    const capCheck = validateWorldCapabilities(baseCaps);
    if (!capCheck.ok) {
      throw new Error(`Invalid MockWorldAdapter capabilities: ${capCheck.error.message}`);
    }
    this.currentCapabilities = capCheck.value;

    if (options.initialWorlds !== undefined) {
      for (const [worldId, cells] of Object.entries(options.initialWorlds)) {
        this.seedBlocksInternal(worldId, cells);
      }
    }

    this.control = {
      clock: this.clock,
      setCapabilities: (partial) => {
        const merged: WorldCapabilities = {
          ...this.currentCapabilities,
          ...partial,
          readableBlocks: partial.readableBlocks
            ? [...partial.readableBlocks]
            : [...this.currentCapabilities.readableBlocks],
          writableBlocks: partial.writableBlocks
            ? [...partial.writableBlocks]
            : [...this.currentCapabilities.writableBlocks],
        };
        const checked = validateWorldCapabilities(merged);
        if (!checked.ok) {
          throw new Error(`Invalid WorldCapabilities: ${checked.error.message}`);
        }
        this.currentCapabilities = checked.value;
      },
      seedBlocks: (worldId, cells) => {
        this.seedBlocksInternal(worldId, cells);
      },
      getBlock: (worldId, position) => this.getBlockInternal(worldId, position),
      externalEdit: (worldId, position, block) => {
        this.setBlockInternal(worldId, position, block);
        const posLookup = `${worldId}\u0000${positionKey(position)}`;
        const existing = this.activeOwnershipByPos.get(posLookup);
        if (existing !== undefined) {
          existing.valid = false;
          this.activeOwnershipByPos.delete(posLookup);
        }
      },
      invalidateOwnership: (worldId, operationId) => {
        const record = this.ownershipByOp.get(opKey(worldId, operationId));
        if (record !== undefined) {
          record.valid = false;
          const posLookup = `${worldId}\u0000${positionKey(record.position)}`;
          if (this.activeOwnershipByPos.get(posLookup) === record) {
            this.activeOwnershipByPos.delete(posLookup);
          }
        }
      },
      injectReadFailure: (worldId, error, count) => {
        this.readFailures.set(worldId, {
          error: { ...error },
          remaining: count === undefined ? "INFINITE" : count,
        });
      },
      clearReadFailure: (worldId) => {
        this.readFailures.delete(worldId);
      },
      setReadGate: (worldId, gate) => {
        if (gate === undefined) {
          this.readGates.delete(worldId);
        } else {
          this.readGates.set(worldId, gate);
        }
      },
      injectWriteFault: (worldId, operationId, fault) => {
        this.writeFaults.set(opKey(worldId, operationId), fault);
      },
      applyDelayedWrite: (worldId, operationId) => {
        const record = this.issuedByOp.get(opKey(worldId, operationId));
        if (record === undefined || !record.delayedPending) {
          return false;
        }
        record.delayedPending = false;
        const current = this.getBlockInternal(worldId, record.operation.position);
        if (this.currentCapabilities.conditionalWrite && current !== record.operation.before) {
          record.outcome = "NOT_APPLIED";
          return false;
        }
        this.setBlockInternal(worldId, record.operation.position, record.operation.after);
        const evidence = this.mintOwnership(
          worldId,
          operationId,
          record.operation.position,
          record.operation.after,
        );
        record.ownershipEvidence = evidence;
        record.outcome = "APPLIED";
        return true;
      },
      closeWrite: (worldId, operationId, outcome) => {
        const record = this.issuedByOp.get(opKey(worldId, operationId));
        if (record === undefined) {
          throw new Error(`No issued write found for (${worldId}, ${operationId})`);
        }
        if (record.delayedPending) {
          record.delayedPending = false;
        }
        const closedAt = this.clock.now();
        this.adapterEventSeq += 1;
        const closedSeq = this.adapterEventSeq;
        const closureEvidence = this.mintClosureEvidence(worldId, operationId, closedAt, closedSeq);
        record.processing = "CLOSED";
        record.closureEvidence = closureEvidence;
        record.closedAt = closedAt;
        record.closedSeq = closedSeq;
        if (outcome !== undefined) {
          record.outcome = outcome;
        }
        return { closureEvidence, closedAt, closedSeq };
      },
      verifyClosureEvidence: (worldId, operationId, closureEvidence) => {
        const entry = this.closureRegistry.get(closureEvidence);
        if (entry === undefined || entry.worldId !== worldId || entry.operationId !== operationId) {
          return { valid: false };
        }
        return {
          valid: true,
          closedAt: entry.closedAt,
          worldId: entry.worldId,
          operationId: entry.operationId,
          closedSeq: entry.closedSeq,
        };
      },
      verifyObservation: (snapshot) => {
        const recorded = this.observationReceipts.get(snapshot);
        if (recorded === undefined) {
          return { valid: false };
        }
        if (
          snapshot.worldId !== recorded.worldId ||
          snapshot.observedAt !== recorded.observedAt ||
          snapshot.hash !== recorded.hash ||
          !isSameRegion(snapshot.region, recorded.region)
        ) {
          return { valid: false };
        }
        if (computeSnapshotHash(snapshot) !== recorded.hash) {
          return { valid: false };
        }
        return {
          valid: true,
          worldId: recorded.worldId,
          region: cloneRegion(recorded.region),
          observedAt: recorded.observedAt,
          observedSeq: recorded.observedSeq,
        };
      },
      getReadCount: (worldId) => {
        if (worldId === undefined) {
          return this.readHistory.length;
        }
        return this.readHistory.filter((id) => id === worldId).length;
      },
      getIssuedCount: (worldId, operationId) => {
        return this.issuedHistory.filter((entry) => {
          if (worldId !== undefined && entry.worldId !== worldId) {
            return false;
          }
          if (operationId !== undefined && entry.operationId !== operationId) {
            return false;
          }
          return true;
        }).length;
      },
      getIssuedOperations: (worldId) => {
        return this.issuedHistory
          .filter((entry) => worldId === undefined || entry.worldId === worldId)
          .map((entry) => ({
            ...entry,
            position: cloneVec3(entry.position),
          }));
      },
    };
  }

  capabilities(): WorldCapabilities {
    return {
      conditionalWrite: this.currentCapabilities.conditionalWrite,
      exclusiveEditing: this.currentCapabilities.exclusiveEditing,
      placementWithoutSupport: this.currentCapabilities.placementWithoutSupport,
      readableBlocks: [...this.currentCapabilities.readableBlocks],
      writableBlocks: [...this.currentCapabilities.writableBlocks],
    };
  }

  async read(worldId: string, region: Region, signal: AbortSignal): Promise<Result<Snapshot>> {
    this.readHistory.push(worldId);

    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const regionResult = validateRegion(region, "region");
    if (!regionResult.ok) {
      return regionResult;
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "read aborted before starting");
    }

    const gate = this.readGates.get(worldId);
    if (gate !== undefined) {
      const state = await waitForGateOrAbort(gate, signal);
      if (state === "ABORTED") {
        return errFrom("CANCELLED", "read aborted while waiting");
      }
    }

    const injectedFailure = this.consumeReadFailure(worldId);
    if (injectedFailure !== undefined) {
      return err(injectedFailure);
    }

    const validRegion = regionResult.value;
    const cells: Cell[] = [];
    for (let y = validRegion.min.y; y <= validRegion.max.y; y += 1) {
      for (let x = validRegion.min.x; x <= validRegion.max.x; x += 1) {
        for (let z = validRegion.min.z; z <= validRegion.max.z; z += 1) {
          const position: Vec3 = { x, y, z };
          const block = this.getBlockInternal(worldId, position);
          if (!this.currentCapabilities.readableBlocks.includes(block)) {
            return errFrom("UNSUPPORTED", `Block "${block}" is not readable by this adapter`);
          }
          cells.push(cloneCell({ position, block }));
        }
      }
    }

    const observedAt = this.clock.now();
    this.adapterEventSeq += 1;
    const observedSeq = this.adapterEventSeq;
    const hash = computeSnapshotHash({ worldId, region: validRegion, cells });

    const snapshot: Snapshot = {
      worldId,
      region: cloneRegion(validRegion),
      cells,
      hash,
      observedAt,
    };

    this.observationReceipts.set(snapshot, {
      worldId,
      region: cloneRegion(validRegion),
      hash,
      observedAt,
      observedSeq,
    });

    return ok(snapshot);
  }

  async apply(
    worldId: string,
    operation: Operation,
    dispatch: WriteDispatch,
    signal: AbortSignal,
    recovery?: RecoveryGuard,
  ): Promise<Result<WriteReceipt>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const opResult = validateOperation(operation, "operation");
    if (!opResult.ok) {
      return opResult;
    }
    const validOp = opResult.value;

    let validRecovery: RecoveryGuard | undefined;
    if (recovery !== undefined) {
      const guardResult = validateRecoveryGuard(recovery, "recovery");
      if (!guardResult.ok) {
        return guardResult;
      }
      validRecovery = guardResult.value;
    }

    // Never re-issue an operationId that has already been issued (including UNKNOWN writes)
    const key = opKey(worldId, validOp.operationId);
    const previous = this.issuedByOp.get(key);
    if (previous !== undefined) {
      return errFrom(
        "WRITE_UNKNOWN",
        `Operation "${validOp.operationId}" was already issued on world "${worldId}" and cannot be re-issued`,
      );
    }

    const isWritable =
      this.currentCapabilities.writableBlocks.includes(validOp.after) ||
      (validRecovery !== undefined && validOp.after === MOCK_AIR_BLOCK);
    if (!isWritable) {
      return errFrom("UNSUPPORTED", `Block "${validOp.after}" is not writable by this adapter`);
    }

    if (signal.aborted) {
      return errFrom("CANCELLED", "apply aborted before prepare");
    }

    const fault = this.writeFaults.get(key);

    if (fault?.kind === "FAIL_BEFORE_DISPATCH") {
      return err({ ...fault.error });
    }

    if (fault?.kind === "PREPARE_GATE") {
      const gateState = await waitForGateOrAbort(fault.gate, signal);
      if (gateState === "ABORTED") {
        return errFrom("CANCELLED", "apply aborted during prepare phase before dispatch");
      }
    }

    if (signal.aborted) {
      return errFrom("CANCELLED", "apply aborted immediately before dispatch");
    }

    let sendInvoked = false;
    let applyResult: Result<WriteReceipt> | undefined;

    const dispatchResult = dispatch(() => {
      sendInvoked = true;
      applyResult = this.executeWriteSynchronously(worldId, validOp, validRecovery, fault);
      return undefined;
    });

    if (!dispatchResult.ok) {
      return dispatchResult;
    }

    if (!sendInvoked || applyResult === undefined) {
      return errFrom("INTERNAL_ERROR", "WriteDispatch returned issued without invoking send");
    }

    return applyResult;
  }

  async resolve(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Result<WriteResolution>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    if (!isNonEmptyId(operationId)) {
      return errFrom("INVALID_INPUT", "operationId must be a non-empty ID");
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "resolve aborted");
    }

    const record = this.issuedByOp.get(opKey(worldId, operationId));
    if (record === undefined) {
      return ok({
        operationId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
    }

    if (record.processing === "CLOSED" && record.closureEvidence !== undefined) {
      if (record.outcome === "NOT_APPLIED") {
        return ok({
          operationId,
          processing: "CLOSED",
          outcome: "NOT_APPLIED",
          closureEvidence: record.closureEvidence,
        });
      }
      return ok({
        operationId,
        processing: "CLOSED",
        outcome: record.outcome,
        closureEvidence: record.closureEvidence,
        ...(record.ownershipEvidence !== undefined
          ? { ownershipEvidence: record.ownershipEvidence }
          : {}),
      });
    }

    return ok({
      operationId,
      processing: record.processing === "PENDING" ? "PENDING" : "UNKNOWN",
      outcome: "UNKNOWN",
    });
  }

  async verifyOwnership(
    worldId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<OwnershipVerificationResult>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const opResult = validateOperation(operation, "operation");
    if (!opResult.ok) {
      return opResult;
    }
    if (!isNonEmptyId(evidence)) {
      return errFrom("INVALID_INPUT", "evidence must be a non-empty ID");
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "verifyOwnership aborted");
    }

    const validOp = opResult.value;
    const record = this.ownershipByEvidence.get(evidence);
    if (record === undefined || !record.valid) {
      return ok({ owned: false });
    }

    const matchesPosition =
      record.worldId === worldId &&
      record.position.x === validOp.position.x &&
      record.position.y === validOp.position.y &&
      record.position.z === validOp.position.z;

    const matchesOperation =
      record.operationId === validOp.operationId ||
      (validOp.sourceOperationId !== undefined && record.operationId === validOp.sourceOperationId);

    const currentBlock = this.getBlockInternal(worldId, validOp.position);
    const matchesBlock = currentBlock === record.block;

    return ok({ owned: matchesPosition && matchesOperation && matchesBlock });
  }

  private executeWriteSynchronously(
    worldId: string,
    operation: Operation,
    recovery: RecoveryGuard | undefined,
    fault: MockWriteFault | undefined,
  ): Result<WriteReceipt> {
    const issuedAt = this.clock.now();
    const key = opKey(worldId, operation.operationId);

    this.issuedHistory.push({
      worldId,
      operationId: operation.operationId,
      position: cloneVec3(operation.position),
      before: operation.before,
      after: operation.after,
      issuedAt,
    });

    const record: StoredIssuedWrite = {
      worldId,
      operation: {
        ...operation,
        position: cloneVec3(operation.position),
      },
      issuedAt,
      processing: "PENDING",
      outcome: "UNKNOWN",
      delayedPending: false,
    };
    this.issuedByOp.set(key, record);

    if (fault?.kind === "UNKNOWN_LOST_RESPONSE") {
      record.processing = fault.processing ?? "PENDING";
      record.outcome = "UNKNOWN";
      return ok({ operationId: operation.operationId, outcome: "UNKNOWN" });
    }

    if (fault?.kind === "DELAYED_APPLY") {
      record.processing = "PENDING";
      record.outcome = "UNKNOWN";
      record.delayedPending = true;
      return ok({ operationId: operation.operationId, outcome: "UNKNOWN" });
    }

    if (recovery !== undefined) {
      const own = this.ownershipByEvidence.get(recovery.ownershipEvidence);
      const owned =
        own !== undefined &&
        own.valid &&
        own.worldId === worldId &&
        own.operationId === recovery.sourceOperationId &&
        own.position.x === operation.position.x &&
        own.position.y === operation.position.y &&
        own.position.z === operation.position.z;
      if (!owned) {
        const closedAt = this.clock.now();
        this.adapterEventSeq += 1;
        const closedSeq = this.adapterEventSeq;
        record.processing = "CLOSED";
        record.outcome = "NOT_APPLIED";
        record.closedAt = closedAt;
        record.closedSeq = closedSeq;
        record.closureEvidence = this.mintClosureEvidence(
          worldId,
          operation.operationId,
          closedAt,
          closedSeq,
        );
        return errFrom(
          "OWNERSHIP_UNPROVEN",
          `Ownership evidence for recovery operation "${operation.operationId}" is invalid or invalidated`,
        );
      }
    }

    const currentBlock = this.getBlockInternal(worldId, operation.position);
    if (this.currentCapabilities.conditionalWrite && currentBlock !== operation.before) {
      const closedAt = this.clock.now();
      this.adapterEventSeq += 1;
      const closedSeq = this.adapterEventSeq;
      record.processing = "CLOSED";
      record.outcome = "NOT_APPLIED";
      record.closedAt = closedAt;
      record.closedSeq = closedSeq;
      record.closureEvidence = this.mintClosureEvidence(
        worldId,
        operation.operationId,
        closedAt,
        closedSeq,
      );
      return errFrom(
        "WORLD_CONFLICT",
        `Expected "${operation.before}" at (${positionKey(operation.position)}) but found "${currentBlock}"`,
      );
    }

    if (fault?.kind === "RETURN_NOT_APPLIED") {
      const closedAt = this.clock.now();
      this.adapterEventSeq += 1;
      const closedSeq = this.adapterEventSeq;
      record.processing = "CLOSED";
      record.outcome = "NOT_APPLIED";
      record.closedAt = closedAt;
      record.closedSeq = closedSeq;
      record.closureEvidence = this.mintClosureEvidence(
        worldId,
        operation.operationId,
        closedAt,
        closedSeq,
      );
      return ok({ operationId: operation.operationId, outcome: "NOT_APPLIED" });
    }

    this.setBlockInternal(worldId, operation.position, operation.after);
    const ownershipEvidence = this.mintOwnership(
      worldId,
      operation.operationId,
      operation.position,
      operation.after,
    );
    record.ownershipEvidence = ownershipEvidence;

    if (fault?.kind === "UNKNOWN_APPLIED_SILENTLY") {
      if (fault.closed === true) {
        const closedAt = this.clock.now();
        this.adapterEventSeq += 1;
        const closedSeq = this.adapterEventSeq;
        record.processing = "CLOSED";
        record.closedAt = closedAt;
        record.closedSeq = closedSeq;
        record.closureEvidence = this.mintClosureEvidence(
          worldId,
          operation.operationId,
          closedAt,
          closedSeq,
        );
      } else {
        record.processing = "PENDING";
      }
      record.outcome = "APPLIED";
      return ok({ operationId: operation.operationId, outcome: "UNKNOWN" });
    }

    const closedAt = this.clock.now();
    this.adapterEventSeq += 1;
    const closedSeq = this.adapterEventSeq;
    record.processing = "CLOSED";
    record.outcome = "APPLIED";
    record.closedAt = closedAt;
    record.closedSeq = closedSeq;
    record.closureEvidence = this.mintClosureEvidence(
      worldId,
      operation.operationId,
      closedAt,
      closedSeq,
    );

    return ok({
      operationId: operation.operationId,
      outcome: "APPLIED",
      ownershipEvidence,
    });
  }

  private getWorldMap(worldId: string): Map<string, BlockId> {
    let map = this.worlds.get(worldId);
    if (map === undefined) {
      map = new Map<string, BlockId>();
      this.worlds.set(worldId, map);
    }
    return map;
  }

  private seedBlocksInternal(worldId: string, cells: readonly Cell[]): void {
    const world = this.getWorldMap(worldId);
    for (const cell of cells) {
      world.set(positionKey(cell.position), cell.block);
    }
  }

  private getBlockInternal(worldId: string, position: Vec3): BlockId {
    const world = this.worlds.get(worldId);
    if (world === undefined) {
      return this.defaultBlock;
    }
    return world.get(positionKey(position)) ?? this.defaultBlock;
  }

  private setBlockInternal(worldId: string, position: Vec3, block: BlockId): void {
    const world = this.getWorldMap(worldId);
    if (block === this.defaultBlock) {
      world.delete(positionKey(position));
    } else {
      world.set(positionKey(position), block);
    }
  }

  private mintOwnership(
    worldId: string,
    operationId: string,
    position: Vec3,
    block: BlockId,
  ): string {
    const posLookup = `${worldId}\u0000${positionKey(position)}`;
    const previous = this.activeOwnershipByPos.get(posLookup);
    if (previous !== undefined) {
      previous.valid = false;
    }

    this.evidenceCounter += 1;
    const evidence = `mock-own:${worldId}:${operationId}:${this.evidenceCounter}`;
    const stored: StoredOwnership = {
      worldId,
      operationId,
      position: cloneVec3(position),
      block,
      evidence,
      valid: true,
    };
    this.activeOwnershipByPos.set(posLookup, stored);
    this.ownershipByEvidence.set(evidence, stored);
    this.ownershipByOp.set(opKey(worldId, operationId), stored);
    return evidence;
  }

  private mintClosureEvidence(
    worldId: string,
    operationId: string,
    closedAt: string,
    closedSeq: number,
  ): string {
    this.evidenceCounter += 1;
    const evidence = `mock-closed:${worldId}:${operationId}:${this.evidenceCounter}`;
    this.closureRegistry.set(evidence, { worldId, operationId, closedAt, closedSeq });
    return evidence;
  }

  private consumeReadFailure(worldId: string): DomainError | undefined {
    const config = this.readFailures.get(worldId);
    if (config === undefined) {
      return undefined;
    }
    if (config.remaining === "INFINITE") {
      return { ...config.error };
    }
    if (config.remaining <= 0) {
      this.readFailures.delete(worldId);
      return undefined;
    }
    config.remaining -= 1;
    if (config.remaining === 0) {
      this.readFailures.delete(worldId);
    }
    return { ...config.error };
  }
}
