import { createHmac, timingSafeEqual } from "node:crypto";
import {
  validateClosedWrite,
  validateObservationReceipt,
  type ClosedWrite,
  type ClosureProofVerifier,
  type ObservationProvenanceVerifier,
  type ObservationReceipt,
  type Region,
} from "@voxelmind/shared";

export const MC_OBS_V2_PREFIX = "mcobs-v2-";
export const MC_OBS_V2_TAG = "mc-obs-v2";
export const MC_CLS_V2_PREFIX = "mccls-v2-";
export const MC_CLS_V2_TAG = "mc-closure-v2";
export const MC_OWN_V2_PREFIX = "mcown-v2-";

const HEX_64_REGEX = /^[0-9a-f]{64}$/;

function timingSafeStringEqual(expected: string, actual: string): boolean {
  const bufA = Buffer.from(expected, "utf8");
  const bufB = Buffer.from(actual, "utf8");
  return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

export type MinecraftObservationSigningFields = Readonly<{
  serverInstanceId: string;
  canonicalWorldId: string;
  observationId: string;
  region: Region;
  snapshotHash: string;
  startedAt: string;
  observedAt: string;
  causalSeq: number;
}>;

export type MinecraftClosureSigningFields = Readonly<{
  serverInstanceId: string;
  canonicalWorldId: string;
  operationId: string;
  outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
  closedAt: string;
  causalSeq: number;
  ownershipEvidence?: string | null;
}>;

/**
 * Computes canonical ADR-0011 §5 `mcobs-v2` HMAC-SHA256 provenance digest matching Java's
 * `EvidenceSigner.signObservationProvenance` byte-for-byte.
 */
export function computeMinecraftObservationProvenance(
  bridgeSecret: string,
  fields: MinecraftObservationSigningFields,
): string {
  const payload = JSON.stringify([
    MC_OBS_V2_TAG,
    fields.serverInstanceId,
    fields.canonicalWorldId,
    fields.observationId,
    {
      min: { x: fields.region.min.x, y: fields.region.min.y, z: fields.region.min.z },
      max: { x: fields.region.max.x, y: fields.region.max.y, z: fields.region.max.z },
    },
    fields.snapshotHash,
    fields.startedAt,
    fields.observedAt,
    fields.causalSeq,
  ]);
  const digest = createHmac("sha256", bridgeSecret).update(payload, "utf8").digest("hex");
  return `${MC_OBS_V2_PREFIX}${digest}`;
}

/**
 * Computes canonical ADR-0011 §5 `mccls-v2` HMAC-SHA256 closure digest matching Java's
 * `EvidenceSigner.signClosureEvidence` byte-for-byte.
 */
export function computeMinecraftClosureEvidence(
  bridgeSecret: string,
  fields: MinecraftClosureSigningFields,
): string {
  const payload = JSON.stringify([
    MC_CLS_V2_TAG,
    fields.serverInstanceId,
    fields.canonicalWorldId,
    fields.operationId,
    fields.outcome,
    fields.closedAt,
    fields.causalSeq,
    fields.ownershipEvidence ?? null,
  ]);
  const digest = createHmac("sha256", bridgeSecret).update(payload, "utf8").digest("hex");
  return `${MC_CLS_V2_PREFIX}${digest}`;
}

export type MinecraftVerifierOptions = Readonly<{
  bridgeSecret: string;
  serverInstanceId: string;
  expectedCanonicalWorldId?: string;
}>;

/**
 * Creates a trusted ADR-0008 / ADR-0011 `ObservationProvenanceVerifier` for `mcobs-v2` receipts.
 * Never exposes `bridgeSecret` in return values or failure messages.
 */
export function createMinecraftObservationProvenanceVerifier(
  options: MinecraftVerifierOptions,
): ObservationProvenanceVerifier {
  if (!HEX_64_REGEX.test(options.bridgeSecret)) {
    throw new Error("bridgeSecret must be 64 lowercase hex characters");
  }
  const secret = options.bridgeSecret;
  const serverInstanceId = options.serverInstanceId;
  const expectedWorldId = options.expectedCanonicalWorldId;

  return (receipt: ObservationReceipt) => {
    const validated = validateObservationReceipt(receipt, "observationReceipt");
    if (!validated.ok) {
      return { valid: false, reason: validated.error.message };
    }
    const r = validated.value;
    if (expectedWorldId !== undefined && r.worldId !== expectedWorldId) {
      return { valid: false, reason: "ObservationReceipt worldId does not match expected world" };
    }
    if (r.causalSeq === undefined) {
      return { valid: false, reason: "Minecraft mcobs-v2 receipt requires positive causalSeq" };
    }
    if (!r.adapterProvenance.startsWith(MC_OBS_V2_PREFIX)) {
      return {
        valid: false,
        reason: "ObservationReceipt adapterProvenance missing mcobs-v2 prefix",
      };
    }
    const hex = r.adapterProvenance.slice(MC_OBS_V2_PREFIX.length);
    if (!HEX_64_REGEX.test(hex)) {
      return { valid: false, reason: "ObservationReceipt adapterProvenance has invalid HMAC hex" };
    }

    const expected = computeMinecraftObservationProvenance(secret, {
      serverInstanceId,
      canonicalWorldId: r.worldId,
      observationId: r.observationId,
      region: r.region,
      snapshotHash: r.snapshotHash,
      startedAt: r.startedAt,
      observedAt: r.observedAt,
      causalSeq: r.causalSeq,
    });

    if (!timingSafeStringEqual(expected, r.adapterProvenance)) {
      return { valid: false, reason: "ObservationReceipt mcobs-v2 HMAC verification failed" };
    }

    return {
      valid: true,
      worldId: r.worldId,
      observationId: r.observationId,
      causalSeq: r.causalSeq,
    };
  };
}

/**
 * Creates a trusted ADR-0008 / ADR-0011 `ClosureProofVerifier` for `mccls-v2` ClosedWrite proofs.
 * Never exposes `bridgeSecret` in return values or failure messages.
 */
export function createMinecraftClosureProofVerifier(
  options: MinecraftVerifierOptions,
): ClosureProofVerifier {
  if (!HEX_64_REGEX.test(options.bridgeSecret)) {
    throw new Error("bridgeSecret must be 64 lowercase hex characters");
  }
  const secret = options.bridgeSecret;
  const serverInstanceId = options.serverInstanceId;
  const expectedWorldId = options.expectedCanonicalWorldId;

  return (closed: ClosedWrite) => {
    const validated = validateClosedWrite(closed, "closedWrite");
    if (!validated.ok) {
      return { valid: false, reason: validated.error.message };
    }
    const c = validated.value;
    if (expectedWorldId !== undefined && c.worldId !== expectedWorldId) {
      return { valid: false, reason: "ClosedWrite worldId does not match expected world" };
    }
    if (c.causalSeq === undefined) {
      return { valid: false, reason: "Minecraft mccls-v2 ClosedWrite requires positive causalSeq" };
    }
    if (!c.closureEvidence.startsWith(MC_CLS_V2_PREFIX)) {
      return { valid: false, reason: "ClosedWrite closureEvidence missing mccls-v2 prefix" };
    }
    const hex = c.closureEvidence.slice(MC_CLS_V2_PREFIX.length);
    if (!HEX_64_REGEX.test(hex)) {
      return { valid: false, reason: "ClosedWrite closureEvidence has invalid HMAC hex" };
    }

    const ownershipEvidence = c.outcome === "NOT_APPLIED" ? null : (c.ownershipEvidence ?? null);

    const expected = computeMinecraftClosureEvidence(secret, {
      serverInstanceId,
      canonicalWorldId: c.worldId,
      operationId: c.operationId,
      outcome: c.outcome,
      closedAt: c.closedAt,
      causalSeq: c.causalSeq,
      ownershipEvidence,
    });

    if (!timingSafeStringEqual(expected, c.closureEvidence)) {
      return { valid: false, reason: "ClosedWrite mccls-v2 HMAC verification failed" };
    }

    return {
      valid: true,
      worldId: c.worldId,
      operationId: c.operationId,
      closedAt: c.closedAt,
      causalSeq: c.causalSeq,
    };
  };
}
