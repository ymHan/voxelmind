import {
  AIR_BLOCK_ID,
  compareVec3,
  computeOperationId,
  errFrom,
  isInitialSupportedBuildBlock,
  isUnsupportedDynamicBlock,
  ok,
  positionKey,
  sortCellsCanonical,
  type BlockId,
  type BuildPlan,
  type Design,
  type Operation,
  type Policy,
  type Result,
  type Snapshot,
  type WorldCapabilities,
} from "@voxelmind/shared";
import { checkChangeCountLimit } from "./limits.js";

export type PlanConsistencyInput = Readonly<{
  expectedTaskId: string;
  design: Design;
  snapshot: Snapshot;
  plan: BuildPlan;
  policy: Policy;
  capabilities: WorldCapabilities;
}>;

export type PlanConsistencySummary = Readonly<{
  targetCount: number;
  operationCount: number;
}>;

/**
 * Independently verifies full target fidelity, non-destructive block semantics,
 * allowed block intersection (initial support ∩ policy.allowedBlocks ∩ capabilities.writableBlocks),
 * readability of all referenced blocks, strict (y, x, z) operation order,
 * snapshot before-state match, and deterministic operationIds — WITHOUT calling voxel-engine.
 */
export function checkPlanConsistency(input: PlanConsistencyInput): Result<PlanConsistencySummary> {
  const { expectedTaskId, design, snapshot, plan, policy, capabilities } = input;

  // 1. Full canonical target comparison: Design.target === BuildPlan.target
  const expectedTarget = sortCellsCanonical(design.target);
  const actualTarget = sortCellsCanonical(plan.target);

  if (actualTarget.length !== expectedTarget.length) {
    return errFrom(
      "INVALID_INPUT",
      `Plan target count (${actualTarget.length}) does not match original design target count (${expectedTarget.length})`,
    );
  }

  for (let i = 0; i < expectedTarget.length; i += 1) {
    const exp = expectedTarget[i];
    const act = actualTarget[i];
    if (exp === undefined || act === undefined) {
      return errFrom("INVALID_INPUT", "Missing target cell during reconciliation");
    }
    if (compareVec3(exp.position, act.position) !== 0 || exp.block !== act.block) {
      return errFrom(
        "INVALID_INPUT",
        `Plan target at (${positionKey(act.position)}) does not match original design target`,
      );
    }
  }

  // 2. Index snapshot cells in O(S)
  const snapshotByPos = new Map<string, BlockId>();
  for (const cell of snapshot.cells) {
    snapshotByPos.set(positionKey(cell.position), cell.block);
  }

  const policyAllowed = new Set<BlockId>(policy.allowedBlocks);
  const adapterWritable = new Set<BlockId>(capabilities.writableBlocks);
  const adapterReadable = new Set<BlockId>(capabilities.readableBlocks);

  // 3. Check plan.operations ordering and snapshot before-state match directly (never re-sort plan.operations)
  for (let i = 0; i < plan.operations.length; i += 1) {
    const op = plan.operations[i];
    if (op === undefined) {
      return errFrom("INVALID_INPUT", `Missing operation at index ${i}`);
    }
    if (i > 0) {
      const prev = plan.operations[i - 1];
      if (prev !== undefined && compareVec3(prev.position, op.position) >= 0) {
        return errFrom(
          "INVALID_INPUT",
          `Plan operations are not strictly ordered in ascending (y, x, z) coordinate order at index ${i}`,
        );
      }
    }
    const snapBlock = snapshotByPos.get(positionKey(op.position));
    if (snapBlock === undefined) {
      return errFrom(
        "INVALID_INPUT",
        `Snapshot is missing coordinate (${positionKey(op.position)}) referenced by operation`,
      );
    }
    if (op.before !== snapBlock) {
      return errFrom(
        "WORLD_CONFLICT",
        `Operation before block "${op.before}" does not match snapshot block "${snapBlock}" at (${positionKey(op.position)})`,
      );
    }
  }

  // 4. Independently derive required operations from snapshot + verified design target
  const expectedOps: Operation[] = [];

  for (const targetCell of expectedTarget) {
    const key = positionKey(targetCell.position);
    const before = snapshotByPos.get(key);
    if (before === undefined) {
      return errFrom("INVALID_INPUT", `Snapshot is missing target coordinate (${key})`);
    }
    const after = targetCell.block;

    if (before === after) {
      // Matched cell (air->air or existing solid->same solid): must be readable for final verification
      if (!adapterReadable.has(after)) {
        return errFrom(
          "UNSUPPORTED",
          `World adapter cannot read target block "${after}" at (${key}) for final verification`,
        );
      }
      continue;
    }

    // Non-destructive BUILD rules
    if (before !== AIR_BLOCK_ID && after === AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        `Cannot clear existing solid block "${before}" at (${key}): destructive changes are forbidden in BUILD`,
      );
    }
    if (before !== AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        `Cannot replace existing solid block "${before}" with "${after}" at (${key}) in BUILD`,
      );
    }

    // Placement into air: verify strict intersection of initial support ∩ policy ∩ adapter capabilities
    if (isUnsupportedDynamicBlock(after)) {
      return errFrom(
        "UNSUPPORTED",
        `Block "${after}" at (${key}) is not supported in initial BUILD`,
      );
    }
    if (!policyAllowed.has(after) || after === AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        `Block "${after}" at (${key}) is not permitted by current policy allowedBlocks`,
      );
    }
    if (!isInitialSupportedBuildBlock(after)) {
      return errFrom(
        "UNSUPPORTED",
        `Block "${after}" at (${key}) is outside initial supported BUILD block set`,
      );
    }
    if (!adapterWritable.has(after)) {
      return errFrom("UNSUPPORTED", `World adapter cannot write block "${after}" at (${key})`);
    }
    if (!adapterReadable.has(after)) {
      return errFrom(
        "UNSUPPORTED",
        `World adapter cannot read block "${after}" at (${key}) for final verification`,
      );
    }

    const expectedOperationId = computeOperationId({
      kind: "BUILD",
      worldId: policy.worldId,
      taskId: expectedTaskId,
      position: targetCell.position,
      before,
      after,
    });

    expectedOps.push({
      operationId: expectedOperationId,
      position: { ...targetCell.position },
      before,
      after,
    });
  }

  // 5. Enforce NFR-01 & policy actual change limit on independently derived changes
  const changeLimitCheck = checkChangeCountLimit(expectedOps.length, policy);
  if (!changeLimitCheck.ok) {
    return changeLimitCheck;
  }

  // 6. Strict comparison between plan.operations and independently derived expectedOps
  if (plan.operations.length !== expectedOps.length) {
    return errFrom(
      "INVALID_INPUT",
      `Plan operations count (${plan.operations.length}) does not match required changes count (${expectedOps.length})`,
    );
  }

  for (let i = 0; i < expectedOps.length; i += 1) {
    const exp = expectedOps[i];
    const act = plan.operations[i];
    if (exp === undefined || act === undefined) {
      return errFrom("INVALID_INPUT", `Missing operation at index ${i}`);
    }
    if (compareVec3(exp.position, act.position) !== 0) {
      return errFrom(
        "INVALID_INPUT",
        `Operation at index ${i} targets (${positionKey(act.position)}) instead of expected (${positionKey(exp.position)})`,
      );
    }
    if (act.before !== exp.before) {
      return errFrom(
        "WORLD_CONFLICT",
        `Operation before block at (${positionKey(act.position)}) does not match snapshot`,
      );
    }
    if (act.after !== exp.after) {
      return errFrom(
        "INVALID_INPUT",
        `Operation after block "${act.after}" at (${positionKey(act.position)}) does not match design target "${exp.after}"`,
      );
    }
    if (act.operationId !== exp.operationId) {
      return errFrom("INVALID_INPUT", `Operation ID mismatch at (${positionKey(act.position)})`);
    }
  }

  return ok({
    targetCount: expectedTarget.length,
    operationCount: expectedOps.length,
  });
}
