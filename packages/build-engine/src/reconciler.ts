import { randomUUID } from "node:crypto";
import {
  EVIDENCE_CONTRACT_VERSION,
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  ok,
  positionKey,
  validateClosedWrite,
  validateReconciliation,
  validateVerifiedObservation,
  validateWriteResolution,
  type BuildPlan,
  type ClosedWrite,
  type ClosureProofVerifier,
  type DomainError,
  type JournalEvent,
  type JournalPort,
  type ObservationProvenanceVerifier,
  type ObservationReceipt,
  type Policy,
  type QuarantinedWriteRef,
  type Reconciliation,
  type ReconciliationWrite,
  type RecoveryExclusion,
  type Region,
  type Result,
  type Snapshot,
  type Vec3,
  type VerifiedObservation,
  type WorldPort,
  type WorldReadWithEvidenceResult,
  type WriteIntentJournalPayload,
  type WriteResolution,
} from "@voxelmind/shared";
import { compareTargetAgainstSnapshot, extractCanonicalTargetPositions } from "./evaluator.js";

/**
 * Minimal strictly read-only reconciliation budget contract matching
 * `@voxelmind/agent-core`'s `ReconciliationBudgetContext` (30s total / 10s per call).
 */
export interface ReconciliationBudgetRunner {
  readonly mode: "READ_ONLY_RECONCILIATION";
  readonly allowWorldWrites: false;
  elapsedMs(): number;
  remainingMs(): number;
  nextCallTimeoutMs(): number;
  isExhausted(): boolean;
  runReadCall<T>(
    operation: (signal: AbortSignal) => Promise<Result<T>>,
    options?: Readonly<{
      parentSignal?: AbortSignal;
      label?: string;
    }>,
  ): Promise<Result<T>>;
}

export type ReconciliationTraceEventKind =
  | "RECONCILE_START"
  | "RESOLVE_WRITE_START"
  | "RESOLVE_WRITE_COMPLETE"
  | "CLOSURE_VERIFIED_BEFORE_COMMIT"
  | "CLOSURE_VERIFIED_DURABLE"
  | "REOBSERVE_BEFORE_START"
  | "REOBSERVE_COMPLETE"
  | "RELEASE_QUARANTINE_BEFORE_COMMIT"
  | "RELEASE_QUARANTINE_DURABLE"
  | "RECONCILIATION_RECORD_DURABLE";

export type ReconciliationTraceEvent = Readonly<{
  kind: ReconciliationTraceEventKind;
  worldId: string;
  taskId?: string;
  operationId?: string;
  commitSeq?: number;
}>;

export type ReconcileTaskStateInput = Readonly<{
  taskId: string;
  canonicalWorldId: string;
  journal: JournalPort;
  worldPort: WorldPort;
  policy: Policy;
  budget: ReconciliationBudgetRunner;
  signal?: AbortSignal;
  nowIso: () => string;
  closureProofVerifier?: ClosureProofVerifier;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  persistReconciliation?: boolean;
  onTrace?: (event: ReconciliationTraceEvent) => void;
}>;

export type TaskReconciliationResult = Readonly<{
  taskId: string;
  reconciliation: Reconciliation;
  verifiedClosedWrites: readonly ClosedWrite[];
  verifiedObservation?: VerifiedObservation;
  observedSnapshot?: Snapshot;
  persistedRevision?: number;
  persistedSequence?: number;
}>;

export type ReconcileWorldQuarantineInput = Readonly<{
  canonicalWorldId: string;
  journal: JournalPort;
  worldPort: WorldPort;
  policy: Policy;
  budget: ReconciliationBudgetRunner;
  signal?: AbortSignal;
  nowIso: () => string;
  closureProofVerifier?: ClosureProofVerifier;
  observationProvenanceVerifier?: ObservationProvenanceVerifier;
  persistTaskReconciliations?: boolean;
  onTrace?: (event: ReconciliationTraceEvent) => void;
}>;

export type WorldQuarantineReconciliationResult = Readonly<{
  worldId: string;
  released: boolean;
  alreadyAvailable: boolean;
  initialQuarantinedCount: number;
  remainingQuarantined: readonly QuarantinedWriteRef[];
  closedWrites: readonly ClosedWrite[];
  verifiedObservations: readonly VerifiedObservation[];
  taskReconciliations: readonly Readonly<{ taskId: string; reconciliation: Reconciliation }>[];
  errors: readonly DomainError[];
}>;

interface ExtractedTaskWriteState {
  readonly taskId: string;
  readonly worldId: string;
  readonly plan?: BuildPlan;
  readonly intentsByOpId: ReadonlyMap<string, WriteIntentJournalPayload>;
  readonly unresolvedOpIds: readonly string[];
  readonly appliedWithEvidenceOpIds: ReadonlySet<string>;
  readonly appliedWithoutEvidenceOpIds: ReadonlySet<string>;
  readonly persistedClosuresByOpId: ReadonlyMap<
    string,
    Readonly<{ closureCommitSeq: number; closed: ClosedWrite }>
  >;
}

function extractTaskWriteState(
  taskId: string,
  events: readonly JournalEvent[],
): Result<ExtractedTaskWriteState> {
  if (events.length === 0) {
    return errFrom("JOURNAL_ERROR", `Task "${taskId}" has 0 journal events`);
  }
  const first = events[0];
  if (first === undefined || first.kind !== "TASK" || first.payload.eventType !== "REGISTERED") {
    return errFrom("JOURNAL_ERROR", `Task "${taskId}" does not begin with REGISTERED event`);
  }

  let plan: BuildPlan | undefined;
  const intentsByOpId = new Map<string, WriteIntentJournalPayload>();
  const resolvedOutcomes = new Map<
    string,
    Readonly<{
      outcome: "APPLIED" | "NOT_APPLIED" | "NOT_ISSUED" | "UNKNOWN";
      hasOwnership: boolean;
    }>
  >();
  const persistedClosuresByOpId = new Map<
    string,
    Readonly<{ closureCommitSeq: number; closed: ClosedWrite }>
  >();

  for (const ev of events) {
    if (ev.kind === "PLAN") {
      plan = ev.payload.plan;
    } else if (ev.kind === "WRITE_INTENT") {
      intentsByOpId.set(ev.payload.operationId, ev.payload);
    } else if (ev.kind === "WRITE_RESULT") {
      resolvedOutcomes.set(ev.payload.operationId, {
        outcome: ev.payload.outcome,
        hasOwnership:
          ev.payload.outcome === "APPLIED" &&
          typeof ev.payload.ownershipEvidence === "string" &&
          ev.payload.ownershipEvidence.length > 0,
      });
    } else if (ev.kind === "CLOSURE_VERIFIED") {
      persistedClosuresByOpId.set(ev.payload.operationId, {
        closureCommitSeq: ev.payload.closureCommitSeq,
        closed: ev.payload.closed,
      });
    }
  }

  const unresolvedOpIds: string[] = [];
  const appliedWithEvidenceOpIds = new Set<string>();
  const appliedWithoutEvidenceOpIds = new Set<string>();

  for (const opId of intentsByOpId.keys()) {
    const res = resolvedOutcomes.get(opId);
    if (res === undefined || res.outcome === "UNKNOWN") {
      unresolvedOpIds.push(opId);
    } else if (res.outcome === "APPLIED") {
      if (res.hasOwnership) {
        appliedWithEvidenceOpIds.add(opId);
      } else {
        appliedWithoutEvidenceOpIds.add(opId);
      }
    }
  }

  return ok({
    taskId,
    worldId: first.payload.worldId,
    ...(plan !== undefined ? { plan } : {}),
    intentsByOpId,
    unresolvedOpIds,
    appliedWithEvidenceOpIds,
    appliedWithoutEvidenceOpIds,
    persistedClosuresByOpId,
  });
}

function verifyClosedWriteAuthenticity(params: {
  closed: ClosedWrite;
  canonicalWorldId: string;
  expectedOperationId: string;
  closureProofVerifier?: ClosureProofVerifier;
  requireVerifier: boolean;
}): Result<ClosedWrite> {
  const { closed, canonicalWorldId, expectedOperationId, closureProofVerifier, requireVerifier } =
    params;

  const structRes = validateClosedWrite(closed, "closedWrite");
  if (!structRes.ok) {
    return structRes;
  }
  const validClosed = structRes.value;

  if (validClosed.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `ClosedWrite worldId "${validClosed.worldId}" does not match "${canonicalWorldId}"`,
    );
  }
  if (validClosed.operationId !== expectedOperationId) {
    return errFrom(
      "FORBIDDEN",
      `ClosedWrite operationId "${validClosed.operationId}" does not match "${expectedOperationId}"`,
    );
  }

  if (closureProofVerifier === undefined) {
    if (requireVerifier) {
      return errFrom(
        "FORBIDDEN",
        "Cannot verify ClosedWrite for quarantine release without a trusted ClosureProofVerifier",
      );
    }
    return ok(validClosed);
  }

  const proof = closureProofVerifier(validClosed);
  if (
    !proof.valid ||
    proof.worldId !== canonicalWorldId ||
    proof.operationId !== expectedOperationId ||
    proof.closedAt !== validClosed.closedAt ||
    (validClosed.causalSeq !== undefined && proof.causalSeq !== validClosed.causalSeq)
  ) {
    return errFrom(
      "FORBIDDEN",
      `ClosureProofVerifier rejected ClosedWrite for operation "${expectedOperationId}"`,
    );
  }

  return ok(validClosed);
}

async function appendReconciliationWithRetry(params: {
  journal: JournalPort;
  taskId: string;
  reconciliation: Reconciliation;
  nowIso: () => string;
}): Promise<Result<Readonly<{ revision: number; sequence: number }>>> {
  const { journal, taskId, reconciliation, nowIso } = params;
  const eventId = `ev-reconcile-${randomUUID()}`;
  const at = nowIso();
  const MAX_RETRIES = 12;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const readRes = await journal.read(taskId);
    if (!readRes.ok) {
      return readRes;
    }
    const expectedRevision = readRes.value.length;
    const appendRes = await journal.append(taskId, expectedRevision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      at,
      kind: "RECONCILIATION",
      payload: {
        reconciliation,
      },
    });
    if (appendRes.ok) {
      return appendRes;
    }
    if (appendRes.error.code === "REVISION_CONFLICT") {
      continue;
    }
    return appendRes;
  }

  return errFrom(
    "REVISION_CONFLICT",
    `Unable to persist RECONCILIATION event on task "${taskId}" after retries`,
  );
}

function makeFallbackPosition(intent: WriteIntentJournalPayload | undefined): Vec3 {
  if (intent !== undefined) {
    return { x: intent.position.x, y: intent.position.y, z: intent.position.z };
  }
  return { x: 0, y: 0, z: 0 };
}

function dedupeRecoveryExclusions(
  items: readonly RecoveryExclusion[],
): readonly RecoveryExclusion[] {
  const seen = new Set<string>();
  const out: RecoveryExclusion[] = [];
  for (const item of items) {
    const key = `${item.sourceOperationId}\0${positionKey(item.position)}\0${item.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        sourceOperationId: item.sourceOperationId,
        position: { x: item.position.x, y: item.position.y, z: item.position.z },
        reason: item.reason,
      });
    }
  }
  return out;
}

/**
 * Performs strictly read-only post-execution / post-restart task reconciliation (M2 09/12, AT-04).
 *
 * Guarantees:
 * - Strictly read-only: NEVER invokes `WorldPort.apply()`
 * - Runs strictly within the dedicated 30s/10s `ReconciliationBudgetRunner`
 * - Independently tracks: current block state, past write outcome, processing closure,
 *   ownership evidence, and recovery exclusions (never infers ownership or closure from current blocks!)
 * - Persists a separate `RECONCILIATION` journal event WITHOUT modifying `SUMMARY` or `TaskPhase`
 *   (NEVER changes TIMEOUT / PARTIAL / FAILED / CANCELLED / INTERRUPTED into COMPLETED!)
 */
export async function reconcileTaskState(
  input: ReconcileTaskStateInput,
): Promise<Result<TaskReconciliationResult>> {
  const {
    taskId,
    canonicalWorldId,
    journal,
    worldPort,
    budget,
    signal,
    nowIso,
    closureProofVerifier,
    observationProvenanceVerifier,
    persistReconciliation = true,
    onTrace,
  } = input;

  if (budget.mode !== "READ_ONLY_RECONCILIATION" || budget.allowWorldWrites !== false) {
    return errFrom(
      "FORBIDDEN",
      "reconcileTaskState requires a strictly read-only ReconciliationBudgetContext",
    );
  }

  onTrace?.({ kind: "RECONCILE_START", worldId: canonicalWorldId, taskId });

  const eventsRes = await journal.read(taskId);
  if (!eventsRes.ok) {
    return eventsRes;
  }
  const stateRes = extractTaskWriteState(taskId, eventsRes.value);
  if (!stateRes.ok) {
    return stateRes;
  }
  const taskState = stateRes.value;
  if (taskState.worldId !== canonicalWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Task "${taskId}" belongs to world "${taskState.worldId}", not "${canonicalWorldId}"`,
    );
  }

  const writes: ReconciliationWrite[] = [];
  const verifiedClosedWrites: ClosedWrite[] = [];
  const recoveryExcluded: RecoveryExclusion[] = [];
  const errors: DomainError[] = [];

  // Record M2 10 recovery exclusions for applied writes lacking ownership evidence
  for (const opId of taskState.appliedWithoutEvidenceOpIds) {
    const intent = taskState.intentsByOpId.get(opId);
    if (intent !== undefined) {
      recoveryExcluded.push({
        sourceOperationId: opId,
        position: makeFallbackPosition(intent),
        reason: "OWNERSHIP_UNPROVEN",
      });
    }
  }

  // 1. Resolve every unresolved / UNKNOWN write (read-only WorldPort.resolve within 30s/10s budget)
  for (const opId of taskState.unresolvedOpIds) {
    const intent = taskState.intentsByOpId.get(opId);
    const pos = makeFallbackPosition(intent);

    onTrace?.({
      kind: "RESOLVE_WRITE_START",
      worldId: canonicalWorldId,
      taskId,
      operationId: opId,
    });

    const resolveRes = await budget.runReadCall<WriteResolution>(
      (callSig) => worldPort.resolve(canonicalWorldId, opId, callSig),
      {
        ...(signal !== undefined ? { parentSignal: signal } : {}),
        label: `resolve:${opId}`,
      },
    );

    onTrace?.({
      kind: "RESOLVE_WRITE_COMPLETE",
      worldId: canonicalWorldId,
      taskId,
      operationId: opId,
    });

    if (!resolveRes.ok) {
      errors.push(resolveRes.error);
      writes.push({
        operationId: opId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
      recoveryExcluded.push({
        sourceOperationId: opId,
        position: pos,
        reason: "UNRESOLVED_WRITE",
      });
      continue;
    }

    const validRes = validateWriteResolution(resolveRes.value, "writeResolution");
    if (!validRes.ok) {
      errors.push(validRes.error);
      writes.push({
        operationId: opId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
      recoveryExcluded.push({
        sourceOperationId: opId,
        position: pos,
        reason: "UNRESOLVED_WRITE",
      });
      continue;
    }

    const resolution = validRes.value;
    if (resolution.operationId !== opId) {
      const mismatchErr = errFrom(
        "FORBIDDEN",
        `WorldPort.resolve returned operationId "${resolution.operationId}" for requested "${opId}"`,
      ).error;
      errors.push(mismatchErr);
      writes.push({
        operationId: opId,
        processing: "UNKNOWN",
        outcome: "UNKNOWN",
      });
      recoveryExcluded.push({
        sourceOperationId: opId,
        position: pos,
        reason: "UNRESOLVED_WRITE",
      });
      continue;
    }

    if (resolution.processing === "CLOSED") {
      const authRes = verifyClosedWriteAuthenticity({
        closed: resolution,
        canonicalWorldId,
        expectedOperationId: opId,
        ...(closureProofVerifier !== undefined ? { closureProofVerifier } : {}),
        requireVerifier: false,
      });
      if (!authRes.ok) {
        errors.push(authRes.error);
        writes.push({
          operationId: opId,
          processing: "UNKNOWN",
          outcome: "UNKNOWN",
        });
        recoveryExcluded.push({
          sourceOperationId: opId,
          position: pos,
          reason: "UNRESOLVED_WRITE",
        });
        continue;
      }

      const verifiedClosed = authRes.value;
      verifiedClosedWrites.push(verifiedClosed);
      writes.push({
        operationId: opId,
        processing: "CLOSED",
        outcome: verifiedClosed.outcome,
      });

      // Closure is strictly distinct from ownership & recovery eligibility:
      // Even when CLOSED, if outcome is UNKNOWN or ownershipEvidence is missing, exclude from auto-recovery!
      if (
        verifiedClosed.outcome === "UNKNOWN" ||
        (verifiedClosed.outcome === "APPLIED" && verifiedClosed.ownershipEvidence === undefined)
      ) {
        recoveryExcluded.push({
          sourceOperationId: opId,
          position: pos,
          reason: "OWNERSHIP_UNPROVEN",
        });
      }
    } else {
      // PENDING or UNKNOWN processing -> still unresolved!
      writes.push({
        operationId: opId,
        processing: resolution.processing,
        outcome: "UNKNOWN",
      });
      recoveryExcluded.push({
        sourceOperationId: opId,
        position: pos,
        reason: "UNRESOLVED_WRITE",
      });
    }
  }

  // 2. Read-only observation of the full BuildPlan.target region (if a plan exists)
  let targetMismatches: readonly Vec3[] = [];
  let targetUnverified: readonly Vec3[] = [];
  let observedSnapshot: Snapshot | undefined;
  let verifiedObservation: VerifiedObservation | undefined;

  if (taskState.plan !== undefined) {
    const taskPlan = taskState.plan;
    const allTargetPositions = extractCanonicalTargetPositions(taskPlan);
    const commitSeqRes = await journal.getCommitSeq(canonicalWorldId);
    const startedAfterCommitSeq = commitSeqRes.ok ? commitSeqRes.value : 0;

    onTrace?.({
      kind: "REOBSERVE_BEFORE_START",
      worldId: canonicalWorldId,
      taskId,
      commitSeq: startedAfterCommitSeq,
    });

    let observationReceipt: ObservationReceipt | undefined;
    let readErr: DomainError | undefined;

    if (typeof worldPort.readWithEvidence === "function") {
      const readWithEvidence = worldPort.readWithEvidence.bind(worldPort);
      const obsRes = await budget.runReadCall<WorldReadWithEvidenceResult>(
        (callSig) => readWithEvidence(canonicalWorldId, taskPlan.region, callSig),
        {
          ...(signal !== undefined ? { parentSignal: signal } : {}),
          label: `reconcile-read:${taskId}`,
        },
      );
      if (obsRes.ok) {
        observedSnapshot = obsRes.value.snapshot;
        observationReceipt = {
          evidenceVersion: EVIDENCE_CONTRACT_VERSION,
          observationId: obsRes.value.observationId,
          worldId: obsRes.value.snapshot.worldId,
          region: obsRes.value.snapshot.region,
          snapshotHash: obsRes.value.snapshot.hash,
          startedAt: obsRes.value.startedAt,
          observedAt: obsRes.value.snapshot.observedAt,
          startedAfterCommitSeq,
          adapterProvenance: obsRes.value.adapterProvenance,
          ...(obsRes.value.causalSeq !== undefined ? { causalSeq: obsRes.value.causalSeq } : {}),
        };
      } else {
        readErr = obsRes.error;
      }
    } else {
      const obsRes = await budget.runReadCall<Snapshot>(
        (callSig) => worldPort.read(canonicalWorldId, taskPlan.region, callSig),
        {
          ...(signal !== undefined ? { parentSignal: signal } : {}),
          label: `reconcile-read:${taskId}`,
        },
      );
      if (obsRes.ok) {
        observedSnapshot = obsRes.value;
      } else {
        readErr = obsRes.error;
      }
    }

    onTrace?.({
      kind: "REOBSERVE_COMPLETE",
      worldId: canonicalWorldId,
      taskId,
      commitSeq: startedAfterCommitSeq,
    });

    if (readErr !== undefined) {
      errors.push(readErr);
      targetMismatches = [];
      targetUnverified = allTargetPositions;
    } else {
      const comp = compareTargetAgainstSnapshot({
        plan: taskState.plan,
        canonicalWorldId,
        snapshot: observedSnapshot,
        ...(observationReceipt !== undefined ? { observationReceipt } : {}),
        ...(observationProvenanceVerifier !== undefined ? { observationProvenanceVerifier } : {}),
      });
      targetMismatches = comp.targetMismatches;
      targetUnverified = comp.targetUnverified;
      if (!comp.observationTrusted && comp.error !== undefined) {
        errors.push(comp.error);
      }
      if (
        observedSnapshot !== undefined &&
        observationReceipt !== undefined &&
        comp.observationTrusted
      ) {
        const voCheck = validateVerifiedObservation({
          snapshot: observedSnapshot,
          receipt: observationReceipt,
        });
        if (voCheck.ok) {
          verifiedObservation = voCheck.value;
        }
      }
    }
  }

  const reconciliationCandidate: Reconciliation = {
    checkedAt: nowIso(),
    writes,
    targetMismatches,
    targetUnverified,
    recoveryExcluded: dedupeRecoveryExclusions(recoveryExcluded),
    errors,
  };

  const validReconciliation = validateReconciliation(reconciliationCandidate, "reconciliation");
  if (!validReconciliation.ok) {
    return validReconciliation;
  }

  let persistedRevision: number | undefined;
  let persistedSequence: number | undefined;
  if (persistReconciliation) {
    const appendRes = await appendReconciliationWithRetry({
      journal,
      taskId,
      reconciliation: validReconciliation.value,
      nowIso,
    });
    if (!appendRes.ok) {
      return appendRes;
    }
    persistedRevision = appendRes.value.revision;
    persistedSequence = appendRes.value.sequence;
    onTrace?.({
      kind: "RECONCILIATION_RECORD_DURABLE",
      worldId: canonicalWorldId,
      taskId,
    });
  }

  return ok({
    taskId,
    reconciliation: validReconciliation.value,
    verifiedClosedWrites,
    ...(verifiedObservation !== undefined ? { verifiedObservation } : {}),
    ...(observedSnapshot !== undefined ? { observedSnapshot } : {}),
    ...(persistedRevision !== undefined ? { persistedRevision } : {}),
    ...(persistedSequence !== undefined ? { persistedSequence } : {}),
  });
}

function buildCoveringRegions(
  causes: readonly Readonly<{ position: Vec3; planRegion?: Region }>[],
): readonly Region[] {
  const regions: Region[] = [];
  const seenKey = new Set<string>();

  for (const c of causes) {
    const r: Region =
      c.planRegion !== undefined
        ? c.planRegion
        : {
            min: { x: c.position.x, y: c.position.y, z: c.position.z },
            max: { x: c.position.x, y: c.position.y, z: c.position.z },
          };
    const key = `${r.min.x},${r.min.y},${r.min.z}:${r.max.x},${r.max.y},${r.max.z}`;
    if (!seenKey.has(key)) {
      seenKey.add(key);
      regions.push(r);
    }
  }
  return regions;
}

function observationCoversPosition(obs: VerifiedObservation, pos: Vec3): boolean {
  const key = positionKey(pos);
  return obs.snapshot.cells.some((c) => positionKey(c.position) === key);
}

/**
 * Product ADR-0008 / AT-10 8-step World Quarantine Release Orchestrator (M2 09/12).
 *
 * Strictly enforces ALL 9 ADR-0008 conditions inside a read-only 30s/10s reconciliation budget:
 * 1. Enumerate ALL active quarantine causes for `canonicalWorldId`
 * 2. Resolve EVERY cause via `WorldPort.resolve()`
 * 3. Verify `ClosedWrite` v2 bound to `(canonicalWorldId, operationId)` via `ClosureProofVerifier`
 * 4. Durably persist `CLOSURE_VERIFIED` (`commitSeq = C_i`) via `JournalPort.recordClosureVerified()`
 * 5. Capture `startedAfterCommitSeq >= max(C_i)` and re-observe ALL affected coordinates via `readWithEvidence()`
 * 6. Verify SHA-256 integrity, `ObservationProvenanceVerifier`, `startedAfterCommitSeq >= C_i`,
 *    and strict causal ordering (`obs.causalSeq > closure.causalSeq` when present)
 * 7. Re-check active quarantine causes for concurrent additions
 * 8. Commit single atomic `JournalPort.releaseQuarantine()`
 *
 * If ANY condition fails, keeps the world quarantined and returns exact diagnostic errors with 0 world writes.
 */
export async function reconcileAndReleaseWorldQuarantine(
  input: ReconcileWorldQuarantineInput,
): Promise<Result<WorldQuarantineReconciliationResult>> {
  const {
    canonicalWorldId,
    journal,
    worldPort,
    policy,
    budget,
    signal,
    nowIso,
    closureProofVerifier,
    observationProvenanceVerifier,
    persistTaskReconciliations = true,
    onTrace,
  } = input;

  if (budget.mode !== "READ_ONLY_RECONCILIATION" || budget.allowWorldWrites !== false) {
    return errFrom(
      "FORBIDDEN",
      "reconcileAndReleaseWorldQuarantine requires a strictly read-only ReconciliationBudgetContext",
    );
  }

  onTrace?.({ kind: "RECONCILE_START", worldId: canonicalWorldId });

  const errors: DomainError[] = [];
  const taskReconciliations: { taskId: string; reconciliation: Reconciliation }[] = [];

  // Step 1: Enumerate ALL current quarantine causes
  const initialQRes = await journal.listQuarantined(canonicalWorldId);
  if (!initialQRes.ok) {
    return initialQRes;
  }
  const initialCauses = initialQRes.value;
  if (initialCauses.length === 0) {
    return ok({
      worldId: canonicalWorldId,
      released: false,
      alreadyAvailable: true,
      initialQuarantinedCount: 0,
      remainingQuarantined: [],
      closedWrites: [],
      verifiedObservations: [],
      taskReconciliations: [],
      errors: [],
    });
  }

  const makeKeptQuarantineResult = async (
    closedWrites: readonly ClosedWrite[],
    verifiedObservations: readonly VerifiedObservation[],
  ): Promise<Result<WorldQuarantineReconciliationResult>> => {
    const remainingRes = await journal.listQuarantined(canonicalWorldId);
    const remaining = remainingRes.ok ? remainingRes.value : initialCauses;
    return ok({
      worldId: canonicalWorldId,
      released: false,
      alreadyAvailable: false,
      initialQuarantinedCount: initialCauses.length,
      remainingQuarantined: remaining,
      closedWrites,
      verifiedObservations,
      taskReconciliations,
      errors,
    });
  };

  // Fail closed if trusted verifiers or evidence-capable WorldPort are missing
  if (closureProofVerifier === undefined) {
    errors.push(
      errFrom("FORBIDDEN", "Missing trusted ClosureProofVerifier; keeping world quarantined").error,
    );
    return makeKeptQuarantineResult([], []);
  }
  if (observationProvenanceVerifier === undefined) {
    errors.push(
      errFrom(
        "FORBIDDEN",
        "Missing trusted ObservationProvenanceVerifier; keeping world quarantined",
      ).error,
    );
    return makeKeptQuarantineResult([], []);
  }
  if (typeof worldPort.readWithEvidence !== "function") {
    errors.push(
      errFrom(
        "UNSUPPORTED",
        "WorldPort does not support readWithEvidence() required by ADR-0008; keeping world quarantined",
      ).error,
    );
    return makeKeptQuarantineResult([], []);
  }

  // Load affected task write states to obtain exact coordinates & regions
  const affectedTaskIds = [...new Set(initialCauses.map((c) => c.taskId))].sort();
  const taskStates = new Map<string, ExtractedTaskWriteState>();
  for (const tid of affectedTaskIds) {
    const evsRes = await journal.read(tid);
    if (!evsRes.ok) {
      errors.push(evsRes.error);
      return makeKeptQuarantineResult([], []);
    }
    const stRes = extractTaskWriteState(tid, evsRes.value);
    if (!stRes.ok) {
      errors.push(stRes.error);
      return makeKeptQuarantineResult([], []);
    }
    taskStates.set(tid, stRes.value);
  }

  // Step 2, 3 & 4: Resolve EVERY quarantined cause, verify proof, and durably persist CLOSURE_VERIFIED!
  const verifiedClosedWrites: ClosedWrite[] = [];
  const closureRecords: {
    cause: QuarantinedWriteRef;
    closed: ClosedWrite;
    closureCommitSeq: number;
    position: Vec3;
    planRegion?: Region;
  }[] = [];

  for (const cause of initialCauses) {
    const taskState = taskStates.get(cause.taskId);
    const intent = taskState?.intentsByOpId.get(cause.operationId);
    if (intent === undefined) {
      errors.push(
        errFrom(
          "JOURNAL_ERROR",
          `Missing WRITE_INTENT metadata for quarantined operation "${cause.operationId}"`,
        ).error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, []);
    }

    // Reuse previously persisted CLOSURE_VERIFIED across restarts if still valid, else call resolve()
    let verifiedClosed: ClosedWrite | undefined;
    const alreadyPersisted = taskState?.persistedClosuresByOpId.get(cause.operationId);
    if (alreadyPersisted !== undefined) {
      const recheck = verifyClosedWriteAuthenticity({
        closed: alreadyPersisted.closed,
        canonicalWorldId,
        expectedOperationId: cause.operationId,
        closureProofVerifier,
        requireVerifier: true,
      });
      if (recheck.ok) {
        verifiedClosed = recheck.value;
      }
    }

    if (verifiedClosed === undefined) {
      onTrace?.({
        kind: "RESOLVE_WRITE_START",
        worldId: canonicalWorldId,
        taskId: cause.taskId,
        operationId: cause.operationId,
      });

      const resolveRes = await budget.runReadCall<WriteResolution>(
        (callSig) => worldPort.resolve(canonicalWorldId, cause.operationId, callSig),
        {
          ...(signal !== undefined ? { parentSignal: signal } : {}),
          label: `quarantine-resolve:${cause.operationId}`,
        },
      );

      onTrace?.({
        kind: "RESOLVE_WRITE_COMPLETE",
        worldId: canonicalWorldId,
        taskId: cause.taskId,
        operationId: cause.operationId,
      });

      if (!resolveRes.ok) {
        errors.push(resolveRes.error);
        return makeKeptQuarantineResult(verifiedClosedWrites, []);
      }

      const validRes = validateWriteResolution(resolveRes.value, "writeResolution");
      if (!validRes.ok) {
        errors.push(validRes.error);
        return makeKeptQuarantineResult(verifiedClosedWrites, []);
      }

      if (validRes.value.processing !== "CLOSED") {
        errors.push(
          errFrom(
            "WORLD_QUARANTINED",
            `Quarantined operation "${cause.operationId}" is still "${validRes.value.processing}" (not CLOSED)`,
          ).error,
        );
        return makeKeptQuarantineResult(verifiedClosedWrites, []);
      }

      const authRes = verifyClosedWriteAuthenticity({
        closed: validRes.value,
        canonicalWorldId,
        expectedOperationId: cause.operationId,
        closureProofVerifier,
        requireVerifier: true,
      });
      if (!authRes.ok) {
        errors.push(authRes.error);
        return makeKeptQuarantineResult(verifiedClosedWrites, []);
      }
      verifiedClosed = authRes.value;
    }

    onTrace?.({
      kind: "CLOSURE_VERIFIED_BEFORE_COMMIT",
      worldId: canonicalWorldId,
      taskId: cause.taskId,
      operationId: cause.operationId,
    });

    // Persist CLOSURE_VERIFIED durably (idempotent across restart if same digest was already committed!)
    const recordRes = await journal.recordClosureVerified({
      worldId: canonicalWorldId,
      closed: verifiedClosed,
    });
    if (!recordRes.ok) {
      errors.push(recordRes.error);
      return makeKeptQuarantineResult(verifiedClosedWrites, []);
    }

    onTrace?.({
      kind: "CLOSURE_VERIFIED_DURABLE",
      worldId: canonicalWorldId,
      taskId: cause.taskId,
      operationId: cause.operationId,
      commitSeq: recordRes.value.closureCommitSeq,
    });

    verifiedClosedWrites.push(verifiedClosed);
    closureRecords.push({
      cause,
      closed: verifiedClosed,
      closureCommitSeq: recordRes.value.closureCommitSeq,
      position: { ...intent.position },
      ...(taskState?.plan?.region !== undefined ? { planRegion: taskState.plan.region } : {}),
    });
  }

  // Step 5 & 6: Re-observe ALL affected coordinates strictly AFTER max(C_i) and verify provenance & causal order!
  const maxClosureCommitSeq = closureRecords.reduce(
    (max, item) => Math.max(max, item.closureCommitSeq),
    0,
  );
  const regionsToObserve = buildCoveringRegions(closureRecords);
  const verifiedObservations: VerifiedObservation[] = [];
  const readWithEvidence = worldPort.readWithEvidence.bind(worldPort);

  for (const region of regionsToObserve) {
    const commitSeqRes = await journal.getCommitSeq(canonicalWorldId);
    if (!commitSeqRes.ok) {
      errors.push(commitSeqRes.error);
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }
    const startedAfterCommitSeq = commitSeqRes.value;
    if (startedAfterCommitSeq < maxClosureCommitSeq) {
      errors.push(
        errFrom(
          "FORBIDDEN",
          `Current journal commitSeq (${startedAfterCommitSeq}) precedes maxClosureCommitSeq (${maxClosureCommitSeq})`,
        ).error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }

    onTrace?.({
      kind: "REOBSERVE_BEFORE_START",
      worldId: canonicalWorldId,
      commitSeq: startedAfterCommitSeq,
    });

    const obsRes = await budget.runReadCall<WorldReadWithEvidenceResult>(
      (callSig) => readWithEvidence(canonicalWorldId, region, callSig),
      {
        ...(signal !== undefined ? { parentSignal: signal } : {}),
        label: `quarantine-reobserve:${region.min.x},${region.min.y},${region.min.z}`,
      },
    );

    onTrace?.({
      kind: "REOBSERVE_COMPLETE",
      worldId: canonicalWorldId,
      commitSeq: startedAfterCommitSeq,
    });

    if (!obsRes.ok) {
      errors.push(obsRes.error);
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }

    const raw = obsRes.value;
    const receipt: ObservationReceipt = {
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

    const voCheck = validateVerifiedObservation({ snapshot: raw.snapshot, receipt }, "observation");
    if (!voCheck.ok) {
      errors.push(voCheck.error);
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }
    if (voCheck.value.snapshot.worldId !== canonicalWorldId) {
      errors.push(
        errFrom(
          "FORBIDDEN",
          `Re-observation worldId "${voCheck.value.snapshot.worldId}" does not match "${canonicalWorldId}"`,
        ).error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }

    const prov = observationProvenanceVerifier(voCheck.value.receipt);
    if (
      !prov.valid ||
      prov.worldId !== canonicalWorldId ||
      prov.observationId !== voCheck.value.receipt.observationId ||
      (voCheck.value.receipt.causalSeq !== undefined &&
        prov.causalSeq !== voCheck.value.receipt.causalSeq)
    ) {
      errors.push(
        errFrom("FORBIDDEN", "Post-closure re-observation failed trusted provenance verification")
          .error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }

    verifiedObservations.push(voCheck.value);
  }

  // Verify every quarantined cause's coordinate has a causally valid post-closure observation!
  for (const item of closureRecords) {
    const covered = verifiedObservations.some((obs) => {
      if (!observationCoversPosition(obs, item.position)) {
        return false;
      }
      if (obs.receipt.startedAfterCommitSeq < item.closureCommitSeq) {
        return false;
      }
      if (item.closed.causalSeq !== undefined && obs.receipt.causalSeq !== undefined) {
        if (obs.receipt.causalSeq <= item.closed.causalSeq) {
          return false;
        }
      }
      return true;
    });
    if (!covered) {
      errors.push(
        errFrom(
          "INVALID_INPUT",
          `Quarantined operation "${item.cause.operationId}" at (${positionKey(item.position)}) lacks a causally valid post-closure re-observation`,
        ).error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }
  }

  // Step 7: Re-check active quarantine causes right before commit (reject if any new cause appeared!)
  const preCommitQRes = await journal.listQuarantined(canonicalWorldId);
  if (!preCommitQRes.ok) {
    errors.push(preCommitQRes.error);
    return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
  }
  const initialOpIds = new Set(initialCauses.map((c) => c.operationId));
  for (const liveCause of preCommitQRes.value) {
    if (!initialOpIds.has(liveCause.operationId)) {
      errors.push(
        errFrom(
          "WORLD_QUARANTINED",
          `New quarantine cause "${liveCause.operationId}" appeared during reconciliation; keeping world quarantined`,
        ).error,
      );
      return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
    }
  }

  onTrace?.({
    kind: "RELEASE_QUARANTINE_BEFORE_COMMIT",
    worldId: canonicalWorldId,
  });

  // Step 8: Single atomic durable releaseQuarantine commit!
  const releaseRes = await journal.releaseQuarantine({
    worldId: canonicalWorldId,
    closed: verifiedClosedWrites,
    observations: verifiedObservations,
  });
  if (!releaseRes.ok) {
    errors.push(releaseRes.error);
    return makeKeptQuarantineResult(verifiedClosedWrites, verifiedObservations);
  }

  onTrace?.({
    kind: "RELEASE_QUARANTINE_DURABLE",
    worldId: canonicalWorldId,
  });

  // Optionally record read-only RECONCILIATION summaries on affected tasks WITHOUT touching original ExecutionSummary/phase
  if (persistTaskReconciliations) {
    for (const tid of affectedTaskIds) {
      const taskState = taskStates.get(tid);
      if (taskState === undefined) {
        continue;
      }
      const taskClosed = closureRecords.filter((c) => c.cause.taskId === tid).map((c) => c.closed);
      const writesForTask: ReconciliationWrite[] = taskClosed.map((cw) => ({
        operationId: cw.operationId,
        processing: "CLOSED",
        outcome: cw.outcome,
      }));
      const exclusionsForTask: RecoveryExclusion[] = [];
      for (const cw of taskClosed) {
        const intent = taskState.intentsByOpId.get(cw.operationId);
        if (
          intent !== undefined &&
          (cw.outcome === "UNKNOWN" ||
            (cw.outcome === "APPLIED" && cw.ownershipEvidence === undefined))
        ) {
          exclusionsForTask.push({
            sourceOperationId: cw.operationId,
            position: makeFallbackPosition(intent),
            reason: "OWNERSHIP_UNPROVEN",
          });
        }
      }

      let mismatches: readonly Vec3[] = [];
      let unverified: readonly Vec3[] = [];
      if (taskState.plan !== undefined) {
        const taskPlan = taskState.plan;
        const matchingObs = verifiedObservations.find(
          (obs) =>
            obs.snapshot.region.min.x === taskPlan.region.min.x &&
            obs.snapshot.region.min.y === taskPlan.region.min.y &&
            obs.snapshot.region.min.z === taskPlan.region.min.z &&
            obs.snapshot.region.max.x === taskPlan.region.max.x &&
            obs.snapshot.region.max.y === taskPlan.region.max.y &&
            obs.snapshot.region.max.z === taskPlan.region.max.z,
        );
        const comp = compareTargetAgainstSnapshot({
          plan: taskPlan,
          canonicalWorldId,
          snapshot: matchingObs?.snapshot,
          ...(matchingObs !== undefined ? { observationReceipt: matchingObs.receipt } : {}),
          observationProvenanceVerifier,
        });
        mismatches = comp.targetMismatches;
        unverified = comp.targetUnverified;
      }

      const recVal = validateReconciliation(
        {
          checkedAt: nowIso(),
          writes: writesForTask,
          targetMismatches: mismatches,
          targetUnverified: unverified,
          recoveryExcluded: dedupeRecoveryExclusions(exclusionsForTask),
          errors: [],
        },
        "reconciliation",
      );
      if (recVal.ok) {
        const persistRes = await appendReconciliationWithRetry({
          journal,
          taskId: tid,
          reconciliation: recVal.value,
          nowIso,
        });
        if (persistRes.ok) {
          taskReconciliations.push({ taskId: tid, reconciliation: recVal.value });
        }
      }
    }
  }

  // Verify final policy reference kept in scope (for future policy-scoped checks without unused lint)
  void policy;

  const afterQRes = await journal.listQuarantined(canonicalWorldId);
  return ok({
    worldId: canonicalWorldId,
    released: true,
    alreadyAvailable: false,
    initialQuarantinedCount: initialCauses.length,
    remainingQuarantined: afterQRes.ok ? afterQRes.value : [],
    closedWrites: verifiedClosedWrites,
    verifiedObservations,
    taskReconciliations,
    errors: [],
  });
}
