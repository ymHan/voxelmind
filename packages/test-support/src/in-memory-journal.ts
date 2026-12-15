import { createHash } from "node:crypto";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  canTransitionTaskPhase,
  computeSnapshotHash,
  doesApprovalMatchPlan,
  errFrom,
  isNonEmptyId,
  isNonTerminalTaskPhase,
  isPositionInRegion,
  ok,
  positionKey,
  validateJournalAppend,
  validateRecordClosureVerifiedInput,
  validateReleaseQuarantineInput,
  validateRevision,
  validateStartExecutionInput,
  validateTaskRegistration,
  type AppendEventResult,
  type Approval,
  type BuildPlan,
  type ClosedWrite,
  type ClosureProofVerifier,
  type JournalAppend,
  type JournalEvent,
  type JournalPort,
  type ObservationProvenanceVerifier,
  type QuarantinedWriteRef,
  type RecordClosureVerifiedInput,
  type RecordClosureVerifiedResult,
  type RegisterTaskResult,
  type ReleaseQuarantineInput,
  type ReleaseQuarantineResult,
  type Result,
  type StartExecutionInput,
  type StartExecutionResult,
  type TaskPhase,
  type TaskRegistration,
  type Vec3,
  type VerifiedObservation,
} from "@voxelmind/shared";
import { createTestClock, type SignalGate, type TestClock } from "./clock.js";
import { cloneVec3 } from "./fixtures/index.js";

export type JournalCommitFault = "FAIL_BEFORE_COMMIT" | "FAIL_AFTER_COMMIT_LOST_RESPONSE";

export interface InMemoryJournalOptions {
  readonly clock?: TestClock;
  readonly closureProofVerifier?: ClosureProofVerifier;
  readonly observationProvenanceVerifier?: ObservationProvenanceVerifier;
}

export type SeedQuarantinedWriteInput = Readonly<{
  taskId: string;
  worldId: string;
  executionId: string;
  operationId: string;
  position: Vec3;
  state: "MISSING_RESULT" | "UNKNOWN";
}>;

export interface InMemoryJournalControl {
  readonly clock: TestClock;
  setClosureProofVerifier(verifier: ClosureProofVerifier | undefined): void;
  setObservationProvenanceVerifier(verifier: ObservationProvenanceVerifier | undefined): void;
  injectNextRegisterFailure(fault: JournalCommitFault | undefined): void;
  injectNextStartExecutionFailure(fault: JournalCommitFault | undefined): void;
  setBeforeAppendGate(gate: SignalGate | undefined): void;
  setBeforeStartExecutionGate(gate: SignalGate | undefined): void;
  isApprovalConsumed(taskId: string, approvalId: string): boolean;
  getTaskPhase(taskId: string): TaskPhase | undefined;
  getTaskRevision(taskId: string): number | undefined;
  /**
   * Test-only fixture helper for multi-cause quarantine scenarios (ADR-0008 / AT-10 Scenario D)
   * without weakening the production WRITE_INTENT quarantine guard.
   */
  seedQuarantinedWrite(input: SeedQuarantinedWriteInput): void;
}

interface StoredApproval {
  readonly approvalId: string;
  readonly approval: Approval;
  consumed: boolean;
}

interface StoredIntent {
  readonly worldId: string;
  readonly executionId: string;
  readonly operationId: string;
  readonly position: Vec3;
  hasResult: boolean;
}

interface StoredTask {
  readonly taskId: string;
  readonly kind: "BUILD" | "RECOVERY";
  readonly worldId: string;
  readonly principalId: string;
  readonly sourceTaskId?: string;
  phase: TaskPhase;
  revision: number;
  sequence: number;
  executionId?: string;
  plan?: BuildPlan;
  readonly approvals: Map<string, StoredApproval>;
  readonly intents: Map<string, StoredIntent>;
  readonly eventIdIndex: Map<
    string,
    Readonly<{ digest: string; revision: number; sequence: number }>
  >;
  readonly events: JournalEvent[];
}

interface RegistrationEntry {
  readonly taskId: string;
  readonly revision: number;
  readonly kind: "BUILD" | "RECOVERY";
  readonly inputDigest: string;
}

interface VerifiedClosureRecord {
  readonly closureCommitSeq: number;
  readonly closed: ClosedWrite;
  readonly closedDigest: string;
  readonly revision: number;
  readonly sequence: number;
}

interface QuarantinedCause {
  readonly worldId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly position: Vec3;
  state: "MISSING_RESULT" | "UNKNOWN";
  verifiedClosure?: VerifiedClosureRecord;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${canonicalStringify(val)}`)
    .join(",")}}`;
}

function sha256Digest(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex");
}

function regKey(principalId: string, requestId: string): string {
  return `${principalId}\u0000${requestId}`;
}

function worldOpKey(worldId: string, operationId: string): string {
  return `${worldId}\u0000${operationId}`;
}

function observationCoversPosition(obs: VerifiedObservation, position: Vec3): boolean {
  if (!isPositionInRegion(position, obs.snapshot.region)) {
    return false;
  }
  const targetKey = positionKey(position);
  return obs.snapshot.cells.some((cell) => positionKey(cell.position) === targetKey);
}

export class InMemoryJournal implements JournalPort {
  readonly control: InMemoryJournalControl;

  private readonly clock: TestClock;
  private closureProofVerifier: ClosureProofVerifier | undefined;
  private observationProvenanceVerifier: ObservationProvenanceVerifier | undefined;
  private readonly tasks = new Map<string, StoredTask>();
  private readonly registrations = new Map<string, RegistrationEntry>();
  private readonly issuedWorldOperationIds = new Set<string>();
  private readonly quarantinedCauses = new Map<string, QuarantinedCause>();
  private readonly worldCommitSeq = new Map<string, number>();
  private nextRegisterFailure: JournalCommitFault | undefined;
  private nextStartExecutionFailure: JournalCommitFault | undefined;
  private beforeAppendGate: SignalGate | undefined;
  private beforeStartExecutionGate: SignalGate | undefined;
  private taskCounter = 0;
  private executionCounter = 0;
  private internalEventCounter = 0;

  constructor(options: InMemoryJournalOptions = {}) {
    this.clock = options.clock ?? createTestClock();
    this.closureProofVerifier = options.closureProofVerifier;
    this.observationProvenanceVerifier = options.observationProvenanceVerifier;

    this.control = {
      clock: this.clock,
      setClosureProofVerifier: (verifier) => {
        this.closureProofVerifier = verifier;
      },
      setObservationProvenanceVerifier: (verifier) => {
        this.observationProvenanceVerifier = verifier;
      },
      injectNextRegisterFailure: (fault) => {
        this.nextRegisterFailure = fault;
      },
      injectNextStartExecutionFailure: (fault) => {
        this.nextStartExecutionFailure = fault;
      },
      setBeforeAppendGate: (gate) => {
        this.beforeAppendGate = gate;
      },
      setBeforeStartExecutionGate: (gate) => {
        this.beforeStartExecutionGate = gate;
      },
      isApprovalConsumed: (taskId, approvalId) => {
        const task = this.tasks.get(taskId);
        return task?.approvals.get(approvalId)?.consumed === true;
      },
      getTaskPhase: (taskId) => this.tasks.get(taskId)?.phase,
      getTaskRevision: (taskId) => this.tasks.get(taskId)?.revision,
      seedQuarantinedWrite: (input) => {
        const task = this.tasks.get(input.taskId);
        if (task === undefined || task.worldId !== input.worldId) {
          throw new Error(
            `Cannot seed quarantined write: task "${input.taskId}" does not belong to world "${input.worldId}"`,
          );
        }
        const key = worldOpKey(input.worldId, input.operationId);
        const pos = cloneVec3(input.position);
        this.issuedWorldOperationIds.add(key);
        task.intents.set(input.operationId, {
          worldId: input.worldId,
          executionId: input.executionId,
          operationId: input.operationId,
          position: pos,
          hasResult: input.state === "UNKNOWN",
        });
        this.quarantinedCauses.set(key, {
          worldId: input.worldId,
          taskId: input.taskId,
          operationId: input.operationId,
          position: pos,
          state: input.state,
        });
      },
    };
  }

  async getCommitSeq(worldId: string): Promise<Result<number>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    return ok(this.worldCommitSeq.get(worldId) ?? 0);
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

    const validInput = inputCheck.value;
    const inputDigest = sha256Digest(validInput);
    const key = regKey(principalId, requestId);

    // Idempotent retry lookup takes precedence over BUSY and WORLD_QUARANTINED
    const existing = this.registrations.get(key);
    if (existing !== undefined) {
      if (existing.kind === validInput.kind && existing.inputDigest === inputDigest) {
        return ok({ taskId: existing.taskId, revision: existing.revision });
      }
      return errFrom(
        "INVALID_INPUT",
        `requestId "${requestId}" was already used with different registration input`,
      );
    }

    let worldId: string;
    let sourceTaskId: string | undefined;
    if (validInput.kind === "BUILD") {
      worldId = validInput.request.worldId;
      if (validInput.request.sourceTaskId !== undefined) {
        sourceTaskId = validInput.request.sourceTaskId;
      }
    } else {
      const sourceTask = this.tasks.get(validInput.sourceTaskId);
      if (sourceTask === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `Recovery sourceTaskId "${validInput.sourceTaskId}" does not exist`,
        );
      }
      if (sourceTask.principalId !== principalId) {
        return errFrom(
          "FORBIDDEN",
          `Principal "${principalId}" cannot recover task "${validInput.sourceTaskId}"`,
        );
      }
      if (isNonTerminalTaskPhase(sourceTask.phase)) {
        return errFrom(
          "INVALID_INPUT",
          `Recovery sourceTaskId "${validInput.sourceTaskId}" is not in a terminal phase`,
        );
      }
      worldId = sourceTask.worldId;
      sourceTaskId = validInput.sourceTaskId;
    }

    if (this.hasQuarantinedCauses(worldId)) {
      return errFrom("WORLD_QUARANTINED", `World "${worldId}" is currently quarantined`);
    }

    if (this.hasUnfinishedTasks(worldId)) {
      return errFrom("BUSY", `World "${worldId}" already has an active unfinished task`);
    }

    const fault = this.nextRegisterFailure;
    this.nextRegisterFailure = undefined;

    if (fault === "FAIL_BEFORE_COMMIT") {
      return errFrom("JOURNAL_ERROR", "Simulated register failure before commit", true);
    }

    // Synchronous atomic commit
    this.taskCounter += 1;
    this.internalEventCounter += 1;
    this.bumpWorldCommitSeq(worldId);
    const taskId = `task-${this.taskCounter}`;
    const eventId = `reg-${this.internalEventCounter}`;
    const at = this.clock.now();

    const registeredEvent: JournalEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      taskId,
      sequence: 1,
      at,
      kind: "TASK",
      payload: {
        eventType: "REGISTERED",
        phase: "CREATED",
        kind: validInput.kind,
        worldId,
        principalId,
        requestId,
        inputDigest,
        ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
      },
    };

    const storedTask: StoredTask = {
      taskId,
      kind: validInput.kind,
      worldId,
      principalId,
      ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
      phase: "CREATED",
      revision: 1,
      sequence: 1,
      approvals: new Map(),
      intents: new Map(),
      eventIdIndex: new Map([
        [eventId, { digest: sha256Digest(registeredEvent.payload), revision: 1, sequence: 1 }],
      ]),
      events: [structuredClone(registeredEvent)],
    };

    this.tasks.set(taskId, storedTask);
    this.registrations.set(key, {
      taskId,
      revision: 1,
      kind: validInput.kind,
      inputDigest,
    });

    if (fault === "FAIL_AFTER_COMMIT_LOST_RESPONSE") {
      return errFrom("JOURNAL_ERROR", "Simulated response loss after register commit", true);
    }

    return ok({ taskId, revision: 1 });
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

    if (this.beforeAppendGate !== undefined) {
      await this.beforeAppendGate.promise;
    }

    const validEvent = structuredClone(eventCheck.value);
    const task = this.tasks.get(taskId);
    if (task === undefined) {
      return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
    }

    // Event idempotency check by (taskId, eventId)
    const contentDigest = sha256Digest({
      schemaVersion: validEvent.schemaVersion,
      at: validEvent.at,
      kind: validEvent.kind,
      payload: validEvent.payload,
    });
    const prevEvent = task.eventIdIndex.get(validEvent.eventId);
    if (prevEvent !== undefined) {
      if (prevEvent.digest === contentDigest) {
        return ok({ revision: prevEvent.revision, sequence: prevEvent.sequence });
      }
      return errFrom(
        "JOURNAL_ERROR",
        `eventId "${validEvent.eventId}" already exists on task "${taskId}" with different content`,
      );
    }

    // Optimistic concurrency check
    if (task.revision !== revCheck.value) {
      return errFrom(
        "REVISION_CONFLICT",
        `Expected revision ${revCheck.value} for task "${taskId}" but current revision is ${task.revision}`,
      );
    }

    // Domain consistency checks before mutating state
    const validationErr = this.validateAppendAgainstTask(task, validEvent);
    if (validationErr !== undefined) {
      return validationErr;
    }

    // Synchronous atomic commit
    this.bumpWorldCommitSeq(task.worldId);
    const nextSequence = task.sequence + 1;
    const nextRevision = task.revision + 1;

    const storedEvent: JournalEvent = {
      ...validEvent,
      taskId,
      sequence: nextSequence,
    };

    this.applyAppendMutation(task, validEvent);
    task.sequence = nextSequence;
    task.revision = nextRevision;
    task.events.push(structuredClone(storedEvent));
    task.eventIdIndex.set(validEvent.eventId, {
      digest: contentDigest,
      revision: nextRevision,
      sequence: nextSequence,
    });

    return ok({ revision: nextRevision, sequence: nextSequence });
  }

  async startExecution(input: StartExecutionInput): Promise<Result<StartExecutionResult>> {
    const inputCheck = validateStartExecutionInput(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    const validInput = inputCheck.value;

    if (this.beforeStartExecutionGate !== undefined) {
      await this.beforeStartExecutionGate.promise;
    }

    const task = this.tasks.get(validInput.taskId);
    if (task === undefined) {
      return errFrom("INVALID_INPUT", `Task "${validInput.taskId}" does not exist`);
    }

    if (task.principalId !== validInput.principalId) {
      return errFrom(
        "FORBIDDEN",
        `Principal "${validInput.principalId}" is not authorized to start task "${task.taskId}"`,
      );
    }

    if (task.revision !== validInput.expectedRevision) {
      return errFrom(
        "REVISION_CONFLICT",
        `Expected revision ${validInput.expectedRevision} for task "${task.taskId}" but current revision is ${task.revision}`,
      );
    }

    if (task.phase !== "AWAITING_APPROVAL") {
      return errFrom(
        "INVALID_INPUT",
        `Task "${task.taskId}" must be in "AWAITING_APPROVAL" phase to start execution (current: "${task.phase}")`,
      );
    }

    if (this.hasQuarantinedCauses(task.worldId)) {
      return errFrom("WORLD_QUARANTINED", `World "${task.worldId}" is currently quarantined`);
    }

    if (task.plan === undefined) {
      return errFrom("INVALID_INPUT", `Task "${task.taskId}" has no stored BuildPlan`);
    }

    const storedApproval = task.approvals.get(validInput.approvalId);
    if (storedApproval === undefined) {
      return errFrom(
        "APPROVAL_REQUIRED",
        `Approval "${validInput.approvalId}" not found for task "${task.taskId}"`,
      );
    }

    if (storedApproval.consumed) {
      return errFrom(
        "APPROVAL_REQUIRED",
        `Approval "${validInput.approvalId}" has already been consumed`,
      );
    }

    if (storedApproval.approval.principalId !== validInput.principalId) {
      return errFrom(
        "FORBIDDEN",
        `Approval "${validInput.approvalId}" belongs to a different principal`,
      );
    }

    if (!doesApprovalMatchPlan(storedApproval.approval, task.plan)) {
      return errFrom(
        "STALE_PLAN",
        `Approval "${validInput.approvalId}" does not match the stored plan for task "${task.taskId}"`,
      );
    }

    if (Date.parse(storedApproval.approval.expiresAt) <= this.clock.nowMs()) {
      return errFrom("APPROVAL_EXPIRED", `Approval "${validInput.approvalId}" has expired`);
    }

    const fault = this.nextStartExecutionFailure;
    this.nextStartExecutionFailure = undefined;

    if (fault === "FAIL_BEFORE_COMMIT") {
      return errFrom("JOURNAL_ERROR", "Simulated startExecution failure before commit", true);
    }

    // Synchronous atomic commit
    this.bumpWorldCommitSeq(task.worldId);
    this.executionCounter += 1;
    this.internalEventCounter += 1;
    const executionId = `exec-${this.executionCounter}`;
    const eventId = `start-${this.internalEventCounter}`;
    const startedAt = this.clock.now();
    const nextSequence = task.sequence + 1;
    const nextRevision = task.revision + 1;

    const startedEvent: JournalEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      taskId: task.taskId,
      sequence: nextSequence,
      at: startedAt,
      kind: "EXECUTION_STARTED",
      payload: {
        executionId,
        approvalId: validInput.approvalId,
        principalId: validInput.principalId,
        planHash: task.plan.hash,
        policyVersion: task.plan.policyVersion,
        startedAt,
        phase: "REVALIDATING",
      },
    };

    storedApproval.consumed = true;
    task.executionId = executionId;
    task.phase = "REVALIDATING";
    task.sequence = nextSequence;
    task.revision = nextRevision;
    task.events.push(structuredClone(startedEvent));
    task.eventIdIndex.set(eventId, {
      digest: sha256Digest(startedEvent.payload),
      revision: nextRevision,
      sequence: nextSequence,
    });

    if (fault === "FAIL_AFTER_COMMIT_LOST_RESPONSE") {
      return errFrom("JOURNAL_ERROR", "Simulated response loss after startExecution commit", true);
    }

    return ok({ executionId, revision: nextRevision });
  }

  async recordClosureVerified(
    input: RecordClosureVerifiedInput,
  ): Promise<Result<RecordClosureVerifiedResult>> {
    const inputCheck = validateRecordClosureVerifiedInput(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    const validInput = inputCheck.value;

    if (this.closureProofVerifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "Cannot record closure verification without a trusted ClosureProofVerifier",
      );
    }

    const key = worldOpKey(validInput.worldId, validInput.closed.operationId);
    const cause = this.quarantinedCauses.get(key);
    if (cause === undefined) {
      return errFrom(
        "INVALID_INPUT",
        `Operation "${validInput.closed.operationId}" on world "${validInput.worldId}" is not an active quarantine cause`,
      );
    }

    const task = this.tasks.get(cause.taskId);
    if (task === undefined || task.worldId !== validInput.worldId) {
      return errFrom(
        "JOURNAL_ERROR",
        `Owning task "${cause.taskId}" for quarantined operation "${validInput.closed.operationId}" not found on world "${validInput.worldId}"`,
      );
    }

    const verification = this.closureProofVerifier(validInput.closed);
    if (
      !verification.valid ||
      verification.worldId !== validInput.worldId ||
      verification.operationId !== validInput.closed.operationId ||
      verification.closedAt !== validInput.closed.closedAt ||
      (validInput.closed.causalSeq !== undefined &&
        verification.causalSeq !== validInput.closed.causalSeq)
    ) {
      return errFrom(
        "FORBIDDEN",
        `Closure proof for operation "${validInput.closed.operationId}" on world "${validInput.worldId}" failed verification`,
      );
    }

    const closedDigest = sha256Digest(validInput.closed);
    if (cause.verifiedClosure !== undefined) {
      if (cause.verifiedClosure.closedDigest === closedDigest) {
        return ok({
          closureCommitSeq: cause.verifiedClosure.closureCommitSeq,
          taskId: task.taskId,
          operationId: validInput.closed.operationId,
          revision: cause.verifiedClosure.revision,
          sequence: cause.verifiedClosure.sequence,
        });
      }
      return errFrom(
        "JOURNAL_ERROR",
        `Conflicting CLOSURE_VERIFIED evidence already recorded for operation "${validInput.closed.operationId}"`,
      );
    }

    const closureCommitSeq = this.bumpWorldCommitSeq(validInput.worldId);
    this.internalEventCounter += 1;
    const eventId = `closure-${this.internalEventCounter}`;
    const nextSequence = task.sequence + 1;
    const nextRevision = task.revision + 1;
    const at = this.clock.now();

    const closureEvent: JournalEvent = {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId,
      taskId: task.taskId,
      sequence: nextSequence,
      at,
      kind: "CLOSURE_VERIFIED",
      payload: {
        worldId: validInput.worldId,
        operationId: validInput.closed.operationId,
        closureCommitSeq,
        closed: structuredClone(validInput.closed),
      },
    };

    cause.verifiedClosure = {
      closureCommitSeq,
      closed: structuredClone(validInput.closed),
      closedDigest,
      revision: nextRevision,
      sequence: nextSequence,
    };
    task.sequence = nextSequence;
    task.revision = nextRevision;
    task.events.push(structuredClone(closureEvent));
    task.eventIdIndex.set(eventId, {
      digest: sha256Digest(closureEvent.payload),
      revision: nextRevision,
      sequence: nextSequence,
    });

    return ok({
      closureCommitSeq,
      taskId: task.taskId,
      operationId: validInput.closed.operationId,
      revision: nextRevision,
      sequence: nextSequence,
    });
  }

  async listUnfinished(worldId: string): Promise<Result<readonly string[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const unfinished: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.worldId === worldId && isNonTerminalTaskPhase(task.phase)) {
        unfinished.push(task.taskId);
      }
    }
    return ok(unfinished);
  }

  async listQuarantined(worldId: string): Promise<Result<readonly QuarantinedWriteRef[]>> {
    if (!isNonEmptyId(worldId)) {
      return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
    }
    const refs: QuarantinedWriteRef[] = [];
    for (const cause of this.quarantinedCauses.values()) {
      if (cause.worldId === worldId) {
        refs.push({ taskId: cause.taskId, operationId: cause.operationId });
      }
    }
    return ok(refs);
  }

  async releaseQuarantine(input: ReleaseQuarantineInput): Promise<Result<ReleaseQuarantineResult>> {
    const inputCheck = validateReleaseQuarantineInput(input);
    if (!inputCheck.ok) {
      return inputCheck;
    }
    const validInput = inputCheck.value;

    const causes = this.getQuarantinedCausesForWorld(validInput.worldId);
    if (causes.length === 0) {
      return errFrom("INVALID_INPUT", `World "${validInput.worldId}" has no quarantine causes`);
    }

    if (this.closureProofVerifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "Cannot release quarantine without a trusted ClosureProofVerifier",
      );
    }

    if (this.observationProvenanceVerifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "Cannot release quarantine without a trusted ObservationProvenanceVerifier",
      );
    }

    const currentCommitSeq = this.worldCommitSeq.get(validInput.worldId) ?? 0;

    // Validate all submitted ClosedWrite entries belong to this world and pass proof verification
    const closedByOpId = new Map<string, ClosedWrite>();
    for (const cw of validInput.closed) {
      if (cw.worldId !== validInput.worldId) {
        return errFrom(
          "FORBIDDEN",
          `ClosedWrite for operation "${cw.operationId}" belongs to world "${cw.worldId}", not "${validInput.worldId}"`,
        );
      }
      const verification = this.closureProofVerifier(cw);
      if (
        !verification.valid ||
        verification.worldId !== validInput.worldId ||
        verification.operationId !== cw.operationId ||
        verification.closedAt !== cw.closedAt ||
        (cw.causalSeq !== undefined && verification.causalSeq !== cw.causalSeq)
      ) {
        return errFrom(
          "FORBIDDEN",
          `Closure proof for operation "${cw.operationId}" on world "${validInput.worldId}" could not be verified`,
        );
      }
      closedByOpId.set(cw.operationId, cw);
    }

    // Validate every submitted VerifiedObservation (worldId, SHA-256 integrity, adapterProvenance, commitSeq bound)
    const verifiedObservations: VerifiedObservation[] = [];
    for (let i = 0; i < validInput.observations.length; i += 1) {
      const obs = validInput.observations[i];
      if (obs === undefined) {
        return errFrom("INVALID_INPUT", `observations[${i}] is missing`);
      }
      if (
        obs.snapshot.worldId !== validInput.worldId ||
        obs.receipt.worldId !== validInput.worldId
      ) {
        return errFrom(
          "FORBIDDEN",
          `observations[${i}] belongs to world "${obs.receipt.worldId}", not "${validInput.worldId}"`,
        );
      }
      const recomputedHash = computeSnapshotHash(obs.snapshot);
      if (recomputedHash !== obs.snapshot.hash || recomputedHash !== obs.receipt.snapshotHash) {
        return errFrom(
          "FORBIDDEN",
          `observations[${i}] snapshot hash does not match canonical SHA-256 digest`,
        );
      }
      if (obs.receipt.startedAfterCommitSeq > currentCommitSeq) {
        return errFrom(
          "FORBIDDEN",
          `observations[${i}].receipt.startedAfterCommitSeq (${obs.receipt.startedAfterCommitSeq}) exceeds current world commitSeq (${currentCommitSeq})`,
        );
      }
      const provenance = this.observationProvenanceVerifier(obs.receipt);
      if (
        !provenance.valid ||
        provenance.worldId !== validInput.worldId ||
        provenance.observationId !== obs.receipt.observationId ||
        (obs.receipt.causalSeq !== undefined && provenance.causalSeq !== obs.receipt.causalSeq)
      ) {
        return errFrom(
          "FORBIDDEN",
          `observations[${i}] failed trusted adapter provenance verification`,
        );
      }
      verifiedObservations.push(obs);
    }

    // Verify all 9 ADR-0008 conditions for every quarantined cause
    for (const cause of causes) {
      const submittedClosed = closedByOpId.get(cause.operationId);
      if (submittedClosed === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `Missing ClosedWrite for quarantined operation "${cause.operationId}"`,
        );
      }
      if (cause.verifiedClosure === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `Quarantined operation "${cause.operationId}" has no prior persisted CLOSURE_VERIFIED record`,
        );
      }
      if (sha256Digest(submittedClosed) !== cause.verifiedClosure.closedDigest) {
        return errFrom(
          "FORBIDDEN",
          `Submitted ClosedWrite for operation "${cause.operationId}" does not match persisted CLOSURE_VERIFIED record`,
        );
      }

      const closureCommitSeq = cause.verifiedClosure.closureCommitSeq;
      const closureCausalSeq = cause.verifiedClosure.closed.causalSeq;

      const hasValidPostClosureObservation = verifiedObservations.some((obs) => {
        if (!observationCoversPosition(obs, cause.position)) {
          return false;
        }
        // Mandatory journal causal ordering: read MUST have started at or after CLOSURE_VERIFIED commitSeq
        if (obs.receipt.startedAfterCommitSeq < closureCommitSeq) {
          return false;
        }
        // If adapter emits causalSeq on both closure and observation, require strictly greater causalSeq
        if (closureCausalSeq !== undefined && obs.receipt.causalSeq !== undefined) {
          if (obs.receipt.causalSeq <= closureCausalSeq) {
            return false;
          }
        }
        return true;
      });

      if (!hasValidPostClosureObservation) {
        return errFrom(
          "INVALID_INPUT",
          `Affected coordinate (${cause.position.x},${cause.position.y},${cause.position.z}) for operation "${cause.operationId}" lacks a proven post-closure re-observation`,
        );
      }
    }

    // Atomic world-level release commit
    this.bumpWorldCommitSeq(validInput.worldId);
    const affectedTaskIds = new Set<string>();
    for (const cause of causes) {
      this.quarantinedCauses.delete(worldOpKey(cause.worldId, cause.operationId));
      affectedTaskIds.add(cause.taskId);
    }

    const releasedAt = this.clock.now();
    for (const taskId of affectedTaskIds) {
      const task = this.tasks.get(taskId);
      if (task === undefined) {
        continue;
      }
      this.internalEventCounter += 1;
      const eventId = `release-${this.internalEventCounter}`;
      const nextSequence = task.sequence + 1;
      const nextRevision = task.revision + 1;
      const releaseEvent: JournalEvent = {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId,
        taskId,
        sequence: nextSequence,
        at: releasedAt,
        kind: "WORLD_GATE",
        payload: {
          action: "RELEASED",
          worldId: validInput.worldId,
          closed: structuredClone(validInput.closed),
          observations: structuredClone(validInput.observations),
        },
      };
      task.sequence = nextSequence;
      task.revision = nextRevision;
      task.events.push(structuredClone(releaseEvent));
      task.eventIdIndex.set(eventId, {
        digest: sha256Digest(releaseEvent.payload),
        revision: nextRevision,
        sequence: nextSequence,
      });
    }

    return ok({ released: true });
  }

  async read(taskId: string): Promise<Result<readonly JournalEvent[]>> {
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }
    const task = this.tasks.get(taskId);
    if (task === undefined) {
      return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
    }
    return ok(structuredClone(task.events));
  }

  private bumpWorldCommitSeq(worldId: string): number {
    const next = (this.worldCommitSeq.get(worldId) ?? 0) + 1;
    this.worldCommitSeq.set(worldId, next);
    return next;
  }

  private hasUnfinishedTasks(worldId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.worldId === worldId && isNonTerminalTaskPhase(task.phase)) {
        return true;
      }
    }
    return false;
  }

  private hasQuarantinedCauses(worldId: string): boolean {
    for (const cause of this.quarantinedCauses.values()) {
      if (cause.worldId === worldId) {
        return true;
      }
    }
    return false;
  }

  private getQuarantinedCausesForWorld(worldId: string): QuarantinedCause[] {
    const result: QuarantinedCause[] = [];
    for (const cause of this.quarantinedCauses.values()) {
      if (cause.worldId === worldId) {
        result.push(cause);
      }
    }
    return result;
  }

  private validateAppendAgainstTask(
    task: StoredTask,
    event: JournalAppend,
  ): Result<never> | undefined {
    switch (event.kind) {
      case "TASK": {
        if (event.payload.fromPhase !== task.phase) {
          return errFrom(
            "INVALID_INPUT",
            `TASK transition fromPhase "${event.payload.fromPhase}" does not match current phase "${task.phase}"`,
          );
        }
        if (!canTransitionTaskPhase(task.phase, event.payload.toPhase)) {
          return errFrom(
            "INVALID_INPUT",
            `Transition "${task.phase}" -> "${event.payload.toPhase}" is not allowed`,
          );
        }
        return undefined;
      }
      case "PLAN": {
        if (event.payload.plan.taskId !== task.taskId) {
          return errFrom("INVALID_INPUT", `PLAN taskId does not match "${task.taskId}"`);
        }
        if (event.payload.plan.worldId !== task.worldId) {
          return errFrom("INVALID_INPUT", `PLAN worldId does not match "${task.worldId}"`);
        }
        return undefined;
      }
      case "APPROVAL": {
        if (event.payload.approval.taskId !== task.taskId) {
          return errFrom("INVALID_INPUT", `APPROVAL taskId does not match "${task.taskId}"`);
        }
        if (task.approvals.has(event.payload.approvalId)) {
          return errFrom(
            "JOURNAL_ERROR",
            `approvalId "${event.payload.approvalId}" already exists on task "${task.taskId}"`,
          );
        }
        return undefined;
      }
      case "WRITE_INTENT": {
        if (task.worldId !== event.payload.worldId) {
          return errFrom("INVALID_INPUT", `WRITE_INTENT worldId does not match "${task.worldId}"`);
        }
        const key = worldOpKey(event.payload.worldId, event.payload.operationId);
        if (this.issuedWorldOperationIds.has(key) || task.intents.has(event.payload.operationId)) {
          return errFrom(
            "WRITE_UNKNOWN",
            `operationId "${event.payload.operationId}" already has a WRITE_INTENT and cannot be reused`,
          );
        }
        if (task.phase !== "EXECUTING") {
          return errFrom(
            "INVALID_INPUT",
            `WRITE_INTENT requires task "${task.taskId}" to be in "EXECUTING" phase (current: "${task.phase}")`,
          );
        }
        if (task.executionId === undefined || event.payload.executionId !== task.executionId) {
          return errFrom(
            "INVALID_INPUT",
            `WRITE_INTENT executionId must match active executionId on task "${task.taskId}"`,
          );
        }
        if (this.hasQuarantinedCauses(task.worldId)) {
          return errFrom(
            "WORLD_QUARANTINED",
            `World "${task.worldId}" has unresolved write causes and cannot accept new WRITE_INTENT`,
          );
        }
        return undefined;
      }
      case "WRITE_RESULT": {
        const intent = task.intents.get(event.payload.operationId);
        if (intent === undefined || intent.executionId !== event.payload.executionId) {
          return errFrom(
            "INVALID_INPUT",
            `WRITE_RESULT for operation "${event.payload.operationId}" requires a matching prior WRITE_INTENT`,
          );
        }
        if (intent.hasResult) {
          return errFrom(
            "JOURNAL_ERROR",
            `WRITE_RESULT already recorded for operation "${event.payload.operationId}"`,
          );
        }
        return undefined;
      }
      case "SUMMARY": {
        if (event.payload.summary.taskId !== task.taskId) {
          return errFrom("INVALID_INPUT", `SUMMARY taskId does not match "${task.taskId}"`);
        }
        return undefined;
      }
      case "RECONCILIATION": {
        return undefined;
      }
    }
  }

  private applyAppendMutation(task: StoredTask, event: JournalAppend): void {
    switch (event.kind) {
      case "TASK": {
        task.phase = event.payload.toPhase;
        break;
      }
      case "PLAN": {
        task.plan = structuredClone(event.payload.plan);
        break;
      }
      case "APPROVAL": {
        task.approvals.set(event.payload.approvalId, {
          approvalId: event.payload.approvalId,
          approval: structuredClone(event.payload.approval),
          consumed: false,
        });
        break;
      }
      case "WRITE_INTENT": {
        const key = worldOpKey(event.payload.worldId, event.payload.operationId);
        this.issuedWorldOperationIds.add(key);
        const position = cloneVec3(event.payload.position);
        task.intents.set(event.payload.operationId, {
          worldId: event.payload.worldId,
          executionId: event.payload.executionId,
          operationId: event.payload.operationId,
          position,
          hasResult: false,
        });
        // An intent without a confirmed result keeps the world quarantined until resolved
        this.quarantinedCauses.set(key, {
          worldId: event.payload.worldId,
          taskId: task.taskId,
          operationId: event.payload.operationId,
          position,
          state: "MISSING_RESULT",
        });
        break;
      }
      case "WRITE_RESULT": {
        const intent = task.intents.get(event.payload.operationId);
        if (intent === undefined) {
          return;
        }
        intent.hasResult = true;
        const key = worldOpKey(intent.worldId, intent.operationId);
        if (event.payload.outcome === "UNKNOWN") {
          const existingCause = this.quarantinedCauses.get(key);
          if (existingCause !== undefined) {
            existingCause.state = "UNKNOWN";
          } else {
            this.quarantinedCauses.set(key, {
              worldId: intent.worldId,
              taskId: task.taskId,
              operationId: intent.operationId,
              position: cloneVec3(intent.position),
              state: "UNKNOWN",
            });
          }
        } else {
          this.quarantinedCauses.delete(key);
        }
        break;
      }
      case "SUMMARY":
      case "RECONCILIATION": {
        break;
      }
    }
  }
}
