import { errFrom, ok, type Result } from "./errors.js";
import { isFiniteSafeInteger, normalizeZero, validateObjectKeys } from "./primitives.js";

export type Vec3 = Readonly<{ x: number; y: number; z: number }>;
export type Region = Readonly<{ min: Vec3; max: Vec3 }>;

export function validateVec3(value: unknown, label = "vec3"): Result<Vec3> {
  const objResult = validateObjectKeys(value, label, ["x", "y", "z"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;
  const x = record["x"];
  const y = record["y"];
  const z = record["z"];

  if (!isFiniteSafeInteger(x) || !isFiniteSafeInteger(y) || !isFiniteSafeInteger(z)) {
    return errFrom("INVALID_INPUT", `${label} coordinates must be finite safe integers`);
  }

  return ok({
    x: normalizeZero(x),
    y: normalizeZero(y),
    z: normalizeZero(z),
  });
}

export function isVec3(value: unknown): value is Vec3 {
  return validateVec3(value).ok;
}

export function validateRegion(value: unknown, label = "region"): Result<Region> {
  const objResult = validateObjectKeys(value, label, ["min", "max"]);
  if (!objResult.ok) {
    return objResult;
  }
  const record = objResult.value;

  const minResult = validateVec3(record["min"], `${label}.min`);
  if (!minResult.ok) {
    return minResult;
  }
  const maxResult = validateVec3(record["max"], `${label}.max`);
  if (!maxResult.ok) {
    return maxResult;
  }

  const min = minResult.value;
  const max = maxResult.value;

  if (min.x > max.x || min.y > max.y || min.z > max.z) {
    return errFrom("INVALID_INPUT", `${label} must satisfy min <= max on every axis`);
  }

  return ok({ min, max });
}

export function isRegion(value: unknown): value is Region {
  return validateRegion(value).ok;
}

export function isPositionInRegion(position: Vec3, region: Region): boolean {
  return (
    position.x >= region.min.x &&
    position.x <= region.max.x &&
    position.y >= region.min.y &&
    position.y <= region.max.y &&
    position.z >= region.min.z &&
    position.z <= region.max.z
  );
}

export function isRegionSubset(inner: Region, outer: Region): boolean {
  return (
    inner.min.x >= outer.min.x &&
    inner.max.x <= outer.max.x &&
    inner.min.y >= outer.min.y &&
    inner.max.y <= outer.max.y &&
    inner.min.z >= outer.min.z &&
    inner.max.z <= outer.max.z
  );
}

export function isSameRegion(a: Region, b: Region): boolean {
  return (
    a.min.x === b.min.x &&
    a.min.y === b.min.y &&
    a.min.z === b.min.z &&
    a.max.x === b.max.x &&
    a.max.y === b.max.y &&
    a.max.z === b.max.z
  );
}

export function getRegionSize(region: Region): Vec3 {
  return {
    x: region.max.x - region.min.x + 1,
    y: region.max.y - region.min.y + 1,
    z: region.max.z - region.min.z + 1,
  };
}

export function getRegionVolumeBigInt(region: Region): bigint {
  const dx = BigInt(region.max.x) - BigInt(region.min.x) + 1n;
  const dy = BigInt(region.max.y) - BigInt(region.min.y) + 1n;
  const dz = BigInt(region.max.z) - BigInt(region.min.z) + 1n;
  return dx * dy * dz;
}

export function getRegionVolume(region: Region): number {
  const volume = getRegionVolumeBigInt(region);
  if (volume > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.POSITIVE_INFINITY;
  }
  return Number(volume);
}

export function positionKey(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`;
}
