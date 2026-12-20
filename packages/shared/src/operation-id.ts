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

export type RecoveryOperationIdInput = Readonly<{
  kind: "RECOVERY";
  worldId: string;
  taskId: string;
  sourceOperationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
}>;

export type OperationIdInput = BuildOperationIdInput | RecoveryOperationIdInput;

function serializeVec3(vec: Vec3): string {
  const x = vec.x === 0 ? 0 : vec.x;
  const y = vec.y === 0 ? 0 : vec.y;
  const z = vec.z === 0 ? 0 : vec.z;
  return `{"x":${x},"y":${y},"z":${z}}`;
}

/**
 * Serializes operation identity fields into canonical UTF-8 JSON with explicit field order.
 * Avoids delimiter-concatenation ambiguity and has no circular dependency on planHash.
 *
 * NOTE: BUILD canonical serialization is frozen at version "1" (M1 invariant).
 */
export function serializeCanonicalOperationIdInput(input: OperationIdInput): string {
  if (input.kind === "RECOVERY") {
    return (
      `{"version":${JSON.stringify(OPERATION_ID_VERSION)},` +
      `"kind":${JSON.stringify(input.kind)},` +
      `"worldId":${JSON.stringify(input.worldId)},` +
      `"taskId":${JSON.stringify(input.taskId)},` +
      `"sourceOperationId":${JSON.stringify(input.sourceOperationId)},` +
      `"position":${serializeVec3(input.position)},` +
      `"before":${JSON.stringify(input.before)},` +
      `"after":${JSON.stringify(input.after)}}`
    );
  }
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
 * Generates a deterministic, collision-resistant operationId scoped to operation identity.
 * Format: "op-v1-<32 lowercase hex chars of SHA-256>".
 */
export function computeOperationId(input: OperationIdInput): string {
  const canonicalJson = serializeCanonicalOperationIdInput(input);
  const digest = createHash("sha256").update(canonicalJson, "utf8").digest("hex");
  return `op-v1-${digest.slice(0, 32)}`;
}
