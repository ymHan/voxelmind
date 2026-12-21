import {
  EVIDENCE_CONTRACT_VERSION,
  compareVec3,
  computeSnapshotHash,
  errFrom,
  isNonEmptyId,
  isPlainObject,
  isPositionInRegion,
  isSameRegion,
  isUtcIsoTimestamp,
  ok,
  positionKey,
  validateBlockId,
  validateRegion,
  validateSnapshot,
  validateVec3,
  type Cell,
  type ObservationProvenanceVerifier,
  type Region,
  type Result,
  type Snapshot,
  type WorldReadWithEvidenceResult,
} from "@voxelmind/shared";
import { type BridgeHandshakeInfo } from "./capabilities.js";

export function regionVolume(region: Region): number {
  const dx = region.max.x - region.min.x + 1;
  const dy = region.max.y - region.min.y + 1;
  const dz = region.max.z - region.min.z + 1;
  return dx * dy * dz;
}

export function parseAndVerifyReadRegionResponse(params: {
  raw: Readonly<Record<string, unknown>>;
  expectedHandshake: BridgeHandshakeInfo;
  requestedRegion: Region;
  requestedObservationId: string;
  requestedStartedAt: string;
  provenanceVerifier?: ObservationProvenanceVerifier;
}): Result<WorldReadWithEvidenceResult> {
  const {
    raw,
    expectedHandshake,
    requestedRegion,
    requestedObservationId,
    requestedStartedAt,
    provenanceVerifier,
  } = params;

  if (raw["evidenceVersion"] !== EVIDENCE_CONTRACT_VERSION) {
    return errFrom(
      "VERIFICATION_FAILED",
      `Unexpected readRegion evidenceVersion "${String(raw["evidenceVersion"])}"`,
    );
  }
  if (raw["serverInstanceId"] !== expectedHandshake.serverInstanceId) {
    return errFrom("FORBIDDEN", "readRegion serverInstanceId mismatch");
  }
  if (raw["canonicalWorldId"] !== expectedHandshake.canonicalWorldId) {
    return errFrom("FORBIDDEN", "readRegion canonicalWorldId mismatch");
  }
  if (raw["worldUid"] !== expectedHandshake.worldUid) {
    return errFrom("FORBIDDEN", "readRegion worldUid mismatch");
  }
  if (raw["dimensionKey"] !== expectedHandshake.dimensionKey) {
    return errFrom("FORBIDDEN", "readRegion dimensionKey mismatch");
  }
  if (raw["observationId"] !== requestedObservationId) {
    return errFrom("VERIFICATION_FAILED", "readRegion observationId mismatch");
  }
  if (raw["startedAt"] !== requestedStartedAt) {
    return errFrom("VERIFICATION_FAILED", "readRegion startedAt mismatch");
  }

  const observedAt = raw["observedAt"];
  if (!isUtcIsoTimestamp(observedAt)) {
    return errFrom(
      "VERIFICATION_FAILED",
      "readRegion observedAt must be a valid UTC ISO timestamp",
    );
  }
  if (Date.parse(observedAt) < Date.parse(requestedStartedAt)) {
    return errFrom("VERIFICATION_FAILED", "readRegion observedAt precedes startedAt");
  }

  const causalSeq = raw["causalSeq"];
  if (typeof causalSeq !== "number" || !Number.isSafeInteger(causalSeq) || causalSeq < 1) {
    return errFrom("VERIFICATION_FAILED", "readRegion causalSeq must be a positive safe integer");
  }

  const adapterProvenance = raw["adapterProvenance"];
  if (!isNonEmptyId(adapterProvenance)) {
    return errFrom("VERIFICATION_FAILED", "readRegion missing valid adapterProvenance");
  }

  const serverSnapshotHash = raw["snapshotHash"];
  if (typeof serverSnapshotHash !== "string" || !/^[0-9a-f]{64}$/.test(serverSnapshotHash)) {
    return errFrom("VERIFICATION_FAILED", "readRegion snapshotHash must be 64 lowercase hex chars");
  }

  const respRegionRes = validateRegion(raw["region"], "readRegion.region");
  if (!respRegionRes.ok) {
    return errFrom(
      "VERIFICATION_FAILED",
      `Invalid readRegion.region: ${respRegionRes.error.message}`,
    );
  }
  if (!isSameRegion(respRegionRes.value, requestedRegion)) {
    return errFrom(
      "VERIFICATION_FAILED",
      "readRegion response region does not match requested region",
    );
  }

  const rawCells = raw["cells"];
  const expectedCount = regionVolume(requestedRegion);
  if (!Array.isArray(rawCells) || rawCells.length !== expectedCount) {
    return errFrom(
      "VERIFICATION_FAILED",
      `readRegion cell count mismatch (expected ${expectedCount}, got ${Array.isArray(rawCells) ? rawCells.length : "non-array"})`,
    );
  }

  const cells: Cell[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < rawCells.length; i += 1) {
    const item = rawCells[i];
    if (!isPlainObject(item)) {
      return errFrom("VERIFICATION_FAILED", `readRegion.cells[${i}] must be an object`);
    }
    const posRes = validateVec3(item["position"], `readRegion.cells[${i}].position`);
    if (!posRes.ok) {
      return errFrom("VERIFICATION_FAILED", posRes.error.message);
    }
    const blockRes = validateBlockId(item["block"], `readRegion.cells[${i}].block`);
    if (!blockRes.ok) {
      return errFrom("VERIFICATION_FAILED", blockRes.error.message);
    }
    const pos = posRes.value;
    if (!isPositionInRegion(pos, requestedRegion)) {
      return errFrom(
        "VERIFICATION_FAILED",
        `readRegion cell at (${pos.x},${pos.y},${pos.z}) is outside requested region`,
      );
    }
    const key = positionKey(pos);
    if (seenKeys.has(key)) {
      return errFrom(
        "VERIFICATION_FAILED",
        `readRegion contains duplicate cell at (${pos.x},${pos.y},${pos.z})`,
      );
    }
    seenKeys.add(key);

    if (i > 0) {
      const prev = cells[i - 1];
      if (prev !== undefined && compareVec3(prev.position, pos) >= 0) {
        return errFrom(
          "VERIFICATION_FAILED",
          "readRegion cells are not in strict canonical (y,x,z) order",
        );
      }
    }

    // Preserve original BlockId verbatim (never coerce cave_air or void_air to minecraft:air)
    cells.push({ position: pos, block: blockRes.value });
  }

  const recomputedHash = computeSnapshotHash({
    worldId: expectedHandshake.canonicalWorldId,
    region: requestedRegion,
    cells,
  });
  if (recomputedHash !== serverSnapshotHash) {
    return errFrom(
      "VERIFICATION_FAILED",
      "readRegion snapshotHash does not match recomputed canonical SHA-256 digest",
    );
  }

  const snapshot: Snapshot = {
    worldId: expectedHandshake.canonicalWorldId,
    region: {
      min: { ...requestedRegion.min },
      max: { ...requestedRegion.max },
    },
    cells,
    hash: recomputedHash,
    observedAt,
  };

  const snapCheck = validateSnapshot(snapshot, "readRegion.snapshot");
  if (!snapCheck.ok) {
    return errFrom("VERIFICATION_FAILED", snapCheck.error.message);
  }

  if (provenanceVerifier !== undefined) {
    const check = provenanceVerifier({
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: requestedObservationId,
      worldId: snapshot.worldId,
      region: snapshot.region,
      snapshotHash: snapshot.hash,
      startedAt: requestedStartedAt,
      observedAt: snapshot.observedAt,
      startedAfterCommitSeq: 0,
      adapterProvenance,
      causalSeq,
    });
    if (!check.valid) {
      return errFrom("FORBIDDEN", `Observation provenance verification failed: ${check.reason}`);
    }
  }

  return ok({
    snapshot: snapCheck.value,
    observationId: requestedObservationId,
    startedAt: requestedStartedAt,
    adapterProvenance,
    causalSeq,
  });
}
