import path from "node:path";
import {
  type EvaluationHandoffPayload,
  type TaskReconciliationResult,
  type WorldQuarantineReconciliationResult,
} from "@voxelmind/build-engine";
import {
  IPC_PROTOCOL_VERSION,
  err,
  errFrom,
  isNonEmptyId,
  isNonEmptyString,
  ok,
  type CancelTaskResult,
  type ClosureEvidenceRef,
  type DomainError,
  type ExecutionSummary,
  type IpcServiceStatusResult,
  type IpcWorldStatusResult,
  type IpcWorldSummary,
  type IssueApprovalInput,
  type IssuedApprovalResult,
  type LlmPort,
  type LlmAttemptFactory,
  type Policy,
  type Result,
  type ServiceLifecycleState,
  type TaskReceipt,
  type TaskRequest,
  type TaskService,
  type TaskView,
  type WorldGate,
  type WorldLockHandle,
  type WorldPort,
  type WorldRuntimeState,
} from "@voxelmind/shared";
import { ApprovalCoordinator } from "./approval.js";
import { ApprovalExpirationManager } from "./approval-expiration.js";
import {
  createNodeTimerScheduler,
  createSystemMonotonicWallClock,
  type MonotonicWallClock,
  type TimerScheduler,
} from "./clock.js";
import {
  createReconciliationBudgetContext,
  type ReconciliationBudgetContext,
  type ReconciliationBudgetReason,
} from "./deadline.js";
import { ExecutionStartCoordinator } from "./execution-start.js";
import { TaskAuditLogger, type TaskAuditEvent } from "./observability.js";
import { WorldPolicyCoordinator, type PolicyUpdateEvent } from "./policy-watch.js";
import { TaskPreparationCoordinator } from "./prepare.js";
import {
  ReconciliationCoordinator,
  type ReconcileTaskOptions,
  type ReconcileWorldQuarantineOptions,
} from "./reconciliation-coordinator.js";
import { type ExecutionBudgetContext, type ValidatedExecutionHandoff } from "./revalidation.js";
import {
  type AgentCoreServiceConfig,
  type ManagedWorldJournal,
  type WorldRestartRecoverySummary,
} from "./service-bootstrap.js";
import { extractTaskSummaryFromEvents } from "./task-view.js";
import { type RegisteredWorldEntry, type WorldRegistry } from "./world-registry.js";

export type ManagedWorldBootstrapRecord = Readonly<{
  entry: RegisteredWorldEntry;
  state: WorldRuntimeState;
  recovery: WorldRestartRecoverySummary | undefined;
  lastError: DomainError | undefined;
}>;

interface ManagedWorldRuntime {
  readonly entry: RegisteredWorldEntry;
  readonly lockHandle: WorldLockHandle;
  readonly journal: ManagedWorldJournal;
  state: WorldRuntimeState;
  recovery: WorldRestartRecoverySummary | undefined;
  lastError: DomainError | undefined;
}

export type ServiceStartReport = Readonly<{
  state: ServiceLifecycleState;
  startedAt: string;
  principalId: string;
  worlds: readonly ManagedWorldBootstrapRecord[];
}>;

/**
 * Local task service core foundation (M2 04-B).
 * Owns trusted world normalization, per-world OS lock & journal lifecycle orchestration,
 * restart recovery coordination, status inspection, and safe shutdown.
 *
 * Depends strictly on @voxelmind/shared abstract contracts; concrete FileJournal and
 * native WorldLock implementations are injected by the service assembly layer.
 */
export class AgentCoreService implements TaskService {
  private readonly dataDir: string;
  private readonly principalId: string;
  private readonly registry: WorldRegistry;
  private readonly config: AgentCoreServiceConfig;
  private readonly clock: MonotonicWallClock;
  private readonly scheduler: TimerScheduler;
  private readonly now: () => string;

  private state: ServiceLifecycleState = "INITIALIZING";
  private startedAt: string;
  private readonly managedWorlds = new Map<string, ManagedWorldRuntime>();
  private readonly acquisitionOrder: string[] = [];
  private readonly auditLogger: TaskAuditLogger;
  private readonly policyCoordinator: WorldPolicyCoordinator;
  private readonly expiration: ApprovalExpirationManager;
  private readonly preparation: TaskPreparationCoordinator;
  private readonly approval: ApprovalCoordinator;
  private readonly executionStart: ExecutionStartCoordinator;
  private readonly reconciliation: ReconciliationCoordinator;
  private shutdownPromise: Promise<Result<true>> | undefined;

  constructor(config: AgentCoreServiceConfig) {
    this.config = config;
    this.dataDir = path.resolve(config.dataDir);
    this.principalId = config.principalId;
    this.registry = config.registry;
    this.clock = config.clock ?? createSystemMonotonicWallClock(config.now);
    this.scheduler = config.timerScheduler ?? createNodeTimerScheduler();
    this.now = () => this.clock.nowIso();
    this.startedAt = this.now();

    this.auditLogger = new TaskAuditLogger({
      nowIso: this.now,
      ...(config.onAuditLog !== undefined ? { sink: config.onAuditLog } : {}),
      ...(config.secretValuesToRedact !== undefined
        ? { secretValuesToRedact: config.secretValuesToRedact }
        : {}),
    });

    this.policyCoordinator = new WorldPolicyCoordinator({
      registry: this.registry,
      ...(config.policyProvider !== undefined ? { fallbackProvider: config.policyProvider } : {}),
      nowIso: this.now,
    });

    this.expiration = new ApprovalExpirationManager({
      clock: this.clock,
      scheduler: this.scheduler,
      auditLogger: this.auditLogger,
      getWorldRuntime: (canonicalWorldId) => this.resolveManagedRuntimeForTask(canonicalWorldId),
    });

    this.preparation = new TaskPreparationCoordinator({
      registry: this.registry,
      now: this.now,
      scheduler: this.scheduler,
      auditLogger: this.auditLogger,
      isAcceptingWork: () => this.state === "READY" || this.state === "DEGRADED_READ_ONLY",
      getWorldRuntimeForPreparation: (canonicalWorldId) =>
        this.resolveManagedRuntimeForTask(canonicalWorldId),
      getAllWorldRuntimes: () => this.listAllManagedRuntimesForTask(),
      getWorldPort: (canonicalWorldId) => this.resolveWorldPort(canonicalWorldId),
      getLlmPort: () => this.resolveLlmPort(),
      getPolicy: (canonicalWorldId) => this.resolvePolicy(canonicalWorldId),
      inspectWorldGate: async (canonicalWorldId) => {
        const statusRes = await this.getWorldStatus(canonicalWorldId);
        if (!statusRes.ok) {
          return statusRes;
        }
        return ok(statusRes.value.gate);
      },
      onEnteredAwaitingApproval: ({ taskId, canonicalWorldId }) => {
        this.expiration.registerAwaitingApproval({ taskId, canonicalWorldId });
      },
      onCheckExpirationBeforeRead: async ({ taskId, journal, verifyLockHeld }) => {
        await this.expiration.expireIfOverdue({ taskId, journal, verifyLockHeld });
      },
      onTaskCancelling: (taskId) => {
        this.expiration.cancelTaskTimer(taskId);
        return this.executionStart.abortActiveExecution(taskId);
      },
      ...(this.config.onRecoveryVerificationScopeChanged !== undefined
        ? { onRecoveryVerificationScopeChanged: this.config.onRecoveryVerificationScopeChanged }
        : {}),
    });

    this.approval = new ApprovalCoordinator({
      registry: this.registry,
      clock: this.clock,
      expiration: this.expiration,
      auditLogger: this.auditLogger,
      isAcceptingWork: () => this.state === "READY" || this.state === "DEGRADED_READ_ONLY",
      getUserConfirmationVerifier: () => this.config.userConfirmationVerifier,
      locateTaskAcrossWorlds: (taskId) => this.preparation.locateTaskAcrossWorlds(taskId),
      getWorldPort: (canonicalWorldId) => this.resolveWorldPort(canonicalWorldId),
      getPolicy: (canonicalWorldId) => this.resolvePolicy(canonicalWorldId),
    });

    this.executionStart = new ExecutionStartCoordinator({
      registry: this.registry,
      clock: this.clock,
      scheduler: this.scheduler,
      expiration: this.expiration,
      auditLogger: this.auditLogger,
      ...(this.config.enableSequentialExecution !== undefined
        ? { enableSequentialExecution: this.config.enableSequentialExecution }
        : {}),
      ...(this.config.enableFinalEvaluation !== undefined
        ? { enableFinalEvaluation: this.config.enableFinalEvaluation }
        : {}),
      ...(this.config.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: this.config.observationProvenanceVerifier }
        : {}),
      ...(this.config.onRevalidationSucceeded !== undefined
        ? { onRevalidationSucceeded: this.config.onRevalidationSucceeded }
        : {}),
      ...(this.config.onExecutionReadyForEvaluation !== undefined
        ? { onExecutionReadyForEvaluation: this.config.onExecutionReadyForEvaluation }
        : {}),
      ...(this.config.onExecutionTrace !== undefined
        ? { onExecutionTrace: this.config.onExecutionTrace }
        : {}),
      ...(this.config.onEvaluationTrace !== undefined
        ? { onEvaluationTrace: this.config.onEvaluationTrace }
        : {}),
      ...(this.config.onExecutionScopeChanged !== undefined
        ? { onExecutionScopeChanged: this.config.onExecutionScopeChanged }
        : {}),
      isAcceptingWork: () => this.state === "READY" || this.state === "DEGRADED_READ_ONLY",
      locateTaskAcrossWorlds: (taskId) => this.preparation.locateTaskAcrossWorlds(taskId),
      getWorldPort: (canonicalWorldId) => this.resolveWorldPort(canonicalWorldId),
      getPolicy: (canonicalWorldId) => this.resolvePolicy(canonicalWorldId),
      inspectWorldGate: async (canonicalWorldId) => {
        const statusRes = await this.getWorldStatus(canonicalWorldId);
        if (!statusRes.ok) {
          return statusRes;
        }
        return ok(statusRes.value.gate);
      },
    });

    this.reconciliation = new ReconciliationCoordinator({
      registry: this.registry,
      clock: this.clock,
      scheduler: this.scheduler,
      auditLogger: this.auditLogger,
      ...(this.config.closureProofVerifier !== undefined
        ? { closureProofVerifier: this.config.closureProofVerifier }
        : {}),
      ...(this.config.observationProvenanceVerifier !== undefined
        ? { observationProvenanceVerifier: this.config.observationProvenanceVerifier }
        : {}),
      ...(this.config.onReconciliationTrace !== undefined
        ? { onReconciliationTrace: this.config.onReconciliationTrace }
        : {}),
      isAvailable: () => this.state === "READY" || this.state === "DEGRADED_READ_ONLY",
      locateTaskAcrossWorlds: (taskId) => this.preparation.locateTaskAcrossWorlds(taskId),
      getWorldRuntime: (canonicalWorldId) => this.resolveManagedRuntimeForTask(canonicalWorldId),
      getWorldPort: (canonicalWorldId) => this.resolveWorldPort(canonicalWorldId),
      getPolicy: (canonicalWorldId) => this.resolvePolicy(canonicalWorldId),
    });

    // Synchronize trusted runtime policy updates directly into active execution runners
    // and NFR-07 audit log inside the same synchronous turn as policy mutation!
    this.policyCoordinator.subscribe((event) => {
      this.executionStart.notifyPolicyUpdatedSync(event.canonicalWorldId, event.nextVersion);
      this.auditLogger.emit({
        event: "POLICY_UPDATED",
        worldId: event.canonicalWorldId,
        policyVersion: event.nextVersion,
        ...(event.previousVersion !== undefined
          ? { previousPolicyVersion: event.previousVersion }
          : {}),
        reason: "POLICY_CHANGED",
      });
    });
  }

  getLifecycleState(): ServiceLifecycleState {
    return this.state;
  }

  getPrincipalId(): string {
    return this.principalId;
  }

  getWorldRegistry(): WorldRegistry {
    return this.registry;
  }

  /**
   * Executes the ADR-0007 / M2_PLAN §4.2 startup sequence:
   * 1. Validate service config & principalId
   * 2. Resolve & normalize all requested world IDs via WorldRegistry
   * 3. Validate storage environment (filesystem/path checks)
   * 4. Acquire per-world OS exclusive lock BEFORE touching any journal
   * 5. Open journal & replay commit log
   * 6. Run recoverWorldOnRestart (INTERRUPTED transition, quarantine preservation, 0 auto-reexec)
   * 7. Roll back all acquired resources in reverse order on fatal init failure
   */
  async start(): Promise<Result<ServiceStartReport>> {
    if (this.state === "READY" || this.state === "DEGRADED_READ_ONLY") {
      return ok(this.buildStartReport());
    }
    if (this.state === "SHUTTING_DOWN" || this.state === "STOPPED") {
      return errFrom("INVALID_INPUT", `Cannot start service from state "${this.state}"`);
    }

    this.state = "INITIALIZING";
    this.startedAt = this.now();

    if (!isNonEmptyString(this.config.dataDir)) {
      this.state = "FAILED";
      return errFrom("INVALID_INPUT", "Service dataDir must be a non-empty path");
    }
    if (!isNonEmptyId(this.principalId)) {
      this.state = "FAILED";
      return errFrom("INVALID_INPUT", "Service principalId must be a non-empty trimmed ID");
    }

    if (this.config.validateStorageEnvironment !== undefined) {
      const envCheck = this.config.validateStorageEnvironment(this.dataDir);
      if (!envCheck.ok) {
        this.state = "FAILED";
        return envCheck;
      }
    }

    // Resolve requested initial worlds deterministically without duplicates
    const targetEntries: RegisteredWorldEntry[] = [];
    const seenCanonical = new Set<string>();
    const rawIds =
      this.config.initialWorldIds ?? this.registry.list().map((entry) => entry.canonicalWorldId);

    if (rawIds.length === 0) {
      this.state = "FAILED";
      return errFrom("INVALID_INPUT", "Service must manage at least one registered world");
    }

    for (const rawId of rawIds) {
      const resolved = this.registry.resolve(rawId);
      if (!resolved.ok) {
        this.state = "FAILED";
        return resolved;
      }
      if (!seenCanonical.has(resolved.value.canonicalWorldId)) {
        seenCanonical.add(resolved.value.canonicalWorldId);
        targetEntries.push(resolved.value);
      }
    }

    for (const entry of targetEntries) {
      const initRes = await this.initializeWorld(entry);
      if (!initRes.ok) {
        await this.rollbackAcquiredWorlds();
        this.state = "FAILED";
        return initRes;
      }
    }

    this.recomputeServiceLifecycleState();
    if (this.config.enableRestartReconciliation === true) {
      await this.runPostRestartReconciliations();
    }
    return ok(this.buildStartReport());
  }

  /**
   * Acquires OS lock, opens journal, and runs restart recovery for an additional
   * pre-registered world while the single local service is already running.
   */
  async attachWorld(rawWorldId: string): Promise<Result<ManagedWorldBootstrapRecord>> {
    if (this.state !== "READY" && this.state !== "DEGRADED_READ_ONLY") {
      return errFrom(
        "INVALID_INPUT",
        `Cannot attach world while service is in state "${this.state}"`,
      );
    }

    const resolved = this.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }
    const entry = resolved.value;

    const existing = this.managedWorlds.get(entry.canonicalWorldId);
    if (existing !== undefined) {
      return ok({
        entry: existing.entry,
        state: existing.state,
        recovery: existing.recovery,
        lastError: existing.lastError,
      });
    }

    const initRes = await this.initializeWorld(entry);
    if (!initRes.ok) {
      return initRes;
    }

    this.recomputeServiceLifecycleState();
    return ok({
      entry: initRes.value.entry,
      state: initRes.value.state,
      recovery: initRes.value.recovery,
      lastError: initRes.value.lastError,
    });
  }

  async getServiceStatus(): Promise<Result<IpcServiceStatusResult>> {
    if (this.state === "SHUTTING_DOWN" || this.state === "STOPPED" || this.state === "FAILED") {
      return errFrom(
        "WORLD_UNAVAILABLE",
        `Local task service is not available (state=${this.state})`,
      );
    }

    const worlds: IpcWorldSummary[] = [];
    for (const canonicalId of this.acquisitionOrder) {
      const runtime = this.managedWorlds.get(canonicalId);
      if (runtime === undefined) {
        continue;
      }
      const statusRes = await this.inspectManagedWorld(runtime);
      if (!statusRes.ok) {
        worlds.push({
          canonicalWorldId: runtime.entry.canonicalWorldId,
          worldKey: runtime.entry.worldKey,
          state: runtime.state,
          gate: { status: "QUARANTINED", unresolvedOperationIds: [], closureEvidence: [] },
          unfinishedTaskCount: 0,
          quarantinedWriteCount: 0,
          commitSeq: runtime.journal.getHealth().commitSeq,
        });
        continue;
      }
      const ws = statusRes.value;
      worlds.push({
        canonicalWorldId: ws.canonicalWorldId,
        worldKey: ws.worldKey,
        state: ws.state,
        gate: ws.gate,
        unfinishedTaskCount: ws.unfinishedTaskIds.length,
        quarantinedWriteCount: ws.quarantinedOperationIds.length,
        commitSeq: ws.commitSeq,
      });
    }

    return ok({
      state: this.state,
      principalId: this.principalId,
      protocolVersion: IPC_PROTOCOL_VERSION,
      startedAt: this.startedAt,
      worlds,
    });
  }

  async getWorldStatus(rawWorldId: string): Promise<Result<IpcWorldStatusResult>> {
    if (this.state === "SHUTTING_DOWN" || this.state === "STOPPED" || this.state === "FAILED") {
      return errFrom(
        "WORLD_UNAVAILABLE",
        `Local task service is not available (state=${this.state})`,
      );
    }

    const resolved = this.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }

    const runtime = this.managedWorlds.get(resolved.value.canonicalWorldId);
    if (runtime === undefined) {
      return errFrom(
        "WORLD_UNAVAILABLE",
        `World "${resolved.value.canonicalWorldId}" is registered but not currently attached to this service`,
      );
    }

    return this.inspectManagedWorld(runtime);
  }

  /**
   * Verifies live OS lock ownership (including path/inode check) across all managed worlds.
   */
  verifyAllWorldLocksHeld(): Result<true> {
    for (const canonicalId of this.acquisitionOrder) {
      const runtime = this.managedWorlds.get(canonicalId);
      if (runtime === undefined) {
        continue;
      }
      const check = runtime.lockHandle.assertHeld({ verifyPathInode: true });
      if (!check.ok) {
        this.handleWorldOwnershipLoss(runtime, check.error);
        return check;
      }
    }
    return ok(true);
  }

  getActivePreparationCount(): number {
    return this.preparation.getActivePreparationCount();
  }

  getActiveApprovalTimerCount(): number {
    return this.expiration.getActiveTimerCount();
  }

  getActiveExecutionCount(): number {
    return this.executionStart.getActiveExecutionCount();
  }

  getValidatedExecutionHandoff(taskId: string): ValidatedExecutionHandoff | undefined {
    return this.executionStart.getValidatedHandoff(taskId);
  }

  getEvaluationHandoff(taskId: string): EvaluationHandoffPayload | undefined {
    return this.executionStart.getEvaluationHandoff(taskId);
  }

  getExecutionBudget(taskId: string): ExecutionBudgetContext | undefined {
    return this.executionStart.getExecutionBudget(taskId);
  }

  /**
   * Production trusted policy update boundary (M2 08).
   * Validates the Policy, resolves the canonicalWorldId, atomically replaces the active
   * trusted policy, and synchronously invalidates any active WriteDispatch on that world.
   */
  updateWorldPolicy(rawWorldId: string, nextPolicy: Policy): Result<PolicyUpdateEvent> {
    return this.policyCoordinator.updatePolicy(rawWorldId, nextPolicy);
  }

  getCurrentPolicy(rawWorldId: string): Result<Policy> {
    const resolved = this.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }
    return this.policyCoordinator.resolvePolicy(resolved.value.canonicalWorldId);
  }

  /**
   * Creates a dedicated NFR-02 post-execution read-only reconciliation budget (30s total / 10s call)
   * strictly isolated from the 120s execution budget for M2 09 reconciliation handoff.
   */
  createReconciliationBudget(
    rawWorldId: string,
    taskId: string,
    reason: ReconciliationBudgetReason,
    options?: Readonly<{ maxTotalMs?: number; maxCallMs?: number }>,
  ): Result<ReconciliationBudgetContext> {
    const resolved = this.registry.resolve(rawWorldId);
    if (!resolved.ok) {
      return resolved;
    }
    const budgetRes = createReconciliationBudgetContext({
      taskId,
      worldId: resolved.value.canonicalWorldId,
      reason,
      clock: this.clock,
      scheduler: this.scheduler,
      ...(options?.maxTotalMs !== undefined ? { maxTotalMs: options.maxTotalMs } : {}),
      ...(options?.maxCallMs !== undefined ? { maxCallMs: options.maxCallMs } : {}),
    });
    if (budgetRes.ok) {
      this.auditLogger.emit({
        event: "RECONCILIATION_BUDGET_CREATED",
        taskId,
        worldId: resolved.value.canonicalWorldId,
        budgetKind: "RECONCILIATION",
        elapsedMs: budgetRes.value.elapsedMs(),
        remainingBudgetMs: budgetRes.value.remainingMs(),
        reason,
      });
    }
    return budgetRes;
  }

  getTaskAuditLog(taskId: string): readonly TaskAuditEvent[] {
    return this.auditLogger.getTaskEvents(taskId);
  }

  getGlobalAuditLog(): readonly TaskAuditEvent[] {
    return this.auditLogger.getGlobalEvents();
  }

  /**
   * M2 09 product read-only task reconciliation (30s/10s budget, 0 world writes).
   * Persists a separate RECONCILIATION record without mutating original ExecutionSummary or phase.
   */
  async reconcileTask(
    taskId: string,
    options?: ReconcileTaskOptions,
  ): Promise<Result<TaskReconciliationResult>> {
    return this.reconcileTaskForPrincipal(this.principalId, taskId, options);
  }

  async reconcileTaskForPrincipal(
    principalId: string,
    taskId: string,
    options?: ReconcileTaskOptions,
  ): Promise<Result<TaskReconciliationResult>> {
    return this.reconciliation.reconcileTask(principalId, taskId, options);
  }

  /**
   * M2 09 product ADR-0008 / AT-10 world quarantine reconciliation and atomic release
   * (30s/10s budget, 0 world writes). Keeps quarantine intact if ANY condition fails.
   */
  async reconcileWorldQuarantine(
    rawWorldId: string,
    options?: ReconcileWorldQuarantineOptions,
  ): Promise<Result<WorldQuarantineReconciliationResult>> {
    return this.reconciliation.reconcileWorldQuarantine(rawWorldId, options);
  }

  async waitForPreparationIdle(taskId: string): Promise<void> {
    await this.preparation.waitForTaskIdle(taskId);
  }

  async waitForExecutionIdle(taskId: string): Promise<void> {
    await this.executionStart.waitForExecutionIdle(taskId);
  }

  /**
   * Idempotent graceful shutdown releasing all resources in strict reverse order:
   * cancel approval timers -> drain executions & preparations -> FileJournal.close() -> WorldLockHandle.release().
   */
  async shutdown(): Promise<Result<true>> {
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async (): Promise<Result<true>> => {
      if (this.state === "STOPPED") {
        return ok(true);
      }
      this.state = "SHUTTING_DOWN";
      await this.expiration.shutdown();
      await this.executionStart.shutdown();
      await this.preparation.shutdown();
      this.policyCoordinator.clearListeners();
      const errors = await this.rollbackAcquiredWorlds();
      this.state = "STOPPED";
      if (errors.length > 0 && errors[0] !== undefined) {
        return err(errors[0]);
      }
      return ok(true);
    })();

    return this.shutdownPromise;
  }

  // ---------------------------------------------------------------------------
  // TaskService M2 05 preparation methods (`prepare`, `get`, `cancel`) with
  // principal-bound variants for trusted service/IPC session boundaries.
  // ---------------------------------------------------------------------------

  async prepare(
    request: TaskRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    return this.prepareForPrincipal(this.principalId, request, requestId, signal);
  }

  async prepareForPrincipal(
    principalId: string,
    request: TaskRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    return this.preparation.prepare(principalId, request, requestId, signal);
  }

  async get(taskId: string): Promise<Result<TaskView>> {
    return this.getForPrincipal(this.principalId, taskId);
  }

  async getForPrincipal(principalId: string, taskId: string): Promise<Result<TaskView>> {
    return this.preparation.get(principalId, taskId);
  }

  async cancel(taskId: string): Promise<Result<CancelTaskResult>> {
    return this.cancelForPrincipal(this.principalId, taskId);
  }

  async cancelForPrincipal(principalId: string, taskId: string): Promise<Result<CancelTaskResult>> {
    return this.preparation.cancel(principalId, taskId);
  }

  // ---------------------------------------------------------------------------
  // M2 06 Trusted Approval Boundary & Atomic Execution Start (`issueApproval`, `execute`)
  // ---------------------------------------------------------------------------

  async issueApproval(input: IssueApprovalInput): Promise<Result<IssuedApprovalResult>> {
    return this.issueApprovalForPrincipal(this.principalId, input);
  }

  async issueApprovalForPrincipal(
    principalId: string,
    input: IssueApprovalInput,
  ): Promise<Result<IssuedApprovalResult>> {
    return this.approval.issueApproval(principalId, input);
  }

  async execute(
    taskId: string,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<Result<ExecutionSummary | TaskView>> {
    return this.executeForPrincipal(this.principalId, taskId, approvalId, signal);
  }

  async executeForPrincipal(
    principalId: string,
    taskId: string,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<Result<ExecutionSummary | TaskView>> {
    return this.executionStart.execute(principalId, taskId, approvalId, signal);
  }

  // ---------------------------------------------------------------------------
  // M2 10 Limited Recovery Preparation (`prepareRecovery`)
  // ---------------------------------------------------------------------------

  async prepareRecovery(
    taskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    return this.prepareRecoveryForPrincipal(this.principalId, taskId, requestId, signal);
  }

  async prepareRecoveryForPrincipal(
    principalId: string,
    sourceTaskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>> {
    return this.preparation.prepareRecovery(principalId, sourceTaskId, requestId, signal);
  }

  private resolveWorldPort(canonicalWorldId: string): Result<WorldPort> {
    if (this.config.worldPortResolver !== undefined) {
      return this.config.worldPortResolver(canonicalWorldId);
    }
    if (this.config.worldPort !== undefined) {
      return ok(this.config.worldPort);
    }
    return errFrom(
      "UNSUPPORTED",
      "No WorldPort configured on AgentCoreService for task preparation",
    );
  }

  private resolveLlmPort(): Result<LlmPort | LlmAttemptFactory> {
    if (this.config.llmPort !== undefined) {
      return ok(this.config.llmPort);
    }
    return errFrom("UNSUPPORTED", "No LlmPort configured on AgentCoreService for task preparation");
  }

  private resolvePolicy(canonicalWorldId: string): Result<Policy> {
    return this.policyCoordinator.resolvePolicy(canonicalWorldId);
  }

  private resolveManagedRuntimeForTask(canonicalWorldId: string): Result<
    Readonly<{
      canonicalWorldId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>
  > {
    const runtime = this.managedWorlds.get(canonicalWorldId);
    if (runtime === undefined) {
      return errFrom(
        "WORLD_UNAVAILABLE",
        `World "${canonicalWorldId}" is registered but not attached to this service`,
      );
    }
    if (runtime.state === "READ_ONLY_CORRUPTED" || runtime.state === "STORE_UNCERTAIN") {
      return errFrom(
        "JOURNAL_ERROR",
        `World "${canonicalWorldId}" journal is in ${runtime.state} state`,
      );
    }
    return ok({
      canonicalWorldId: runtime.entry.canonicalWorldId,
      journal: runtime.journal,
      verifyLockHeld: () => {
        const check = runtime.lockHandle.assertHeld({ verifyPathInode: true });
        if (!check.ok) {
          this.handleWorldOwnershipLoss(runtime, check.error);
          return check;
        }
        return ok(true);
      },
    });
  }

  private listAllManagedRuntimesForTask(): readonly Readonly<{
    canonicalWorldId: string;
    journal: ManagedWorldJournal;
    verifyLockHeld: () => Result<true>;
  }>[] {
    const list: Readonly<{
      canonicalWorldId: string;
      journal: ManagedWorldJournal;
      verifyLockHeld: () => Result<true>;
    }>[] = [];
    for (const id of this.acquisitionOrder) {
      const runtime = this.managedWorlds.get(id);
      if (runtime === undefined) {
        continue;
      }
      list.push({
        canonicalWorldId: runtime.entry.canonicalWorldId,
        journal: runtime.journal,
        verifyLockHeld: () => {
          const check = runtime.lockHandle.assertHeld({ verifyPathInode: true });
          if (!check.ok) {
            this.handleWorldOwnershipLoss(runtime, check.error);
            return check;
          }
          return ok(true);
        },
      });
    }
    return list;
  }

  private async initializeWorld(entry: RegisteredWorldEntry): Promise<Result<ManagedWorldRuntime>> {
    // Step 4: Acquire exclusive OS lock FIRST (never touch journal prior to lock!)
    const lockRes = this.config.worldLockPort.acquire({
      dataDir: this.dataDir,
      canonicalWorldId: entry.canonicalWorldId,
    });
    if (!lockRes.ok) {
      return lockRes;
    }
    const lockHandle = lockRes.value;

    const consistency = this.registry.verifyWorldKeyConsistency(
      lockHandle.canonicalWorldId,
      lockHandle.worldKey,
    );
    if (!consistency.ok) {
      lockHandle.release();
      return consistency;
    }

    let runtimeRef: ManagedWorldRuntime | undefined;
    const ownership = lockHandle.toOwnershipLease();
    const journalRes = this.config.journalFactory({
      dataDir: this.dataDir,
      canonicalWorldId: entry.canonicalWorldId,
      ownership,
      onOwnershipLost: (error) => {
        if (runtimeRef !== undefined) {
          this.handleWorldOwnershipLoss(runtimeRef, error);
        }
      },
    });
    if (!journalRes.ok) {
      lockHandle.release();
      return journalRes;
    }
    const journal = journalRes.value;

    // Step 5: Open journal & replay log
    const openRes = await journal.open();
    if (!openRes.ok) {
      const health = journal.getHealth();
      if (health.status === "READ_ONLY_CORRUPTED") {
        // ADR-0006 §4 / ARCHITECTURE.md §5: hold OS lock in read-only corrupted mode, accept 0 writes
        const corruptedRuntime: ManagedWorldRuntime = {
          entry,
          lockHandle,
          journal,
          state: "READ_ONLY_CORRUPTED",
          recovery: undefined,
          lastError: openRes.error,
        };
        runtimeRef = corruptedRuntime;
        this.managedWorlds.set(entry.canonicalWorldId, corruptedRuntime);
        this.acquisitionOrder.push(entry.canonicalWorldId);
        return ok(corruptedRuntime);
      }

      await journal.close();
      lockHandle.release();
      return openRes;
    }

    // Step 6: Run explicit restart recovery (INTERRUPTED transition, preserve quarantine, 0 auto-reexec)
    const recoveryRes = await this.config.restartRecoverer({
      journal,
      worldId: entry.canonicalWorldId,
    });
    if (!recoveryRes.ok) {
      await journal.close();
      lockHandle.release();
      return recoveryRes;
    }

    const runtime: ManagedWorldRuntime = {
      entry,
      lockHandle,
      journal,
      state: recoveryRes.value.worldQuarantined ? "QUARANTINED" : "READY",
      recovery: recoveryRes.value,
      lastError: undefined,
    };
    runtimeRef = runtime;
    this.managedWorlds.set(entry.canonicalWorldId, runtime);
    this.acquisitionOrder.push(entry.canonicalWorldId);
    return ok(runtime);
  }

  private async inspectManagedWorld(
    runtime: ManagedWorldRuntime,
  ): Promise<Result<IpcWorldStatusResult>> {
    const lockCheck = runtime.lockHandle.assertHeld({ verifyPathInode: true });
    if (!lockCheck.ok) {
      this.handleWorldOwnershipLoss(runtime, lockCheck.error);
      return lockCheck;
    }

    if (runtime.state === "READ_ONLY_CORRUPTED") {
      return ok({
        canonicalWorldId: runtime.entry.canonicalWorldId,
        worldKey: runtime.entry.worldKey,
        state: "READ_ONLY_CORRUPTED",
        gate: {
          status: "QUARANTINED",
          unresolvedOperationIds: [],
          closureEvidence: [],
        },
        unfinishedTaskIds: [],
        quarantinedOperationIds: [],
        commitSeq: runtime.journal.getHealth().commitSeq,
      });
    }

    if (runtime.state === "STORE_UNCERTAIN") {
      return errFrom(
        "JOURNAL_ERROR",
        `World "${runtime.entry.canonicalWorldId}" is in STORE_UNCERTAIN state`,
      );
    }

    const unfinishedRes = await runtime.journal.listUnfinished(runtime.entry.canonicalWorldId);
    if (!unfinishedRes.ok) {
      if (runtime.journal.getHealth().status === "STORE_UNCERTAIN") {
        this.handleWorldOwnershipLoss(runtime, unfinishedRes.error);
      }
      return unfinishedRes;
    }

    const quarantinedRes = await runtime.journal.listQuarantined(runtime.entry.canonicalWorldId);
    if (!quarantinedRes.ok) {
      if (runtime.journal.getHealth().status === "STORE_UNCERTAIN") {
        this.handleWorldOwnershipLoss(runtime, quarantinedRes.error);
      }
      return quarantinedRes;
    }

    const commitSeqRes = await runtime.journal.getCommitSeq(runtime.entry.canonicalWorldId);
    if (!commitSeqRes.ok) {
      if (runtime.journal.getHealth().status === "STORE_UNCERTAIN") {
        this.handleWorldOwnershipLoss(runtime, commitSeqRes.error);
      }
      return commitSeqRes;
    }

    const unresolvedOpIds = quarantinedRes.value.map((q) => q.operationId);
    const closureEvidence: ClosureEvidenceRef[] = [];
    if (quarantinedRes.value.length > 0) {
      const seenTasks = new Set<string>();
      const unresolvedSet = new Set(unresolvedOpIds);
      for (const q of quarantinedRes.value) {
        if (seenTasks.has(q.taskId)) {
          continue;
        }
        seenTasks.add(q.taskId);
        const evsRes = await runtime.journal.read(q.taskId);
        if (!evsRes.ok) {
          continue;
        }
        const sumRes = extractTaskSummaryFromEvents(evsRes.value);
        if (!sumRes.ok) {
          continue;
        }
        for (const [opId, cwPayload] of sumRes.value.closureVerifiedByOperationId.entries()) {
          if (unresolvedSet.has(opId)) {
            closureEvidence.push({
              operationId: opId,
              reference: cwPayload.closed.closureEvidence,
            });
          }
        }
      }
    }

    const gate: WorldGate =
      unresolvedOpIds.length > 0
        ? {
            status: "QUARANTINED",
            unresolvedOperationIds: unresolvedOpIds,
            closureEvidence,
          }
        : unfinishedRes.value.length > 0
          ? {
              status: "BUSY",
              unresolvedOperationIds: [],
              closureEvidence: [],
            }
          : {
              status: "AVAILABLE",
              unresolvedOperationIds: [],
              closureEvidence: [],
            };

    runtime.state = unresolvedOpIds.length > 0 ? "QUARANTINED" : "READY";

    return ok({
      canonicalWorldId: runtime.entry.canonicalWorldId,
      worldKey: runtime.entry.worldKey,
      state: runtime.state,
      gate,
      unfinishedTaskIds: unfinishedRes.value,
      quarantinedOperationIds: unresolvedOpIds,
      commitSeq: commitSeqRes.value,
    });
  }

  private handleWorldOwnershipLoss(runtime: ManagedWorldRuntime, error: DomainError): void {
    runtime.state = "STORE_UNCERTAIN";
    runtime.lastError = error;
    if (this.state === "READY" || this.state === "DEGRADED_READ_ONLY") {
      this.state = "DEGRADED_READ_ONLY";
    }
    if (this.config.onOwnershipLost !== undefined) {
      try {
        this.config.onOwnershipLost({
          canonicalWorldId: runtime.entry.canonicalWorldId,
          error,
        });
      } catch {
        // Isolate observer callback error
      }
    }
  }

  private async runPostRestartReconciliations(): Promise<void> {
    for (const canonicalId of this.acquisitionOrder) {
      const runtime = this.managedWorlds.get(canonicalId);
      if (runtime === undefined || runtime.recovery === undefined) {
        continue;
      }
      if (runtime.state === "READ_ONLY_CORRUPTED" || runtime.state === "STORE_UNCERTAIN") {
        continue;
      }
      const taskIdsToReconcile = new Set<string>(runtime.recovery.interruptedTaskIds);
      for (const q of runtime.recovery.quarantinedWrites) {
        taskIdsToReconcile.add(q.taskId);
      }
      for (const tid of taskIdsToReconcile) {
        try {
          const evsRes = await runtime.journal.read(tid);
          if (!evsRes.ok) {
            continue;
          }
          const sumRes = extractTaskSummaryFromEvents(evsRes.value);
          if (!sumRes.ok) {
            continue;
          }
          await this.reconciliation.reconcileTask(sumRes.value.principalId, tid, {
            reason: "RESTART_RECOVERY",
            persistReconciliation: true,
          });
        } catch {
          // Never fail startup or leak unhandled rejection if read-only post-restart reconciliation fails
        }
      }
    }
  }

  private recomputeServiceLifecycleState(): void {
    let anyCorruptedOrUncertain = false;
    for (const runtime of this.managedWorlds.values()) {
      if (runtime.state === "READ_ONLY_CORRUPTED" || runtime.state === "STORE_UNCERTAIN") {
        anyCorruptedOrUncertain = true;
      }
    }
    this.state = anyCorruptedOrUncertain ? "DEGRADED_READ_ONLY" : "READY";
  }

  private buildStartReport(): ServiceStartReport {
    const worlds: ManagedWorldBootstrapRecord[] = [];
    for (const id of this.acquisitionOrder) {
      const rt = this.managedWorlds.get(id);
      if (rt !== undefined) {
        worlds.push({
          entry: rt.entry,
          state: rt.state,
          recovery: rt.recovery,
          lastError: rt.lastError,
        });
      }
    }
    return {
      state: this.state,
      startedAt: this.startedAt,
      principalId: this.principalId,
      worlds,
    };
  }

  private async rollbackAcquiredWorlds(): Promise<DomainError[]> {
    const errors: DomainError[] = [];
    while (this.acquisitionOrder.length > 0) {
      const canonicalId = this.acquisitionOrder.pop();
      if (canonicalId === undefined) {
        continue;
      }
      const runtime = this.managedWorlds.get(canonicalId);
      this.managedWorlds.delete(canonicalId);
      if (runtime === undefined) {
        continue;
      }

      try {
        const closeRes = await runtime.journal.close();
        if (!closeRes.ok) {
          errors.push(closeRes.error);
        }
      } catch {
        errors.push(
          errFrom("JOURNAL_ERROR", `Unexpected error closing journal for "${canonicalId}"`).error,
        );
      }

      const relRes = runtime.lockHandle.release();
      if (!relRes.ok) {
        errors.push(relRes.error);
      }
    }
    return errors;
  }
}
