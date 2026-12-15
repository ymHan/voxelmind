import {
  EVIDENCE_CONTRACT_VERSION,
  errFrom,
  getRegionVolumeBigInt,
  isNonEmptyId,
  isNonNegativeSafeInteger,
  isRegionSubset,
  isSameRegion,
  ok,
  validateObservationReceipt,
  validatePolicy,
  validateRegion,
  validateVerifiedObservation,
  type ObservationReceipt,
  type Policy,
  type Region,
  type Result,
  type Snapshot,
  type VerifiedObservation,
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

export type ObserveWorldWithEvidenceInput = Readonly<{
  world: WorldPort;
  worldId: string;
  region: Region;
  policy: Policy;
  startedAfterCommitSeq: number;
  signal: AbortSignal;
}>;

export type ExpectedObservationEvidenceScope = Readonly<{
  worldId?: string;
  region?: Region;
  expectedStartedAfterCommitSeq?: number;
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

/**
 * Verifies a VerifiedObservation by recomputing the canonical Snapshot SHA-256 hash,
 * validating the ObservationReceipt structure, and enforcing exact binding between
 * snapshot fields, receipt fields, and expected scope.
 * Returns fresh defensive copies that survive JSON serialization and process restarts.
 */
export function verifyObservationEvidence(
  input: VerifiedObservation,
  expected?: ExpectedObservationEvidenceScope,
): Result<VerifiedObservation> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return errFrom("INVALID_INPUT", "observation evidence must be an object");
  }

  const snapshotResult = verifySnapshotIntegrity(
    input.snapshot,
    expected !== undefined && expected.worldId !== undefined && expected.region !== undefined
      ? { worldId: expected.worldId, region: expected.region }
      : undefined,
  );
  if (!snapshotResult.ok) {
    return snapshotResult;
  }

  const receiptResult = validateObservationReceipt(input.receipt, "receipt");
  if (!receiptResult.ok) {
    return receiptResult;
  }

  const snapshot = snapshotResult.value;
  const receipt = receiptResult.value;

  if (expected?.worldId !== undefined && snapshot.worldId !== expected.worldId) {
    return errFrom(
      "INVALID_INPUT",
      `Snapshot worldId "${snapshot.worldId}" does not match expected worldId "${expected.worldId}"`,
    );
  }
  if (expected?.region !== undefined && !isSameRegion(snapshot.region, expected.region)) {
    return errFrom("INVALID_INPUT", "Snapshot region does not match expected region");
  }
  if (
    expected?.expectedStartedAfterCommitSeq !== undefined &&
    receipt.startedAfterCommitSeq !== expected.expectedStartedAfterCommitSeq
  ) {
    return errFrom(
      "INVALID_INPUT",
      `ObservationReceipt.startedAfterCommitSeq (${String(receipt.startedAfterCommitSeq)}) does not match expected startedAfterCommitSeq (${String(expected.expectedStartedAfterCommitSeq)})`,
    );
  }

  return validateVerifiedObservation({ snapshot, receipt }, "observation");
}

/**
 * Performs read-only world observation via WorldPort.readWithEvidence() and returns a
 * value-based VerifiedObservation (defensively copied Snapshot + ObservationReceipt) suitable
 * for ADR-0008 quarantine release across serialization and process restarts.
 */
export async function observeWorldWithEvidence(
  input: ObserveWorldWithEvidenceInput,
): Promise<Result<VerifiedObservation>> {
  if (!isNonNegativeSafeInteger(input.startedAfterCommitSeq)) {
    return errFrom("INVALID_INPUT", "startedAfterCommitSeq must be a non-negative safe integer");
  }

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

  if (typeof input.world.readWithEvidence !== "function") {
    return errFrom(
      "UNSUPPORTED",
      "Injected WorldPort does not support readWithEvidence() required for ADR-0008 provenance",
    );
  }

  const valid = preCheck.value;
  const readResult = await input.world.readWithEvidence(valid.worldId, valid.region, input.signal);
  if (!readResult.ok) {
    return readResult;
  }

  if (input.signal.aborted) {
    return errFrom("CANCELLED", "World observation aborted after reading");
  }

  const raw = readResult.value;
  const verifiedSnap = verifySnapshotIntegrity(raw.snapshot, {
    worldId: valid.worldId,
    region: valid.region,
  });
  if (!verifiedSnap.ok) {
    return verifiedSnap;
  }

  const snap = verifiedSnap.value;
  const receipt: ObservationReceipt = {
    evidenceVersion: EVIDENCE_CONTRACT_VERSION,
    observationId: raw.observationId,
    worldId: snap.worldId,
    region: snap.region,
    snapshotHash: snap.hash,
    startedAt: raw.startedAt,
    observedAt: snap.observedAt,
    startedAfterCommitSeq: input.startedAfterCommitSeq,
    adapterProvenance: raw.adapterProvenance,
    ...(raw.causalSeq !== undefined ? { causalSeq: raw.causalSeq } : {}),
  };

  return verifyObservationEvidence(
    { snapshot: snap, receipt },
    {
      worldId: valid.worldId,
      region: valid.region,
      expectedStartedAfterCommitSeq: input.startedAfterCommitSeq,
    },
  );
}
