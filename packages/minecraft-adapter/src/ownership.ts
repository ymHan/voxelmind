import { errFrom, ok, type OwnershipVerificationResult, type Result } from "@voxelmind/shared";
import { type BridgeHandshakeInfo } from "./capabilities.js";

export function parseVerifyOwnershipResponse(params: {
  raw: Readonly<Record<string, unknown>>;
  expectedSourceOperationId: string;
  handshake: BridgeHandshakeInfo;
}): Result<OwnershipVerificationResult> {
  const { raw, expectedSourceOperationId, handshake } = params;

  if (typeof raw["owned"] !== "boolean") {
    return errFrom(
      "VERIFICATION_FAILED",
      "world.verifyOwnership response missing boolean owned field",
    );
  }
  if (raw["canonicalWorldId"] !== handshake.canonicalWorldId) {
    return errFrom("FORBIDDEN", "world.verifyOwnership canonicalWorldId mismatch");
  }
  if (raw["sourceOperationId"] !== expectedSourceOperationId) {
    return errFrom("VERIFICATION_FAILED", "world.verifyOwnership sourceOperationId mismatch");
  }

  return ok({ owned: raw["owned"] });
}
