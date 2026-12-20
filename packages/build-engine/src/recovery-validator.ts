import {
  AIR_BLOCK_ID,
  compareVec3,
  computeOperationId,
  computeSnapshotHash,
  errFrom,
  isNonEmptyId,
  isPositionInRegion,
  isRegionSubset,
  isSameRegion,
  isSha256Hex,
  isTerminalTaskPhase,
  ok,
  positionKey,
  sortCellsCanonical,
  validateBuildPlan,
  validatePolicy,
  validateSnapshot,
  validateWorldCapabilities,
  verifyBuildPlanIntegrity,
  type BlockId,
  type BuildPlan,
  type JournalEvent,
  type Policy,
  type Result,
  type Snapshot,
  type WorldCapabilities,
} from "@voxelmind/shared";
import { checkAdapterPreconditions } from "./capabilities.js";
import { checkChangeCountLimit, checkRegionScaleLimits } from "./limits.js";
import { extractRecoverySourceRecords } from "./recovery-planner.js";
import { type ValidationReport } from "./validation.js";

export type ValidateRecoveryPlanInput = Readonly<{
  expectedTaskId: string;
  expectedWorldId: string;
  plan: BuildPlan;
  sourceEvents: readonly JournalEvent[];
  snapshot: Snapshot;
  policy: Policy;
  capabilities: WorldCapabilities;
  /**
   * When true (default for planning & approval issuance), requires `plan.snapshotHash === snapshot.hash`
   * and every operation's `before` block to match `snapshot`.
   * During execution-time REVALIDATING, set to false so individual post-approval external edits
   * are safely rejected atomically per-coordinate by RecoveryGuard (`WORLD_CONFLICT` / `OWNERSHIP_UNPROVEN`)
   * while remaining approved coordinates can still be safely restored.
   */
  requireExactSnapshotMatch?: boolean;
}>;

function sameVec3(
  a: Readonly<{ x: number; y: number; z: number }>,
  b: Readonly<{ x: number; y: number; z: number }>,
): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

/**
 * Independent, write-free validation path exclusively for `RECOVERY` BuildPlans (M2 10/12).
 *
 * Enforces:
 * - Structural `validateBuildPlan` + cryptographic SHA-256 `plan.hash` verification
 * - `kind === "RECOVERY"`, non-empty `sourceTaskId !== taskId`, non-empty unique `sourceOperationId`
 * - Durable source task journal integrity (same world, terminal BUILD task, no cross-task/cross-world ops)
 * - Every recovery operation references a confirmed `APPLIED` source placement originally from `minecraft:air`
 *   with durable ownership evidence, exact coordinate match, `before === source.after`, `after === minecraft:air`
 * - Strict reverse durable applied execution order
 * - Deterministic `operationId` recomputation (`kind: "RECOVERY"`)
 * - Exact target set match (`plan.target` contains ONLY the recovery operations' coordinates mapped to `minecraft:air`)
 * - Policy region, scale limits, change count limit, version currency, and adapter safety preconditions
 */
export function validateRecoveryPlan(input: ValidateRecoveryPlanInput): Result<ValidationReport> {
  const {
    expectedTaskId,
    expectedWorldId,
    snapshot: rawSnapshot,
    policy: rawPolicy,
    capabilities: rawCapabilities,
    sourceEvents,
    requireExactSnapshotMatch = true,
  } = input;

  if (!isNonEmptyId(expectedTaskId)) {
    return errFrom("INVALID_INPUT", "expectedTaskId must be a non-empty ID");
  }
  if (!isNonEmptyId(expectedWorldId)) {
    return errFrom("INVALID_INPUT", "expectedWorldId must be a non-empty ID");
  }

  // 1. Structural validation of Policy, Capabilities, BuildPlan, and Snapshot
  const policyRes = validatePolicy(rawPolicy, "policy");
  if (!policyRes.ok) {
    return policyRes;
  }
  const policy = policyRes.value;

  const capRes = validateWorldCapabilities(rawCapabilities, "capabilities");
  if (!capRes.ok) {
    return capRes;
  }
  const capabilities = capRes.value;

  const planRes = validateBuildPlan(input.plan, "plan");
  if (!planRes.ok) {
    return planRes;
  }
  const plan = planRes.value;

  const snapRes = validateSnapshot(rawSnapshot, "snapshot");
  if (!snapRes.ok) {
    return snapRes;
  }
  const snapshot = snapRes.value;

  // 2. Kind, taskId, worldId, and cryptographic integrity checks
  if (plan.kind !== "RECOVERY") {
    return errFrom(
      "UNSUPPORTED",
      `Recovery plan validator only accepts "RECOVERY" plans (got "${plan.kind}")`,
    );
  }
  if (plan.taskId !== expectedTaskId) {
    return errFrom(
      "INVALID_INPUT",
      `Plan taskId "${plan.taskId}" does not match expectedTaskId "${expectedTaskId}"`,
    );
  }
  if (plan.sourceTaskId === undefined || plan.sourceTaskId === plan.taskId) {
    return errFrom(
      "INVALID_INPUT",
      "RECOVERY plan requires a valid non-self-referencing sourceTaskId",
    );
  }
  if (plan.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Plan worldId "${plan.worldId}" does not match expectedWorldId "${expectedWorldId}"`,
    );
  }
  if (policy.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Policy worldId "${policy.worldId}" does not match expectedWorldId "${expectedWorldId}"`,
    );
  }
  if (snapshot.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Snapshot worldId "${snapshot.worldId}" does not match expectedWorldId "${expectedWorldId}"`,
    );
  }

  const planIntegrity = verifyBuildPlanIntegrity(plan);
  if (!planIntegrity.ok) {
    return planIntegrity;
  }

  if (!isSha256Hex(snapshot.hash) || snapshot.hash !== computeSnapshotHash(snapshot)) {
    return errFrom(
      "INVALID_INPUT",
      "Snapshot hash does not match recomputed canonical SHA-256 digest",
    );
  }
  if (!isSameRegion(snapshot.region, plan.region)) {
    return errFrom("STALE_PLAN", "Snapshot region does not match recovery plan region");
  }
  if (requireExactSnapshotMatch && plan.snapshotHash !== snapshot.hash) {
    return errFrom("STALE_PLAN", "Recovery plan snapshotHash does not match observed snapshot");
  }

  // 3. Policy version, region bounds, scale, and change count limits
  if (plan.policyVersion !== policy.version) {
    return errFrom(
      "POLICY_CHANGED",
      `Recovery plan policyVersion "${plan.policyVersion}" does not match current policy version "${policy.version}"`,
    );
  }
  if (!isRegionSubset(plan.region, policy.region)) {
    return errFrom(
      "OUT_OF_BOUNDS",
      "Recovery plan region is outside current trusted policy region",
    );
  }
  const regionLimits = checkRegionScaleLimits(plan.region, policy);
  if (!regionLimits.ok) {
    return regionLimits;
  }
  if (plan.operations.length === 0) {
    return errFrom("RECOVERY_UNAVAILABLE", "RECOVERY plan must contain at least one operation");
  }
  const changeLimitCheck = checkChangeCountLimit(plan.operations.length, policy);
  if (!changeLimitCheck.ok) {
    return changeLimitCheck;
  }

  // 4. Adapter safety preconditions
  const capPre = checkAdapterPreconditions(capabilities);
  if (!capPre.ok) {
    return capPre;
  }
  const readableSet = new Set<BlockId>(capabilities.readableBlocks);
  if (!readableSet.has(AIR_BLOCK_ID)) {
    return errFrom(
      "UNSUPPORTED",
      "World adapter must be able to read minecraft:air for recovery verification",
    );
  }

  // 5. Durable source task reference integrity
  const extractedRes = extractRecoverySourceRecords(sourceEvents);
  if (!extractedRes.ok) {
    return extractedRes;
  }
  const source = extractedRes.value;

  if (source.sourceTaskId !== plan.sourceTaskId) {
    return errFrom(
      "INVALID_INPUT",
      `Source task journal taskId "${source.sourceTaskId}" does not match plan.sourceTaskId "${plan.sourceTaskId}"`,
    );
  }
  if (source.kind !== "BUILD") {
    return errFrom(
      "UNSUPPORTED",
      `Source task "${source.sourceTaskId}" has kind "${source.kind}" (only BUILD tasks are recoverable)`,
    );
  }
  if (source.worldId !== expectedWorldId) {
    return errFrom(
      "FORBIDDEN",
      `Source task worldId "${source.worldId}" does not match expectedWorldId "${expectedWorldId}"`,
    );
  }
  if (!isTerminalTaskPhase(source.phase)) {
    return errFrom(
      "INVALID_INPUT",
      `Source task "${source.sourceTaskId}" is not in a terminal phase ("${source.phase}")`,
    );
  }

  const snapshotByPos = new Map<string, BlockId>();
  for (const cell of snapshot.cells) {
    snapshotByPos.set(positionKey(cell.position), cell.block);
  }

  // 6. Per-operation source reference, air-restoration rule, reverse order, and operationId check
  let previousAppliedOrderIndex: number | undefined;
  const expectedTargetByPos = new Map<string, Readonly<{ x: number; y: number; z: number }>>();

  for (let i = 0; i < plan.operations.length; i += 1) {
    const op = plan.operations[i];
    if (op === undefined) {
      return errFrom("INVALID_INPUT", `Missing operation at index ${i}`);
    }
    if (op.sourceOperationId === undefined) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operation "${op.operationId}" is missing sourceOperationId`,
      );
    }

    const sourceRecord = source.appliedBySourceOpId.get(op.sourceOperationId);
    if (sourceRecord === undefined) {
      return errFrom(
        "FORBIDDEN",
        `RECOVERY operation "${op.operationId}" references sourceOperationId "${op.sourceOperationId}" which is not a confirmed recoverable placement of source task "${source.sourceTaskId}"`,
      );
    }

    if (sourceRecord.before !== AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        `Source operation "${op.sourceOperationId}" did not originate from minecraft:air and cannot be recovered`,
      );
    }
    if (!sameVec3(op.position, sourceRecord.position)) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operation "${op.operationId}" position (${positionKey(op.position)}) does not match source operation position (${positionKey(sourceRecord.position)})`,
      );
    }
    if (!isPositionInRegion(op.position, policy.region)) {
      return errFrom(
        "OUT_OF_BOUNDS",
        `RECOVERY operation "${op.operationId}" position is outside trusted policy region`,
      );
    }
    if (op.before !== sourceRecord.after || op.before === AIR_BLOCK_ID) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operation "${op.operationId}" before block "${op.before}" does not match source placed block "${sourceRecord.after}"`,
      );
    }
    if (op.after !== AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        `RECOVERY operation "${op.operationId}" must restore minecraft:air (got "${op.after}")`,
      );
    }
    if (!readableSet.has(op.before)) {
      return errFrom(
        "UNSUPPORTED",
        `World adapter cannot read block "${op.before}" for recovery verification`,
      );
    }

    // Strict reverse durable applied execution order
    if (
      previousAppliedOrderIndex !== undefined &&
      sourceRecord.appliedOrderIndex >= previousAppliedOrderIndex
    ) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operations are not in strict reverse durable applied order at index ${i}`,
      );
    }
    previousAppliedOrderIndex = sourceRecord.appliedOrderIndex;

    // Deterministic operationId recomputation
    const expectedOpId = computeOperationId({
      kind: "RECOVERY",
      worldId: expectedWorldId,
      taskId: expectedTaskId,
      sourceOperationId: op.sourceOperationId,
      position: op.position,
      before: op.before,
      after: AIR_BLOCK_ID,
    });
    if (op.operationId !== expectedOpId) {
      return errFrom(
        "INVALID_INPUT",
        `RECOVERY operationId mismatch at (${positionKey(op.position)})`,
      );
    }

    if (requireExactSnapshotMatch) {
      const snapBlock = snapshotByPos.get(positionKey(op.position));
      if (snapBlock === undefined) {
        return errFrom(
          "WORLD_UNAVAILABLE",
          `Snapshot is missing coordinate (${positionKey(op.position)})`,
        );
      }
      if (snapBlock !== op.before) {
        return errFrom(
          "WORLD_CONFLICT",
          `Current block "${snapBlock}" at (${positionKey(op.position)}) does not match expected recovery before block "${op.before}"`,
        );
      }
    }

    expectedTargetByPos.set(positionKey(op.position), op.position);
  }

  // 7. Exact target fidelity: plan.target MUST contain ONLY the recovery operations' coordinates -> air
  if (plan.target.length !== plan.operations.length) {
    return errFrom(
      "INVALID_INPUT",
      `RECOVERY plan target count (${plan.target.length}) must exactly equal recovery operations count (${plan.operations.length})`,
    );
  }

  const canonicalExpectedTarget = sortCellsCanonical(
    plan.operations.map((op) => ({ position: { ...op.position }, block: AIR_BLOCK_ID })),
  );
  const canonicalActualTarget = sortCellsCanonical(plan.target);

  for (let i = 0; i < canonicalExpectedTarget.length; i += 1) {
    const exp = canonicalExpectedTarget[i];
    const act = canonicalActualTarget[i];
    if (
      exp === undefined ||
      act === undefined ||
      compareVec3(exp.position, act.position) !== 0 ||
      act.block !== AIR_BLOCK_ID ||
      !expectedTargetByPos.has(positionKey(act.position))
    ) {
      return errFrom(
        "FORBIDDEN",
        "RECOVERY plan.target contains unauthorized coordinates or non-air target blocks",
      );
    }
  }

  return ok({
    valid: true,
    taskId: expectedTaskId,
    worldId: policy.worldId,
    policyVersion: policy.version,
    snapshotHash: snapshot.hash,
    planHash: plan.hash,
    targetCount: plan.target.length,
    operationCount: plan.operations.length,
    regionVolume: regionLimits.value.volume,
    authorized: false,
  });
}
