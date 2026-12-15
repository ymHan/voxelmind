import {
  errFrom,
  isRegionSubset,
  isSameRegion,
  ok,
  type BuildPlan,
  type Design,
  type Policy,
  type Result,
  type Snapshot,
  type TaskRequest,
} from "@voxelmind/shared";

export type PolicyAlignmentInput = Readonly<{
  request: TaskRequest;
  design: Design;
  snapshot: Snapshot;
  plan: BuildPlan;
  policy: Policy;
}>;

/**
 * Verifies world authorization, policy version currency, and region containment/alignment
 * against the currently trusted Policy.
 */
export function checkPolicyAlignment(input: PolicyAlignmentInput): Result<undefined> {
  const { request, design, snapshot, plan, policy } = input;

  if (request.worldId !== policy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Request worldId "${request.worldId}" is not permitted by trusted policy worldId "${policy.worldId}"`,
    );
  }
  if (snapshot.worldId !== policy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Snapshot worldId "${snapshot.worldId}" does not match trusted policy worldId "${policy.worldId}"`,
    );
  }
  if (plan.worldId !== policy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Plan worldId "${plan.worldId}" does not match trusted policy worldId "${policy.worldId}"`,
    );
  }

  if (plan.policyVersion !== policy.version) {
    return errFrom(
      "POLICY_CHANGED",
      `Plan policyVersion "${plan.policyVersion}" does not match current policy version "${policy.version}"`,
    );
  }

  if (!isRegionSubset(request.region, policy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Request region is outside the trusted policy region");
  }
  if (!isRegionSubset(design.region, request.region)) {
    return errFrom("OUT_OF_BOUNDS", "Design region exceeds the requested region");
  }
  if (!isRegionSubset(plan.region, request.region)) {
    return errFrom("OUT_OF_BOUNDS", "Plan region exceeds the requested region");
  }
  if (!isSameRegion(design.region, request.region)) {
    return errFrom("INVALID_INPUT", "Design region must match the requested region");
  }
  if (!isSameRegion(snapshot.region, request.region)) {
    return errFrom("INVALID_INPUT", "Snapshot region must match the requested region");
  }
  if (!isSameRegion(plan.region, request.region)) {
    return errFrom("INVALID_INPUT", "Plan region must match the requested region");
  }

  return ok(undefined);
}
