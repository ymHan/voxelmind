import {
  errFrom,
  getRegionVolumeBigInt,
  isNonEmptyId,
  isRegionSubset,
  ok,
  validatePolicy,
  validateRegion,
  type Policy,
  type Region,
  type Result,
  type Snapshot,
  type WorldPort,
} from "@voxelmind/shared";
import { verifySnapshotIntegrity } from "./snapshot.js";

export const NFR01_MAX_OBSERVATION_AXIS = 16;
export const NFR01_MAX_OBSERVATION_VOLUME = 4096;

export type ObservationRequest = Readonly<{
  worldId: string;
  region: Region;
  policy: Policy;
}>;

export type ObserveWorldInput = Readonly<{
  world: WorldPort;
  worldId: string;
  region: Region;
  policy: Policy;
  signal: AbortSignal;
}>;

/**
 * Validates world, region, trusted policy bounds, and NFR-01 / policy scale limits BEFORE
 * calling WorldPort.read() or enumerating any coordinates.
 * Uses BigInt arithmetic to prevent safe-integer overflow on huge coordinate ranges.
 */
export function validateObservationRequest(input: ObservationRequest): Result<ObservationRequest> {
  if (!isNonEmptyId(input.worldId)) {
    return errFrom("INVALID_INPUT", "worldId must be a non-empty ID");
  }

  const regionResult = validateRegion(input.region, "region");
  if (!regionResult.ok) {
    return regionResult;
  }

  const policyResult = validatePolicy(input.policy, "policy");
  if (!policyResult.ok) {
    return policyResult;
  }

  const validRegion = regionResult.value;
  const validPolicy = policyResult.value;

  if (input.worldId !== validPolicy.worldId) {
    return errFrom(
      "FORBIDDEN",
      `Requested worldId "${input.worldId}" is not permitted by trusted policy worldId "${validPolicy.worldId}"`,
    );
  }

  if (!isRegionSubset(validRegion, validPolicy.region)) {
    return errFrom("OUT_OF_BOUNDS", "Requested region is outside the trusted policy region");
  }

  const effectiveMaxAxis = BigInt(Math.min(validPolicy.maxAxis, NFR01_MAX_OBSERVATION_AXIS));
  const dx = BigInt(validRegion.max.x) - BigInt(validRegion.min.x) + 1n;
  const dy = BigInt(validRegion.max.y) - BigInt(validRegion.min.y) + 1n;
  const dz = BigInt(validRegion.max.z) - BigInt(validRegion.min.z) + 1n;

  if (dx > effectiveMaxAxis || dy > effectiveMaxAxis || dz > effectiveMaxAxis) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Requested region axis (${dx.toString()}x${dy.toString()}x${dz.toString()}) exceeds max axis limit ${effectiveMaxAxis.toString()}`,
    );
  }

  const effectiveMaxVolume = BigInt(Math.min(validPolicy.maxVolume, NFR01_MAX_OBSERVATION_VOLUME));
  const volume = getRegionVolumeBigInt(validRegion);

  if (volume > effectiveMaxVolume) {
    return errFrom(
      "LIMIT_EXCEEDED",
      `Requested region volume (${volume.toString()}) exceeds max volume limit ${effectiveMaxVolume.toString()}`,
    );
  }

  return ok({
    worldId: input.worldId,
    region: validRegion,
    policy: validPolicy,
  });
}

/**
 * Performs read-only world observation via injected WorldPort.
 * Validates input and policy limits before calling WorldPort.read(),
 * and verifies structural completeness and SHA-256 integrity after reading.
 */
export async function observeWorld(input: ObserveWorldInput): Promise<Result<Snapshot>> {
  const preCheck = validateObservationRequest({
    worldId: input.worldId,
    region: input.region,
    policy: input.policy,
  });
  if (!preCheck.ok) {
    return preCheck;
  }

  if (input.signal.aborted) {
    return errFrom("CANCELLED", "World observation aborted before reading");
  }

  const valid = preCheck.value;
  const readResult = await input.world.read(valid.worldId, valid.region, input.signal);
  if (!readResult.ok) {
    return readResult;
  }

  if (input.signal.aborted) {
    return errFrom("CANCELLED", "World observation aborted after reading");
  }

  return verifySnapshotIntegrity(readResult.value, {
    worldId: valid.worldId,
    region: valid.region,
  });
}
