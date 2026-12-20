import {
  NFR01_DEFAULT_MAX_AXIS,
  NFR01_DEFAULT_MAX_VOLUME,
  computeSnapshotHash,
  errFrom,
  getRegionVolumeBigInt,
  isNonEmptyString,
  isRegionSubset,
  isSameRegion,
  isSha256Hex,
  ok,
  validateLlmGenerateDesignOutput,
  validatePolicy,
  validateSnapshot,
  type Design,
  type LlmGenerateDesignOutput,
  type Policy,
  type Region,
  type Result,
  type Snapshot,
  type TokenUsage,
} from "@voxelmind/shared";
import { validateDesignCallBudgetView, type DesignCallBudgetView } from "./budget.js";

export type ValidatedDesignRequestScope = Readonly<{
  goal: string;
  snapshot: Snapshot;
  policy: Policy;
  budget: DesignCallBudgetView;
  signal: AbortSignal;
}>;

export function validateGenerateDesignInputs(params: {
  goal: unknown;
  snapshot: unknown;
  policy: unknown;
  budget: unknown;
  signal: unknown;
}): Result<ValidatedDesignRequestScope> {
  if (!isNonEmptyString(params.goal)) {
    return errFrom("INVALID_INPUT", "goal must be a non-empty string");
  }

  if (!(params.signal instanceof AbortSignal)) {
    return errFrom("INVALID_INPUT", "signal must be an AbortSignal");
  }

  const policyRes = validatePolicy(params.policy, "policy");
  if (!policyRes.ok) {
    return policyRes;
  }
  const policy = policyRes.value;

  const snapRes = validateSnapshot(params.snapshot, "snapshot");
  if (!snapRes.ok) {
    return snapRes;
  }
  const snapshot = snapRes.value;

  if (!isSha256Hex(snapshot.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "snapshot.hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  const recomputedHash = computeSnapshotHash({
    worldId: snapshot.worldId,
    region: snapshot.region,
    cells: snapshot.cells,
  });
  if (recomputedHash !== snapshot.hash) {
    return errFrom("INVALID_INPUT", "snapshot.hash does not match canonical SHA-256 digest");
  }

  if (snapshot.worldId !== policy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Snapshot worldId "${snapshot.worldId}" does not match trusted policy worldId "${policy.worldId}"`,
    );
  }

  if (!isRegionSubset(snapshot.region, policy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Snapshot region is outside the trusted policy region");
  }

  const effectiveMaxAxis = BigInt(Math.min(policy.maxAxis, NFR01_DEFAULT_MAX_AXIS));
  const dx = BigInt(snapshot.region.max.x) - BigInt(snapshot.region.min.x) + 1n;
  const dy = BigInt(snapshot.region.max.y) - BigInt(snapshot.region.min.y) + 1n;
  const dz = BigInt(snapshot.region.max.z) - BigInt(snapshot.region.min.z) + 1n;
  if (dx > effectiveMaxAxis || dy > effectiveMaxAxis || dz > effectiveMaxAxis) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region axis (${dx.toString()}x${dy.toString()}x${dz.toString()}) exceeds max axis limit ${effectiveMaxAxis.toString()}`,
    );
  }

  const effectiveMaxVolume = BigInt(Math.min(policy.maxVolume, NFR01_DEFAULT_MAX_VOLUME));
  const volume = getRegionVolumeBigInt(snapshot.region);
  if (volume > effectiveMaxVolume) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region volume (${volume.toString()}) exceeds max volume limit ${effectiveMaxVolume.toString()}`,
    );
  }

  const budgetRes = validateDesignCallBudgetView(params.budget as DesignCallBudgetView, "budget");
  if (!budgetRes.ok) {
    return budgetRes;
  }

  return ok({
    goal: params.goal,
    snapshot,
    policy,
    budget: budgetRes.value,
    signal: params.signal,
  });
}

function cloneDesign(design: Design): Design {
  return {
    schemaVersion: design.schemaVersion,
    region: {
      min: { ...design.region.min },
      max: { ...design.region.max },
    },
    target: design.target.map((c) => ({
      position: { x: c.position.x, y: c.position.y, z: c.position.z },
      block: c.block,
    })),
  };
}

export function validateProviderDesignOutput(
  rawOutput: unknown,
  expected: Readonly<{
    region: Region;
    remainingTokens: number;
  }>,
): Result<LlmGenerateDesignOutput> {
  const validated = validateLlmGenerateDesignOutput(rawOutput, "llmOutput");
  if (!validated.ok) {
    if (validated.error.code === "OUT_OF_BOUNDS") {
      return errFrom(
        "OUT_OF_BOUNDS",
        `Model design contains coordinates outside declared region: ${validated.error.message}`,
        false,
      );
    }
    return errFrom(
      "PROVIDER_ERROR",
      `Invalid model design response: ${validated.error.message}`,
      false,
    );
  }

  const { design, usage } = validated.value;
  if (!isSameRegion(design.region, expected.region)) {
    return errFrom(
      "OUT_OF_BOUNDS",
      "Model returned design.region that does not match the requested snapshot region",
      false,
    );
  }

  const totalTokens = usage.inputTokens + usage.outputTokens;
  if (totalTokens > expected.remainingTokens) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Model call consumed ${totalTokens} tokens, exceeding remaining budget (${expected.remainingTokens})`,
      false,
    );
  }

  return ok({
    design: cloneDesign(design),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    } satisfies TokenUsage,
  });
}
