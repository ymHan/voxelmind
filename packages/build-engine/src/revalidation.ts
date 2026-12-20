import {
  computeSnapshotHash,
  doesApprovalMatchPlan,
  errFrom,
  isNonEmptyId,
  isPlainObject,
  isRegionSubset,
  isSameRegion,
  isSha256Hex,
  ok,
  validateApproval,
  validateBuildPlan,
  validatePolicy,
  validateSnapshot,
  validateWorldCapabilities,
  verifyBuildPlanIntegrity,
  type Approval,
  type BuildPlan,
  type Design,
  type JournalEvent,
  type Policy,
  type Result,
  type Snapshot,
  type WorldCapabilities,
} from "@voxelmind/shared";
import { checkAdapterPreconditions } from "./capabilities.js";
import { checkPlanConsistency } from "./consistency.js";
import { checkChangeCountLimit, checkRegionScaleLimits } from "./limits.js";
import { validateRecoveryPlan } from "./recovery-validator.js";
import { type ValidationReport } from "./validation.js";

export type RevalidateStoredBuildPlanInput = Readonly<{
  expectedTaskId: string;
  expectedWorldId: string;
  expectedPrincipalId: string;
  plan: BuildPlan;
  storedSnapshot?: Snapshot;
  approval?: Approval;
  currentSnapshot: Snapshot;
  policy: Policy;
  capabilities: WorldCapabilities;
  sourceEvents?: readonly JournalEvent[];
  requireExactSnapshotMatchForRecovery?: boolean;
}>;

export type RevalidationReport = ValidationReport &
  Readonly<{
    principalId: string;
    approvalBound: boolean;
  }>;

const REQUIRED_KEYS = [
  "expectedTaskId",
  "expectedWorldId",
  "expectedPrincipalId",
  "plan",
  "currentSnapshot",
  "policy",
  "capabilities",
] as const;

const OPTIONAL_KEYS = [
  "storedSnapshot",
  "approval",
  "sourceEvents",
  "requireExactSnapshotMatchForRecovery",
] as const;
const ALLOWED_KEY_SET: ReadonlySet<string> = new Set([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);

/**
 * Pure, write-free revalidation of a durably stored BuildPlan for approval issuance or
 * execution-time REVALIDATING.
 *
 * Avoids self-referential validation:
 * - Never trusts `plan.policyVersion` or `plan.hash` alone without checking current Policy contents
 *   (worldId, version, region, allowedBlocks, maxAxis, maxVolume, maxChanges) and current
 *   WorldCapabilities (conditionalWrite/exclusiveEditing, placementWithoutSupport, readable/writableBlocks).
 * - Requires cryptographic integrity of `plan`, `storedSnapshot` (if present), and `currentSnapshot`.
 * - When `approval` is provided (mandatory in REVALIDATING), binds `plan` and `currentSnapshot`
 *   to the persisted Approval so any post-approval tampering of `plan.target` or world state fails.
 */
export function revalidateStoredBuildPlan(
  input: RevalidateStoredBuildPlanInput,
): Result<RevalidationReport> {
  return revalidateStoredBuildPlanBoundary(input);
}

export function revalidateStoredBuildPlanBoundary(raw: unknown): Result<RevalidationReport> {
  if (!isPlainObject(raw)) {
    return errFrom("INVALID_INPUT", "Revalidation input must be a plain object");
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEY_SET.has(key)) {
      return errFrom("INVALID_INPUT", `Revalidation input contains unknown field "${key}"`);
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      return errFrom("INVALID_INPUT", `Revalidation input is missing required field "${key}"`);
    }
  }

  const expectedTaskId = raw["expectedTaskId"];
  if (!isNonEmptyId(expectedTaskId)) {
    return errFrom("INVALID_INPUT", "expectedTaskId must be a non-empty ID");
  }
  const expectedWorldId = raw["expectedWorldId"];
  if (!isNonEmptyId(expectedWorldId)) {
    return errFrom("INVALID_INPUT", "expectedWorldId must be a non-empty ID");
  }
  const expectedPrincipalId = raw["expectedPrincipalId"];
  if (!isNonEmptyId(expectedPrincipalId)) {
    return errFrom("INVALID_INPUT", "expectedPrincipalId must be a non-empty ID");
  }

  const policyRes = validatePolicy(raw["policy"], "policy");
  if (!policyRes.ok) return policyRes;
  const policy = policyRes.value;

  const capRes = validateWorldCapabilities(raw["capabilities"], "capabilities");
  if (!capRes.ok) return capRes;
  const capabilities = capRes.value;

  const planRes = validateBuildPlan(raw["plan"], "plan");
  if (!planRes.ok) return planRes;
  const plan = planRes.value;

  const currentSnapRes = validateSnapshot(raw["currentSnapshot"], "currentSnapshot");
  if (!currentSnapRes.ok) return currentSnapRes;
  const currentSnapshot = currentSnapRes.value;

  let storedSnapshot: Snapshot | undefined;
  if (
    Object.prototype.hasOwnProperty.call(raw, "storedSnapshot") &&
    raw["storedSnapshot"] !== undefined
  ) {
    const storedSnapRes = validateSnapshot(raw["storedSnapshot"], "storedSnapshot");
    if (!storedSnapRes.ok) return storedSnapRes;
    storedSnapshot = storedSnapRes.value;
  }

  let approval: Approval | undefined;
  if (Object.prototype.hasOwnProperty.call(raw, "approval") && raw["approval"] !== undefined) {
    const approvalRes = validateApproval(raw["approval"], "approval");
    if (!approvalRes.ok) return approvalRes;
    approval = approvalRes.value;
  }

  let sourceEvents: readonly JournalEvent[] | undefined;
  if (
    Object.prototype.hasOwnProperty.call(raw, "sourceEvents") &&
    raw["sourceEvents"] !== undefined
  ) {
    if (!Array.isArray(raw["sourceEvents"])) {
      return errFrom("INVALID_INPUT", "sourceEvents must be an array of JournalEvents");
    }
    sourceEvents = raw["sourceEvents"] as readonly JournalEvent[];
  }

  let requireExactSnapshotMatchForRecovery: boolean | undefined;
  if (
    Object.prototype.hasOwnProperty.call(raw, "requireExactSnapshotMatchForRecovery") &&
    raw["requireExactSnapshotMatchForRecovery"] !== undefined
  ) {
    if (typeof raw["requireExactSnapshotMatchForRecovery"] !== "boolean") {
      return errFrom("INVALID_INPUT", "requireExactSnapshotMatchForRecovery must be a boolean");
    }
    requireExactSnapshotMatchForRecovery = raw["requireExactSnapshotMatchForRecovery"];
  }

  if (plan.kind !== "BUILD" && plan.kind !== "RECOVERY") {
    return errFrom("UNSUPPORTED", `Plan kind "${String(plan.kind)}" is not supported`);
  }
  if (plan.taskId !== expectedTaskId) {
    return errFrom(
      "INVALID_INPUT",
      `Plan taskId "${plan.taskId}" does not match expectedTaskId "${expectedTaskId}"`,
    );
  }

  // Stage 2: Cryptographic SHA-256 verification of plan & snapshots
  const planIntegrity = verifyBuildPlanIntegrity(plan);
  if (!planIntegrity.ok) {
    return planIntegrity;
  }

  if (!isSha256Hex(currentSnapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "currentSnapshot.hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  if (currentSnapshot.hash !== computeSnapshotHash(currentSnapshot)) {
    return errFrom(
      "INVALID_INPUT",
      "currentSnapshot.hash does not match canonical SHA-256 digest of snapshot content",
    );
  }

  if (storedSnapshot !== undefined) {
    if (
      !isSha256Hex(storedSnapshot.hash) ||
      storedSnapshot.hash !== computeSnapshotHash(storedSnapshot)
    ) {
      return errFrom(
        "INVALID_INPUT",
        "storedSnapshot.hash does not match canonical SHA-256 digest of stored snapshot content",
      );
    }
    if (storedSnapshot.worldId !== expectedWorldId) {
      return errFrom(
        "FORBIDDEN",
        `storedSnapshot.worldId "${storedSnapshot.worldId}" does not match expected worldId "${expectedWorldId}"`,
      );
    }
    if (!isSameRegion(storedSnapshot.region, plan.region)) {
      return errFrom("STALE_PLAN", "storedSnapshot.region does not match plan.region");
    }
    if (storedSnapshot.hash !== plan.snapshotHash) {
      return errFrom("STALE_PLAN", "storedSnapshot.hash does not match plan.snapshotHash");
    }
  }

  // Stage 3: World & Principal authorization
  if (plan.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Plan worldId "${plan.worldId}" does not match expected worldId "${expectedWorldId}"`,
    );
  }
  if (policy.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Trusted policy worldId "${policy.worldId}" does not authorize world "${expectedWorldId}"`,
    );
  }
  if (currentSnapshot.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Observed snapshot worldId "${currentSnapshot.worldId}" does not match expected worldId "${expectedWorldId}"`,
    );
  }

  // Stage 4: Approval binding verification
  if (approval !== undefined) {
    if (approval.principalId !== expectedPrincipalId) {
      return errFrom("FORBIDDEN", "Approval principalId does not match expected task owner");
    }
    if (approval.worldId !== expectedWorldId) {
      return errFrom(
        "FORBIDDEN",
        `Approval worldId "${approval.worldId}" does not match expected worldId "${expectedWorldId}"`,
      );
    }
    if (!doesApprovalMatchPlan(approval, plan)) {
      return errFrom(
        "STALE_PLAN",
        "Stored BuildPlan does not match the approved plan binding (taskId/planHash/worldId/region/snapshotHash/policyVersion)",
      );
    }
  }

  // Stage 5: Policy version currency
  if (plan.policyVersion !== policy.version) {
    return errFrom(
      "POLICY_CHANGED",
      `Plan policyVersion "${plan.policyVersion}" does not match current policy version "${policy.version}"`,
    );
  }
  if (approval !== undefined && approval.policyVersion !== policy.version) {
    return errFrom(
      "POLICY_CHANGED",
      `Approval policyVersion "${approval.policyVersion}" does not match current policy version "${policy.version}"`,
    );
  }

  // Stage 6: Current full-region snapshot freshness
  if (!isSameRegion(currentSnapshot.region, plan.region)) {
    return errFrom("STALE_PLAN", "Observed snapshot region does not match stored plan region");
  }

  if (plan.kind === "RECOVERY") {
    if (sourceEvents === undefined) {
      return errFrom(
        "INVALID_INPUT",
        "RECOVERY plan revalidation requires durable source task journal events",
      );
    }
    const requireExact = requireExactSnapshotMatchForRecovery ?? approval === undefined;
    if (requireExact) {
      if (currentSnapshot.hash !== plan.snapshotHash) {
        return errFrom(
          "STALE_PLAN",
          "World state changed since recovery planning (currentSnapshot.hash !== plan.snapshotHash)",
        );
      }
      if (approval !== undefined && currentSnapshot.hash !== approval.snapshotHash) {
        return errFrom(
          "STALE_PLAN",
          "World state changed since approval (currentSnapshot.hash !== approval.snapshotHash)",
        );
      }
    }

    const recoveryReport = validateRecoveryPlan({
      expectedTaskId,
      expectedWorldId,
      plan,
      sourceEvents,
      snapshot: currentSnapshot,
      policy,
      capabilities,
      requireExactSnapshotMatch: requireExact,
    });
    if (!recoveryReport.ok) {
      return recoveryReport;
    }

    return ok({
      ...recoveryReport.value,
      principalId: expectedPrincipalId,
      approvalBound: approval !== undefined,
    });
  }

  if (currentSnapshot.hash !== plan.snapshotHash) {
    return errFrom(
      "STALE_PLAN",
      "World state changed since planning (currentSnapshot.hash !== plan.snapshotHash)",
    );
  }
  if (approval !== undefined && currentSnapshot.hash !== approval.snapshotHash) {
    return errFrom(
      "STALE_PLAN",
      "World state changed since approval (currentSnapshot.hash !== approval.snapshotHash)",
    );
  }

  // Stage 7: Independent Policy bounds & scale limits (even when policyVersion is unchanged)
  if (!isRegionSubset(plan.region, policy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Plan region is outside the current trusted policy region");
  }

  const regionLimits = checkRegionScaleLimits(plan.region, policy);
  if (!regionLimits.ok) {
    return regionLimits;
  }

  const prelimChangesCheck = checkChangeCountLimit(plan.operations.length, policy);
  if (!prelimChangesCheck.ok) {
    return prelimChangesCheck;
  }

  // Stage 8: Current adapter safety preconditions
  const capPreconditions = checkAdapterPreconditions(capabilities);
  if (!capPreconditions.ok) {
    return capPreconditions;
  }

  // Stage 9: Independent semantic consistency against current snapshot, current policy, and current capabilities.
  // Because `plan` passed SHA-256 verification (and approval.planHash binding when executing),
  // deriving expected operations from `plan.target` + `currentSnapshot` independently checks
  // allowedBlocks, readableBlocks, writableBlocks, maxChanges, ordering, and operationIds.
  const verifiedTargetDesign: Design = {
    schemaVersion: plan.schemaVersion,
    region: plan.region,
    target: plan.target,
  };
  const consistency = checkPlanConsistency({
    expectedTaskId,
    design: verifiedTargetDesign,
    snapshot: currentSnapshot,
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
    snapshotHash: currentSnapshot.hash,
    planHash: plan.hash,
    targetCount: consistency.value.targetCount,
    operationCount: consistency.value.operationCount,
    regionVolume: regionLimits.value.volume,
    authorized: false,
    principalId: expectedPrincipalId,
    approvalBound: approval !== undefined,
  });
}
