import {
  errFrom,
  ok,
  validateWriteResolution,
  type ClosureProofVerifier,
  type Result,
  type WriteResolution,
} from "@voxelmind/shared";
import { type BridgeHandshakeInfo } from "./capabilities.js";

export function parseAndVerifyWriteResolutionResponse(params: {
  raw: Readonly<Record<string, unknown>>;
  requestedOperationId: string;
  handshake: BridgeHandshakeInfo;
  closureVerifier?: ClosureProofVerifier;
}): Result<WriteResolution> {
  const { raw, requestedOperationId, handshake, closureVerifier } = params;

  const validated = validateWriteResolution(raw, "writeResolution");
  if (!validated.ok) {
    return errFrom(
      "VERIFICATION_FAILED",
      `Invalid world.resolveWrite response: ${validated.error.message}`,
    );
  }

  const resolution = validated.value;
  if (resolution.operationId !== requestedOperationId) {
    return errFrom(
      "VERIFICATION_FAILED",
      `resolveWrite operationId "${resolution.operationId}" does not match requested "${requestedOperationId}"`,
    );
  }

  if (resolution.processing === "CLOSED") {
    if (resolution.worldId !== handshake.canonicalWorldId) {
      return errFrom("FORBIDDEN", "resolveWrite ClosedWrite worldId does not match bound world");
    }
    if (closureVerifier !== undefined) {
      const check = closureVerifier(resolution);
      if (!check.valid) {
        return errFrom(
          "FORBIDDEN",
          `ClosedWrite closureEvidence verification failed: ${check.reason}`,
        );
      }
    }
  }

  return ok(resolution);
}
