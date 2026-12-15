import { createHash } from "node:crypto";
import { type Vec3 } from "./geometry.js";
import { type BlockId } from "./primitives.js";

export const OPERATION_ID_VERSION = "1" as const;
export type OperationIdVersion = typeof OPERATION_ID_VERSION;

export type BuildOperationIdInput = Readonly<{
  kind: "BUILD";
  worldId: string;
  taskId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
}>;

function serializeVec3(vec: Vec3): string {
  const x = vec.x === 0 ? 0 : vec.x;
  const y = vec.y === 0 ? 0 : vec.y;
  const z = vec.z === 0 ? 0 : vec.z;
  return `{"x":${x},"y":${y},"z":${z}}`;
}

/**
 * Serializes operation identity fields into canonical UTF-8 JSON with explicit field order.
 * Avoids delimiter-concatenation ambiguity and has no circular dependency on planHash.
 */
export function serializeCanonicalOperationIdInput(input: BuildOperationIdInput): string {
  return (
    `{"version":${JSON.stringify(OPERATION_ID_VERSION)},` +
    `"kind":${JSON.stringify(input.kind)},` +
    `"worldId":${JSON.stringify(input.worldId)},` +
    `"taskId":${JSON.stringify(input.taskId)},` +
    `"position":${serializeVec3(input.position)},` +
    `"before":${JSON.stringify(input.before)},` +
    `"after":${JSON.stringify(input.after)}}`
  );
}

/**
 * Generates a deterministic, collision-resistant operationId scoped to (worldId, taskId, position, before, after).
 * Format: "op-v1-<32 lowercase hex chars of SHA-256>".
 */
export function computeOperationId(input: BuildOperationIdInput): string {
  const canonicalJson = serializeCanonicalOperationIdInput(input);
  const digest = createHash("sha256").update(canonicalJson, "utf8").digest("hex");
  return `op-v1-${digest.slice(0, 32)}`;
}
