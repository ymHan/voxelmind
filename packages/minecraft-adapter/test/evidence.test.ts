import { describe, expect, it } from "vitest";
import {
  EVIDENCE_CONTRACT_VERSION,
  computeSnapshotHash,
  type ClosedWrite,
  type ObservationReceipt,
} from "@voxelmind/shared";
import {
  computeMinecraftClosureEvidence,
  computeMinecraftObservationProvenance,
  createMinecraftClosureProofVerifier,
  createMinecraftObservationProvenanceVerifier,
} from "../src/index.js";

const SECRET = "a".repeat(64);
const SERVER_ID = "11111111-2222-3333-4444-555555555555";
const WORLD_ID = `mc-paper:${SERVER_ID}:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:minecraft:overworld`;

describe("ADR-0008 / ADR-0011 mcobs-v2 and mccls-v2 HMAC verifiers", () => {
  it("verifies valid mcobs-v2 observation receipts and rejects any tampered field without leaking secret", () => {
    const region = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
    const snapshotHash = computeSnapshotHash({
      worldId: WORLD_ID,
      region,
      cells: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:air" }],
    });
    const startedAt = "2026-12-21T05:00:00.000Z";
    const observedAt = "2026-12-21T05:00:00.050Z";
    const provenance = computeMinecraftObservationProvenance(SECRET, {
      serverInstanceId: SERVER_ID,
      canonicalWorldId: WORLD_ID,
      observationId: "obs-1",
      region,
      snapshotHash,
      startedAt,
      observedAt,
      causalSeq: 7,
    });

    const receipt: ObservationReceipt = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      observationId: "obs-1",
      worldId: WORLD_ID,
      region,
      snapshotHash,
      startedAt,
      observedAt,
      startedAfterCommitSeq: 2,
      adapterProvenance: provenance,
      causalSeq: 7,
    };

    const verifier = createMinecraftObservationProvenanceVerifier({
      bridgeSecret: SECRET,
      serverInstanceId: SERVER_ID,
      expectedCanonicalWorldId: WORLD_ID,
    });

    expect(verifier(receipt)).toEqual({
      valid: true,
      worldId: WORLD_ID,
      observationId: "obs-1",
      causalSeq: 7,
    });

    // Reject tampered fields
    const tamperedCases: ObservationReceipt[] = [
      { ...receipt, worldId: `${WORLD_ID}-other` },
      { ...receipt, observationId: "obs-2" },
      { ...receipt, causalSeq: 8 },
      { ...receipt, snapshotHash: "b".repeat(64) },
      { ...receipt, adapterProvenance: `mcobs-v2-${"0".repeat(64)}` },
    ];
    for (const bad of tamperedCases) {
      const res = verifier(bad);
      expect(res.valid).toBe(false);
      if (!res.valid) {
        expect(res.reason.includes(SECRET)).toBe(false);
      }
    }

    // Wrong serverInstanceId verifier must reject
    const wrongServerVerifier = createMinecraftObservationProvenanceVerifier({
      bridgeSecret: SECRET,
      serverInstanceId: "99999999-2222-3333-4444-555555555555",
      expectedCanonicalWorldId: WORLD_ID,
    });
    expect(wrongServerVerifier(receipt).valid).toBe(false);
  });

  it("verifies valid mccls-v2 ClosedWrite proofs and rejects tampered fields", () => {
    const closedAt = "2026-12-21T05:01:00.000Z";
    const ownEv = `mcown-v2-${"c".repeat(64)}`;
    const closureEv = computeMinecraftClosureEvidence(SECRET, {
      serverInstanceId: SERVER_ID,
      canonicalWorldId: WORLD_ID,
      operationId: "op-1",
      outcome: "APPLIED",
      closedAt,
      causalSeq: 12,
      ownershipEvidence: ownEv,
    });

    const closed: ClosedWrite = {
      evidenceVersion: EVIDENCE_CONTRACT_VERSION,
      worldId: WORLD_ID,
      operationId: "op-1",
      processing: "CLOSED",
      outcome: "APPLIED",
      closureEvidence: closureEv,
      closedAt,
      causalSeq: 12,
      ownershipEvidence: ownEv,
    };

    const verifier = createMinecraftClosureProofVerifier({
      bridgeSecret: SECRET,
      serverInstanceId: SERVER_ID,
      expectedCanonicalWorldId: WORLD_ID,
    });

    expect(verifier(closed)).toEqual({
      valid: true,
      worldId: WORLD_ID,
      operationId: "op-1",
      closedAt,
      causalSeq: 12,
    });

    // Tampered operationId, outcome, causalSeq, ownershipEvidence, worldId
    expect(verifier({ ...closed, operationId: "op-2" }).valid).toBe(false);
    expect(verifier({ ...closed, outcome: "UNKNOWN" }).valid).toBe(false);
    expect(verifier({ ...closed, causalSeq: 13 }).valid).toBe(false);
    expect(verifier({ ...closed, ownershipEvidence: `mcown-v2-${"d".repeat(64)}` }).valid).toBe(
      false,
    );
    expect(verifier({ ...closed, worldId: `${WORLD_ID}-bad` }).valid).toBe(false);
  });
});
