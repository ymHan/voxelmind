import {
  SCHEMA_VERSION,
  computeBuildPlanHash,
  errFrom,
  positionKey,
  sortCellsCanonical,
  validateBuildPlan,
  type BlockId,
  type BuildPlan,
  type Operation,
  type Result,
} from "@voxelmind/shared";
import { computeOperationId } from "./operation.js";
import {
  AIR_BLOCK_ID,
  NFR01_MAX_COMPILE_CHANGES,
  isInitialSupportedBuildBlock,
  isUnsupportedDynamicBlock,
  validateCompileInput,
  type CompileBuildPlanInput,
} from "./validation.js";

/**
 * Pure, deterministic BUILD plan compiler.
 *
 * Complexity (S = snapshot cells, T = target cells, M = operations, M <= T):
 * - O(S log S) for Snapshot SHA-256 integrity verification (canonical cell sorting)
 * - O(S) to index snapshot cells by coordinate key
 * - O(T log T) to canonically sort target cells in numeric (y, x, z) order
 * - O(T) to derive minimal non-destructive air->solid operations
 * - O(T log T + M) to serialize and hash the resulting BuildPlan
 * Total: O(S log S + T log T + M), space O(S + T + M).
 * Zero I/O, zero clocks/randomness, zero mutation of inputs.
 */
export function compileBuildPlan(input: CompileBuildPlanInput): Result<BuildPlan> {
  const checked = validateCompileInput(input);
  if (!checked.ok) {
    return checked;
  }

  const { taskId, design, snapshot, policy } = checked.value;

  const snapshotBlockByPos = new Map<string, BlockId>();
  for (const cell of snapshot.cells) {
    snapshotBlockByPos.set(positionKey(cell.position), cell.block);
  }

  const allowedBlocks = new Set<BlockId>(policy.allowedBlocks);
  const canonicalTarget = sortCellsCanonical(design.target);
  const operations: Operation[] = [];

  for (const targetCell of canonicalTarget) {
    const key = positionKey(targetCell.position);
    const before = snapshotBlockByPos.get(key);
    if (before === undefined) {
      return errFrom("INVALID_INPUT", `Snapshot is missing target coordinate (${key})`);
    }

    const after = targetCell.block;

    // Identical state (including air->air and existing matching solid->solid): keep in target, omit from operations
    if (before === after) {
      continue;
    }

    // Non-destructive BUILD rule: never destroy existing solid blocks
    if (before !== AIR_BLOCK_ID && after === AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        `Cannot clear existing solid block "${before}" at (${key}): destructive changes are not supported`,
      );
    }

    // Non-destructive BUILD rule: never replace existing solid blocks
    if (before !== AIR_BLOCK_ID) {
      return errFrom(
        "UNSUPPORTED",
        `Cannot replace existing solid block "${before}" with "${after}" at (${key})`,
      );
    }

    // Placing solid block into air
    if (isUnsupportedDynamicBlock(after)) {
      return errFrom(
        "UNSUPPORTED",
        `Block "${after}" at (${key}) is a gravity, fluid, or interactive block not supported in initial BUILD`,
      );
    }

    if (!allowedBlocks.has(after) || after === AIR_BLOCK_ID) {
      return errFrom(
        "FORBIDDEN",
        `Block "${after}" at (${key}) is not in the trusted policy allowedBlocks list`,
      );
    }

    if (!isInitialSupportedBuildBlock(after)) {
      return errFrom(
        "UNSUPPORTED",
        `Block "${after}" at (${key}) is outside initial supported build blocks`,
      );
    }

    const operationId = computeOperationId({
      kind: "BUILD",
      worldId: snapshot.worldId,
      taskId,
      position: targetCell.position,
      before,
      after,
    });

    operations.push({
      operationId,
      position: {
        x: targetCell.position.x,
        y: targetCell.position.y,
        z: targetCell.position.z,
      },
      before,
      after,
    });
  }

  const effectiveMaxChanges = Math.min(policy.maxChanges, NFR01_MAX_COMPILE_CHANGES);
  if (operations.length > effectiveMaxChanges) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Plan requires ${operations.length} block changes, exceeding max changes limit ${effectiveMaxChanges}`,
    );
  }

  const planWithoutHash = {
    schemaVersion: SCHEMA_VERSION,
    kind: "BUILD" as const,
    taskId,
    worldId: snapshot.worldId,
    region: {
      min: { ...design.region.min },
      max: { ...design.region.max },
    },
    snapshotHash: snapshot.hash,
    policyVersion: policy.version,
    target: canonicalTarget,
    operations,
  };

  const hash = computeBuildPlanHash(planWithoutHash);
  return validateBuildPlan({ ...planWithoutHash, hash });
}
