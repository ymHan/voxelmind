import {
  AIR_BLOCK_ID,
  BUILD_PLAN_SCHEMA_VERSION,
  compareVec3,
  computeBuildPlanHash,
  computeOperationId,
  computeSnapshotHash,
  errFrom,
  isNonEmptyId,
  isPositionInRegion,
  isRegionSubset,
  isSameRegion,
  isTerminalTaskPhase,
  ok,
  positionKey,
  sortCellsCanonical,
  validatePolicy,
  validateSnapshot,
  validateWorldCapabilities,
  verifyBuildPlanIntegrity,
  type BlockId,
  type BuildPlan,
  type Cell,
  type DomainError,
  type JournalEvent,
  type Operation,
  type PlanKind,
  type Policy,
  type Reconciliation,
  type RecoveryExclusion,
  type RecoveryExclusionReason,
  type RecoveryGuard,
  type Result,
  type Snapshot,
  type TaskPhase,
  type Vec3,
  type WorldCapabilities,
  type WorldPort,
  type WriteIntentJournalPayload,
} from "@voxelmind/shared";
import { checkAdapterPreconditions } from "./capabilities.js";
import { checkChangeCountLimit, checkRegionScaleLimits } from "./limits.js";

export type RecoverySourceAppliedRecord = Readonly<{
  sourceOperationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  ownershipEvidence: string;
  appliedOrderIndex: number;
  sourceOperation: Operation;
}>;

export type ExtractedRecoverySource = Readonly<{
  sourceTaskId: string;
  worldId: string;
  principalId: string;
  kind: PlanKind;
  phase: TaskPhase;
  plan?: BuildPlan;
  reconciliation?: Reconciliation;
  /**
   * Confirmed applied placements from air -> solid block with durable ownership evidence,
   * ordered by actual durable applied execution sequence (ascending).
   */
  appliedRecords: readonly RecoverySourceAppliedRecord[];
  /**
   * Fast lookup by sourceOperationId for validation and RecoveryGuard reconstruction.
   */
  appliedBySourceOpId: ReadonlyMap<string, RecoverySourceAppliedRecord>;
  /**
   * Durable exclusions already determined purely from source journal evidence
   * (UNRESOLVED_WRITE for missing result / UNKNOWN without closure, OWNERSHIP_UNPROVEN
   * for missing ownership evidence or CLOSED with unknown outcome or conflicting records).
   */
  journalExclusions: readonly RecoveryExclusion[];
}>;

export type RecoveryCallRunner = <T>(
  invoke: (signal: AbortSignal) => Promise<Result<T>>,
  label: string,
) => Promise<Result<T>>;

export type PlanRecoveryFromSourceInput = Readonly<{
  recoveryTaskId: string;
  canonicalWorldId: string;
  sourceEvents: readonly JournalEvent[];
  currentSnapshot: Snapshot;
  policy: Policy;
  capabilities: WorldCapabilities;
  worldPort: WorldPort;
  signal: AbortSignal;
  runWorldCall?: RecoveryCallRunner;
}>;

export type PlannedRecoveryAvailable = Readonly<{
  status: "AVAILABLE";
  plan: BuildPlan;
  recoveryGuardsByOperationId: ReadonlyMap<string, RecoveryGuard>;
  recoveryExcluded: readonly RecoveryExclusion[];
  sourceSummary: ExtractedRecoverySource;
}>;

export type PlannedRecoveryUnavailable = Readonly<{
  status: "UNAVAILABLE";
  recoveryExcluded: readonly RecoveryExclusion[];
  reason: DomainError;
  sourceSummary: ExtractedRecoverySource;
}>;

export type PlanRecoveryResult = PlannedRecoveryAvailable | PlannedRecoveryUnavailable;

function sameVec3(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

const EXCLUSION_PRIORITY: Readonly<Record<RecoveryExclusionReason, number>> = {
  UNRESOLVED_WRITE: 0,
  WORLD_CONFLICT: 1,
  OWNERSHIP_UNPROVEN: 2,
  WORLD_UNAVAILABLE: 3,
};

/**
 * Deterministically deduplicates and canonically sorts RecoveryExclusion entries.
 * If the same (sourceOperationId, position) appears with multiple reasons, retains
 * the highest-priority security reason (UNRESOLVED_WRITE > WORLD_CONFLICT > OWNERSHIP_UNPROVEN > WORLD_UNAVAILABLE).
 */
export function normalizeRecoveryExclusions(
  items: readonly RecoveryExclusion[],
): readonly RecoveryExclusion[] {
  const byOpAndPos = new Map<string, RecoveryExclusion>();
  for (const item of items) {
    const key = `${item.sourceOperationId}\u0000${positionKey(item.position)}`;
    const existing = byOpAndPos.get(key);
    if (
      existing === undefined ||
      EXCLUSION_PRIORITY[item.reason] < EXCLUSION_PRIORITY[existing.reason]
    ) {
      byOpAndPos.set(key, {
        sourceOperationId: item.sourceOperationId,
        position: { x: item.position.x, y: item.position.y, z: item.position.z },
        reason: item.reason,
      });
    }
  }

  const sorted = [...byOpAndPos.values()].sort((a, b) => {
    const posCmp = compareVec3(a.position, b.position);
    if (posCmp !== 0) {
      return posCmp;
    }
    if (a.sourceOperationId !== b.sourceOperationId) {
      return a.sourceOperationId < b.sourceOperationId ? -1 : 1;
    }
    return EXCLUSION_PRIORITY[a.reason] - EXCLUSION_PRIORITY[b.reason];
  });

  return sorted;
}

/**
 * Extracts authoritative recovery candidates and journal-level exclusions strictly from
 * committed durable `JournalEvent[]` of the source task.
 *
 * Guarantees:
 * - Never trusts transient memory or blindly trusts `plan.operations` order; applied order
 *   comes from actual durable `WRITE_RESULT(APPLIED)` / `WRITE_INTENT` commit order.
 * - Never treats `WRITE_INTENT` alone as applied (excluded as `UNRESOLVED_WRITE`).
 * - Never treats `CLOSED` with `outcome: "UNKNOWN"` as applied or owned (excluded as `OWNERSHIP_UNPROVEN`).
 * - Never includes `NOT_APPLIED` or `NOT_ISSUED` operations as recovery candidates.
 * - Never includes operations whose original `before` was not `minecraft:air`.
 * - Safely excludes coordinates if reconciliation contradicts journal application or marks write unclosed.
 */
export function extractRecoverySourceRecords(
  sourceEvents: readonly JournalEvent[],
): Result<ExtractedRecoverySource> {
  if (sourceEvents.length === 0) {
    return errFrom("JOURNAL_ERROR", "Source task journal contains 0 events");
  }

  const first = sourceEvents[0];
  if (first === undefined || first.kind !== "TASK" || first.payload.eventType !== "REGISTERED") {
    return errFrom("JOURNAL_ERROR", "Source task journal does not begin with a REGISTERED event");
  }

  const sourceTaskId = first.taskId;
  const worldId = first.payload.worldId;
  const principalId = first.payload.principalId;
  const kind = first.payload.kind;
  let phase: TaskPhase = first.payload.phase;
  let plan: BuildPlan | undefined;
  let reconciliation: Reconciliation | undefined;

  const intentOrder: string[] = [];
  const intentsByOpId = new Map<string, WriteIntentJournalPayload>();
  const intentCommitIndex = new Map<string, number>();

  interface WriteResultInfo {
    readonly outcome: "APPLIED" | "NOT_APPLIED" | "NOT_ISSUED" | "UNKNOWN";
    readonly ownershipEvidence?: string;
    readonly commitIndex: number;
  }
  const writeResultsByOpId = new Map<string, WriteResultInfo>();

  interface ClosureInfo {
    readonly outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
    readonly ownershipEvidence?: string;
    readonly commitIndex: number;
  }
  const closuresByOpId = new Map<string, ClosureInfo>();

  for (let idx = 0; idx < sourceEvents.length; idx += 1) {
    const ev = sourceEvents[idx];
    if (ev === undefined) {
      continue;
    }
    switch (ev.kind) {
      case "TASK": {
        if (ev.payload.eventType === "PHASE_CHANGED") {
          phase = ev.payload.toPhase;
        }
        break;
      }
      case "PLAN": {
        plan = ev.payload.plan;
        break;
      }
      case "WRITE_INTENT": {
        if (!intentsByOpId.has(ev.payload.operationId)) {
          intentOrder.push(ev.payload.operationId);
          intentCommitIndex.set(ev.payload.operationId, idx);
        }
        intentsByOpId.set(ev.payload.operationId, ev.payload);
        break;
      }
      case "WRITE_RESULT": {
        writeResultsByOpId.set(ev.payload.operationId, {
          outcome: ev.payload.outcome,
          ...(ev.payload.outcome === "APPLIED" && ev.payload.ownershipEvidence !== undefined
            ? { ownershipEvidence: ev.payload.ownershipEvidence }
            : {}),
          commitIndex: idx,
        });
        break;
      }
      case "CLOSURE_VERIFIED": {
        if (ev.payload.closed.worldId === worldId) {
          closuresByOpId.set(ev.payload.operationId, {
            outcome: ev.payload.closed.outcome,
            ...(ev.payload.closed.outcome === "APPLIED" &&
            ev.payload.closed.ownershipEvidence !== undefined
              ? { ownershipEvidence: ev.payload.closed.ownershipEvidence }
              : {}),
            commitIndex: idx,
          });
        }
        break;
      }
      case "EXECUTION_STARTED": {
        phase = ev.payload.phase;
        break;
      }
      case "RECONCILIATION": {
        reconciliation = ev.payload.reconciliation;
        break;
      }
      default:
        break;
    }
  }

  // Index stored plan operations for cross-checking coordinates & before/after integrity
  const planOpsById = new Map<string, Operation>();
  if (plan !== undefined) {
    const integrity = verifyBuildPlanIntegrity(plan);
    if (!integrity.ok) {
      return errFrom(
        "STALE_PLAN",
        `Source task BuildPlan failed cryptographic integrity check: ${integrity.error.message}`,
      );
    }
    if (plan.taskId !== sourceTaskId || plan.worldId !== worldId) {
      return errFrom(
        "FORBIDDEN",
        "Source task BuildPlan taskId/worldId does not match source journal registration",
      );
    }
    for (const op of plan.operations) {
      planOpsById.set(op.operationId, op);
    }
  }

  // Index reconciliation write statuses if present (to detect unclosed writes or contradictions)
  const reconWriteByOpId = new Map<
    string,
    Readonly<{ processing: "CLOSED" | "PENDING" | "UNKNOWN"; outcome: string }>
  >();
  if (reconciliation !== undefined) {
    for (const w of reconciliation.writes) {
      reconWriteByOpId.set(w.operationId, { processing: w.processing, outcome: w.outcome });
    }
  }

  const appliedCandidates: {
    record: RecoverySourceAppliedRecord;
    sortKey: number;
  }[] = [];
  const rawExclusions: RecoveryExclusion[] = [];

  for (const opId of intentOrder) {
    const intent = intentsByOpId.get(opId);
    if (intent === undefined) {
      continue;
    }

    // Verify intent belongs to the same canonical world and matches stored source plan
    if (intent.worldId !== worldId) {
      rawExclusions.push({
        sourceOperationId: opId,
        position: { ...intent.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      continue;
    }

    const planOp = planOpsById.get(opId);
    if (
      plan !== undefined &&
      (planOp === undefined ||
        !sameVec3(planOp.position, intent.position) ||
        planOp.before !== intent.before ||
        planOp.after !== intent.after)
    ) {
      rawExclusions.push({
        sourceOperationId: opId,
        position: { ...intent.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      continue;
    }

    const resInfo = writeResultsByOpId.get(opId);
    const closureInfo = closuresByOpId.get(opId);
    const reconInfo = reconWriteByOpId.get(opId);

    // Case 1: WRITE_INTENT with NO WRITE_RESULT
    if (resInfo === undefined) {
      if (closureInfo === undefined) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "UNRESOLVED_WRITE",
        });
        continue;
      }
      // Has durable CLOSURE_VERIFIED for an intent that crashed before WRITE_RESULT
      if (closureInfo.outcome === "NOT_APPLIED") {
        // Confirmed never applied -> not a recovery candidate and not an exclusion
        continue;
      }
      if (closureInfo.outcome === "UNKNOWN") {
        // CLOSED, but applied status is unknown -> cannot prove applied/ownership!
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      // closureInfo.outcome === "APPLIED"
      if (intent.before !== AIR_BLOCK_ID || intent.after === AIR_BLOCK_ID) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      if (
        reconInfo !== undefined &&
        (reconInfo.processing !== "CLOSED" || reconInfo.outcome !== "APPLIED")
      ) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: reconInfo.processing !== "CLOSED" ? "UNRESOLVED_WRITE" : "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      if (!isNonEmptyId(closureInfo.ownershipEvidence)) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      const sortKey = intentCommitIndex.get(opId) ?? closureInfo.commitIndex;
      appliedCandidates.push({
        sortKey,
        record: {
          sourceOperationId: opId,
          position: { ...intent.position },
          before: intent.before,
          after: intent.after,
          ownershipEvidence: closureInfo.ownershipEvidence,
          appliedOrderIndex: 0, // assigned after sorting
          sourceOperation: {
            operationId: opId,
            position: { ...intent.position },
            before: intent.before,
            after: intent.after,
          },
        },
      });
      continue;
    }

    // Case 2: WRITE_RESULT is NOT_APPLIED or NOT_ISSUED -> never applied -> omit from recovery
    if (resInfo.outcome === "NOT_APPLIED" || resInfo.outcome === "NOT_ISSUED") {
      continue;
    }

    // Case 3: WRITE_RESULT is UNKNOWN
    if (resInfo.outcome === "UNKNOWN") {
      if (closureInfo === undefined) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "UNRESOLVED_WRITE",
        });
        continue;
      }
      if (closureInfo.outcome === "NOT_APPLIED") {
        // Confirmed never applied after closure -> omit from recovery
        continue;
      }
      if (closureInfo.outcome === "UNKNOWN") {
        // CLOSED, but applied status is unknown -> NEVER infer applied/ownership!
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      // closureInfo.outcome === "APPLIED"
      if (intent.before !== AIR_BLOCK_ID || intent.after === AIR_BLOCK_ID) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      if (
        reconInfo !== undefined &&
        (reconInfo.processing !== "CLOSED" || reconInfo.outcome !== "APPLIED")
      ) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: reconInfo.processing !== "CLOSED" ? "UNRESOLVED_WRITE" : "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      if (!isNonEmptyId(closureInfo.ownershipEvidence)) {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
      const sortKey = intentCommitIndex.get(opId) ?? closureInfo.commitIndex;
      appliedCandidates.push({
        sortKey,
        record: {
          sourceOperationId: opId,
          position: { ...intent.position },
          before: intent.before,
          after: intent.after,
          ownershipEvidence: closureInfo.ownershipEvidence,
          appliedOrderIndex: 0,
          sourceOperation: {
            operationId: opId,
            position: { ...intent.position },
            before: intent.before,
            after: intent.after,
          },
        },
      });
      continue;
    }

    // Case 4: WRITE_RESULT is APPLIED
    if (intent.before !== AIR_BLOCK_ID || intent.after === AIR_BLOCK_ID) {
      rawExclusions.push({
        sourceOperationId: opId,
        position: { ...intent.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      continue;
    }

    // Check for contradiction with Reconciliation record (never trust conflicting evidence!)
    if (reconInfo !== undefined) {
      if (reconInfo.processing !== "CLOSED") {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "UNRESOLVED_WRITE",
        });
        continue;
      }
      if (reconInfo.outcome !== "APPLIED") {
        rawExclusions.push({
          sourceOperationId: opId,
          position: { ...intent.position },
          reason: "OWNERSHIP_UNPROVEN",
        });
        continue;
      }
    }

    const effectiveOwnership = resInfo.ownershipEvidence ?? closureInfo?.ownershipEvidence;
    if (!isNonEmptyId(effectiveOwnership)) {
      rawExclusions.push({
        sourceOperationId: opId,
        position: { ...intent.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      continue;
    }

    appliedCandidates.push({
      sortKey: resInfo.commitIndex,
      record: {
        sourceOperationId: opId,
        position: { ...intent.position },
        before: intent.before,
        after: intent.after,
        ownershipEvidence: effectiveOwnership,
        appliedOrderIndex: 0,
        sourceOperation: {
          operationId: opId,
          position: { ...intent.position },
          before: intent.before,
          after: intent.after,
        },
      },
    });
  }

  // Sort by actual durable applied commit order (ascending) and assign dense appliedOrderIndex
  appliedCandidates.sort((a, b) => a.sortKey - b.sortKey);
  const appliedRecords: RecoverySourceAppliedRecord[] = [];
  const appliedBySourceOpId = new Map<string, RecoverySourceAppliedRecord>();

  for (let i = 0; i < appliedCandidates.length; i += 1) {
    const entry = appliedCandidates[i];
    if (entry === undefined) {
      continue;
    }
    const finalized: RecoverySourceAppliedRecord = {
      ...entry.record,
      appliedOrderIndex: i,
    };
    appliedRecords.push(finalized);
    appliedBySourceOpId.set(finalized.sourceOperationId, finalized);
  }

  return ok({
    sourceTaskId,
    worldId,
    principalId,
    kind,
    phase,
    ...(plan !== undefined ? { plan } : {}),
    ...(reconciliation !== undefined ? { reconciliation } : {}),
    appliedRecords,
    appliedBySourceOpId,
    journalExclusions: normalizeRecoveryExclusions(rawExclusions),
  });
}

/**
 * Plans a deterministic, reverse-applied-order `RECOVERY` BuildPlan from a terminal source
 * `BUILD` task's durable journal, a fresh region snapshot, trusted Policy/Capabilities,
 * and `WorldPort.verifyOwnership()` pre-screening.
 *
 * Guarantees:
 * - Zero world writes
 * - Excludes unresolved writes, missing/invalid ownership, same-block external edits,
 *   world conflicts, and unreadable/unavailable coordinates with deterministic deduplicated reasons
 * - Returns `{ status: "UNAVAILABLE", reason: RECOVERY_UNAVAILABLE }` when 0 candidates remain
 * - Includes ONLY verified recovery target coordinates in `plan.target` (mapped to `minecraft:air`)
 * - Orders `plan.operations` in strict reverse durable applied order
 */
export async function planRecoveryFromSourceTask(
  input: PlanRecoveryFromSourceInput,
): Promise<Result<PlanRecoveryResult>> {
  const {
    recoveryTaskId,
    canonicalWorldId,
    sourceEvents,
    currentSnapshot,
    policy: rawPolicy,
    capabilities: rawCapabilities,
    worldPort,
    signal,
    runWorldCall,
  } = input;

  if (!isNonEmptyId(recoveryTaskId)) {
    return errFrom("INVALID_INPUT", "recoveryTaskId must be a non-empty ID");
  }
  if (!isNonEmptyId(canonicalWorldId)) {
    return errFrom("INVALID_INPUT", "canonicalWorldId must be a non-empty ID");
  }
  if (signal.aborted) {
    return errFrom("CANCELLED", "Recovery planning aborted");
  }

  const policyRes = validatePolicy(rawPolicy, "policy");
  if (!policyRes.ok) {
    return policyRes;
  }
  const policy = policyRes.value;
  if (policy.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Trusted policy worldId "${policy.worldId}" does not match "${canonicalWorldId}"`,
    );
  }

  const capRes = validateWorldCapabilities(rawCapabilities, "capabilities");
  if (!capRes.ok) {
    return capRes;
  }
  const capabilities = capRes.value;
  const capPre = checkAdapterPreconditions(capabilities);
  if (!capPre.ok) {
    return capPre;
  }

  const snapRes = validateSnapshot(currentSnapshot, "currentSnapshot");
  if (!snapRes.ok) {
    return snapRes;
  }
  const snapshot = snapRes.value;
  if (snapshot.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Observed snapshot worldId "${snapshot.worldId}" does not match "${canonicalWorldId}"`,
    );
  }
  if (snapshot.hash !== computeSnapshotHash(snapshot)) {
    return errFrom(
      "INVALID_INPUT",
      "Observed snapshot hash does not match recomputed canonical SHA-256 digest",
    );
  }

  const extractedRes = extractRecoverySourceRecords(sourceEvents);
  if (!extractedRes.ok) {
    return extractedRes;
  }
  const source = extractedRes.value;

  if (source.sourceTaskId === recoveryTaskId) {
    return errFrom("INVALID_INPUT", "Recovery taskId must differ from sourceTaskId");
  }
  if (source.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Source task worldId "${source.worldId}" does not match "${canonicalWorldId}"`,
    );
  }
  if (source.kind !== "BUILD") {
    return errFrom(
      "UNSUPPORTED",
      `Recovery is only permitted for BUILD tasks (source task kind is "${source.kind}")`,
    );
  }
  if (!isTerminalTaskPhase(source.phase)) {
    return errFrom(
      "INVALID_INPUT",
      `Source task "${source.sourceTaskId}" is in non-terminal phase "${source.phase}" and cannot be recovered yet`,
    );
  }
  if (source.plan === undefined) {
    return ok({
      status: "UNAVAILABLE",
      recoveryExcluded: source.journalExclusions,
      reason: errFrom(
        "RECOVERY_UNAVAILABLE",
        `Source task "${source.sourceTaskId}" has no stored BuildPlan or recoverable writes`,
      ).error,
      sourceSummary: source,
    });
  }

  const planRegion = source.plan.region;
  if (!isRegionSubset(planRegion, policy.region)) {
    return errFrom(
      "OUT_OF_BOUNDS",
      "Source plan region is outside the current trusted policy region",
    );
  }
  const scaleCheck = checkRegionScaleLimits(planRegion, policy);
  if (!scaleCheck.ok) {
    return scaleCheck;
  }
  if (!isSameRegion(snapshot.region, planRegion)) {
    return errFrom(
      "WORLD_UNAVAILABLE",
      "Observed snapshot region does not match source BuildPlan region",
    );
  }

  const snapshotByPos = new Map<string, BlockId>();
  for (const cell of snapshot.cells) {
    snapshotByPos.set(positionKey(cell.position), cell.block);
  }

  const readableSet = new Set<BlockId>(capabilities.readableBlocks);
  const airReadable = readableSet.has(AIR_BLOCK_ID);

  // Process candidates in strict REVERSE durable applied order
  const reversedApplied = [...source.appliedRecords].reverse();
  const exclusions: RecoveryExclusion[] = [...source.journalExclusions];
  const selectedCandidates: RecoverySourceAppliedRecord[] = [];

  const invokeVerify = async (
    candidate: RecoverySourceAppliedRecord,
  ): Promise<Result<Readonly<{ owned: boolean }>>> => {
    const call = (callSignal: AbortSignal) =>
      worldPort.verifyOwnership(
        canonicalWorldId,
        structuredClone(candidate.sourceOperation),
        candidate.ownershipEvidence,
        callSignal,
      );
    if (runWorldCall !== undefined) {
      return runWorldCall(call, `verifyOwnership:${candidate.sourceOperationId}`);
    }
    return call(signal);
  };

  for (const candidate of reversedApplied) {
    if (signal.aborted) {
      return errFrom("CANCELLED", "Recovery planning cancelled during ownership pre-screening");
    }

    const posKey = positionKey(candidate.position);
    const currentBlock = snapshotByPos.get(posKey);
    if (currentBlock === undefined || !isPositionInRegion(candidate.position, policy.region)) {
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: "WORLD_UNAVAILABLE",
      });
      continue;
    }

    // Current block must match the exact block placed by the source task
    if (currentBlock !== candidate.after) {
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: "WORLD_CONFLICT",
      });
      continue;
    }

    // Adapter must be able to read both current placed block and air for verification
    if (!airReadable || !readableSet.has(candidate.after)) {
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: "WORLD_UNAVAILABLE",
      });
      continue;
    }

    // Verify ownership via WorldPort.verifyOwnership (never infer from block value alone!)
    let verifyRes: Result<Readonly<{ owned: boolean }>>;
    try {
      verifyRes = await invokeVerify(candidate);
    } catch {
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: "WORLD_UNAVAILABLE",
      });
      continue;
    }

    if (signal.aborted) {
      return errFrom("CANCELLED", "Recovery planning cancelled during ownership verification");
    }

    if (!verifyRes.ok) {
      if (verifyRes.error.code === "CANCELLED") {
        return verifyRes;
      }
      const exclReason: RecoveryExclusionReason =
        verifyRes.error.code === "WORLD_UNAVAILABLE" || verifyRes.error.code === "TIMEOUT"
          ? "WORLD_UNAVAILABLE"
          : "OWNERSHIP_UNPROVEN";
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: exclReason,
      });
      continue;
    }

    if (!verifyRes.value.owned) {
      exclusions.push({
        sourceOperationId: candidate.sourceOperationId,
        position: { ...candidate.position },
        reason: "OWNERSHIP_UNPROVEN",
      });
      continue;
    }

    selectedCandidates.push(candidate);
  }

  const normalizedExclusions = normalizeRecoveryExclusions(exclusions);

  if (selectedCandidates.length === 0) {
    return ok({
      status: "UNAVAILABLE",
      recoveryExcluded: normalizedExclusions,
      reason: errFrom(
        "RECOVERY_UNAVAILABLE",
        `No recoverable placements remain for source task "${source.sourceTaskId}" (${normalizedExclusions.length} excluded)`,
      ).error,
      sourceSummary: source,
    });
  }

  const changeCheck = checkChangeCountLimit(selectedCandidates.length, policy);
  if (!changeCheck.ok) {
    return changeCheck;
  }

  const operations: Operation[] = [];
  const targetCells: Cell[] = [];
  const recoveryGuardsByOperationId = new Map<string, RecoveryGuard>();

  for (const candidate of selectedCandidates) {
    const operationId = computeOperationId({
      kind: "RECOVERY",
      worldId: canonicalWorldId,
      taskId: recoveryTaskId,
      sourceOperationId: candidate.sourceOperationId,
      position: candidate.position,
      before: candidate.after,
      after: AIR_BLOCK_ID,
    });

    operations.push({
      operationId,
      sourceOperationId: candidate.sourceOperationId,
      position: { ...candidate.position },
      before: candidate.after,
      after: AIR_BLOCK_ID,
    });

    targetCells.push({
      position: { ...candidate.position },
      block: AIR_BLOCK_ID,
    });

    recoveryGuardsByOperationId.set(operationId, {
      sourceTaskId: source.sourceTaskId,
      sourceOperationId: candidate.sourceOperationId,
      ownershipEvidence: candidate.ownershipEvidence,
    });
  }

  const sortedTarget = sortCellsCanonical(targetCells);
  const planBody = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    kind: "RECOVERY" as const,
    taskId: recoveryTaskId,
    sourceTaskId: source.sourceTaskId,
    worldId: canonicalWorldId,
    region: {
      min: { ...planRegion.min },
      max: { ...planRegion.max },
    },
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    target: sortedTarget,
    operations,
  };

  const hash = computeBuildPlanHash(planBody);
  const plan: BuildPlan = {
    ...planBody,
    hash,
  };

  return ok({
    status: "AVAILABLE",
    plan,
    recoveryGuardsByOperationId,
    recoveryExcluded: normalizedExclusions,
    sourceSummary: source,
  });
}
