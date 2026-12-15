import { createHash } from "node:crypto";
import {
  SCHEMA_VERSION,
  canTransitionTaskPhase,
  computeSnapshotHash,
  doesApprovalMatchPlan,
  errFrom,
  isNonEmptyId,
  isNonTerminalTaskPhase,
  isPositionInRegion,
  ok,
  validateJournalAppend,
  validateReleaseQuarantineInput,
  validateRevision,
  validateStartExecutionInput,
  validateTaskRegistration,
  type AppendEventResult,
  type Approval,
  type BuildPlan,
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
  type TaskPhase,
  type TaskRegistration,
  type Vec3,
} from "@voxelmind/shared";
import { createTestClock, type SignalGate, type TestClock } from "./clock.js";
import { cloneVec3 } from "./fixtures/index.js";
import { type ClosureEvidenceVerifier, type ObservationVerifier } from "./mock-world.js";

export type JournalCommitFault = "FAIL_BEFORE_COMMIT" | "FAIL_AFTER_COMMIT_LOST_RESPONSE";

export interface InMemoryJournalOptions {
  readonly clock?: TestClock;
  readonly closureEvidenceVerifier?: ClosureEvidenceVerifier;
  readonly observationVerifier?: ObservationVerifier;
}

export interface InMemoryJournalControl {
  readonly clock: TestClock;
  setClosureEvidenceVerifier(verifier: ClosureEvidenceVerifier | undefined): void;
  setObservationVerifier(verifier: ObservationVerifier | undefined): void;
  injectNextRegisterFailure(fault: JournalCommitFault | undefined): void;
  injectNextStartExecutionFailure(fault: JournalCommitFault | undefined): void;
  setBeforeAppendGate(gate: SignalGate | undefined): void;
  setBeforeStartExecutionGate(gate: SignalGate | undefined): void;
  isApprovalConsumed(taskId: string, approvalId: string): boolean;
  getTaskPhase(taskId: string): TaskPhase | undefined;
  getTaskRevision(taskId: string): number | undefined;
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

interface QuarantinedCause {
  readonly worldId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly position: Vec3;
  state: "MISSING_RESULT" | "UNKNOWN";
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

export class InMemoryJournal implements JournalPort {
  readonly control: InMemoryJournalControl;

  private readonly clock: TestClock;
  private closureEvidenceVerifier: ClosureEvidenceVerifier | undefined;
  private observationVerifier: ObservationVerifier | undefined;
  private readonly tasks = new Map<string, StoredTask>();
  private readonly registrations = new Map<string, RegistrationEntry>();
  private readonly issuedWorldOperationIds = new Set<string>();
  private readonly quarantinedCauses = new Map<string, QuarantinedCause>();
  private nextRegisterFailure: JournalCommitFault | undefined;
  private nextStartExecutionFailure: JournalCommitFault | undefined;
  private beforeAppendGate: SignalGate | undefined;
  private beforeStartExecutionGate: SignalGate | undefined;
  private taskCounter = 0;
  private executionCounter = 0;
  private internalEventCounter = 0;

  constructor(options: InMemoryJournalOptions = {}) {
    this.clock = options.clock ?? createTestClock();
    this.closureEvidenceVerifier = options.closureEvidenceVerifier;
    this.observationVerifier = options.observationVerifier;

    this.control = {
      clock: this.clock,
      setClosureEvidenceVerifier: (verifier) => {
        this.closureEvidenceVerifier = verifier;
      },
      setObservationVerifier: (verifier) => {
        this.observationVerifier = verifier;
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
    };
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
    const taskId = `task-${this.taskCounter}`;
    const eventId = `reg-${this.internalEventCounter}`;
    const at = this.clock.now();

    const registeredEvent: JournalEvent = {
      schemaVersion: SCHEMA_VERSION,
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

    // Synchronous atomic commit: consume approval + allocate executionId + record EXECUTION_STARTED + REVALIDATING + revision++
    this.executionCounter += 1;
    this.internalEventCounter += 1;
    const executionId = `exec-${this.executionCounter}`;
    const eventId = `start-${this.internalEventCounter}`;
    const startedAt = this.clock.now();
    const nextSequence = task.sequence + 1;
    const nextRevision = task.revision + 1;

    const startedEvent: JournalEvent = {
      schemaVersion: SCHEMA_VERSION,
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

    if (this.closureEvidenceVerifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "Cannot release quarantine without a trusted closure evidence verifier",
      );
    }

    if (this.observationVerifier === undefined) {
      return errFrom(
        "FORBIDDEN",
        "Cannot release quarantine without a trusted observation verifier",
      );
    }

    const closedByOpId = new Map(validInput.closed.map((cw) => [cw.operationId, cw]));

    // Verify all submitted closure evidence via trusted adapter registry
    const verifiedClosures = new Map<
      string,
      Readonly<{ closedAtMs: number; closedSeq?: number }>
    >();
    for (const cw of validInput.closed) {
      const verification = this.closureEvidenceVerifier(
        validInput.worldId,
        cw.operationId,
        cw.closureEvidence,
      );
      if (!verification.valid) {
        return errFrom(
          "FORBIDDEN",
          `Closure evidence for operation "${cw.operationId}" on world "${validInput.worldId}" could not be verified`,
        );
      }
      verifiedClosures.set(cw.operationId, {
        closedAtMs: Date.parse(verification.closedAt),
        ...(verification.closedSeq !== undefined ? { closedSeq: verification.closedSeq } : {}),
      });
    }

    // Verify every submitted observation against trusted adapter origin AND canonical SHA-256 integrity
    const verifiedObservations: Readonly<{
      worldId: string;
      region: ReleaseQuarantineInput["observations"][number]["region"];
      observedAtMs: number;
      observedSeq?: number;
    }>[] = [];

    for (let i = 0; i < input.observations.length; i += 1) {
      const rawObservation = input.observations[i];
      const validObservation = validInput.observations[i];
      if (rawObservation === undefined || validObservation === undefined) {
        return errFrom("INVALID_INPUT", `observations[${i}] is missing`);
      }

      const obsVerification = this.observationVerifier(rawObservation);
      if (!obsVerification.valid || obsVerification.worldId !== validInput.worldId) {
        return errFrom(
          "FORBIDDEN",
          `observations[${i}] could not be verified as a genuine observation for world "${validInput.worldId}"`,
        );
      }

      if (computeSnapshotHash(validObservation) !== validObservation.hash) {
        return errFrom(
          "INVALID_INPUT",
          `observations[${i}].hash does not match canonical SHA-256 snapshot digest`,
        );
      }

      verifiedObservations.push({
        worldId: obsVerification.worldId,
        region: obsVerification.region,
        observedAtMs: Date.parse(obsVerification.observedAt),
        ...(obsVerification.observedSeq !== undefined
          ? { observedSeq: obsVerification.observedSeq }
          : {}),
      });
    }

    for (const cause of causes) {
      const cw = closedByOpId.get(cause.operationId);
      if (cw === undefined) {
        return errFrom(
          "INVALID_INPUT",
          `Missing closure evidence for quarantined operation "${cause.operationId}"`,
        );
      }
      const closure = verifiedClosures.get(cause.operationId);
      if (closure === undefined) {
        return errFrom(
          "FORBIDDEN",
          `Unverified closure metadata for operation "${cause.operationId}"`,
        );
      }

      const hasPostClosureObservation = verifiedObservations.some((obs) => {
        if (obs.worldId !== validInput.worldId || !isPositionInRegion(cause.position, obs.region)) {
          return false;
        }
        // Prefer deterministic adapter event sequence when both closure and observation carry it
        if (obs.observedSeq !== undefined && closure.closedSeq !== undefined) {
          return obs.observedSeq > closure.closedSeq && obs.observedAtMs >= closure.closedAtMs;
        }
        // Conservative timestamp-only fallback: strictly greater than closedAt (same-ms cannot prove order)
        return obs.observedAtMs > closure.closedAtMs;
      });
      if (!hasPostClosureObservation) {
        return errFrom(
          "INVALID_INPUT",
          `Affected coordinate (${cause.position.x},${cause.position.y},${cause.position.z}) for operation "${cause.operationId}" lacks a proven post-closure re-observation`,
        );
      }
    }

    // Atomic world-level release commit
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
        schemaVersion: SCHEMA_VERSION,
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
        if (task.executionId === undefined || event.payload.executionId !== task.executionId) {
          return errFrom(
            "INVALID_INPUT",
            `WRITE_INTENT executionId must match active executionId on task "${task.taskId}"`,
          );
        }
        if (event.payload.worldId !== task.worldId) {
          return errFrom("INVALID_INPUT", `WRITE_INTENT worldId does not match "${task.worldId}"`);
        }
        const key = worldOpKey(event.payload.worldId, event.payload.operationId);
        if (this.issuedWorldOperationIds.has(key) || task.intents.has(event.payload.operationId)) {
          return errFrom(
            "WRITE_UNKNOWN",
            `operationId "${event.payload.operationId}" already has a WRITE_INTENT and cannot be reused`,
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
