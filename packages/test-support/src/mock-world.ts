import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  EVIDENCE_CONTRACT_VERSION,
  computeSnapshotHash,
  err,
  errFrom,
  isNonEmptyId,
  ok,
  positionKey,
  validateClosedWrite,
  validateObservationReceipt,
  validateOperation,
  validateRecoveryGuard,
  validateRegion,
  validateWorldCapabilities,
  type BlockId,
  type Cell,
  type ClosedWrite,
  type ClosureProofVerifier,
  type DomainError,
  type ObservationProvenanceVerifier,
  type ObservationReceipt,
  type Operation,
  type OwnershipVerificationResult,
  type RecoveryGuard,
  type Region,
  type Result,
  type Snapshot,
  type Vec3,
  type WorldCapabilities,
  type WorldPort,
  type WorldReadWithEvidenceResult,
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

interface ReadFailureConfig {
  error: DomainError;
  remaining: number | "INFINITE";
}

export interface MockWorldOptions {
  readonly clock?: TestClock;
  readonly capabilities?: Partial<WorldCapabilities>;
  readonly defaultBlock?: BlockId;
  readonly initialWorlds?: Readonly<Record<string, readonly Cell[]>>;
  /**
   * Optional shared HMAC secret used to sign and verify value-based closure and observation proofs.
   * Supply the same secret across simulated process restarts to verify serialized v2 evidence
   * without any in-memory WeakMap references.
   */
  readonly provenanceSecret?: string;
  /**
   * Whether this mock adapter emits monotonic adapter-side causalSeq on ClosedWrite and
   * WorldReadWithEvidenceResult. Defaults to true. Set false to test adapters that rely solely
   * on journal startedAfterCommitSeq >= closureCommitSeq.
   */
  readonly emitCausalSeq?: boolean;
}

export interface MockWorldControl {
  readonly clock: TestClock;
  readonly provenanceSecret: string;
  setCapabilities(partial: Partial<WorldCapabilities>): void;
  seedBlocks(worldId: string, cells: readonly Cell[]): void;
  getBlock(worldId: string, position: Vec3): BlockId;
  externalEdit(worldId: string, position: Vec3, block: BlockId): void;
  invalidateOwnership(worldId: string, operationId: string): void;
  invalidateClosureEvidence(worldId: string, operationId: string): void;
  setRejectProvenance(reject: boolean): void;
  injectReadFailure(worldId: string, error: DomainError, count?: number): void;
  clearReadFailure(worldId: string): void;
  setReadGate(worldId: string, gate: SignalGate | undefined): void;
  injectWriteFault(worldId: string, operationId: string, fault: MockWriteFault): void;
  applyDelayedWrite(worldId: string, operationId: string): boolean;
  closeWrite(worldId: string, operationId: string, outcome?: WriteReceiptOutcome): ClosedWrite;
  verifyClosureProof: ClosureProofVerifier;
  verifyObservationProvenance: ObservationProvenanceVerifier;
  getReadCount(worldId?: string): number;
  getIssuedCount(worldId?: string, operationId?: string): number;
  getIssuedOperations(worldId?: string): readonly IssuedWriteRecord[];
}

const CLOSURE_PREFIX = "mock-closed-v2:";
const OBSERVATION_PREFIX = "mock-obs-v2:";

function opKey(worldId: string, operationId: string): string {
  return `${worldId}\u0000${operationId}`;
}

function timingSafeHexEqual(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(actual, "utf8"));
}

function computeClosureSignature(
  secret: string,
  fields: Readonly<{
    evidenceVersion: string;
    worldId: string;
    operationId: string;
    outcome: WriteReceiptOutcome;
    closedAt: string;
    causalSeq?: number;
    ownershipEvidence?: string;
  }>,
): string {
  const canonicalPayload = JSON.stringify([
    "closure",
    fields.evidenceVersion,
    fields.worldId,
    fields.operationId,
    fields.outcome,
    fields.closedAt,
    fields.causalSeq ?? null,
    fields.ownershipEvidence ?? null,
  ]);
  return `${CLOSURE_PREFIX}${createHmac("sha256", secret).update(canonicalPayload, "utf8").digest("hex")}`;
}

function computeObservationSignature(
  secret: string,
  fields: Readonly<{
    evidenceVersion: string;
    observationId: string;
    worldId: string;
    region: Region;
    snapshotHash: string;
    startedAt: string;
    observedAt: string;
    causalSeq?: number;
  }>,
): string {
  const canonicalPayload = JSON.stringify([
    "observation",
    fields.evidenceVersion,
    fields.observationId,
    fields.worldId,
    fields.region.min.x,
    fields.region.min.y,
    fields.region.min.z,
    fields.region.max.x,
    fields.region.max.y,
    fields.region.max.z,
    fields.snapshotHash,
    fields.startedAt,
    fields.observedAt,
    fields.causalSeq ?? null,
  ]);
  return `${OBSERVATION_PREFIX}${createHmac("sha256", secret).update(canonicalPayload, "utf8").digest("hex")}`;
}

/**
 * Creates a stateless, value-based ClosureProofVerifier backed by an HMAC-SHA256 secret.
 * Survives JSON serialization and process restarts without any in-memory object references.
 */
export function createMockClosureProofVerifier(secret: string): ClosureProofVerifier {
  return (closed: ClosedWrite) => {
    const validated = validateClosedWrite(closed, "closed");
    if (!validated.ok) {
      return { valid: false, reason: validated.error.message };
    }
    const cw = validated.value;
    const expected = computeClosureSignature(secret, {
      evidenceVersion: cw.evidenceVersion,
      worldId: cw.worldId,
      operationId: cw.operationId,
      outcome: cw.outcome,
      closedAt: cw.closedAt,
      ...(cw.causalSeq !== undefined ? { causalSeq: cw.causalSeq } : {}),
      ...(cw.outcome !== "NOT_APPLIED" && cw.ownershipEvidence !== undefined
        ? { ownershipEvidence: cw.ownershipEvidence }
        : {}),
    });
    if (!timingSafeHexEqual(expected, cw.closureEvidence)) {
      return {
        valid: false,
        reason: `Closure proof signature mismatch for (${cw.worldId}, ${cw.operationId})`,
      };
    }
    return {
      valid: true,
      worldId: cw.worldId,
      operationId: cw.operationId,
      closedAt: cw.closedAt,
      ...(cw.causalSeq !== undefined ? { causalSeq: cw.causalSeq } : {}),
    };
  };
}

/**
 * Creates a stateless, value-based ObservationProvenanceVerifier backed by an HMAC-SHA256 secret.
 * Survives defensive copies, JSON serialization, and process restarts without WeakMap identity.
 */
export function createMockObservationProvenanceVerifier(
  secret: string,
): ObservationProvenanceVerifier {
  return (receipt: ObservationReceipt) => {
    const validated = validateObservationReceipt(receipt, "receipt");
    if (!validated.ok) {
      return { valid: false, reason: validated.error.message };
    }
    const r = validated.value;
    const expected = computeObservationSignature(secret, {
      evidenceVersion: r.evidenceVersion,
      observationId: r.observationId,
      worldId: r.worldId,
      region: r.region,
      snapshotHash: r.snapshotHash,
      startedAt: r.startedAt,
      observedAt: r.observedAt,
      ...(r.causalSeq !== undefined ? { causalSeq: r.causalSeq } : {}),
    });
    if (!timingSafeHexEqual(expected, r.adapterProvenance)) {
      return {
        valid: false,
        reason: `Observation provenance signature mismatch for observation "${r.observationId}"`,
      };
    }
    return {
      valid: true,
      worldId: r.worldId,
      observationId: r.observationId,
      ...(r.causalSeq !== undefined ? { causalSeq: r.causalSeq } : {}),
    };
  };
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
  private readonly provenanceSecret: string;
  private readonly emitCausalSeq: boolean;
  private currentCapabilities: WorldCapabilities;
  private readonly worlds = new Map<string, Map<string, BlockId>>();
  private readonly activeOwnershipByPos = new Map<string, StoredOwnership>();
  private readonly ownershipByEvidence = new Map<string, StoredOwnership>();
  private readonly ownershipByOp = new Map<string, StoredOwnership>();
  private readonly issuedByOp = new Map<string, StoredIssuedWrite>();
  private readonly issuedHistory: IssuedWriteRecord[] = [];
  private readonly readHistory: string[] = [];
  private readonly invalidatedClosures = new Set<string>();
  private readonly readFailures = new Map<string, ReadFailureConfig>();
  private readonly readGates = new Map<string, SignalGate>();
  private readonly writeFaults = new Map<string, MockWriteFault>();
  private rejectProvenance = false;
  private evidenceCounter = 0;
  private observationCounter = 0;
  private adapterEventSeq = 0;

  constructor(options: MockWorldOptions = {}) {
    this.clock = options.clock ?? createTestClock();
    this.defaultBlock = options.defaultBlock ?? MOCK_AIR_BLOCK;
    this.provenanceSecret = options.provenanceSecret ?? randomBytes(32).toString("hex");
    this.emitCausalSeq = options.emitCausalSeq ?? true;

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

    const statelessClosureVerifier = createMockClosureProofVerifier(this.provenanceSecret);
    const statelessObservationVerifier = createMockObservationProvenanceVerifier(
      this.provenanceSecret,
    );

    this.control = {
      clock: this.clock,
      provenanceSecret: this.provenanceSecret,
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
      invalidateClosureEvidence: (worldId, operationId) => {
        this.invalidatedClosures.add(opKey(worldId, operationId));
      },
      setRejectProvenance: (reject) => {
        this.rejectProvenance = reject;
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
        if (outcome !== undefined) {
          record.outcome = outcome;
        }
        if (record.outcome === "NOT_APPLIED") {
          delete record.ownershipEvidence;
        }
        const closedAt = this.clock.now();
        this.adapterEventSeq += 1;
        const closedSeq = this.emitCausalSeq ? this.adapterEventSeq : undefined;
        const closureEvidence = this.mintClosureEvidence(
          worldId,
          operationId,
          record.outcome,
          closedAt,
          closedSeq,
          record.ownershipEvidence,
        );
        record.processing = "CLOSED";
        record.closureEvidence = closureEvidence;
        record.closedAt = closedAt;
        if (closedSeq !== undefined) {
          record.closedSeq = closedSeq;
        } else {
          delete record.closedSeq;
        }
        return this.buildClosedWrite(record);
      },
      verifyClosureProof: (closed) => {
        if (this.invalidatedClosures.has(opKey(closed.worldId, closed.operationId))) {
          return {
            valid: false,
            reason: `Closure evidence for (${closed.worldId}, ${closed.operationId}) was invalidated`,
          };
        }
        return statelessClosureVerifier(closed);
      },
      verifyObservationProvenance: (receipt) => {
        if (this.rejectProvenance) {
          return {
            valid: false,
            reason: "Adapter provenance verification rejected by injected test fault",
          };
        }
        return statelessObservationVerifier(receipt);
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
    const detailed = await this.readWithEvidence(worldId, region, signal);
    if (!detailed.ok) {
      return detailed;
    }
    return ok(detailed.value.snapshot);
  }

  async readWithEvidence(
    worldId: string,
    region: Region,
    signal: AbortSignal,
  ): Promise<Result<WorldReadWithEvidenceResult>> {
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

    // Capture read-start timestamp and adapter causalSeq BEFORE awaiting any gate,
    // so a read started before write closure cannot masquerade as a post-closure observation.
    const startedAt = this.clock.now();
    this.adapterEventSeq += 1;
    const readStartCausalSeq = this.emitCausalSeq ? this.adapterEventSeq : undefined;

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
    const hash = computeSnapshotHash({ worldId, region: validRegion, cells });
    this.observationCounter += 1;
    const observationId = `obs-${this.observationCounter}`;

    const snapshot: Snapshot = {
      worldId,
      region: cloneRegion(validRegion),
      cells,
      hash,
      observedAt,
    };

    const adapterProvenance = computeObservationSignature(this.provenanceSecret, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId,
      worldId,
      region: validRegion,
      snapshotHash: hash,
      startedAt,
      observedAt,
      ...(readStartCausalSeq !== undefined ? { causalSeq: readStartCausalSeq } : {}),
    });

    return ok({
      snapshot,
      observationId,
      startedAt,
      adapterProvenance,
      ...(readStartCausalSeq !== undefined ? { causalSeq: readStartCausalSeq } : {}),
    });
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

    if (
      record.processing === "CLOSED" &&
      record.closureEvidence !== undefined &&
      record.closedAt !== undefined
    ) {
      return ok(this.buildClosedWrite(record));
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

  private buildClosedWrite(record: StoredIssuedWrite): ClosedWrite {
    if (record.closureEvidence === undefined || record.closedAt === undefined) {
      throw new Error("Cannot build ClosedWrite without closureEvidence and closedAt");
    }
    if (record.outcome === "NOT_APPLIED") {
      return {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        worldId: record.worldId,
        operationId: record.operation.operationId,
        processing: "CLOSED",
        outcome: "NOT_APPLIED",
        closureEvidence: record.closureEvidence,
        closedAt: record.closedAt,
        ...(record.closedSeq !== undefined ? { causalSeq: record.closedSeq } : {}),
      };
    }
    return {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: record.worldId,
      operationId: record.operation.operationId,
      processing: "CLOSED",
      outcome: record.outcome,
      closureEvidence: record.closureEvidence,
      closedAt: record.closedAt,
      ...(record.closedSeq !== undefined ? { causalSeq: record.closedSeq } : {}),
      ...(record.ownershipEvidence !== undefined
        ? { ownershipEvidence: record.ownershipEvidence }
        : {}),
    };
  }

  private markRecordClosed(record: StoredIssuedWrite, outcome: WriteReceiptOutcome): void {
    const closedAt = this.clock.now();
    this.adapterEventSeq += 1;
    const closedSeq = this.emitCausalSeq ? this.adapterEventSeq : undefined;
    record.processing = "CLOSED";
    record.outcome = outcome;
    if (outcome === "NOT_APPLIED") {
      delete record.ownershipEvidence;
    }
    record.closedAt = closedAt;
    if (closedSeq !== undefined) {
      record.closedSeq = closedSeq;
    } else {
      delete record.closedSeq;
    }
    record.closureEvidence = this.mintClosureEvidence(
      record.worldId,
      record.operation.operationId,
      outcome,
      closedAt,
      closedSeq,
      record.ownershipEvidence,
    );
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
        this.markRecordClosed(record, "NOT_APPLIED");
        return errFrom(
          "OWNERSHIP_UNPROVEN",
          `Ownership evidence for recovery operation "${operation.operationId}" is invalid or invalidated`,
        );
      }
    }

    const currentBlock = this.getBlockInternal(worldId, operation.position);
    if (this.currentCapabilities.conditionalWrite && currentBlock !== operation.before) {
      this.markRecordClosed(record, "NOT_APPLIED");
      return errFrom(
        "WORLD_CONFLICT",
        `Expected "${operation.before}" at (${positionKey(operation.position)}) but found "${currentBlock}"`,
      );
    }

    if (fault?.kind === "RETURN_NOT_APPLIED") {
      this.markRecordClosed(record, "NOT_APPLIED");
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
        this.markRecordClosed(record, "APPLIED");
      } else {
        record.processing = "PENDING";
        record.outcome = "APPLIED";
      }
      return ok({ operationId: operation.operationId, outcome: "UNKNOWN" });
    }

    this.markRecordClosed(record, "APPLIED");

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
    outcome: WriteReceiptOutcome,
    closedAt: string,
    causalSeq: number | undefined,
    ownershipEvidence: string | undefined,
  ): string {
    return computeClosureSignature(this.provenanceSecret, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId,
      operationId,
      outcome,
      closedAt,
      ...(causalSeq !== undefined ? { causalSeq } : {}),
      ...(outcome !== "NOT_APPLIED" && ownershipEvidence !== undefined
        ? { ownershipEvidence }
        : {}),
    });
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
