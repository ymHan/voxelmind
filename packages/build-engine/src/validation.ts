import {
  computeSnapshotHash,
  errFrom,
  isNonEmptyId,
  isPlainObject,
  isSha256Hex,
  ok,
  validateBuildPlan,
  validateDesign,
  validatePolicy,
  validateSnapshot,
  validateTaskRequest,
  validateWorldCapabilities,
  verifyBuildPlanIntegrity,
  type BuildPlan,
  type Design,
  type Policy,
  type Result,
  type Snapshot,
  type TaskRequest,
  type WorldCapabilities,
} from "@voxelmind/shared";
import { checkAdapterPreconditions } from "./capabilities.js";
import { checkPlanConsistency } from "./consistency.js";
import { checkChangeCountLimit, checkRegionScaleLimits } from "./limits.js";
import { checkPolicyAlignment } from "./policy.js";

/**
 * Deterministic validation stage order for simultaneous violations:
 * 1. STRUCTURAL: closed input keys, identifiers, schema versions, BUILD kind, taskId match
 * 2. HASH_INTEGRITY: Snapshot SHA-256, BuildPlan SHA-256, plan.snapshotHash === snapshot.hash
 * 3. POLICY_AND_LIMITS: world authorization, policyVersion, region bounds, BigInt axis/volume/change caps
 * 4. ADAPTER_CAPABILITIES: conditionalWrite/exclusiveEditing, placementWithoutSupport, air readability
 * 5. SEMANTIC_CONSISTENCY: independent target reconciliation, non-destructive rules, block intersection,
 *    strict (y, x, z) order, snapshot before match, and deterministic operationId recomputation
 */
export const VALIDATION_STAGE_PRIORITY = [
  "STRUCTURAL",
  "HASH_INTEGRITY",
  "POLICY_AND_LIMITS",
  "ADAPTER_CAPABILITIES",
  "SEMANTIC_CONSISTENCY",
] as const;

export type ValidationStage = (typeof VALIDATION_STAGE_PRIORITY)[number];

export type ValidateBuildPlanForPolicyInput = Readonly<{
  expectedTaskId: string;
  request: TaskRequest;
  design: Design;
  snapshot: Snapshot;
  plan: BuildPlan;
  policy: Policy;
  capabilities: WorldCapabilities;
}>;

export type ValidationReport = Readonly<{
  valid: true;
  taskId: string;
  worldId: string;
  policyVersion: string;
  snapshotHash: string;
  planHash: string;
  targetCount: number;
  operationCount: number;
  regionVolume: number;
  authorized: false;
}>;

const REQUIRED_INPUT_KEYS = [
  "expectedTaskId",
  "request",
  "design",
  "snapshot",
  "plan",
  "policy",
  "capabilities",
] as const;
const ALLOWED_INPUT_KEY_SET: ReadonlySet<string> = new Set(REQUIRED_INPUT_KEYS);

/**
 * Pure, write-free BUILD plan validator against trusted Policy, original TaskRequest/Design/Snapshot,
 * and trusted WorldCapabilities.
 *
 * Passing validation NEVER grants execution approval, consumes approval, or issues world writes.
 */
export function validateBuildPlanForPolicy(
  input: ValidateBuildPlanForPolicyInput,
): Result<ValidationReport> {
  return validateBuildPlanForPolicyBoundary(input);
}

/**
 * Runtime boundary entry point accepting unknown input for untrusted callers or tests.
 */
export function validateBuildPlanForPolicyBoundary(raw: unknown): Result<ValidationReport> {
  // Stage 1: Structural & boundary validation
  if (!isPlainObject(raw)) {
    return errFrom("INVALID_INPUT", "Validation input must be a plain object");
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_INPUT_KEY_SET.has(key)) {
      return errFrom("INVALID_INPUT", `Validation input contains unknown field "${key}"`);
    }
  }
  for (const key of REQUIRED_INPUT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      return errFrom("INVALID_INPUT", `Validation input is missing required field "${key}"`);
    }
  }

  const expectedTaskId = raw["expectedTaskId"];
  if (!isNonEmptyId(expectedTaskId)) {
    return errFrom("INVALID_INPUT", "expectedTaskId must be a non-empty ID");
  }

  const policyResult = validatePolicy(raw["policy"], "policy");
  if (!policyResult.ok) return policyResult;
  const policy = policyResult.value;

  const capResult = validateWorldCapabilities(raw["capabilities"], "capabilities");
  if (!capResult.ok) return capResult;
  const capabilities = capResult.value;

  const requestResult = validateTaskRequest(raw["request"], "request");
  if (!requestResult.ok) return requestResult;
  const request = requestResult.value;

  const designResult = validateDesign(raw["design"], "design");
  if (!designResult.ok) return designResult;
  const design = designResult.value;

  const snapshotResult = validateSnapshot(raw["snapshot"], "snapshot");
  if (!snapshotResult.ok) return snapshotResult;
  const snapshot = snapshotResult.value;

  const planResult = validateBuildPlan(raw["plan"], "plan");
  if (!planResult.ok) return planResult;
  const plan = planResult.value;

  if (plan.kind !== "BUILD") {
    return errFrom(
      "UNSUPPORTED",
      `Plan kind "${plan.kind}" is not supported by BUILD policy validation`,
    );
  }

  if (plan.taskId !== expectedTaskId) {
    return errFrom(
      "INVALID_INPUT",
      `Plan taskId "${plan.taskId}" does not match expectedTaskId "${expectedTaskId}"`,
    );
  }

  // Stage 2: Cryptographic SHA-256 hash integrity & snapshot binding
  if (!isSha256Hex(snapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  const recomputedSnapshotHash = computeSnapshotHash(snapshot);
  if (snapshot.hash !== recomputedSnapshotHash) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash does not match canonical SHA-256 digest of snapshot content",
    );
  }

  const planIntegrity = verifyBuildPlanIntegrity(plan);
  if (!planIntegrity.ok) {
    return planIntegrity;
  }

  if (plan.snapshotHash !== snapshot.hash) {
    return errFrom("STALE_PLAN", "Plan snapshotHash does not match the verified snapshot hash");
  }

  // Stage 3: Policy world/version/region alignment & NFR-01 / Policy scale limits
  const policyCheck = checkPolicyAlignment({
    request,
    design,
    snapshot,
    plan,
    policy,
  });
  if (!policyCheck.ok) {
    return policyCheck;
  }

  const regionLimits = checkRegionScaleLimits(request.region, policy);
  if (!regionLimits.ok) {
    return regionLimits;
  }

  const prelimChangesCheck = checkChangeCountLimit(plan.operations.length, policy);
  if (!prelimChangesCheck.ok) {
    return prelimChangesCheck;
  }

  // Stage 4: Adapter safety preconditions
  const capPreconditions = checkAdapterPreconditions(capabilities);
  if (!capPreconditions.ok) {
    return capPreconditions;
  }

  // Stage 5: Independent target & operation semantic consistency
  const consistency = checkPlanConsistency({
    expectedTaskId,
    design,
    snapshot,
    plan,
    policy,
    capabilities,
  });
  if (!consistency.ok) {
    return consistency;
  }

  return ok({
    valid: true,
    taskId: expectedTaskId,
    worldId: policy.worldId,
    policyVersion: policy.version,
    snapshotHash: snapshot.hash,
    planHash: plan.hash,
    targetCount: consistency.value.targetCount,
    operationCount: consistency.value.operationCount,
    regionVolume: regionLimits.value.volume,
    authorized: false,
  });
}
