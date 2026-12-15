import { createHash } from "node:crypto";
import { validateBuildPlan, type BuildPlan, type Cell, type Operation } from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import { type Region, type Vec3 } from "./geometry.js";
import { isSha256Hex, sortCellsCanonical } from "./snapshot-hash.js";

export type BuildPlanHashInput = Omit<BuildPlan, "hash">;

function serializeVec3(vec: Vec3): string {
  const x = vec.x === 0 ? 0 : vec.x;
  const y = vec.y === 0 ? 0 : vec.y;
  const z = vec.z === 0 ? 0 : vec.z;
  return `{"x":${x},"y":${y},"z":${z}}`;
}

function serializeRegion(region: Region): string {
  return `{"min":${serializeVec3(region.min)},"max":${serializeVec3(region.max)}}`;
}

function serializeCell(cell: Cell): string {
  return `{"position":${serializeVec3(cell.position)},"block":${JSON.stringify(cell.block)}}`;
}

function serializeOperation(op: Operation): string {
  const sourceField =
    op.sourceOperationId !== undefined
      ? `,"sourceOperationId":${JSON.stringify(op.sourceOperationId)}`
      : "";
  return (
    `{"operationId":${JSON.stringify(op.operationId)},` +
    `"position":${serializeVec3(op.position)},` +
    `"before":${JSON.stringify(op.before)},` +
    `"after":${JSON.stringify(op.after)}` +
    `${sourceField}}`
  );
}

/**
 * Serializes a BuildPlan (BUILD or RECOVERY) into canonical UTF-8 JSON with explicit field order:
 * {"schemaVersion":"1","kind":...,"taskId":...,["sourceTaskId":...,]"worldId":...,"region":...,"snapshotHash":...,"policyVersion":...,"target":[...],"operations":[...]}
 *
 * - Excludes BuildPlan.hash and any timestamps.
 * - Normalizes target in ascending numeric (y, x, z) order without mutating inputs.
 * - Preserves operations array order verbatim so reordering operations changes the hash.
 * - Includes RECOVERY sourceTaskId and Operation.sourceOperationId when present.
 */
export function serializeCanonicalBuildPlan(input: BuildPlanHashInput): string {
  const sortedTarget = sortCellsCanonical(input.target);
  const serializedTarget = sortedTarget.map(serializeCell).join(",");
  const serializedOperations = input.operations.map(serializeOperation).join(",");
  const sourceTaskField =
    input.sourceTaskId !== undefined ? `"sourceTaskId":${JSON.stringify(input.sourceTaskId)},` : "";

  return (
    `{"schemaVersion":${JSON.stringify(input.schemaVersion)},` +
    `"kind":${JSON.stringify(input.kind)},` +
    `"taskId":${JSON.stringify(input.taskId)},` +
    `${sourceTaskField}` +
    `"worldId":${JSON.stringify(input.worldId)},` +
    `"region":${serializeRegion(input.region)},` +
    `"snapshotHash":${JSON.stringify(input.snapshotHash)},` +
    `"policyVersion":${JSON.stringify(input.policyVersion)},` +
    `"target":[${serializedTarget}],` +
    `"operations":[${serializedOperations}]}`
  );
}

/**
 * Computes the canonical SHA-256 hex digest (64 lowercase hex characters)
 * for a BuildPlan per docs/INTERFACES.md Section 2.
 */
export function computeBuildPlanHash(input: BuildPlanHashInput): string {
  const canonicalJson = serializeCanonicalBuildPlan(input);
  return createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}

/**
 * Verifies a BuildPlan's structural validity and SHA-256 hash integrity.
 * Does NOT grant policy approval, execution permission, or run policy feasibility checks.
 */
export function verifyBuildPlanIntegrity(candidate: unknown): Result<BuildPlan> {
  const structural = validateBuildPlan(candidate, "buildPlan");
  if (!structural.ok) {
    return structural;
  }
  const plan = structural.value;

  if (!isSha256Hex(plan.hash)) {
    return errFrom(
      "INVALID_INPUT",
      "BuildPlan hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const expectedHash = computeBuildPlanHash(plan);
  if (plan.hash !== expectedHash) {
    return errFrom(
      "INVALID_INPUT",
      "BuildPlan hash mismatch: plan content does not match declared SHA-256 hash",
    );
  }

  return ok({
    ...plan,
    region: {
      min: { ...plan.region.min },
      max: { ...plan.region.max },
    },
    target: sortCellsCanonical(plan.target),
    operations: plan.operations.map((op) => ({
      ...op,
      position: { ...op.position },
    })),
  });
}
