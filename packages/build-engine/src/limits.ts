import {
  NFR01_DEFAULT_MAX_AXIS,
  NFR01_DEFAULT_MAX_CHANGES,
  NFR01_DEFAULT_MAX_VOLUME,
  errFrom,
  getRegionVolumeBigInt,
  ok,
  type Policy,
  type Region,
  type Result,
} from "@voxelmind/shared";

export const NFR01_MAX_BUILD_AXIS = NFR01_DEFAULT_MAX_AXIS;
export const NFR01_MAX_BUILD_VOLUME = NFR01_DEFAULT_MAX_VOLUME;
export const NFR01_MAX_BUILD_CHANGES = NFR01_DEFAULT_MAX_CHANGES;

export type RegionLimitCheckResult = Readonly<{
  volume: number;
  effectiveMaxAxis: number;
  effectiveMaxVolume: number;
}>;

/**
 * Enforces NFR-01 axis/volume ceilings and any stricter limits configured in trusted Policy.
 * Uses BigInt arithmetic so huge coordinate spans are rejected before any cell iteration.
 */
export function checkRegionScaleLimits(
  region: Region,
  policy: Policy,
): Result<RegionLimitCheckResult> {
  const effectiveMaxAxis = Math.min(policy.maxAxis, NFR01_MAX_BUILD_AXIS);
  const effectiveMaxVolume = Math.min(policy.maxVolume, NFR01_MAX_BUILD_VOLUME);

  const maxAxisBig = BigInt(effectiveMaxAxis);
  const dx = BigInt(region.max.x) - BigInt(region.min.x) + 1n;
  const dy = BigInt(region.max.y) - BigInt(region.min.y) + 1n;
  const dz = BigInt(region.max.z) - BigInt(region.min.z) + 1n;

  if (dx > maxAxisBig || dy > maxAxisBig || dz > maxAxisBig) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region axis (${dx.toString()}x${dy.toString()}x${dz.toString()}) exceeds effective max axis limit ${effectiveMaxAxis}`,
    );
  }

  const volumeBig = getRegionVolumeBigInt(region);
  if (volumeBig > BigInt(effectiveMaxVolume)) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Region volume (${volumeBig.toString()}) exceeds effective max volume limit ${effectiveMaxVolume}`,
    );
  }

  return ok({
    volume: Number(volumeBig),
    effectiveMaxAxis,
    effectiveMaxVolume,
  });
}

/**
 * Enforces NFR-01 actual change count ceiling (512) and any stricter Policy.maxChanges limit.
 * Applies strictly to actual block modifications (operations), not total target cells.
 */
export function checkChangeCountLimit(changeCount: number, policy: Policy): Result<number> {
  const effectiveMaxChanges = Math.min(policy.maxChanges, NFR01_MAX_BUILD_CHANGES);
  if (changeCount > effectiveMaxChanges) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Plan requires ${changeCount} block changes, exceeding effective max changes limit ${effectiveMaxChanges}`,
    );
  }
  return ok(effectiveMaxChanges);
}
