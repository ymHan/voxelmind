export {
  WorldRegistry,
  type RegisteredWorldEntry,
  type TrustedWorldConfig,
} from "./world-registry.js";

export {
  type ActiveExecutionScope,
  type ActiveRecoveryVerificationScope,
  type AgentCoreServiceConfig,
  type ManagedJournalHealth,
  type ManagedJournalHealthStatus,
  type ManagedWorldJournal,
  type PolicyResolver,
  type StorageEnvironmentValidator,
  type WorldJournalFactory,
  type WorldJournalFactoryInput,
  type WorldPortResolver,
  type WorldRestartRecoverer,
  type WorldRestartRecoverySummary,
} from "./service-bootstrap.js";

export {
  AgentCoreService,
  type ManagedWorldBootstrapRecord,
  type ServiceStartReport,
} from "./service-lifecycle.js";

export {
  NFR03_DEFAULT_MAX_MODEL_CALLS,
  NFR03_DEFAULT_MAX_TOKENS,
  NFR04_MAX_MODEL_RETRIES,
  NFR04_MAX_READ_RETRIES,
  TaskModelBudgetTracker,
  createScopedCallSignal,
  resolveEffectiveModelBudget,
  shouldRetryModelError,
  shouldRetryReadError,
  type ModelRetryDecisionInput,
  type ReadRetryDecisionInput,
  type ScopedCallSignal,
} from "./budget.js";

export {
  buildTaskViewFromEvents,
  extractTaskSummaryFromEvents,
  type StoredApprovalSummary,
  type TaskJournalSummary,
} from "./task-view.js";

export { PreparationTaskRegistry, type ActivePreparationTask } from "./cancellation.js";

export { TaskPreparationCoordinator, type PreparationHostContext } from "./prepare.js";

export {
  createNodeTimerScheduler,
  createScopedCallSignalWithScheduler,
  createSystemMonotonicWallClock,
  type MonotonicWallClock,
  type ScheduledCallSignal,
  type TimerHandle,
  type TimerScheduler,
} from "./clock.js";

export {
  ApprovalExpirationManager,
  type ApprovalExpirationHost,
  type ApprovalExpiryComputation,
  type ExpirationCheckOutcome,
} from "./approval-expiration.js";

export {
  ApprovalCoordinator,
  buildVerifiedPlanPreview,
  createSignedConfirmationBoundary,
  type ApprovalHostContext,
  type PlanChangePreviewEntry,
  type SignedConfirmationBoundary,
  type UserConfirmationVerificationInput,
  type UserConfirmationVerifier,
  type VerifiedPlanPreview,
} from "./approval.js";

export {
  NFR02_DEFAULT_MAX_CALL_MS,
  NFR02_DEFAULT_MAX_EXECUTION_MS,
  createExecutionBudgetContext,
  runExecutionRevalidation,
  type ExecutionBudgetContext,
  type RunExecutionRevalidationInput,
  type RunExecutionRevalidationOutput,
  type ValidatedExecutionHandoff,
} from "./revalidation.js";

export {
  ExecutionStartCoordinator,
  type ExecutionHandoffHook,
  type ExecutionStartHostContext,
} from "./execution-start.js";

export {
  consumeExecutionOwnershipGrant,
  createExecutionRuntimeContext,
  disposeExecutionOwnershipGrant,
  mintExecutionOwnershipGrant,
  type ExecutionOwnershipGrant,
  type ExecutionOwnershipGrantState,
  type ExecutionRuntimeContext,
} from "./execution-context.js";

export {
  checkOperationCapabilitiesSync,
  checkPlanAgainstCurrentPolicySync,
  createExecutionSyncGate,
  type CreateExecutionSyncGateInput,
} from "./execution-gate.js";

export {
  ExecutionRunner,
  type EvaluationHandoffHook,
  type ExecutionRunnerHost,
  type RunValidatedExecutionInput,
} from "./execution-runner.js";

export type {
  BuildPlanEvaluationOutcome,
  EvaluationHandoffPayload,
  EvaluationTraceEvent,
  EvaluationTraceEventKind,
  ExecutionTraceEvent,
  ExecutionTraceEventKind,
  ReconciliationBudgetRunner,
  ReconciliationTraceEvent,
  ReconciliationTraceEventKind,
  TaskReconciliationResult,
  WorldQuarantineReconciliationResult,
} from "@voxelmind/build-engine";

export {
  ReconciliationCoordinator,
  type ReconcileTaskOptions,
  type ReconcileWorldQuarantineOptions,
  type ReconciliationHostContext,
} from "./reconciliation-coordinator.js";

export {
  NFR02_RECONCILIATION_MAX_CALL_MS,
  NFR02_RECONCILIATION_MAX_TOTAL_MS,
  createReconciliationBudgetContext,
  raceWithMonotonicCallTimeout,
  type BudgetKind,
  type BudgetSnapshot,
  type CreateReconciliationBudgetInput,
  type ReconciliationBudgetContext,
  type ReconciliationBudgetReason,
} from "./deadline.js";

export {
  WorldPolicyCoordinator,
  type PolicyUpdateEvent,
  type PolicyUpdateListener,
} from "./policy-watch.js";

export {
  TaskAuditLogger,
  createSecretRedactor,
  type SecretRedactor,
  type TaskAuditEvent,
  type TaskAuditEventKind,
  type TaskAuditSink,
} from "./observability.js";
