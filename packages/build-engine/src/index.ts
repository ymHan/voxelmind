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
