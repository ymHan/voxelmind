export {
  computeBuildPlanHash,
  serializeCanonicalBuildPlan,
  verifyBuildPlanIntegrity,
  type BuildPlanHashInput,
} from "@voxelmind/shared";

export {
  OPERATION_ID_VERSION,
  computeOperationId,
  serializeCanonicalOperationIdInput,
  type BuildOperationIdInput,
  type OperationIdVersion,
} from "./operation.js";

export {
  AIR_BLOCK_ID,
  NFR01_MAX_COMPILE_AXIS,
  NFR01_MAX_COMPILE_CHANGES,
  NFR01_MAX_COMPILE_VOLUME,
  isUnsupportedDynamicBlock,
  validateCompileInput,
  type CompileBuildPlanInput,
} from "./validation.js";

export { compileBuildPlan } from "./compiler.js";
