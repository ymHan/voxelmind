import { createHash } from "node:crypto";
import { errFrom, ok, type Result } from "./errors.js";
import { isNonEmptyId } from "./primitives.js";

export const WORLD_KEY_PREFIX = "w-" as const;
export const WORLD_KEY_PATTERN = /^w-[0-9a-f]{32}$/;

/**
 * Computes the deterministic filesystem-safe world directory and lock key per ADR-0006/ADR-0007:
 * "w-" + sha256(utf8(canonicalWorldId)).slice(0, 32)
 * Never embeds raw worldId characters into filesystem paths.
 */
export function computeWorldKey(canonicalWorldId: string): Result<string> {
  if (!isNonEmptyId(canonicalWorldId)) {
    return errFrom("INVALID_INPUT", "canonicalWorldId must be a non-empty trimmed ID");
  }
  const digest = createHash("sha256").update(canonicalWorldId, "utf8").digest("hex");
  return ok(`${WORLD_KEY_PREFIX}${digest.slice(0, 32)}`);
}

export function isWorldKey(value: unknown): value is string {
  return typeof value === "string" && WORLD_KEY_PATTERN.test(value);
}
