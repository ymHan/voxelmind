import {
  EVIDENCE_CONTRACT_VERSION,
  errFrom,
  isNonEmptyId,
  ok,
  validateWriteReceipt,
  type ClosedWrite,
  type ClosureProofVerifier,
  type Result,
  type WriteReceipt,
} from "@voxelmind/shared";
import { type BridgeHandshakeInfo } from "./capabilities.js";
import { type DispatchedTransportOutcome } from "./connection.js";

/**
 * Maps the outcome of a `sendDispatchedFrame()` call strictly to the `WorldPort.apply` contract
 * preserving M2's 4-way classification (`APPLIED | NOT_APPLIED | NOT_ISSUED | UNKNOWN`).
 *
 * Critical safety invariants:
 * - Pre-send rejection -> returns `ErrResult` (0 bytes transmitted -> `NOT_ISSUED`).
 * - Any post-send transport loss, timeout, abort, malformed response, or ambiguous server error
 *   -> returns `ok({ operationId, outcome: "UNKNOWN" })` (NEVER `NOT_ISSUED`, 0 auto-reissues).
 * - Confirmed `WORLD_CONFLICT` / `OWNERSHIP_UNPROVEN` -> returns `errFrom(code, msg)` matching
 *   `WORLD_PORT_CONFORMANCE_CASES` and `build-engine`'s `classifyWriteOutcome` (`NOT_APPLIED`).
 */
export function classifyDispatchedApplyOutcome(params: {
  operationId: string;
  transport: DispatchedTransportOutcome;
  handshake: BridgeHandshakeInfo;
  closureVerifier?: ClosureProofVerifier;
}): Result<WriteReceipt> {
  const { operationId, transport, handshake, closureVerifier } = params;

  if (transport.kind === "PRE_SEND_ERROR") {
    return { ok: false, error: transport.error };
  }

  if (transport.kind === "POST_SEND_UNKNOWN") {
    return ok({ operationId, outcome: "UNKNOWN" });
  }

  const env = transport.envelope;
  if (!env.ok) {
    const code = env.error.code;
    // Definite non-application rejections confirmed by server pre-mutation checks
    if (
      code === "WORLD_CONFLICT" ||
      code === "OWNERSHIP_UNPROVEN" ||
      code === "UNSUPPORTED" ||
      code === "OUT_OF_BOUNDS" ||
      code === "INVALID_INPUT" ||
      code === "APPROVAL_REQUIRED" ||
      code === "FORBIDDEN"
    ) {
      return { ok: false, error: env.error };
    }
    // Ambiguous server error after transmission (INTERNAL_ERROR, JOURNAL_ERROR, TIMEOUT, VERIFICATION_FAILED, etc.)
    return ok({ operationId, outcome: "UNKNOWN" });
  }

  const val = env.value;
  if (val["operationId"] !== operationId) {
    return ok({ operationId, outcome: "UNKNOWN" });
  }
  if (val["canonicalWorldId"] !== handshake.canonicalWorldId) {
    return ok({ operationId, outcome: "UNKNOWN" });
  }

  const outcome = val["outcome"];
  if (outcome === "NOT_APPLIED") {
    const errCode = val["errorCode"];
    const errMsg =
      typeof val["errorMessage"] === "string" && val["errorMessage"].length > 0
        ? val["errorMessage"]
        : `Operation "${operationId}" was not applied by Minecraft bridge`;

    if (errCode === "WORLD_CONFLICT") {
      return errFrom("WORLD_CONFLICT", errMsg);
    }
    if (errCode === "OWNERSHIP_UNPROVEN") {
      return errFrom("OWNERSHIP_UNPROVEN", errMsg);
    }
    return ok({ operationId, outcome: "NOT_APPLIED" });
  }

  if (outcome === "APPLIED") {
    const rawOwn = val["ownershipEvidence"];
    let ownershipEvidence: string | undefined;
    if (rawOwn !== undefined && rawOwn !== null) {
      if (!isNonEmptyId(rawOwn)) {
        return ok({ operationId, outcome: "UNKNOWN" });
      }
      ownershipEvidence = rawOwn;
    }

    // If bridge.secret verifier is configured AND server returned mccls-v2 closureEvidence, verify it!
    if (closureVerifier !== undefined && typeof val["closureEvidence"] === "string") {
      const closedAt = val["closedAt"];
      const causalSeq = val["causalSeq"];
      if (
        typeof closedAt !== "string" ||
        typeof causalSeq !== "number" ||
        !Number.isSafeInteger(causalSeq)
      ) {
        return ok({ operationId, outcome: "UNKNOWN" });
      }
      const closed: ClosedWrite = {
        evidenceVersion: EVIDENCE_CONTRACT_VERSION,
        worldId: handshake.canonicalWorldId,
        operationId,
        processing: "CLOSED",
        outcome: "APPLIED",
        closureEvidence: val["closureEvidence"],
        closedAt,
        causalSeq,
        ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
      };
      const verified = closureVerifier(closed);
      if (!verified.valid) {
        return ok({ operationId, outcome: "UNKNOWN" });
      }
    }

    const receipt: WriteReceipt = {
      operationId,
      outcome: "APPLIED",
      ...(ownershipEvidence !== undefined ? { ownershipEvidence } : {}),
    };
    const checked = validateWriteReceipt(receipt, "writeReceipt");
    if (!checked.ok) {
      return ok({ operationId, outcome: "UNKNOWN" });
    }
    return ok(checked.value);
  }

  return ok({ operationId, outcome: "UNKNOWN" });
}
