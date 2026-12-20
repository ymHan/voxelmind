export {
  NFR01_MAX_BUILD_AXIS,
  NFR01_MAX_BUILD_CHANGES,
  NFR01_MAX_BUILD_VOLUME,
  checkChangeCountLimit,
  checkRegionScaleLimits,
  type RegionLimitCheckResult,
} from "./limits.js";

export { checkPolicyAlignment, type PolicyAlignmentInput } from "./policy.js";

export { checkAdapterPreconditions } from "./capabilities.js";

export {
  checkPlanConsistency,
  type PlanConsistencyInput,
  type PlanConsistencySummary,
} from "./consistency.js";

export {
  VALIDATION_STAGE_PRIORITY,
  validateBuildPlanForPolicy,
  validateBuildPlanForPolicyBoundary,
  type ValidateBuildPlanForPolicyInput,
  type ValidationReport,
  type ValidationStage,
} from "./validation.js";

export {
  revalidateStoredBuildPlan,
  revalidateStoredBuildPlanBoundary,
  type RevalidateStoredBuildPlanInput,
  type RevalidationReport,
} from "./revalidation.js";

export {
  consumeSingleUseWritePermitForSend,
  disposeSingleUseWritePermit,
  forceInvalidateWritePermitAfterApply,
  makeWriteIntentEventId,
  persistWriteIntent,
  verifySingleUseWritePermit,
  type PersistWriteIntentInput,
  type PersistWriteIntentResult,
  type SingleUseWritePermit,
  type WritePermitState,
} from "./write-intent.js";

export {
  createOperationWriteDispatch,
  type CreateOperationWriteDispatchInput,
  type DispatchObservationState,
  type DispatchObservationStatus,
  type ExecutionSyncGate,
  type OperationWriteDispatchHandle,
} from "./dispatch-gate.js";

export {
  classifyWriteOutcome,
  makeWriteResultEventId,
  persistWriteResult,
  type ClassifiedWriteOutcome,
  type ClassifyWriteOutcomeInput,
  type PersistWriteResultInput,
  type PersistWriteResultOutput,
} from "./write-result.js";

export {
  buildStoppedExecutionSummary,
  createExecutionOutcomeLedger,
  resolveStoppedTerminalStatus,
  snapshotExecutionLedger,
  type ExecutionOutcomeLedger,
  type ExecutionOutcomeSnapshot,
} from "./execution-progress.js";

export {
  executeSequentialBuildPlan,
  type EvaluationHandoffPayload,
  type ExecuteSequentialPlanInput,
  type ExecutionBudgetView,
  type ExecutionCallScheduler,
  type ExecutionCallTimerHandle,
  type ExecutionTraceEvent,
  type ExecutionTraceEventKind,
  type SequentialExecutionResult,
} from "./executor.js";

export {
  compareTargetAgainstSnapshot,
  evaluateBuildPlanAfterExecution,
  extractCanonicalTargetPositions,
  type BuildPlanEvaluationOutcome,
  type EvaluateBuildPlanInput,
  type EvaluationTraceEvent,
  type EvaluationTraceEventKind,
  type TargetComparisonInput,
  type TargetComparisonResult,
} from "./evaluator.js";

export {
  reconcileAndReleaseWorldQuarantine,
  reconcileTaskState,
  type ReconcileTaskStateInput,
  type ReconcileWorldQuarantineInput,
  type ReconciliationBudgetRunner,
  type ReconciliationTraceEvent,
  type ReconciliationTraceEventKind,
  type TaskReconciliationResult,
  type WorldQuarantineReconciliationResult,
} from "./reconciler.js";

export {
  extractRecoverySourceRecords,
  normalizeRecoveryExclusions,
  planRecoveryFromSourceTask,
  type ExtractedRecoverySource,
  type PlanRecoveryFromSourceInput,
  type PlanRecoveryResult,
  type PlannedRecoveryAvailable,
  type PlannedRecoveryUnavailable,
  type RecoveryCallRunner,
  type RecoverySourceAppliedRecord,
} from "./recovery-planner.js";

export { validateRecoveryPlan, type ValidateRecoveryPlanInput } from "./recovery-validator.js";

export {
  executeSequentialRecoveryPlan,
  type ExecuteSequentialRecoveryInput,
} from "./recovery-executor.js";
