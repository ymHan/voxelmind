import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  checkAdapterPreconditions,
  extractRecoverySourceRecords,
  planRecoveryFromSourceTask,
  validateBuildPlanForPolicy,
  validateRecoveryPlan,
} from "@voxelmind/build-engine";
import { generateDesign } from "@voxelmind/design-engine";
import {
  JOURNAL_EVENT_SCHEMA_VERSION,
  errFrom,
  isNonEmptyId,
  isTerminalTaskPhase,
  ok,
  validatePolicy,
  validateTaskRequest,
  verifyBuildPlanIntegrity,
  type AppendableTaskPhase,
  type CancelTaskResult,
  type Design,
  type DomainError,
  type ErrorCode,
  type JournalAppend,
  type LlmPort,
  type LlmAttemptFactory,
  type NonTerminalTaskPhase,
  type Policy,
  type RecoveryExclusion,
  type Result,
  type Snapshot,
  type TaskError,
  type TaskPhase,
  type TaskReceipt,
  type TaskRequest,
  type TaskView,
  type WorldGate,
  type WorldPort,
} from "@voxelmind/shared";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld, validateObservationRequest } from "@voxelmind/world-engine";
import { TaskModelBudgetTracker, shouldRetryModelError, shouldRetryReadError } from "./budget.js";
import { PreparationTaskRegistry, type ActivePreparationTask } from "./cancellation.js";
import {
  createNodeTimerScheduler,
  createScopedCallSignalWithScheduler,
  type TimerScheduler,
} from "./clock.js";
import { raceWithMonotonicCallTimeout } from "./deadline.js";
import { type TaskAuditLogger } from "./observability.js";
import {
  type ActiveRecoveryVerificationScope,
  type ManagedWorldJournal,
} from "./service-bootstrap.js";
import { buildTaskViewFromEvents, extractTaskSummaryFromEvents } from "./task-view.js";
import { type WorldRegistry } from "./world-registry.js";

export interface PreparationHostContext {
  readonly registry: WorldRegistry;
  readonly now: () => string;
  readonly scheduler?: TimerScheduler;
  readonly auditLogger?: TaskAuditLogger;
  isAcceptingWork(): boolean;
  getWorldRuntimeForPreparation(canonicalWorldId: string): Result<
    Readonly<{
      canonicalWorldId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>
  >;
  getAllWorldRuntimes(): readonly Readonly<{
    canonicalWorldId: string;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
  }>[];
  getWorldPort(canonicalWorldId: string): Result<WorldPort>;
  getLlmPort(): Result<LlmPort | LlmAttemptFactory>;
  getPolicy(canonicalWorldId: string): Result<Policy>;
  inspectWorldGate(canonicalWorldId: string): Promise<Result<WorldGate>>;
  onEnteredAwaitingApproval?(params: Readonly<{ taskId: string; canonicalWorldId: string }>): void;
  onCheckExpirationBeforeRead?(
    params: Readonly<{
      taskId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>,
  ): Promise<void>;
  onTaskCancelling?(taskId: string): boolean;
  onRecoveryVerificationScopeChanged?(scope: ActiveRecoveryVerificationScope | undefined): void;
}

interface KnownRegistrationEntry {
  readonly taskId: string;
  readonly inputDigest: string;
}

const VALIDATING_REJECTION_CODES: ReadonlySet<ErrorCode> = new Set([
  "UNSUPPORTED",
  "FORBIDDEN",
  "OUT_OF_BOUNDS",
  "INVALID_INPUT",
  "LIMIT_EXCEEDED",
  "POLICY_CHANGED",
  "STALE_PLAN",
  "RECOVERY_UNAVAILABLE",
]);

function computeCanonicalRecoveryDigest(sourceTaskId: string, canonicalWorldId: string): string {
  const canonical = JSON.stringify({
    v: 1,
    kind: "RECOVERY",
    worldId: canonicalWorldId,
    sourceTaskId,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function computeCanonicalRequestDigest(request: TaskRequest, canonicalWorldId: string): string {
  const canonical = JSON.stringify({
    v: 1,
    kind: "BUILD",
    worldId: canonicalWorldId,
    region: {
      min: { x: request.region.min.x, y: request.region.min.y, z: request.region.min.z },
      max: { x: request.region.max.x, y: request.region.max.y, z: request.region.max.z },
    },
    goal: request.goal,
    ...(request.sourceTaskId !== undefined ? { sourceTaskId: request.sourceTaskId } : {}),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function makeEventId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

/**
 * Coordinates M2 05/12 preparation lifecycle (`prepare`, `get`, `cancel`) on top of
 * AgentCoreService's OS-locked ManagedWorldJournal and injected WorldPort/LlmPort/Policy.
 *
 * Guarantees:
 * - Immediate TaskReceipt (`CREATED`) after durable JournalPort.register()
 * - Single background preparation runner per taskId (requestId idempotency & no duplicates)
 * - Strict revision-serialized phase transitions and cancellation race safety
 * - 0 approvals issued, 0 startExecution calls, 0 WorldPort.apply writes
 */
export class TaskPreparationCoordinator {
  private readonly host: PreparationHostContext;
  private readonly registry = new PreparationTaskRegistry();
  private readonly taskToWorld = new Map<string, string>();
  private readonly knownRegistrations = new Map<string, KnownRegistrationEntry>();
  private readonly inFlightPrepares = new Map<
    string,
    { inputDigest: string; promise: Promise<Result<TaskReceipt>> }
  >();
  private shuttingDown = false;

  constructor(host: PreparationHostContext) {
    this.host = host;
  }

  getActivePreparationCount(): number {
    return this.registry.getActiveCount();
  }

  async waitForTaskIdle(taskId: string): Promise<void> {
    await this.registry.waitForTask(taskId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.registry.abortAllAndDrain();
  }

  async prepare(
    principalId: string,
    rawRequest: TaskRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    if (this.shuttingDown || !this.host.isAcceptingWork()) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not accepting new work");
    }

    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(requestId)) {
      return errFrom("INVALID_INPUT", "requestId must be a non-empty trimmed ID");
    }
    if (!(signal instanceof AbortSignal)) {
      return errFrom("INVALID_INPUT", "signal must be an AbortSignal");
    }

    const reqCheck = validateTaskRequest(rawRequest, "request");
    if (!reqCheck.ok) {
      return reqCheck;
    }
    const validRequest = reqCheck.value;

    // Resolve canonical worldId via trusted WorldRegistry (rejects unregistered aliases)
    const worldEntryRes = this.host.registry.resolve(validRequest.worldId);
    if (!worldEntryRes.ok) {
      return worldEntryRes;
    }
    const canonicalWorldId = worldEntryRes.value.canonicalWorldId;

    // Ensure preparation ports (WorldPort, LlmPort, Policy) are configured
    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }
    const llmPortRes = this.host.getLlmPort();
    if (!llmPortRes.ok) {
      return llmPortRes;
    }

    const runtimeRes = this.host.getWorldRuntimeForPreparation(canonicalWorldId);
    if (!runtimeRes.ok) {
      return runtimeRes;
    }
    const runtime = runtimeRes.value;

    const normalizedRequest: TaskRequest = {
      goal: validRequest.goal,
      worldId: canonicalWorldId,
      region: {
        min: { ...validRequest.region.min },
        max: { ...validRequest.region.max },
      },
      ...(validRequest.sourceTaskId !== undefined
        ? { sourceTaskId: validRequest.sourceTaskId }
        : {}),
    };

    const inputDigest = computeCanonicalRequestDigest(normalizedRequest, canonicalWorldId);
    const dedupeKey = `${principalId}\0${canonicalWorldId}\0${requestId}`;

    // Deduplicate concurrent identical (principalId, worldId, requestId) prepare() calls
    const inFlight = this.inFlightPrepares.get(dedupeKey);
    if (inFlight !== undefined) {
      if (inFlight.inputDigest !== inputDigest) {
        return errFrom(
          "INVALID_INPUT",
          `requestId "${requestId}" is already in flight with different request input`,
        );
      }
      return inFlight.promise;
    }

    const executePrepare = async (): Promise<Result<TaskReceipt>> => {
      if (signal.aborted) {
        return errFrom("CANCELLED", "Task preparation aborted before registration commit");
      }

      const known = this.knownRegistrations.get(dedupeKey);
      if (known !== undefined && known.inputDigest !== inputDigest) {
        return errFrom(
          "INVALID_INPUT",
          `requestId "${requestId}" was already used with different registration input`,
        );
      }

      // Load trusted Policy
      const policyRes = this.loadAndValidatePolicy(canonicalWorldId);
      if (!policyRes.ok) {
        return policyRes;
      }
      const policy = policyRes.value;

      // For new registrations (not already cached as known idempotent retry), validate sourceTaskId
      // ownership & trusted policy bounds BEFORE committing to journal (0 journal/world/LLM calls on AT-02)
      if (known === undefined) {
        if (normalizedRequest.sourceTaskId !== undefined) {
          const sourceCheck = await this.validateSourceTaskAccess(
            principalId,
            normalizedRequest.sourceTaskId,
          );
          if (!sourceCheck.ok) {
            return sourceCheck;
          }
        }

        const scopeCheck = validateObservationRequest({
          worldId: canonicalWorldId,
          region: normalizedRequest.region,
          policy,
        });
        if (!scopeCheck.ok) {
          return scopeCheck;
        }
      }

      // Re-check abort right before durable register commit
      if (signal.aborted) {
        return errFrom("CANCELLED", "Task preparation aborted immediately before registration");
      }

      // Verify OS lock is still held before committing
      const lockCheck = runtime.verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }

      const regRes = await runtime.journal.register(
        { kind: "BUILD", request: normalizedRequest },
        principalId,
        requestId,
      );
      if (!regRes.ok) {
        return regRes;
      }

      const { taskId } = regRes.value;
      this.taskToWorld.set(taskId, canonicalWorldId);
      this.knownRegistrations.set(dedupeKey, { taskId, inputDigest });
      this.host.auditLogger?.emit({
        event: "TASK_REGISTERED",
        taskId,
        worldId: canonicalWorldId,
        phase: "CREATED",
        policyVersion: policy.version,
      });

      // Launch background pipeline ONLY ONCE and ONLY if the durable task is still in CREATED!
      // Post-restart INTERRUPTED/terminal tasks or already-running tasks NEVER get re-launched!
      if (!this.registry.hasLaunched(taskId)) {
        const currentEvents = await runtime.journal.read(taskId);
        if (currentEvents.ok) {
          const summary = extractTaskSummaryFromEvents(currentEvents.value);
          if (summary.ok && summary.value.phase === "CREATED") {
            if (this.registry.markLaunched(taskId)) {
              this.launchBackgroundPipeline({
                taskId,
                principalId,
                canonicalWorldId,
                request: normalizedRequest,
                initialPolicy: policy,
                initialRevision: summary.value.revision,
                journal: runtime.journal,
                verifyLockHeld: runtime.verifyLockHeld,
                worldPort: worldPortRes.value,
                llmPort: llmPortRes.value,
              });
            }
          }
        }
      }

      return ok({ taskId, phase: "CREATED" });
    };

    const promise = executePrepare();
    this.inFlightPrepares.set(dedupeKey, { inputDigest, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlightPrepares.get(dedupeKey)?.promise === promise) {
        this.inFlightPrepares.delete(dedupeKey);
      }
    }
  }

  async prepareRecovery(
    principalId: string,
    sourceTaskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    if (this.shuttingDown || !this.host.isAcceptingWork()) {
      return errFrom("WORLD_UNAVAILABLE", "Local task service is not accepting new work");
    }

    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(sourceTaskId)) {
      return errFrom("INVALID_INPUT", "sourceTaskId must be a non-empty trimmed ID");
    }
    if (!isNonEmptyId(requestId)) {
      return errFrom("INVALID_INPUT", "requestId must be a non-empty trimmed ID");
    }
    if (!(signal instanceof AbortSignal)) {
      return errFrom("INVALID_INPUT", "signal must be an AbortSignal");
    }

    // Locate authoritative source task across all managed worlds
    const located = await this.locateTaskAcrossWorlds(sourceTaskId);
    if (!located.ok) {
      return located;
    }
    const { canonicalWorldId, journal, verifyLockHeld, events: sourceEvents } = located.value;

    const lockBeforeCheck = verifyLockHeld();
    if (!lockBeforeCheck.ok) {
      return lockBeforeCheck;
    }

    const sourceSummaryRes = extractTaskSummaryFromEvents(sourceEvents);
    if (!sourceSummaryRes.ok) {
      return sourceSummaryRes;
    }
    const sourceSummary = sourceSummaryRes.value;

    if (sourceSummary.principalId !== principalId) {
      return errFrom(
        "FORBIDDEN",
        `Principal "${principalId}" is not authorized to recover source task "${sourceTaskId}"`,
      );
    }
    if (sourceSummary.worldId !== canonicalWorldId) {
      return errFrom(
        "FORBIDDEN",
        `Source task worldId "${sourceSummary.worldId}" does not match "${canonicalWorldId}"`,
      );
    }
    if (sourceSummary.kind !== "BUILD") {
      return errFrom(
        "UNSUPPORTED",
        `Recovery is only permitted for BUILD tasks (source task kind is "${sourceSummary.kind}")`,
      );
    }
    if (!isTerminalTaskPhase(sourceSummary.phase)) {
      return errFrom(
        "INVALID_INPUT",
        `Source task "${sourceTaskId}" is in non-terminal phase "${sourceSummary.phase}" and cannot be recovered yet`,
      );
    }
    if (sourceSummary.plan !== undefined) {
      const planIntegrity = verifyBuildPlanIntegrity(sourceSummary.plan);
      if (!planIntegrity.ok) {
        return errFrom(
          "STALE_PLAN",
          `Source task BuildPlan failed cryptographic integrity check: ${planIntegrity.error.message}`,
        );
      }
      if (
        sourceSummary.plan.taskId !== sourceTaskId ||
        sourceSummary.plan.worldId !== canonicalWorldId
      ) {
        return errFrom("FORBIDDEN", "Source task BuildPlan reference mismatch");
      }
    }

    const worldPortRes = this.host.getWorldPort(canonicalWorldId);
    if (!worldPortRes.ok) {
      return worldPortRes;
    }

    const runtimeRes = this.host.getWorldRuntimeForPreparation(canonicalWorldId);
    if (!runtimeRes.ok) {
      return runtimeRes;
    }
    const runtime = runtimeRes.value;

    const inputDigest = computeCanonicalRecoveryDigest(sourceTaskId, canonicalWorldId);
    const dedupeKey = `${principalId}\0${canonicalWorldId}\0${requestId}`;

    const inFlight = this.inFlightPrepares.get(dedupeKey);
    if (inFlight !== undefined) {
      if (inFlight.inputDigest !== inputDigest) {
        return errFrom(
          "INVALID_INPUT",
          `requestId "${requestId}" is already in flight with different request input`,
        );
      }
      return inFlight.promise;
    }

    const executePrepareRecovery = async (): Promise<Result<TaskReceipt>> => {
      if (signal.aborted) {
        return errFrom("CANCELLED", "Recovery preparation aborted before registration commit");
      }

      const known = this.knownRegistrations.get(dedupeKey);
      if (known !== undefined && known.inputDigest !== inputDigest) {
        return errFrom(
          "INVALID_INPUT",
          `requestId "${requestId}" was already used with different registration input`,
        );
      }

      const policyRes = this.loadAndValidatePolicy(canonicalWorldId);
      if (!policyRes.ok) {
        return policyRes;
      }
      const policy = policyRes.value;

      if (known === undefined) {
        const capPre = checkAdapterPreconditions(worldPortRes.value.capabilities());
        if (!capPre.ok) {
          return capPre;
        }
        if (sourceSummary.plan !== undefined) {
          const scopeCheck = validateObservationRequest({
            worldId: canonicalWorldId,
            region: sourceSummary.plan.region,
            policy,
          });
          if (!scopeCheck.ok) {
            return scopeCheck;
          }
        }
      }

      if (signal.aborted) {
        return errFrom("CANCELLED", "Recovery preparation aborted immediately before registration");
      }

      const lockCheck = runtime.verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }

      const regRes = await runtime.journal.register(
        { kind: "RECOVERY", sourceTaskId },
        principalId,
        requestId,
      );
      if (!regRes.ok) {
        return regRes;
      }

      const { taskId } = regRes.value;
      this.taskToWorld.set(taskId, canonicalWorldId);
      this.knownRegistrations.set(dedupeKey, { taskId, inputDigest });
      this.host.auditLogger?.emit({
        event: "TASK_REGISTERED",
        taskId,
        sourceTaskId,
        planKind: "RECOVERY",
        worldId: canonicalWorldId,
        phase: "CREATED",
        policyVersion: policy.version,
      });

      if (!this.registry.hasLaunched(taskId)) {
        const currentEvents = await journal.read(taskId);
        if (currentEvents.ok) {
          const summary = extractTaskSummaryFromEvents(currentEvents.value);
          if (summary.ok && summary.value.phase === "CREATED") {
            if (this.registry.markLaunched(taskId)) {
              this.launchBackgroundRecoveryPipeline({
                taskId,
                principalId,
                sourceTaskId,
                canonicalWorldId,
                initialPolicy: policy,
                initialRevision: summary.value.revision,
                journal: runtime.journal,
                verifyLockHeld: runtime.verifyLockHeld,
                worldPort: worldPortRes.value,
              });
            }
          }
        }
      }

      return ok({ taskId, phase: "CREATED" });
    };

    const promise = executePrepareRecovery();
    this.inFlightPrepares.set(dedupeKey, { inputDigest, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlightPrepares.get(dedupeKey)?.promise === promise) {
        this.inFlightPrepares.delete(dedupeKey);
      }
    }
  }

  async get(principalId: string, taskId: string): Promise<Result<TaskView>> {
    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }

    const foundRes = await this.locateTaskAcrossWorlds(taskId);
    if (!foundRes.ok) {
      return foundRes;
    }
    const { canonicalWorldId, journal, verifyLockHeld } = foundRes.value;
    let events = foundRes.value.events;

    const initialSummaryRes = extractTaskSummaryFromEvents(events);
    if (!initialSummaryRes.ok) {
      return initialSummaryRes;
    }
    if (initialSummaryRes.value.principalId !== principalId) {
      return errFrom("FORBIDDEN", `Principal "${principalId}" is not authorized to read this task`);
    }

    if (
      initialSummaryRes.value.phase === "AWAITING_APPROVAL" &&
      this.host.onCheckExpirationBeforeRead !== undefined &&
      journal.getHealth().status === "READY"
    ) {
      await this.host.onCheckExpirationBeforeRead({ taskId, journal, verifyLockHeld });
      const refreshed = await journal.read(taskId);
      if (refreshed.ok) {
        events = refreshed.value;
      }
    }

    const gateRes = await this.host.inspectWorldGate(canonicalWorldId);
    if (!gateRes.ok) {
      return gateRes;
    }

    return buildTaskViewFromEvents(events, gateRes.value);
  }

  async cancel(principalId: string, taskId: string): Promise<Result<CancelTaskResult>> {
    if (!isNonEmptyId(principalId)) {
      return errFrom("FORBIDDEN", "Caller principalId is missing or invalid");
    }
    if (!isNonEmptyId(taskId)) {
      return errFrom("INVALID_INPUT", "taskId must be a non-empty ID");
    }

    const foundRes = await this.locateTaskAcrossWorlds(taskId);
    if (!foundRes.ok) {
      return foundRes;
    }
    const { journal, verifyLockHeld } = foundRes.value;

    // Retry on REVISION_CONFLICT against authoritative journal state so concurrent
    // cancel() and background pipeline transitions resolve strictly via journal revision.
    const MAX_CONFLICT_RETRIES = 16;
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt += 1) {
      const readRes = await journal.read(taskId);
      if (!readRes.ok) {
        return readRes;
      }
      const summaryRes = extractTaskSummaryFromEvents(readRes.value);
      if (!summaryRes.ok) {
        return summaryRes;
      }
      const summary = summaryRes.value;

      if (summary.principalId !== principalId) {
        return errFrom(
          "FORBIDDEN",
          `Principal "${principalId}" is not authorized to cancel this task`,
        );
      }

      if (
        summary.phase === "AWAITING_APPROVAL" &&
        this.host.onCheckExpirationBeforeRead !== undefined &&
        journal.getHealth().status === "READY"
      ) {
        await this.host.onCheckExpirationBeforeRead({ taskId, journal, verifyLockHeld });
        const afterExpRead = await journal.read(taskId);
        if (afterExpRead.ok) {
          const afterExpSum = extractTaskSummaryFromEvents(afterExpRead.value);
          if (afterExpSum.ok && isTerminalTaskPhase(afterExpSum.value.phase)) {
            return ok({ accepted: false });
          }
        }
      }

      if (isTerminalTaskPhase(summary.phase)) {
        return ok({ accepted: false });
      }

      if (summary.phase === "CANCELLING") {
        const hadPrepRunner = this.registry.abortTask(taskId);
        const hadExecRunner = this.host.onTaskCancelling?.(taskId) ?? false;
        // If no background runner is active (e.g. already paused in AWAITING_APPROVAL/REVALIDATING), finalize now
        if (!hadPrepRunner && !hadExecRunner) {
          await this.finalizeCancellingToCancelled(journal, taskId);
        }
        return ok({ accepted: true });
      }

      // Non-terminal phase (CREATED..REVALIDATING):
      // Persist CANCELLING transition BEFORE returning accepted: true
      const appendRes = await journal.append(taskId, summary.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: makeEventId("ev-cancel"),
        at: this.host.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: summary.phase,
          toPhase: "CANCELLING",
          reason: "CANCELLED",
          error: {
            phase: summary.phase,
            code: "CANCELLED",
            message: "Task cancellation requested by caller",
          },
        },
      });

      if (!appendRes.ok) {
        if (appendRes.error.code === "REVISION_CONFLICT") {
          continue;
        }
        return appendRes;
      }

      // Durably in CANCELLING -> cancel any approval timer & abort any active in-flight runners
      const hadActivePrep = this.registry.abortTask(taskId);
      const hadActiveExec = this.host.onTaskCancelling?.(taskId) ?? false;
      this.host.auditLogger?.emit({
        event: "CANCEL_REQUESTED",
        taskId,
        worldId: summary.worldId,
        ...(summary.executionId !== undefined ? { executionId: summary.executionId } : {}),
        ...(summary.planHash !== undefined ? { planHash: summary.planHash } : {}),
        fromPhase: summary.phase,
        toPhase: "CANCELLING",
        reason: "CANCELLED",
        errorCode: "CANCELLED",
      });
      if (!hadActivePrep && !hadActiveExec) {
        // No background runner (e.g. already in AWAITING_APPROVAL or post-revalidation REVALIDATING): finalize immediately
        await this.finalizeCancellingToCancelled(journal, taskId);
      }
      return ok({ accepted: true });
    }

    return errFrom("REVISION_CONFLICT", `Unable to serialize cancellation for task "${taskId}"`);
  }

  private loadAndValidatePolicy(canonicalWorldId: string): Result<Policy> {
    const rawPolicyRes = this.host.getPolicy(canonicalWorldId);
    if (!rawPolicyRes.ok) {
      return rawPolicyRes;
    }
    return validatePolicy(rawPolicyRes.value, "policy");
  }

  private async validateSourceTaskAccess(
    principalId: string,
    sourceTaskId: string,
  ): Promise<Result<true>> {
    const found = await this.locateTaskAcrossWorlds(sourceTaskId);
    if (!found.ok) {
      return errFrom(
        found.error.code === "JOURNAL_ERROR" ? "JOURNAL_ERROR" : "INVALID_INPUT",
        `sourceTaskId "${sourceTaskId}" does not exist`,
      );
    }
    const summaryRes = extractTaskSummaryFromEvents(found.value.events);
    if (!summaryRes.ok) {
      return summaryRes;
    }
    if (summaryRes.value.principalId !== principalId) {
      return errFrom(
        "FORBIDDEN",
        `Principal "${principalId}" cannot reference sourceTaskId "${sourceTaskId}"`,
      );
    }
    if (!isTerminalTaskPhase(summaryRes.value.phase)) {
      return errFrom(
        "INVALID_INPUT",
        `sourceTaskId "${sourceTaskId}" is still active (${summaryRes.value.phase})`,
      );
    }
    return ok(true);
  }

  async locateTaskAcrossWorlds(taskId: string): Promise<
    Result<
      Readonly<{
        canonicalWorldId: string;
        journal: ManagedWorldJournal;
        verifyLockHeld: () => Result<true>;
        events: readonly import("@voxelmind/shared").JournalEvent[];
      }>
    >
  > {
    const cachedWorldId = this.taskToWorld.get(taskId);
    if (cachedWorldId !== undefined) {
      const rtRes = this.host.getWorldRuntimeForPreparation(cachedWorldId);
      if (rtRes.ok) {
        const readRes = await rtRes.value.journal.read(taskId);
        if (readRes.ok) {
          return ok({
            canonicalWorldId: cachedWorldId,
            journal: rtRes.value.journal,
            verifyLockHeld: rtRes.value.verifyLockHeld,
            events: readRes.value,
          });
        }
        if (readRes.error.code === "JOURNAL_ERROR") {
          return readRes;
        }
      }
    }

    let lastJournalError: DomainError | undefined;
    for (const rt of this.host.getAllWorldRuntimes()) {
      const readRes = await rt.journal.read(taskId);
      if (readRes.ok) {
        this.taskToWorld.set(taskId, rt.canonicalWorldId);
        return ok({
          canonicalWorldId: rt.canonicalWorldId,
          journal: rt.journal,
          verifyLockHeld: rt.verifyLockHeld,
          events: readRes.value,
        });
      }
      if (readRes.error.code === "JOURNAL_ERROR") {
        lastJournalError = readRes.error;
      }
    }

    if (lastJournalError !== undefined) {
      return { ok: false, error: lastJournalError };
    }
    return errFrom("INVALID_INPUT", `Task "${taskId}" does not exist`);
  }

  private launchBackgroundPipeline(params: {
    taskId: string;
    principalId: string;
    canonicalWorldId: string;
    request: TaskRequest;
    initialPolicy: Policy;
    initialRevision: number;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
    worldPort: WorldPort;
    llmPort: LlmPort | LlmAttemptFactory;
  }): void {
    const abortController = new AbortController();
    const activeEntry: ActivePreparationTask = {
      taskId: params.taskId,
      canonicalWorldId: params.canonicalWorldId,
      principalId: params.principalId,
      abortController,
      cancelRequested: false,
      donePromise: Promise.resolve(),
    };

    const run = async (): Promise<void> => {
      try {
        await this.executePreparationPipeline(params, activeEntry);
      } catch {
        // Isolate all unexpected background errors so no unhandledRejection ever escapes
        try {
          if (activeEntry.cancelRequested || activeEntry.abortController.signal.aborted) {
            await this.finalizeCancellingToCancelled(params.journal, params.taskId);
          } else {
            await this.commitTerminalFromLatest(
              params.journal,
              params.taskId,
              "FAILED",
              errFrom("INTERNAL_ERROR", "Unexpected error during background task preparation")
                .error,
            );
          }
        } catch {
          // Ignore secondary cleanup error during teardown/store failure
        }
      } finally {
        this.registry.deleteActive(params.taskId);
        // Handle late race where cancel() committed CANCELLING right as runner exited
        if (activeEntry.cancelRequested || activeEntry.abortController.signal.aborted) {
          try {
            await this.finalizeCancellingToCancelled(params.journal, params.taskId);
          } catch {
            // Ignore secondary shutdown error
          }
        }
      }
    };

    activeEntry.donePromise = run();
    this.registry.setActive(activeEntry);
  }

  private async executePreparationPipeline(
    params: {
      taskId: string;
      principalId: string;
      canonicalWorldId: string;
      request: TaskRequest;
      initialPolicy: Policy;
      initialRevision: number;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
      worldPort: WorldPort;
      llmPort: LlmPort | LlmAttemptFactory;
    },
    active: ActivePreparationTask,
  ): Promise<void> {
    const { taskId, canonicalWorldId, request, initialPolicy, journal, worldPort, llmPort } =
      params;
    const signal = active.abortController.signal;

    let currentPhase: NonTerminalTaskPhase = "CREATED";
    let currentRevision = params.initialRevision;

    const isCancelled = (): boolean => active.cancelRequested || signal.aborted;

    const checkEnvironmentStillValid = async (): Promise<Result<Policy>> => {
      const lockCheck = params.verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }
      const quarantinedRes = await journal.listQuarantined(canonicalWorldId);
      if (!quarantinedRes.ok) {
        return quarantinedRes;
      }
      if (quarantinedRes.value.length > 0) {
        return errFrom(
          "WORLD_QUARANTINED",
          `World "${canonicalWorldId}" became quarantined during preparation`,
        );
      }
      const latestPolicyRes = this.loadAndValidatePolicy(canonicalWorldId);
      if (!latestPolicyRes.ok) {
        return latestPolicyRes;
      }
      if (!isDeepStrictEqual(latestPolicyRes.value, initialPolicy)) {
        return errFrom("POLICY_CHANGED", "Trusted policy changed during preparation");
      }
      return latestPolicyRes;
    };

    const verifyDispatch = async (): Promise<Result<void>> => {
      const events = await journal.read(taskId);
      if (!events.ok) return events;
      const summary = extractTaskSummaryFromEvents(events.value);
      if (!summary.ok) return summary;
      if (summary.value.principalId !== params.principalId)
        return errFrom("FORBIDDEN", "작업 소유자가 일치하지 않습니다.");
      if (summary.value.phase !== "PLANNING" || summary.value.revision !== currentRevision)
        return errFrom("REVISION_CONFLICT", "계획 단계가 변경되었습니다.");
      const latest = await checkEnvironmentStillValid();
      if (!latest.ok) return latest;
      if (isCancelled() || !this.host.isAcceptingWork())
        return errFrom("CANCELLED", "계획이 중단되었습니다.");
      const lock = params.verifyLockHeld();
      return lock.ok ? ok(undefined) : lock;
    };

    const appendGuarded = async (
      event: JournalAppend,
    ): Promise<Result<{ revision: number }> | "STOPPED_CANCELLED"> => {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return "STOPPED_CANCELLED";
      }
      const res = await journal.append(taskId, currentRevision, event);
      if (res.ok) {
        currentRevision = res.value.revision;
        return ok({ revision: currentRevision });
      }
      if (res.error.code === "REVISION_CONFLICT") {
        // Re-read authoritative state: if cancel() won the revision race, finalize CANCELLED and stop!
        const reread = await journal.read(taskId);
        if (reread.ok) {
          const s = extractTaskSummaryFromEvents(reread.value);
          if (s.ok) {
            currentRevision = s.value.revision;
            if (s.value.phase === "CANCELLING" || s.value.phase === "CANCELLED") {
              active.cancelRequested = true;
              await this.finalizeCancellingToCancelled(journal, taskId);
              return "STOPPED_CANCELLED";
            }
            if (isTerminalTaskPhase(s.value.phase)) {
              return "STOPPED_CANCELLED";
            }
          }
        }
      }
      return res;
    };

    const transitionTo = async (
      toPhase: Exclude<TaskPhase, "CREATED" | "REVALIDATING">,
      error?: DomainError,
      planHashOverride?: string,
    ): Promise<boolean> => {
      const safeError =
        error !== undefined ? (this.host.auditLogger?.sanitizeError(error) ?? error) : undefined;
      const taskError: TaskError | undefined =
        safeError !== undefined
          ? { phase: currentPhase, code: safeError.code, message: safeError.message }
          : undefined;
      const fromPhaseSnapshot = currentPhase;
      const res = await appendGuarded({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: makeEventId(`ev-${toPhase.toLowerCase()}`),
        at: this.host.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: currentPhase,
          toPhase,
          ...(safeError !== undefined && taskError !== undefined
            ? { reason: safeError.code, error: taskError }
            : {}),
        },
      });
      if (res === "STOPPED_CANCELLED" || !res.ok) {
        return false;
      }
      this.host.auditLogger?.emit({
        event: "PHASE_CHANGED",
        taskId,
        worldId: canonicalWorldId,
        ...(planHashOverride !== undefined ? { planHash: planHashOverride } : {}),
        fromPhase: fromPhaseSnapshot,
        toPhase,
        phase: toPhase,
        ...(safeError !== undefined
          ? { errorCode: safeError.code, reason: safeError.message }
          : {}),
      });
      if (!isTerminalTaskPhase(toPhase)) {
        currentPhase = toPhase;
      }
      return true;
    };

    const handleFailure = async (
      error: DomainError,
      allowRejectFromPlanning = false,
    ): Promise<void> => {
      if (isCancelled() || error.code === "CANCELLED") {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }
      if (error.code === "JOURNAL_ERROR") {
        // Journal is unavailable or STORE_UNCERTAIN; stop without fabricating state
        return;
      }
      if (error.code === "NEEDS_INPUT" && currentPhase === "PLANNING") {
        await transitionTo("NEEDS_INPUT", error);
        return;
      }
      if (currentPhase === "VALIDATING" && VALIDATING_REJECTION_CODES.has(error.code)) {
        await transitionTo("REJECTED", error);
        return;
      }
      if (
        allowRejectFromPlanning &&
        currentPhase === "PLANNING" &&
        VALIDATING_REJECTION_CODES.has(error.code)
      ) {
        const movedToValidating = await transitionTo("VALIDATING");
        if (movedToValidating) {
          await transitionTo("REJECTED", error);
        }
        return;
      }
      await transitionTo("FAILED", error);
    };

    // -------------------------------------------------------------------------
    // Stage 1: CREATED -> OBSERVING
    // -------------------------------------------------------------------------
    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }

    const envBeforeObserve = await checkEnvironmentStillValid();
    if (!envBeforeObserve.ok) {
      await handleFailure(envBeforeObserve.error);
      return;
    }

    if (!(await transitionTo("OBSERVING"))) {
      return;
    }

    let snapshot: Snapshot | undefined;
    let readRetriesUsed = 0;
    for (;;) {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }
      const envCheck = await checkEnvironmentStillValid();
      if (!envCheck.ok) {
        await handleFailure(envCheck.error);
        return;
      }
      const scheduler = this.host.scheduler ?? createNodeTimerScheduler();
      const obsRes: Result<Snapshot> = await raceWithMonotonicCallTimeout({
        parentSignal: signal,
        timeoutMs: envCheck.value.maxCallMs,
        scheduler,
        invoke: (callSignal) =>
          observeWorld({
            world: worldPort,
            worldId: canonicalWorldId,
            region: request.region,
            policy: envCheck.value,
            signal: callSignal,
          }),
        timeoutMessage: "World observation exceeded maxCallMs timeout",
        cancelledMessage: "Task cancelled during world observation",
        throwMessage: "WorldPort threw an unexpected error during read",
      });

      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }

      if (obsRes.ok) {
        snapshot = obsRes.value;
        break;
      }

      const normalizedError: DomainError = obsRes.error;

      const postReadEnv = await checkEnvironmentStillValid();
      const policyChanged = !postReadEnv.ok && postReadEnv.error.code === "POLICY_CHANGED";

      if (
        shouldRetryReadError({
          error: normalizedError,
          retriesUsed: readRetriesUsed,
          cancelled: isCancelled(),
          policyChanged,
        })
      ) {
        readRetriesUsed += 1;
        continue;
      }

      await handleFailure(policyChanged ? postReadEnv.error : normalizedError);
      return;
    }

    // Re-check policy & cancellation after async observation completes
    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }
    const envAfterObserve = await checkEnvironmentStillValid();
    if (!envAfterObserve.ok) {
      await handleFailure(envAfterObserve.error);
      return;
    }

    // -------------------------------------------------------------------------
    // Stage 2: OBSERVING -> PLANNING (Design Engine + Voxel Engine)
    // -------------------------------------------------------------------------
    if (!(await transitionTo("PLANNING"))) {
      return;
    }

    const metered = typeof llmPort === "function";
    if (metered) {
      const goal = request.goal.normalize("NFKC");
      if ([taskId, params.principalId].some((id) => goal.includes(id.normalize("NFKC")))) {
        await handleFailure(
          errFrom("FORBIDDEN", "목표에 내부 식별자가 포함되어 있습니다.").error,
          true,
        );
        return;
      }
    }
    const budgetTracker = TaskModelBudgetTracker.fromPolicy(initialPolicy);
    let design: Design | undefined;
    let modelRetriesUsed = 0;

    for (;;) {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }

      const envCheck = await checkEnvironmentStillValid();
      if (!envCheck.ok) {
        await handleFailure(envCheck.error);
        return;
      }
      budgetTracker.applyPolicyLimits(envCheck.value);

      const budgetPre = budgetTracker.canReserveCall();
      if (!budgetPre.ok) {
        await handleFailure(budgetPre.error);
        return;
      }

      const started = performance.now();
      const { port, audit } = metered
        ? llmPort({ taskId, policy: envCheck.value, verifyDispatch })
        : { port: llmPort, audit: undefined };
      const scheduler = this.host.scheduler ?? createNodeTimerScheduler();
      const callSig = createScopedCallSignalWithScheduler(
        signal,
        Math.min(10_000, envCheck.value.maxCallMs),
        scheduler,
      );
      let designRes: Awaited<ReturnType<typeof generateDesign>>;
      let settled = false;
      let resolveFallback: ((kind: "TIMED_OUT" | "ABORTED") => void) | undefined;
      const fallbackPromise = new Promise<"TIMED_OUT" | "ABORTED">((resolve) => {
        resolveFallback = resolve;
      });
      const onScopedAbort = (): void => {
        const fallback = () => {
          if (!settled) {
            resolveFallback?.(callSig.timedOut() ? "TIMED_OUT" : "ABORTED");
          }
        };
        // 호출별 포트가 중단을 관측하고 동기 정산을 마칠 마이크로태스크를 먼저 처리한다.
        if (metered) setImmediate(fallback);
        else queueMicrotask(fallback);
      };
      callSig.signal.addEventListener("abort", onScopedAbort, { once: true });
      try {
        const designPromise = generateDesign({
          goal: request.goal,
          snapshot,
          policy: envCheck.value,
          llm: port,
          budget: budgetTracker.toDesignCallBudget(),
          signal: callSig.signal,
        });
        designPromise.catch(() => undefined);

        const raced = await Promise.race([
          designPromise.then(
            (res) => ({ kind: "SETTLED" as const, res }),
            () => ({ kind: "THREW" as const }),
          ),
          fallbackPromise.then((fb) => ({ kind: fb })),
        ]);
        settled = true;

        if (raced.kind === "SETTLED") {
          designRes = raced.res;
        } else if (raced.kind === "TIMED_OUT") {
          designRes = {
            ok: false,
            error: errFrom("TIMEOUT", "Model design call exceeded maxCallMs timeout", true).error,
            callDispatched: true,
          };
        } else if (raced.kind === "ABORTED") {
          designRes = {
            ok: false,
            error: errFrom("CANCELLED", "Model design call cancelled").error,
            callDispatched: true,
          };
        } else {
          designRes = {
            ok: false,
            error: errFrom("PROVIDER_ERROR", "LlmPort threw an unexpected error").error,
            callDispatched: true,
          };
        }
      } finally {
        settled = true;
        callSig.signal.removeEventListener("abort", onScopedAbort);
        callSig.cleanup();
      }

      if (callSig.timedOut() && !designRes.ok && designRes.error.code === "CANCELLED") {
        designRes = {
          ...designRes,
          error: errFrom("TIMEOUT", "Model design call exceeded maxCallMs timeout", true).error,
        };
      }
      if (designRes.callDispatched || audit) {
        const usageForTracker = designRes.ok ? designRes.value.usage : designRes.usage;
        const recordRes = designRes.callDispatched
          ? budgetTracker.recordDispatchedCall(
              usageForTracker,
              !designRes.ok && designRes.usageUncertain,
            )
          : ok(undefined);
        const snap = budgetTracker.getSnapshot();
        this.host.auditLogger?.emit({
          event: "MODEL_CALL_RECORDED",
          taskId,
          worldId: canonicalWorldId,
          phase: "PLANNING",
          modelCallsUsed: snap.callsUsed,
          tokensUsed: snap.totalTokensUsed,
          ...(audit
            ? {
                model: audit(),
                retry: modelRetriesUsed > 0,
                callDispatched: designRes.callDispatched,
                ...(usageForTracker ?? {}),
                usageUncertain: snap.usageUncertain,
                remainingCalls: snap.remainingCalls,
                remainingTokens: snap.remainingTokens,
                elapsedMs: Math.round(performance.now() - started),
              }
            : {}),
          outcome: designRes.ok
            ? "SUCCESS"
            : designRes.error.code === "CANCELLED"
              ? "CANCELLED"
              : "FAILED",
          ...(!designRes.ok
            ? {
                errorCode: designRes.error.code,
                reason: designRes.error.message,
              }
            : {}),
        });
        if (!recordRes.ok && designRes.ok) {
          // Exceeded cumulative task token budget on returned usage
          await handleFailure(recordRes.error);
          return;
        }
      }

      // Even if provider ignored AbortSignal and returned late design, cancel ALWAYS wins!
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }

      const postLlmEnv = await checkEnvironmentStillValid();
      if (!postLlmEnv.ok) {
        await handleFailure(postLlmEnv.error);
        return;
      }

      if (designRes.ok) {
        design = designRes.value.design;
        break;
      }

      const normalizedError = designRes.error;
      // 비용 원장 장애와 작업 저널 장애는 별개다. 정상 작업 저널에 실패를 남긴다.
      if (metered && normalizedError.code === "JOURNAL_ERROR") {
        await transitionTo("FAILED", normalizedError);
        return;
      }

      if (
        designRes.callDispatched &&
        shouldRetryModelError({
          error: normalizedError,
          retriesUsed: modelRetriesUsed,
          cancelled: isCancelled(),
          policyChanged: false,
          budget: budgetTracker,
        })
      ) {
        modelRetriesUsed += 1;
        continue;
      }

      // Domain scope rejections from LLM (UNSUPPORTED / OUT_OF_BOUNDS / FORBIDDEN) go to REJECTED;
      // NEEDS_INPUT goes to NEEDS_INPUT; budget/provider/timeout errors go to FAILED.
      const isLlmDomainRejection =
        normalizedError.code === "UNSUPPORTED" ||
        normalizedError.code === "OUT_OF_BOUNDS" ||
        normalizedError.code === "FORBIDDEN";
      await handleFailure(normalizedError, isLlmDomainRejection);
      return;
    }

    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }

    const envBeforeCompile = await checkEnvironmentStillValid();
    if (!envBeforeCompile.ok) {
      await handleFailure(envBeforeCompile.error);
      return;
    }

    const compileRes = compileBuildPlan({
      taskId,
      design,
      snapshot,
      policy: envBeforeCompile.value,
    });
    if (!compileRes.ok) {
      await handleFailure(compileRes.error, true);
      return;
    }
    const compiledPlan = compileRes.value;

    // -------------------------------------------------------------------------
    // Stage 3: PLANNING -> VALIDATING (Independent Build Engine validation)
    // -------------------------------------------------------------------------
    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }

    if (!(await transitionTo("VALIDATING"))) {
      return;
    }

    const envForValidation = await checkEnvironmentStillValid();
    if (!envForValidation.ok) {
      await handleFailure(envForValidation.error);
      return;
    }

    const validationRes = validateBuildPlanForPolicy({
      expectedTaskId: taskId,
      request,
      design,
      snapshot,
      plan: compiledPlan,
      policy: envForValidation.value,
      capabilities: worldPort.capabilities(),
    });
    if (!validationRes.ok) {
      await handleFailure(validationRes.error);
      return;
    }

    // -------------------------------------------------------------------------
    // Stage 4: Persist verified immutable PLAN -> VALIDATING -> AWAITING_APPROVAL
    // -------------------------------------------------------------------------
    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }

    const envBeforePlanSave = await checkEnvironmentStillValid();
    if (!envBeforePlanSave.ok) {
      await handleFailure(envBeforePlanSave.error);
      return;
    }

    const planAppendRes = await appendGuarded({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: makeEventId("ev-plan"),
      at: this.host.now(),
      kind: "PLAN",
      payload: {
        plan: compiledPlan,
        snapshot,
      },
    });
    if (planAppendRes === "STOPPED_CANCELLED") {
      return;
    }
    if (!planAppendRes.ok) {
      // NEVER enter AWAITING_APPROVAL if persisting the immutable plan failed!
      await handleFailure(planAppendRes.error);
      return;
    }

    // Final check for policy change or cancellation right before publishing AWAITING_APPROVAL
    const envBeforePublish = await checkEnvironmentStillValid();
    if (!envBeforePublish.ok) {
      await handleFailure(envBeforePublish.error);
      return;
    }

    const enteredAwaiting = await transitionTo("AWAITING_APPROVAL", undefined, compiledPlan.hash);
    if (enteredAwaiting && this.host.onEnteredAwaitingApproval !== undefined) {
      this.host.onEnteredAwaitingApproval({ taskId, canonicalWorldId });
    }
  }

  private launchBackgroundRecoveryPipeline(params: {
    taskId: string;
    principalId: string;
    sourceTaskId: string;
    canonicalWorldId: string;
    initialPolicy: Policy;
    initialRevision: number;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
    worldPort: WorldPort;
  }): void {
    const abortController = new AbortController();
    const active: ActivePreparationTask = {
      taskId: params.taskId,
      canonicalWorldId: params.canonicalWorldId,
      principalId: params.principalId,
      abortController,
      cancelRequested: false,
      donePromise: Promise.resolve(),
    };

    const run = async (): Promise<void> => {
      try {
        await this.runRecoveryPreparationPipeline(active, params);
      } catch (unexpected) {
        try {
          if (active.cancelRequested || active.abortController.signal.aborted) {
            await this.finalizeCancellingToCancelled(params.journal, params.taskId);
          } else if (!this.shuttingDown) {
            const message =
              unexpected instanceof Error
                ? unexpected.message
                : "Unexpected internal error during recovery preparation";
            await this.commitTerminalFromLatest(
              params.journal,
              params.taskId,
              "FAILED",
              errFrom("INTERNAL_ERROR", message).error,
            );
          }
        } catch {
          // Ignore secondary cleanup error during teardown/store failure
        }
      } finally {
        this.registry.deleteActive(params.taskId);
        if (active.cancelRequested || active.abortController.signal.aborted) {
          try {
            await this.finalizeCancellingToCancelled(params.journal, params.taskId);
          } catch {
            // Ignore secondary shutdown error
          }
        }
      }
    };

    active.donePromise = run();
    this.registry.setActive(active);
  }

  private async runRecoveryPreparationPipeline(
    active: ActivePreparationTask,
    params: {
      taskId: string;
      sourceTaskId: string;
      canonicalWorldId: string;
      initialPolicy: Policy;
      initialRevision: number;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
      worldPort: WorldPort;
    },
  ): Promise<void> {
    const {
      taskId,
      sourceTaskId,
      canonicalWorldId,
      initialPolicy,
      journal,
      verifyLockHeld,
      worldPort,
    } = params;
    const signal = active.abortController.signal;
    let currentRevision = params.initialRevision;
    let currentPhase: NonTerminalTaskPhase = "CREATED";

    const isCancelled = (): boolean => active.cancelRequested || signal.aborted;

    const checkEnvironmentStillValid = async (): Promise<Result<Policy>> => {
      if (this.shuttingDown) {
        return errFrom("WORLD_UNAVAILABLE", "Service is shutting down");
      }
      if (isCancelled()) {
        return errFrom("CANCELLED", "Recovery preparation cancelled");
      }
      const lockCheck = verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }
      const policyRes = this.loadAndValidatePolicy(canonicalWorldId);
      if (!policyRes.ok) {
        return policyRes;
      }
      if (policyRes.value.version !== initialPolicy.version) {
        return errFrom(
          "POLICY_CHANGED",
          `Trusted policy version changed during recovery preparation ("${initialPolicy.version}" -> "${policyRes.value.version}")`,
        );
      }
      const quarantined = await journal.listQuarantined(canonicalWorldId);
      if (!quarantined.ok) {
        return quarantined;
      }
      if (quarantined.value.length > 0) {
        return errFrom(
          "WORLD_QUARANTINED",
          `World "${canonicalWorldId}" became quarantined during recovery preparation`,
        );
      }
      return policyRes;
    };

    const appendGuarded = async (
      event: JournalAppend,
    ): Promise<Result<Readonly<{ revision: number; sequence: number }>> | "STOPPED_CANCELLED"> => {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return "STOPPED_CANCELLED";
      }
      const lockCheck = verifyLockHeld();
      if (!lockCheck.ok) {
        return lockCheck;
      }

      const res = await journal.append(taskId, currentRevision, event);
      if (res.ok) {
        currentRevision = res.value.revision;
        return res;
      }

      if (res.error.code === "REVISION_CONFLICT") {
        const readRes = await journal.read(taskId);
        if (readRes.ok) {
          const sumRes = extractTaskSummaryFromEvents(readRes.value);
          if (sumRes.ok) {
            currentRevision = sumRes.value.revision;
            if (
              sumRes.value.phase === "CANCELLING" ||
              sumRes.value.phase === "CANCELLED" ||
              isCancelled()
            ) {
              await this.finalizeCancellingToCancelled(journal, taskId);
              return "STOPPED_CANCELLED";
            }
          }
        }
      }
      return res;
    };

    const transitionTo = async (
      toPhase: AppendableTaskPhase,
      error?: DomainError,
      planHashOverride?: string,
      recoveryExcludedCount?: number,
    ): Promise<boolean> => {
      const fromPhaseSnapshot = currentPhase;
      const safeError =
        error !== undefined ? (this.host.auditLogger?.sanitizeError(error) ?? error) : undefined;
      const taskError: TaskError | undefined =
        safeError !== undefined
          ? {
              phase: currentPhase,
              code: safeError.code,
              message: safeError.message,
            }
          : undefined;

      const res = await appendGuarded({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: makeEventId(`ev-phase-${toPhase.toLowerCase()}`),
        at: this.host.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: currentPhase,
          toPhase,
          ...(safeError !== undefined && taskError !== undefined
            ? { reason: safeError.code, error: taskError }
            : {}),
        },
      });
      if (res === "STOPPED_CANCELLED" || !res.ok) {
        return false;
      }
      this.host.auditLogger?.emit({
        event: "PHASE_CHANGED",
        taskId,
        sourceTaskId,
        planKind: "RECOVERY",
        worldId: canonicalWorldId,
        ...(planHashOverride !== undefined ? { planHash: planHashOverride } : {}),
        fromPhase: fromPhaseSnapshot,
        toPhase,
        phase: toPhase,
        ...(recoveryExcludedCount !== undefined ? { recoveryExcludedCount } : {}),
        ...(safeError !== undefined
          ? { errorCode: safeError.code, reason: safeError.message }
          : {}),
      });
      if (!isTerminalTaskPhase(toPhase)) {
        currentPhase = toPhase;
      }
      return true;
    };

    const persistRecoveryExclusions = async (
      exclusions: readonly RecoveryExclusion[],
      errors: readonly DomainError[] = [],
    ): Promise<boolean> => {
      if (exclusions.length === 0 && errors.length === 0) {
        return true;
      }
      const safeErrors = errors.map((e) => this.host.auditLogger?.sanitizeError(e) ?? e);
      const res = await appendGuarded({
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: makeEventId("ev-recovery-exclusions"),
        at: this.host.now(),
        kind: "RECONCILIATION",
        payload: {
          reconciliation: {
            checkedAt: this.host.now(),
            writes: [],
            targetMismatches: [],
            targetUnverified: [],
            recoveryExcluded: exclusions.map((e) => ({
              sourceOperationId: e.sourceOperationId,
              position: { ...e.position },
              reason: e.reason,
            })),
            errors: safeErrors,
          },
        },
      });
      return res !== "STOPPED_CANCELLED" && res.ok;
    };

    const rejectWithUnavailable = async (
      reason: DomainError,
      exclusions: readonly RecoveryExclusion[],
    ): Promise<void> => {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }
      if (currentPhase === "OBSERVING") {
        if (!(await transitionTo("PLANNING"))) return;
      }
      if (currentPhase === "PLANNING") {
        if (!(await transitionTo("VALIDATING"))) return;
      }
      if (exclusions.length > 0) {
        const persisted = await persistRecoveryExclusions(exclusions, [reason]);
        if (!persisted) return;
      }
      await transitionTo("REJECTED", reason, undefined, exclusions.length);
    };

    const handleFailure = async (error: DomainError): Promise<void> => {
      if (isCancelled() || error.code === "CANCELLED") {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }
      if (error.code === "JOURNAL_ERROR") {
        return;
      }
      if (currentPhase === "VALIDATING" && VALIDATING_REJECTION_CODES.has(error.code)) {
        await transitionTo("REJECTED", error);
        return;
      }
      if (currentPhase === "PLANNING" && VALIDATING_REJECTION_CODES.has(error.code)) {
        if (await transitionTo("VALIDATING")) {
          await transitionTo("REJECTED", error);
        }
        return;
      }
      await transitionTo("FAILED", error);
    };

    // -------------------------------------------------------------------------
    // Stage 1: CREATED -> OBSERVING (Read source journal + observe source region)
    // -------------------------------------------------------------------------
    const envBeforeObserve = await checkEnvironmentStillValid();
    if (!envBeforeObserve.ok) {
      await handleFailure(envBeforeObserve.error);
      return;
    }

    if (!(await transitionTo("OBSERVING"))) {
      return;
    }

    const srcEventsRes = await journal.read(sourceTaskId);
    if (!srcEventsRes.ok) {
      await handleFailure(srcEventsRes.error);
      return;
    }
    const sourceEvents = srcEventsRes.value;
    const extractedRes = extractRecoverySourceRecords(sourceEvents);
    if (!extractedRes.ok) {
      await handleFailure(extractedRes.error);
      return;
    }
    const extracted = extractedRes.value;

    if (extracted.plan === undefined) {
      await rejectWithUnavailable(
        errFrom(
          "RECOVERY_UNAVAILABLE",
          `Source task "${sourceTaskId}" has no stored BuildPlan or recoverable placements`,
        ).error,
        extracted.journalExclusions,
      );
      return;
    }

    const targetRegion = extracted.plan.region;
    let snapshot: Snapshot | undefined;
    let readRetriesUsed = 0;

    for (;;) {
      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }
      const envCheck = await checkEnvironmentStillValid();
      if (!envCheck.ok) {
        await handleFailure(envCheck.error);
        return;
      }
      const scheduler = this.host.scheduler ?? createNodeTimerScheduler();
      const obsRes: Result<Snapshot> = await raceWithMonotonicCallTimeout({
        parentSignal: signal,
        timeoutMs: envCheck.value.maxCallMs,
        scheduler,
        invoke: (callSignal) =>
          observeWorld({
            world: worldPort,
            worldId: canonicalWorldId,
            region: targetRegion,
            policy: envCheck.value,
            signal: callSignal,
          }),
        timeoutMessage: "Recovery world observation exceeded maxCallMs timeout",
        cancelledMessage: "Recovery preparation cancelled during world observation",
        throwMessage: "WorldPort threw an unexpected error during recovery observation",
      });

      if (isCancelled()) {
        await this.finalizeCancellingToCancelled(journal, taskId);
        return;
      }

      if (obsRes.ok) {
        snapshot = obsRes.value;
        break;
      }

      const postReadEnv = await checkEnvironmentStillValid();
      const policyChanged = !postReadEnv.ok && postReadEnv.error.code === "POLICY_CHANGED";

      if (
        shouldRetryReadError({
          error: obsRes.error,
          retriesUsed: readRetriesUsed,
          cancelled: isCancelled(),
          policyChanged,
        })
      ) {
        readRetriesUsed += 1;
        continue;
      }

      await handleFailure(policyChanged ? postReadEnv.error : obsRes.error);
      return;
    }

    const envAfterObserve = await checkEnvironmentStillValid();
    if (!envAfterObserve.ok) {
      await handleFailure(envAfterObserve.error);
      return;
    }

    // -------------------------------------------------------------------------
    // Stage 2: OBSERVING -> PLANNING (Candidate extraction + verifyOwnership)
    // -------------------------------------------------------------------------
    if (!(await transitionTo("PLANNING"))) {
      return;
    }

    const scheduler = this.host.scheduler ?? createNodeTimerScheduler();
    const sourceOperationIds = new Set<string>();
    for (const ev of sourceEvents) {
      if (ev.kind === "PLAN") {
        for (const op of ev.payload.plan.operations) {
          sourceOperationIds.add(op.operationId);
        }
      } else if (ev.kind === "WRITE_INTENT") {
        sourceOperationIds.add(ev.payload.operationId);
      }
    }
    this.host.onRecoveryVerificationScopeChanged?.({
      recoveryTaskId: taskId,
      sourceTaskId: params.sourceTaskId,
      canonicalWorldId,
      sourceOperationIds,
    });
    let planResult: Awaited<ReturnType<typeof planRecoveryFromSourceTask>>;
    try {
      planResult = await planRecoveryFromSourceTask({
        recoveryTaskId: taskId,
        canonicalWorldId,
        sourceEvents,
        currentSnapshot: snapshot,
        policy: envAfterObserve.value,
        capabilities: worldPort.capabilities(),
        worldPort,
        signal,
        runWorldCall: (invoke, label) =>
          raceWithMonotonicCallTimeout({
            parentSignal: signal,
            timeoutMs: envAfterObserve.value.maxCallMs,
            scheduler,
            invoke,
            timeoutMessage: `Recovery ${label} exceeded maxCallMs timeout`,
            cancelledMessage: `Recovery preparation cancelled during ${label}`,
            throwMessage: `WorldPort threw an unexpected error during ${label}`,
          }),
      });
    } finally {
      this.host.onRecoveryVerificationScopeChanged?.(undefined);
    }

    if (isCancelled()) {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }

    if (!planResult.ok) {
      await handleFailure(planResult.error);
      return;
    }

    if (planResult.value.status === "UNAVAILABLE") {
      await rejectWithUnavailable(planResult.value.reason, planResult.value.recoveryExcluded);
      return;
    }

    const { plan: recoveryPlan, recoveryExcluded } = planResult.value;

    // -------------------------------------------------------------------------
    // Stage 3: PLANNING -> VALIDATING (Independent RECOVERY plan validation)
    // -------------------------------------------------------------------------
    if (!(await transitionTo("VALIDATING"))) {
      return;
    }

    const envForValidation = await checkEnvironmentStillValid();
    if (!envForValidation.ok) {
      await handleFailure(envForValidation.error);
      return;
    }

    const validationRes = validateRecoveryPlan({
      expectedTaskId: taskId,
      expectedWorldId: canonicalWorldId,
      plan: recoveryPlan,
      sourceEvents,
      snapshot,
      policy: envForValidation.value,
      capabilities: worldPort.capabilities(),
      requireExactSnapshotMatch: true,
    });
    if (!validationRes.ok) {
      await handleFailure(validationRes.error);
      return;
    }

    // -------------------------------------------------------------------------
    // Stage 4: Persist RECOVERY PLAN + exclusions -> VALIDATING -> AWAITING_APPROVAL
    // -------------------------------------------------------------------------
    const envBeforePlanSave = await checkEnvironmentStillValid();
    if (!envBeforePlanSave.ok) {
      await handleFailure(envBeforePlanSave.error);
      return;
    }

    const planAppendRes = await appendGuarded({
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: makeEventId("ev-recovery-plan"),
      at: this.host.now(),
      kind: "PLAN",
      payload: {
        plan: recoveryPlan,
        snapshot,
      },
    });
    if (planAppendRes === "STOPPED_CANCELLED") {
      return;
    }
    if (!planAppendRes.ok) {
      await handleFailure(planAppendRes.error);
      return;
    }

    if (recoveryExcluded.length > 0) {
      const exclusionsSaved = await persistRecoveryExclusions(recoveryExcluded);
      if (!exclusionsSaved) {
        return;
      }
    }

    const envBeforePublish = await checkEnvironmentStillValid();
    if (!envBeforePublish.ok) {
      await handleFailure(envBeforePublish.error);
      return;
    }

    const enteredAwaiting = await transitionTo(
      "AWAITING_APPROVAL",
      undefined,
      recoveryPlan.hash,
      recoveryExcluded.length,
    );
    if (enteredAwaiting && this.host.onEnteredAwaitingApproval !== undefined) {
      this.host.onEnteredAwaitingApproval({ taskId, canonicalWorldId });
    }
  }

  private async finalizeCancellingToCancelled(
    journal: ManagedWorldJournal,
    taskId: string,
  ): Promise<void> {
    const MAX_RETRIES = 8;
    for (let i = 0; i < MAX_RETRIES; i += 1) {
      const readRes = await journal.read(taskId);
      if (!readRes.ok) {
        return;
      }
      const summaryRes = extractTaskSummaryFromEvents(readRes.value);
      if (!summaryRes.ok) {
        return;
      }
      const s = summaryRes.value;
      if (isTerminalTaskPhase(s.phase)) {
        return;
      }

      if (s.phase !== "CANCELLING") {
        const toCancelling = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: makeEventId("ev-cancel-sync"),
          at: this.host.now(),
          kind: "TASK",
          payload: {
            eventType: "PHASE_CHANGED",
            fromPhase: s.phase,
            toPhase: "CANCELLING",
            reason: "CANCELLED",
            error: {
              phase: s.phase,
              code: "CANCELLED",
              message: "Task cancelled during preparation",
            },
          },
        });
        if (!toCancelling.ok) {
          if (toCancelling.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return;
        }
        // Proceed immediately to CANCELLED on next iteration
        continue;
      }

      const hasAppliedOrUnknown = s.confirmedAppliedIds.length > 0 || s.unknownIds.length > 0;
      const terminalPhase: "CANCELLED" | "PARTIAL" = hasAppliedOrUnknown ? "PARTIAL" : "CANCELLED";
      const cancelMessage = hasAppliedOrUnknown
        ? "Task cancelled after world writes were applied or left unknown"
        : "Task cancelled with 0 world writes";

      if (s.executionId !== undefined && s.result === undefined) {
        const sumRes = await journal.append(taskId, s.revision, {
          schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
          eventId: `ev-cancel-summary-${s.executionId}`,
          at: this.host.now(),
          kind: "SUMMARY",
          payload: {
            summary: {
              taskId,
              executionId: s.executionId,
              status: terminalPhase,
              confirmedApplied: [...s.confirmedAppliedIds],
              confirmedNotApplied: [...s.confirmedNotAppliedIds],
              notIssued: [...s.notIssuedIds],
              unknown: [...s.unknownIds],
              targetMismatches: [],
              targetUnverified: [],
              recoveryExcluded: [],
              errors: [errFrom("CANCELLED", cancelMessage).error],
            },
          },
        });
        if (!sumRes.ok) {
          if (sumRes.error.code === "REVISION_CONFLICT") {
            continue;
          }
          return;
        }
        continue;
      }

      const toCancelled = await journal.append(taskId, s.revision, {
        schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
        eventId: makeEventId(`ev-${terminalPhase.toLowerCase()}`),
        at: this.host.now(),
        kind: "TASK",
        payload: {
          eventType: "PHASE_CHANGED",
          fromPhase: "CANCELLING",
          toPhase: terminalPhase,
          reason: "CANCELLED",
          error: {
            phase: "CANCELLING",
            code: "CANCELLED",
            message: cancelMessage,
          },
        },
      });
      if (toCancelled.ok || toCancelled.error.code !== "REVISION_CONFLICT") {
        return;
      }
    }
  }

  private async commitTerminalFromLatest(
    journal: ManagedWorldJournal,
    taskId: string,
    toPhase: "FAILED",
    error: DomainError,
  ): Promise<void> {
    const readRes = await journal.read(taskId);
    if (!readRes.ok) {
      return;
    }
    const summaryRes = extractTaskSummaryFromEvents(readRes.value);
    if (!summaryRes.ok || isTerminalTaskPhase(summaryRes.value.phase)) {
      return;
    }
    if (summaryRes.value.phase === "CANCELLING") {
      await this.finalizeCancellingToCancelled(journal, taskId);
      return;
    }
    const safeError = this.host.auditLogger?.sanitizeError(error) ?? error;
    await journal.append(taskId, summaryRes.value.revision, {
      schemaVersion: JOURNAL_EVENT_SCHEMA_VERSION,
      eventId: makeEventId("ev-failed"),
      at: this.host.now(),
      kind: "TASK",
      payload: {
        eventType: "PHASE_CHANGED",
        fromPhase: summaryRes.value.phase,
        toPhase,
        reason: safeError.code,
        error: {
          phase: summaryRes.value.phase,
          code: safeError.code,
          message: safeError.message,
        },
      },
    });
  }
}
