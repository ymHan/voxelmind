import {
  EVIDENCE_CONTRACT_VERSION,
  computeSnapshotHash,
  errFrom,
  isNonNegativeSafeInteger,
  isSameRegion,
  ok,
  positionKey,
  validateExecutionSummary,
  validateSnapshot,
  validateVerifiedObservation,
  verifyBuildPlanIntegrity,
  type BlockId,
  type BuildPlan,
  type DomainError,
  type ExecutionSummary,
  type JournalPort,
  type ObservationProvenanceVerifier,
  type ObservationReceipt,
  type Result,
  type Snapshot,
  type Vec3,
  type VerifiedObservation,
  type WorldPort,
  type WorldReadWithEvidenceResult,
} from "@voxelmind/shared";
import { type ExecutionSyncGate } from "./dispatch-gate.js";
import {
  type EvaluationHandoffPayload,
  type ExecutionBudgetView,
  type ExecutionCallScheduler,
} from "./executor.js";

export type EvaluationTraceEventKind =
  "EVALUATION_START" | "EVALUATION_READ_START" | "EVALUATION_READ_COMPLETE" | "EVALUATION_COMPUTED";

export type EvaluationTraceEvent = Readonly<{
  kind: EvaluationTraceEventKind;
  taskId: string;
  executionId: string;
  targetCellCount: number;
  mismatchCount?: number;
  unverifiedCount?: number;
}>;

export type TargetComparisonInput = Readonly<{
  plan: BuildPlan;
  canonicalWorldId: string;
  snapshot: Snapshot | undefined;
  observationReceipt?: ObservationReceipt;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  minObservedCommitSeq?: number;
  readError?: DomainError;
  excludedPositionKeys?: ReadonlySet<string>;
}>;

export type TargetComparisonResult = Readonly<{
  matchedCount: number;
  totalTargetCells: number;
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  observationTrusted: boolean;
  error?: DomainError;
}>;

export type EvaluateBuildPlanInput = Readonly<{
  handoff: EvaluationHandoffPayload;
  worldPort: WorldPort;
  journal: JournalPort;
  syncGate: ExecutionSyncGate;
  /**
   * Authoritative shared ExecutionBudgetContext started at REVALIDATING entry.
   * NEVER construct a brand-new budget from `handoff.remainingExecutionMs`.
   */
  budget: ExecutionBudgetView;
  scheduler?: ExecutionCallScheduler;
  signal: AbortSignal;
  nowIso: () => string;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  onTrace?: (event: EvaluationTraceEvent) => void;
}>;

export type BuildPlanEvaluationOutcome = Readonly<{
  terminalStatus: "COMPLETED" | "PARTIAL" | "FAILED" | "CANCELLED";
  summary: ExecutionSummary;
  error?: DomainError;
  verifiedObservation?: VerifiedObservation;
  observedSnapshot?: Snapshot;
  storeUncertain: boolean;
}>;

const DEFAULT_SCHEDULER: ExecutionCallScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, Math.max(0, Math.floor(delayMs)));
    timer.unref?.();
    return {
      cancel() {
        clearTimeout(timer);
      },
    };
  },
};

function compareYxz(a: Vec3, b: Vec3): number {
  if (a.y !== b.y) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  return a.z - b.z;
}

/**
 * Returns every target position in canonical ascending (y, x, z) order without duplicates.
 */
export function extractCanonicalTargetPositions(plan: BuildPlan): readonly Vec3[] {
  const seen = new Set<string>();
  const positions: Vec3[] = [];
  for (const cell of plan.target) {
    const key = positionKey(cell.position);
    if (!seen.has(key)) {
      seen.add(key);
      positions.push({ x: cell.position.x, y: cell.position.y, z: cell.position.z });
    }
  }
  positions.sort(compareYxz);
  return positions;
}

/**
 * Pure deterministic comparison of the ENTIRE approved `BuildPlan.target` against a
 * post-execution observed `Snapshot` (and optional ADR-0008 `ObservationReceipt`).
 *
 * Evaluates:
 * - Coordinates where writes were executed
 * - Coordinates that already matched and were omitted from `plan.operations`
 * - Explicit air coordinates (doorways, interiors)
 * - All target coordinates of 0-operation plans
 *
 * Guarantees:
 * - Disjoint, duplicate-free, canonical `(y, x, z)` sorted `targetMismatches` and `targetUnverified`
 * - Never trusts malformed, tampered, wrong-world, wrong-region, stale-commitSeq, or unverified observations
 */
export function compareTargetAgainstSnapshot(input: TargetComparisonInput): TargetComparisonResult {
  const {
    plan,
    canonicalWorldId,
    snapshot,
    observationReceipt,
    observationProvenanceVerifier,
    minObservedCommitSeq,
    readError,
    excludedPositionKeys,
  } = input;

  const canonicalPositions = extractCanonicalTargetPositions(plan);
  const totalTargetCells = canonicalPositions.length;

  const failAllUnverified = (error: DomainError): TargetComparisonResult => ({
    matchedCount: 0,
    totalTargetCells,
    targetMismatches: [],
    targetUnverified: canonicalPositions,
    observationTrusted: false,
    error,
  });

  const planIntegrity = verifyBuildPlanIntegrity(plan);
  if (!planIntegrity.ok) {
    return failAllUnverified(
      errFrom(
        "STALE_PLAN",
        `Stored BuildPlan failed integrity check: ${planIntegrity.error.message}`,
      ).error,
    );
  }
  if (plan.worldId !== canonicalWorldId) {
    return failAllUnverified(
      errFrom(
        "FORBIDDEN",
        `BuildPlan worldId "${plan.worldId}" does not match canonicalWorldId "${canonicalWorldId}"`,
      ).error,
    );
  }

  if (snapshot === undefined) {
    return failAllUnverified(
      readError ??
        errFrom("WORLD_UNAVAILABLE", "Post-execution world snapshot is unavailable for evaluation")
          .error,
    );
  }

  // Validate snapshot structure, non-duplication, completeness, and canonical SHA-256 hash
  const snapVal = validateSnapshot(snapshot, "evaluationSnapshot");
  if (!snapVal.ok) {
    return failAllUnverified(
      errFrom(
        "WORLD_UNAVAILABLE",
        `Post-execution snapshot failed structural validation: ${snapVal.error.message}`,
      ).error,
    );
  }
  const validSnap = snapVal.value;

  const recomputedHash = computeSnapshotHash({
    worldId: validSnap.worldId,
    region: validSnap.region,
    cells: validSnap.cells,
  });
  if (validSnap.hash !== recomputedHash) {
    return failAllUnverified(
      errFrom(
        "FORBIDDEN",
        "Post-execution snapshot hash does not match recomputed canonical SHA-256 digest",
      ).error,
    );
  }
  if (validSnap.worldId !== canonicalWorldId) {
    return failAllUnverified(
      errFrom(
        "FORBIDDEN",
        `Observed snapshot worldId "${validSnap.worldId}" does not match "${canonicalWorldId}"`,
      ).error,
    );
  }
  if (!isSameRegion(validSnap.region, plan.region)) {
    return failAllUnverified(
      errFrom(
        "WORLD_UNAVAILABLE",
        "Observed snapshot region does not cover the exact approved BuildPlan region",
      ).error,
    );
  }

  // Verify ADR-0008 ObservationReceipt & provenance when present
  if (observationReceipt !== undefined) {
    const voCheck = validateVerifiedObservation(
      { snapshot: validSnap, receipt: observationReceipt },
      "evaluationObservation",
    );
    if (!voCheck.ok) {
      return failAllUnverified(
        errFrom(
          "FORBIDDEN",
          `Post-execution observation receipt failed verification: ${voCheck.error.message}`,
        ).error,
      );
    }
    if (
      minObservedCommitSeq !== undefined &&
      observationReceipt.startedAfterCommitSeq < minObservedCommitSeq
    ) {
      return failAllUnverified(
        errFrom(
          "FORBIDDEN",
          `Post-execution observation startedAfterCommitSeq (${observationReceipt.startedAfterCommitSeq}) precedes execution commitSeq (${minObservedCommitSeq})`,
        ).error,
      );
    }
    if (observationProvenanceVerifier !== undefined) {
      const prov = observationProvenanceVerifier(observationReceipt);
      if (
        !prov.valid ||
        prov.worldId !== canonicalWorldId ||
        prov.observationId !== observationReceipt.observationId ||
        (observationReceipt.causalSeq !== undefined &&
          prov.causalSeq !== observationReceipt.causalSeq)
      ) {
        return failAllUnverified(
          errFrom(
            "FORBIDDEN",
            "Post-execution observation failed trusted adapter provenance verification",
          ).error,
        );
      }
    }
  }

  // Build observed block map and detect duplicate/invalid cells defensively
  const observedByPos = new Map<string, BlockId>();
  for (const cell of validSnap.cells) {
    const key = positionKey(cell.position);
    if (observedByPos.has(key)) {
      return failAllUnverified(
        errFrom("WORLD_UNAVAILABLE", `Observed snapshot contains duplicate position (${key})`)
          .error,
      );
    }
    observedByPos.set(key, cell.block);
  }

  const sortedTarget = [...plan.target].sort((a, b) => compareYxz(a.position, b.position));
  const targetMismatches: Vec3[] = [];
  const targetUnverified: Vec3[] = [];
  const seenKeys = new Set<string>();
  let matchedCount = 0;

  for (const targetCell of sortedTarget) {
    const key = positionKey(targetCell.position);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    const observedBlock = observedByPos.get(key);
    if (observedBlock === undefined) {
      targetUnverified.push({
        x: targetCell.position.x,
        y: targetCell.position.y,
        z: targetCell.position.z,
      });
    } else if (excludedPositionKeys?.has(key) === true) {
      // Coordinate was explicitly excluded during RECOVERY due to WORLD_CONFLICT or OWNERSHIP_UNPROVEN.
      // Never count as matched/completed, and keep distinct from unexpected mismatches of applied cells.
      continue;
    } else if (observedBlock !== targetCell.block) {
      targetMismatches.push({
        x: targetCell.position.x,
        y: targetCell.position.y,
        z: targetCell.position.z,
      });
    } else {
      matchedCount += 1;
    }
  }

  if (targetMismatches.length > 0 || targetUnverified.length > 0) {
    const error = errFrom(
      "VERIFICATION_FAILED",
      `Final target evaluation failed: ${targetMismatches.length} mismatch(es), ${targetUnverified.length} unverified cell(s) out of ${totalTargetCells}`,
    ).error;
    return {
      matchedCount,
      totalTargetCells,
      targetMismatches,
      targetUnverified,
      observationTrusted: true,
      error,
    };
  }

  return {
    matchedCount,
    totalTargetCells,
    targetMismatches: [],
    targetUnverified: [],
    observationTrusted: true,
  };
}

async function raceEvaluationRead<T>(params: {
  parentSignal: AbortSignal;
  timeoutMs: number;
  scheduler: ExecutionCallScheduler;
  invoke: (signal: AbortSignal) => Promise<Result<T>>;
  timeoutMessage: string;
  cancelledMessage: string;
  throwMessage: string;
}): Promise<Result<T>> {
  const {
    parentSignal,
    timeoutMs,
    scheduler,
    invoke,
    timeoutMessage,
    cancelledMessage,
    throwMessage,
  } = params;

  if (parentSignal.aborted) {
    return errFrom("CANCELLED", cancelledMessage);
  }
  if (timeoutMs <= 0) {
    return errFrom("TIMEOUT", timeoutMessage, true);
  }

  const callController = new AbortController();
  let didTimeout = false;
  let settled = false;
  let resolveFallback: ((kind: "TIMED_OUT" | "ABORTED") => void) | undefined;

  const fallbackPromise = new Promise<"TIMED_OUT" | "ABORTED">((resolve) => {
    resolveFallback = resolve;
  });

  const onParentAbort = (): void => {
    if (!callController.signal.aborted) {
      callController.abort(parentSignal.reason);
    }
    queueMicrotask(() => {
      if (!settled) {
        resolveFallback?.("ABORTED");
      }
    });
  };
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  const timerHandle = scheduler.setTimeout(() => {
    didTimeout = true;
    if (!callController.signal.aborted) {
      callController.abort(new Error("EVALUATION_CALL_TIMEOUT"));
    }
    queueMicrotask(() => {
      if (!settled) {
        resolveFallback?.("TIMED_OUT");
      }
    });
  }, timeoutMs);

  try {
    let callPromise: Promise<Result<T>>;
    try {
      callPromise = invoke(callController.signal);
    } catch {
      settled = true;
      return errFrom("WORLD_UNAVAILABLE", throwMessage);
    }

    // Absorb late rejections if timeout/cancel settles before an unresponsive adapter rejects
    callPromise.catch(() => undefined);

    const raced = await Promise.race([
      callPromise.then(
        (res) => ({ kind: "SETTLED" as const, res }),
        () => ({ kind: "THREW" as const }),
      ),
      fallbackPromise.then((fb) => ({ kind: fb })),
    ]);
    settled = true;

    if (raced.kind === "SETTLED") {
      if (parentSignal.aborted) {
        return errFrom("CANCELLED", cancelledMessage);
      }
      if (!raced.res.ok && didTimeout && raced.res.error.code === "CANCELLED") {
        return errFrom("TIMEOUT", timeoutMessage, true);
      }
      return raced.res;
    }

    if (raced.kind === "THREW") {
      if (parentSignal.aborted) {
        return errFrom("CANCELLED", cancelledMessage);
      }
      if (didTimeout) {
        return errFrom("TIMEOUT", timeoutMessage, true);
      }
      return errFrom("WORLD_UNAVAILABLE", throwMessage);
    }

    if (raced.kind === "TIMED_OUT") {
      return errFrom("TIMEOUT", timeoutMessage, true);
    }
    return errFrom("CANCELLED", cancelledMessage);
  } finally {
    settled = true;
    timerHandle.cancel();
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

function buildValidatedOutcome(params: {
  handoff: EvaluationHandoffPayload;
  terminalStatus: "COMPLETED" | "PARTIAL" | "FAILED" | "CANCELLED";
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  errors: readonly DomainError[];
  verifiedObservation?: VerifiedObservation;
  observedSnapshot?: Snapshot;
  storeUncertain: boolean;
}): Result<BuildPlanEvaluationOutcome> {
  const {
    handoff,
    terminalStatus,
    targetMismatches,
    targetUnverified,
    errors,
    verifiedObservation,
    observedSnapshot,
    storeUncertain,
  } = params;

  const candidate: ExecutionSummary = {
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    status: terminalStatus,
    confirmedApplied: [...handoff.confirmedApplied],
    confirmedNotApplied: [...handoff.confirmedNotApplied],
    notIssued: [...handoff.notIssued],
    unknown: [...handoff.unknown],
    targetMismatches: [...targetMismatches],
    targetUnverified: [...targetUnverified],
    recoveryExcluded: (handoff.recoveryExcluded ?? []).map((e) => ({
      sourceOperationId: e.sourceOperationId,
      position: { ...e.position },
      reason: e.reason,
    })),
    errors: [...errors],
  };

  const validated = validateExecutionSummary(candidate, "evaluationSummary");
  if (!validated.ok) {
    return validated;
  }

  return ok({
    terminalStatus,
    summary: validated.value,
    ...(errors[0] !== undefined ? { error: errors[0] } : {}),
    ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
    ...(observedSnapshot !== undefined ? { observedSnapshot } : {}),
    storeUncertain,
  });
}

function checkEvaluationGuards(params: {
  syncGate: ExecutionSyncGate;
  budget: ExecutionBudgetView;
  taskId: string;
  executionId: string;
  signal: AbortSignal;
}): Result<true> {
  const { syncGate, budget, taskId, executionId, signal } = params;

  if (syncGate.isShuttingDown()) {
    return errFrom("WORLD_UNAVAILABLE", "Service is shutting down during final evaluation");
  }
  if (!syncGate.isExecutorOwner(taskId, executionId)) {
    return errFrom("FORBIDDEN", "Executor lost ownership during final evaluation");
  }
  if (syncGate.getActiveExecutionId(taskId) !== executionId) {
    return errFrom("FORBIDDEN", "Active executionId mismatch during final evaluation");
  }
  if (syncGate.isCancelled() || signal.aborted) {
    return errFrom("CANCELLED", "Execution cancelled during final evaluation");
  }
  const phase = syncGate.getCurrentPhase();
  if (phase !== "EVALUATING") {
    const code = phase === "CANCELLING" || phase === "CANCELLED" ? "CANCELLED" : "INVALID_INPUT";
    return errFrom(
      code,
      `Task phase is "${phase}" during final evaluation (expected "EVALUATING")`,
    );
  }
  if (budget.isExhausted() || syncGate.isBudgetExhausted()) {
    return errFrom("TIMEOUT", "Execution time budget exhausted during final evaluation");
  }
  if (!syncGate.isJournalHealthySync()) {
    return errFrom("JOURNAL_ERROR", "Journal store is not READY during final evaluation");
  }
  const lockRes = syncGate.verifyLockHeldSync();
  if (!lockRes.ok) {
    return lockRes;
  }
  const policyRes = syncGate.checkCurrentPolicySync();
  if (!policyRes.ok) {
    return policyRes;
  }

  return ok(true);
}

/**
 * Product post-execution target evaluator (M2 09/12, FR-09, AT-01).
 *
 * Guarantees:
 * - Strictly read-only (0 WorldPort.apply calls)
 * - Uses the shared monotonic ExecutionBudgetContext started at REVALIDATING entry
 *   (per-call timeout = min(maxCallMs, remainingExecutionMs))
 * - Re-observes the ENTIRE approved `BuildPlan.region` after execution completes
 * - Evaluates EVERY cell in `BuildPlan.target` (written blocks, pre-matched blocks,
 *   explicit air cells, and all cells of 0-op plans)
 * - Permits `COMPLETED` ONLY when all target cells match, 0 mismatches, 0 unverified,
 *   0 unresolved/unknown/failed writes, 0 quarantine causes, within deadline, and
 *   no cancellation/policy change occurred
 */
export async function evaluateBuildPlanAfterExecution(
  input: EvaluateBuildPlanInput,
): Promise<Result<BuildPlanEvaluationOutcome>> {
  const {
    handoff,
    worldPort,
    journal,
    syncGate,
    budget,
    signal,
    observationProvenanceVerifier,
    onTrace,
  } = input;
  const scheduler = input.scheduler ?? DEFAULT_SCHEDULER;

  const immutablePlan = structuredClone(handoff.plan);
  const allTargetPositions = extractCanonicalTargetPositions(immutablePlan);
  const hasAppliedOrUnknown = handoff.confirmedApplied.length > 0 || handoff.unknown.length > 0;

  const makeNonCompleted = (
    error: DomainError,
    opts?: Readonly<{
      targetMismatches?: readonly Vec3[];
      targetUnverified?: readonly Vec3[];
      verifiedObservation?: VerifiedObservation;
      observedSnapshot?: Snapshot;
      storeUncertain?: boolean;
    }>,
  ): Result<BuildPlanEvaluationOutcome> => {
    const terminalStatus: "PARTIAL" | "FAILED" | "CANCELLED" = hasAppliedOrUnknown
      ? "PARTIAL"
      : error.code === "CANCELLED"
        ? "CANCELLED"
        : "FAILED";
    return buildValidatedOutcome({
      handoff,
      terminalStatus,
      targetMismatches: opts?.targetMismatches ?? [],
      targetUnverified: opts?.targetUnverified ?? allTargetPositions,
      errors: [error],
      ...(opts?.verifiedObservation !== undefined
        ? { verifiedObservation: opts.verifiedObservation }
        : {}),
      ...(opts?.observedSnapshot !== undefined ? { observedSnapshot: opts.observedSnapshot } : {}),
      storeUncertain: opts?.storeUncertain ?? error.code === "JOURNAL_ERROR",
    });
  };

  onTrace?.({
    kind: "EVALUATION_START",
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    targetCellCount: allTargetPositions.length,
  });

  // 1. Validate plan integrity and binding
  const planIntegrity = verifyBuildPlanIntegrity(immutablePlan);
  if (!planIntegrity.ok) {
    return makeNonCompleted(
      errFrom(
        "STALE_PLAN",
        `Stored BuildPlan failed integrity check: ${planIntegrity.error.message}`,
      ).error,
    );
  }
  if (
    immutablePlan.taskId !== handoff.taskId ||
    immutablePlan.worldId !== handoff.canonicalWorldId
  ) {
    return makeNonCompleted(
      errFrom("STALE_PLAN", "Evaluation handoff BuildPlan taskId/worldId mismatch").error,
    );
  }

  // 2. Pre-read runtime, cancellation, budget, lock, journal, and policy guards
  const preGuard = checkEvaluationGuards({
    syncGate,
    budget,
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    signal,
  });
  if (!preGuard.ok) {
    return makeNonCompleted(preGuard.error);
  }

  const recoveryExcluded = handoff.recoveryExcluded ?? [];
  const excludedPositionKeys = new Set<string>(
    recoveryExcluded.map((entry) => positionKey(entry.position)),
  );
  const isRecoveryWithExclusionsOnly =
    immutablePlan.kind === "RECOVERY" &&
    recoveryExcluded.length > 0 &&
    handoff.unknown.length === 0;

  // Must have 0 unresolved writes or quarantine causes to complete.
  // For RECOVERY plans with individual excluded coordinates (WORLD_CONFLICT / OWNERSHIP_UNPROVEN),
  // STILL perform post-execution observation to verify every applied coordinate became air,
  // while strictly forbidding COMPLETED!
  if (
    handoff.unknown.length > 0 ||
    (!isRecoveryWithExclusionsOnly &&
      (handoff.confirmedNotApplied.length > 0 || handoff.notIssued.length > 0))
  ) {
    return makeNonCompleted(
      errFrom(
        "VERIFICATION_FAILED",
        "Cannot mark COMPLETED when unresolved, not-applied, or not-issued writes exist",
      ).error,
    );
  }

  const preQuarantine = await journal.listQuarantined(handoff.canonicalWorldId);
  if (!preQuarantine.ok) {
    return makeNonCompleted(preQuarantine.error, {
      storeUncertain: preQuarantine.error.code === "JOURNAL_ERROR",
    });
  }
  if (preQuarantine.value.length > 0) {
    return makeNonCompleted(
      errFrom(
        "WORLD_QUARANTINED",
        `World "${handoff.canonicalWorldId}" has active quarantine causes during evaluation`,
      ).error,
    );
  }

  const commitSeqRes = await journal.getCommitSeq(handoff.canonicalWorldId);
  if (!commitSeqRes.ok) {
    return makeNonCompleted(commitSeqRes.error, {
      storeUncertain: commitSeqRes.error.code === "JOURNAL_ERROR",
    });
  }
  const startedAfterCommitSeq = commitSeqRes.value;
  if (!isNonNegativeSafeInteger(startedAfterCommitSeq)) {
    return makeNonCompleted(
      errFrom("JOURNAL_ERROR", "Journal returned invalid commitSeq before evaluation read").error,
      { storeUncertain: true },
    );
  }

  // 3. Enforce per-call timeout = min(maxCallMs, remainingExecutionMs) on shared monotonic budget
  const callTimeoutMs = budget.nextCallTimeoutMs();
  if (budget.isExhausted() || callTimeoutMs <= 0) {
    return makeNonCompleted(
      errFrom("TIMEOUT", "Execution time budget exhausted before final target observation").error,
    );
  }

  onTrace?.({
    kind: "EVALUATION_READ_START",
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    targetCellCount: allTargetPositions.length,
  });

  // 4. Perform fresh post-execution observation via WorldPort (readWithEvidence preferred, fallback read)
  let observedSnapshot: Snapshot | undefined;
  let observationReceipt: ObservationReceipt | undefined;
  let verifiedObservation: VerifiedObservation | undefined;

  if (typeof worldPort.readWithEvidence === "function") {
    const readWithEvidence = worldPort.readWithEvidence.bind(worldPort);
    const readRes = await raceEvaluationRead<WorldReadWithEvidenceResult>({
      parentSignal: signal,
      timeoutMs: callTimeoutMs,
      scheduler,
      invoke: (callSignal) =>
        readWithEvidence(handoff.canonicalWorldId, immutablePlan.region, callSignal),
      timeoutMessage: `Final target observation exceeded call timeout (${callTimeoutMs}ms)`,
      cancelledMessage: "Final target observation cancelled",
      throwMessage: "WorldPort threw an unexpected error during final target observation",
    });
    if (!readRes.ok) {
      return makeNonCompleted(readRes.error);
    }
    const raw = readRes.value;
    observedSnapshot = raw.snapshot;
    observationReceipt = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: raw.observationId,
      worldId: raw.snapshot.worldId,
      region: raw.snapshot.region,
      snapshotHash: raw.snapshot.hash,
      startedAt: raw.startedAt,
      observedAt: raw.snapshot.observedAt,
      startedAfterCommitSeq,
      adapterProvenance: raw.adapterProvenance,
      ...(raw.causalSeq !== undefined ? { causalSeq: raw.causalSeq } : {}),
    };
  } else {
    const readRes = await raceEvaluationRead<Snapshot>({
      parentSignal: signal,
      timeoutMs: callTimeoutMs,
      scheduler,
      invoke: (callSignal) =>
        worldPort.read(handoff.canonicalWorldId, immutablePlan.region, callSignal),
      timeoutMessage: `Final target observation exceeded call timeout (${callTimeoutMs}ms)`,
      cancelledMessage: "Final target observation cancelled",
      throwMessage: "WorldPort threw an unexpected error during final target observation",
    });
    if (!readRes.ok) {
      return makeNonCompleted(readRes.error);
    }
    observedSnapshot = readRes.value;
  }

  onTrace?.({
    kind: "EVALUATION_READ_COMPLETE",
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    targetCellCount: allTargetPositions.length,
  });

  // 5. Post-read guards (catches cancellation, deadline, policy change, or lock loss during read!)
  const postReadGuard = checkEvaluationGuards({
    syncGate,
    budget,
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    signal,
  });
  if (!postReadGuard.ok) {
    return makeNonCompleted(postReadGuard.error, {
      ...(observedSnapshot !== undefined ? { observedSnapshot } : {}),
    });
  }

  // 6. Compare ENTIRE BuildPlan.target deterministically against post-execution snapshot
  const comparison = compareTargetAgainstSnapshot({
    plan: immutablePlan,
    canonicalWorldId: handoff.canonicalWorldId,
    snapshot: observedSnapshot,
    ...(observationReceipt !== undefined ? { observationReceipt } : {}),
    ...(observationProvenanceVerifier !== undefined ? { observationProvenanceVerifier } : {}),
    minObservedCommitSeq: startedAfterCommitSeq,
    ...(excludedPositionKeys.size > 0 ? { excludedPositionKeys } : {}),
  });

  if (observationReceipt !== undefined && comparison.observationTrusted) {
    const voCheck = validateVerifiedObservation({
      snapshot: observedSnapshot,
      receipt: observationReceipt,
    });
    if (voCheck.ok) {
      verifiedObservation = voCheck.value;
    }
  }

  onTrace?.({
    kind: "EVALUATION_COMPUTED",
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    targetCellCount: comparison.totalTargetCells,
    mismatchCount: comparison.targetMismatches.length,
    unverifiedCount: comparison.targetUnverified.length,
  });

  // 7. Re-check deadline, cancellation, policy, and quarantine AFTER evaluation computation!
  const postComputeGuard = checkEvaluationGuards({
    syncGate,
    budget,
    taskId: handoff.taskId,
    executionId: handoff.executionId,
    signal,
  });
  if (!postComputeGuard.ok) {
    return makeNonCompleted(postComputeGuard.error, {
      targetMismatches: comparison.targetMismatches,
      targetUnverified:
        comparison.targetUnverified.length > 0
          ? comparison.targetUnverified
          : postComputeGuard.error.code === "TIMEOUT" || postComputeGuard.error.code === "CANCELLED"
            ? []
            : allTargetPositions,
      ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
      observedSnapshot,
    });
  }

  const postQuarantine = await journal.listQuarantined(handoff.canonicalWorldId);
  if (!postQuarantine.ok) {
    return makeNonCompleted(postQuarantine.error, {
      targetMismatches: comparison.targetMismatches,
      targetUnverified: comparison.targetUnverified,
      observedSnapshot,
      storeUncertain: postQuarantine.error.code === "JOURNAL_ERROR",
    });
  }
  if (postQuarantine.value.length > 0) {
    return makeNonCompleted(
      errFrom(
        "WORLD_QUARANTINED",
        `World "${handoff.canonicalWorldId}" became quarantined before completing evaluation`,
      ).error,
      {
        targetMismatches: comparison.targetMismatches,
        targetUnverified: comparison.targetUnverified,
        observedSnapshot,
      },
    );
  }

  // 8. Final status decision: COMPLETED ONLY when 0 mismatches, 0 unverified, 0 exclusions, and trusted observation!
  if (
    !comparison.observationTrusted ||
    comparison.error !== undefined ||
    comparison.targetMismatches.length > 0 ||
    comparison.targetUnverified.length > 0
  ) {
    const errToReport =
      comparison.error ??
      errFrom("VERIFICATION_FAILED", "Final target evaluation did not verify all target cells")
        .error;
    return makeNonCompleted(errToReport, {
      targetMismatches: comparison.targetMismatches,
      targetUnverified: comparison.targetUnverified,
      ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
      observedSnapshot,
    });
  }

  if (recoveryExcluded.length > 0) {
    const firstReason = recoveryExcluded[0]?.reason ?? "OWNERSHIP_UNPROVEN";
    const exclusionCode = firstReason === "UNRESOLVED_WRITE" ? "WRITE_UNKNOWN" : firstReason;
    const exclusionErr = errFrom(
      exclusionCode,
      `Recovery excluded ${recoveryExcluded.length} coordinate(s) due to ${firstReason}; cannot mark COMPLETED`,
    ).error;
    return makeNonCompleted(exclusionErr, {
      targetMismatches: [],
      targetUnverified: [],
      ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
      observedSnapshot,
    });
  }

  return buildValidatedOutcome({
    handoff,
    terminalStatus: "COMPLETED",
    targetMismatches: [],
    targetUnverified: [],
    errors: [],
    ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
    observedSnapshot,
    storeUncertain: false,
  });
}
