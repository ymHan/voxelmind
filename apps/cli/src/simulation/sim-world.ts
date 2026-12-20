import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AIR_BLOCK_ID,
  EVIDENCE_CONTRACT_VERSION,
  INITIAL_SUPPORTED_BUILD_BLOCKS,
  computeSnapshotHash,
  errFrom,
  isNonEmptyId,
  ok,
  positionKey,
  sortCellsCanonical,
  validateClosedWrite,
  validateObservationReceipt,
  validateOperation,
  validateRecoveryGuard,
  validateRegion,
  type BlockId,
  type Cell,
  type ClosedWrite,
  type ClosureProofVerifier,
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
  type WriteResolution,
} from "@voxelmind/shared";

const SIMULATION_WORLD_STATE_VERSION = 1 as const;
const CLOSURE_SIG_PREFIX = "simcls-v2-";
const OBSERVATION_SIG_PREFIX = "simobs-v2-";
const OWNERSHIP_PREFIX = "simown-v1-";

const SIMULATION_READABLE_BLOCKS: readonly BlockId[] = [
  AIR_BLOCK_ID,
  ...INITIAL_SUPPORTED_BUILD_BLOCKS,
];
const SIMULATION_WRITABLE_BLOCKS: readonly BlockId[] = [...INITIAL_SUPPORTED_BUILD_BLOCKS];

interface PersistedOwnershipEntry {
  readonly worldId: string;
  readonly operationId: string;
  readonly position: Vec3;
  readonly block: BlockId;
  readonly evidence: string;
  valid: boolean;
}

interface PersistedIssuedWrite {
  readonly worldId: string;
  readonly operationId: string;
  readonly position: Vec3;
  readonly before: BlockId;
  readonly after: BlockId;
  readonly outcome: "APPLIED" | "NOT_APPLIED";
  readonly closedAt: string;
  readonly closedSeq: number;
  readonly closureEvidence: string;
  readonly ownershipEvidence?: string;
}

interface PersistedSimulationState {
  readonly version: typeof SIMULATION_WORLD_STATE_VERSION;
  readonly provenanceSecret: string;
  readonly causalSeq: number;
  readonly evidenceCounter: number;
  readonly worlds: Record<string, Record<string, BlockId>>;
  readonly ownershipRecords: readonly PersistedOwnershipEntry[];
  readonly issuedWrites: readonly PersistedIssuedWrite[];
}

export type SimulationWorldAdapterOptions = Readonly<{
  /**
   * Optional file path for persisting the simulation world state strictly OUTSIDE FileJournal.
   * When omitted, runs purely in-memory for the service process lifetime.
   */
  stateFilePath?: string;
  now?: () => string;
}>;

function opKey(worldId: string, operationId: string): string {
  return `${worldId}\u0000${operationId}`;
}

function posLookupKey(worldId: string, position: Vec3): string {
  return `${worldId}\u0000${positionKey(position)}`;
}

function timingSafeHexEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function signClosure(
  secret: string,
  fields: Readonly<{
    evidenceVersion: string;
    worldId: string;
    operationId: string;
    outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
    closedAt: string;
    causalSeq?: number;
    ownershipEvidence?: string;
  }>,
): string {
  const payload = JSON.stringify([
    "sim-closure",
    fields.evidenceVersion,
    fields.worldId,
    fields.operationId,
    fields.outcome,
    fields.closedAt,
    fields.causalSeq ?? null,
    fields.ownershipEvidence ?? null,
  ]);
  return `${CLOSURE_SIG_PREFIX}${createHmac("sha256", secret).update(payload, "utf8").digest("hex")}`;
}

function signObservation(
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
  const payload = JSON.stringify([
    "sim-observation",
    fields.evidenceVersion,
    fields.observationId,
    fields.worldId,
    fields.region,
    fields.snapshotHash,
    fields.startedAt,
    fields.observedAt,
    fields.causalSeq ?? null,
  ]);
  return `${OBSERVATION_SIG_PREFIX}${createHmac("sha256", secret).update(payload, "utf8").digest("hex")}`;
}

/**
 * Lightweight production local simulation WorldPort (ADR-0007 / M2 11).
 *
 * Security & persistence guarantees:
 * - Standalone production implementation with zero test-only package dependencies
 * - Exposes ZERO test-only fault-injection control APIs
 * - Stores its own world state strictly OUTSIDE FileJournal (`simulation-world.json`);
 *   never infers world blocks or ownership from journal records
 * - Enforces atomic `RecoveryGuard` ownership + current `before` match + air restoration
 *   inside the synchronous `WriteDispatch` send boundary
 * - Invalidates active ownership immediately if a coordinate is overwritten
 */
export class SimulationWorldAdapter implements WorldPort {
  private readonly stateFilePath: string | undefined;
  private readonly now: () => string;
  private readonly capabilitiesValue: WorldCapabilities;

  private provenanceSecret: string;
  private causalSeq = 0;
  private evidenceCounter = 0;
  private observationCounter = 0;

  private readonly worlds = new Map<string, Map<string, BlockId>>();
  private readonly activeOwnershipByPos = new Map<string, PersistedOwnershipEntry>();
  private readonly ownershipByEvidence = new Map<string, PersistedOwnershipEntry>();
  private readonly issuedByOp = new Map<string, PersistedIssuedWrite>();

  constructor(options: SimulationWorldAdapterOptions = {}) {
    this.stateFilePath = options.stateFilePath;
    this.now = options.now ?? (() => new Date().toISOString());
    this.provenanceSecret = randomBytes(32).toString("hex");
    this.capabilitiesValue = {
      conditionalWrite: true,
      exclusiveEditing: true,
      placementWithoutSupport: true,
      readableBlocks: [...SIMULATION_READABLE_BLOCKS],
      writableBlocks: [...SIMULATION_WRITABLE_BLOCKS],
    };

    if (this.stateFilePath !== undefined) {
      this.loadPersistedStateIfExists(this.stateFilePath);
    }
  }

  capabilities(): WorldCapabilities {
    return {
      ...this.capabilitiesValue,
      readableBlocks: [...this.capabilitiesValue.readableBlocks],
      writableBlocks: [...this.capabilitiesValue.writableBlocks],
    };
  }

  createClosureProofVerifier(): ClosureProofVerifier {
    const secret = this.provenanceSecret;
    return (closed: ClosedWrite) => {
      const validated = validateClosedWrite(closed, "closed");
      if (!validated.ok) {
        return { valid: false, reason: validated.error.message };
      }
      const cw = validated.value;
      const expected = signClosure(secret, {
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
        return { valid: false, reason: "Simulation closure proof signature mismatch" };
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

  createObservationProvenanceVerifier(): ObservationProvenanceVerifier {
    const secret = this.provenanceSecret;
    return (receipt: ObservationReceipt) => {
      const validated = validateObservationReceipt(receipt, "receipt");
      if (!validated.ok) {
        return { valid: false, reason: validated.error.message };
      }
      const r = validated.value;
      const expected = signObservation(secret, {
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
        return { valid: false, reason: "Simulation observation provenance signature mismatch" };
      }
      return {
        valid: true,
        worldId: r.worldId,
        observationId: r.observationId,
        ...(r.causalSeq !== undefined ? { causalSeq: r.causalSeq } : {}),
      };
    };
  }

  async read(worldId: string, region: Region, signal: AbortSignal): Promise<Result<Snapshot>> {
    const res = await this.readWithEvidence(worldId, region, signal);
    if (!res.ok) {
      return res;
    }
    return ok(res.value.snapshot);
  }

  async readWithEvidence(
    worldId: string,
    region: Region,
    signal: AbortSignal,
  ): Promise<Result<WorldReadWithEvidenceResult>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const regVal = validateRegion(region, "region");
    if (!regVal.ok) {
      return regVal;
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "Simulation world read cancelled");
    }

    const r = regVal.value;
    const startedAt = this.now();
    this.causalSeq += 1;
    const readCausalSeq = this.causalSeq;
    const cells: Cell[] = [];
    for (let y = r.min.y; y <= r.max.y; y += 1) {
      for (let x = r.min.x; x <= r.max.x; x += 1) {
        for (let z = r.min.z; z <= r.max.z; z += 1) {
          cells.push({
            position: { x, y, z },
            block: this.getBlockInternal(worldId, { x, y, z }),
          });
        }
      }
    }

    const sortedCells = sortCellsCanonical(cells);
    const observedAt = this.now();
    const hash = computeSnapshotHash({ worldId, region: r, cells: sortedCells });
    const snapshot: Snapshot = {
      worldId,
      region: { min: { ...r.min }, max: { ...r.max } },
      cells: sortedCells,
      observedAt,
      hash,
    };

    this.observationCounter += 1;
    const observationId = `simobs-${process.pid}-${this.observationCounter}`;
    const adapterProvenance = signObservation(this.provenanceSecret, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId,
      worldId,
      region: snapshot.region,
      snapshotHash: hash,
      startedAt,
      observedAt,
      causalSeq: readCausalSeq,
    });

    return ok({
      snapshot,
      observationId,
      startedAt,
      adapterProvenance,
      causalSeq: readCausalSeq,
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
    const opVal = validateOperation(operation, "operation");
    if (!opVal.ok) {
      return opVal;
    }
    const validOp = opVal.value;

    let validRecovery: RecoveryGuard | undefined;
    if (recovery !== undefined) {
      const guardVal = validateRecoveryGuard(recovery, "recovery");
      if (!guardVal.ok) {
        return guardVal;
      }
      validRecovery = guardVal.value;
    }

    // Never re-issue an already-issued operationId
    if (this.issuedByOp.has(opKey(worldId, validOp.operationId))) {
      return errFrom(
        "WRITE_UNKNOWN",
        `Operation "${validOp.operationId}" was already issued on world "${worldId}"`,
      );
    }

    const writable =
      this.capabilitiesValue.writableBlocks.includes(validOp.after) ||
      (validRecovery !== undefined && validOp.after === AIR_BLOCK_ID);
    if (!writable) {
      return errFrom("UNSUPPORTED", `Block "${validOp.after}" is not writable in simulation world`);
    }

    if (signal.aborted) {
      return errFrom("CANCELLED", "Simulation apply aborted before dispatch");
    }

    let sendInvoked = false;
    let applyResult: Result<WriteReceipt> | undefined;

    const dispatchRes = dispatch(() => {
      sendInvoked = true;
      applyResult = this.executeWriteAtomically(worldId, validOp, validRecovery);
      return undefined;
    });

    if (!dispatchRes.ok) {
      return dispatchRes;
    }
    if (!sendInvoked || applyResult === undefined) {
      return errFrom("INTERNAL_ERROR", "WriteDispatch did not invoke synchronous send callback");
    }
    return applyResult;
  }

  async resolve(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Result<WriteResolution>> {
    if (!isNonEmptyId(worldId) || !isNonEmptyId(operationId)) {
      return errFrom("INVALID_INPUT", "worldId and operationId must be non-empty IDs");
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "Simulation resolve cancelled");
    }

    const stored = this.issuedByOp.get(opKey(worldId, operationId));
    if (stored === undefined) {
      return ok({
        operationId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
    }

    if (stored.outcome === "NOT_APPLIED") {
      return ok({
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        worldId: stored.worldId,
        operationId: stored.operationId,
        processing: "CLOSED",
        outcome: "NOT_APPLIED",
        closureEvidence: stored.closureEvidence,
        closedAt: stored.closedAt,
        causalSeq: stored.closedSeq,
      });
    }

    return ok({
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: stored.worldId,
      operationId: stored.operationId,
      processing: "CLOSED",
      outcome: "APPLIED",
      closureEvidence: stored.closureEvidence,
      closedAt: stored.closedAt,
      causalSeq: stored.closedSeq,
      ...(stored.ownershipEvidence !== undefined
        ? { ownershipEvidence: stored.ownershipEvidence }
        : {}),
    });
  }

  async verifyOwnership(
    worldId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<OwnershipVerificationResult>> {
    if (!isNonEmptyId(worldId) || !isNonEmptyId(evidence)) {
      return errFrom("INVALID_INPUT", "worldId and ownership evidence must be non-empty IDs");
    }
    const opVal = validateOperation(operation, "operation");
    if (!opVal.ok) {
      return opVal;
    }
    if (signal.aborted) {
      return errFrom("CANCELLED", "Simulation verifyOwnership cancelled");
    }

    const validOp = opVal.value;
    const record = this.ownershipByEvidence.get(evidence);
    if (record === undefined || !record.valid) {
      return ok({ owned: false });
    }

    const matchesPos =
      record.worldId === worldId &&
      record.position.x === validOp.position.x &&
      record.position.y === validOp.position.y &&
      record.position.z === validOp.position.z;
    const matchesOp =
      record.operationId === validOp.operationId ||
      (validOp.sourceOperationId !== undefined && record.operationId === validOp.sourceOperationId);
    const currentBlock = this.getBlockInternal(worldId, validOp.position);
    return ok({ owned: matchesPos && matchesOp && currentBlock === record.block });
  }

  private executeWriteAtomically(
    worldId: string,
    operation: Operation,
    recovery: RecoveryGuard | undefined,
  ): Result<WriteReceipt> {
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
        this.recordClosedWrite(worldId, operation, "NOT_APPLIED", undefined);
        return errFrom(
          "OWNERSHIP_UNPROVEN",
          `Ownership evidence for recovery operation "${operation.operationId}" is not valid`,
        );
      }
    }

    const currentBlock = this.getBlockInternal(worldId, operation.position);
    if (currentBlock !== operation.before) {
      this.recordClosedWrite(worldId, operation, "NOT_APPLIED", undefined);
      return errFrom(
        "WORLD_CONFLICT",
        `Expected "${operation.before}" at (${positionKey(operation.position)}) but found "${currentBlock}"`,
      );
    }

    this.setBlockInternal(worldId, operation.position, operation.after);
    const ownershipEvidence = this.mintOwnership(
      worldId,
      operation.operationId,
      operation.position,
      operation.after,
    );
    this.recordClosedWrite(worldId, operation, "APPLIED", ownershipEvidence);
    this.persistStateBestEffort();

    return ok({
      operationId: operation.operationId,
      outcome: "APPLIED",
      ownershipEvidence,
    });
  }

  private recordClosedWrite(
    worldId: string,
    operation: Operation,
    outcome: "APPLIED" | "NOT_APPLIED",
    ownershipEvidence: string | undefined,
  ): void {
    const closedAt = this.now();
    this.causalSeq += 1;
    const closedSeq = this.causalSeq;
    const closureEvidence = signClosure(this.provenanceSecret, {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId,
      operationId: operation.operationId,
      outcome,
      closedAt,
      causalSeq: closedSeq,
      ...(outcome === "APPLIED" && ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
    });

    this.issuedByOp.set(opKey(worldId, operation.operationId), {
      worldId,
      operationId: operation.operationId,
      position: { ...operation.position },
      before: operation.before,
      after: operation.after,
      outcome,
      closedAt,
      closedSeq,
      closureEvidence,
      ...(outcome === "APPLIED" && ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
    });
  }

  private mintOwnership(
    worldId: string,
    operationId: string,
    position: Vec3,
    block: BlockId,
  ): string {
    const pKey = posLookupKey(worldId, position);
    const previous = this.activeOwnershipByPos.get(pKey);
    if (previous !== undefined) {
      previous.valid = false;
    }
    this.evidenceCounter += 1;
    const evidence = `${OWNERSHIP_PREFIX}${this.evidenceCounter}-${randomBytes(8).toString("hex")}`;
    const entry: PersistedOwnershipEntry = {
      worldId,
      operationId,
      position: { ...position },
      block,
      evidence,
      valid: true,
    };
    this.activeOwnershipByPos.set(pKey, entry);
    this.ownershipByEvidence.set(evidence, entry);
    return evidence;
  }

  private getBlockInternal(worldId: string, position: Vec3): BlockId {
    return this.worlds.get(worldId)?.get(positionKey(position)) ?? AIR_BLOCK_ID;
  }

  private setBlockInternal(worldId: string, position: Vec3, block: BlockId): void {
    let worldMap = this.worlds.get(worldId);
    if (worldMap === undefined) {
      worldMap = new Map<string, BlockId>();
      this.worlds.set(worldId, worldMap);
    }
    if (block === AIR_BLOCK_ID) {
      worldMap.delete(positionKey(position));
    } else {
      worldMap.set(positionKey(position), block);
    }
  }

  private loadPersistedStateIfExists(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) {
        return;
      }
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSimulationState>;
      if (parsed.version !== SIMULATION_WORLD_STATE_VERSION) {
        return;
      }
      if (typeof parsed.provenanceSecret === "string" && parsed.provenanceSecret.length >= 32) {
        this.provenanceSecret = parsed.provenanceSecret;
      }
      if (typeof parsed.causalSeq === "number" && Number.isSafeInteger(parsed.causalSeq)) {
        this.causalSeq = Math.max(0, parsed.causalSeq);
      }
      if (
        typeof parsed.evidenceCounter === "number" &&
        Number.isSafeInteger(parsed.evidenceCounter)
      ) {
        this.evidenceCounter = Math.max(0, parsed.evidenceCounter);
      }
      if (parsed.worlds !== undefined && typeof parsed.worlds === "object") {
        for (const [wId, cells] of Object.entries(parsed.worlds)) {
          const map = new Map<string, BlockId>();
          for (const [k, blk] of Object.entries(cells)) {
            if (blk !== AIR_BLOCK_ID) {
              map.set(k, blk);
            }
          }
          this.worlds.set(wId, map);
        }
      }
      if (Array.isArray(parsed.ownershipRecords)) {
        for (const rec of parsed.ownershipRecords) {
          const cloned: PersistedOwnershipEntry = {
            worldId: rec.worldId,
            operationId: rec.operationId,
            position: { ...rec.position },
            block: rec.block,
            evidence: rec.evidence,
            valid: rec.valid === true,
          };
          this.ownershipByEvidence.set(cloned.evidence, cloned);
          if (cloned.valid) {
            this.activeOwnershipByPos.set(posLookupKey(cloned.worldId, cloned.position), cloned);
          }
        }
      }
      if (Array.isArray(parsed.issuedWrites)) {
        for (const w of parsed.issuedWrites) {
          this.issuedByOp.set(opKey(w.worldId, w.operationId), {
            ...w,
            position: { ...w.position },
          });
        }
      }
    } catch {
      // Never fabricate world state or ownership from corrupted/missing simulation file
    }
  }

  private persistStateBestEffort(): void {
    if (this.stateFilePath === undefined) {
      return;
    }
    const worldsObj: Record<string, Record<string, BlockId>> = {};
    for (const [wId, map] of this.worlds.entries()) {
      const cellsObj: Record<string, BlockId> = {};
      for (const [k, blk] of map.entries()) {
        cellsObj[k] = blk;
      }
      worldsObj[wId] = cellsObj;
    }
    const state: PersistedSimulationState = {
      version: SIMULATION_WORLD_STATE_VERSION,
      provenanceSecret: this.provenanceSecret,
      causalSeq: this.causalSeq,
      evidenceCounter: this.evidenceCounter,
      worlds: worldsObj,
      ownershipRecords: [...this.ownershipByEvidence.values()],
      issuedWrites: [...this.issuedByOp.values()],
    };
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.simulation-world.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        tmpPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600,
      );
      fs.writeFileSync(fd, JSON.stringify(state), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore cleanup error
        }
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error
      }
    }
  }
}
