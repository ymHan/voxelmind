import { AIR_BLOCK_ID, errFrom, ok, type Result, type WorldCapabilities } from "@voxelmind/shared";

/**
 * Verifies required adapter-level safety preconditions from WorldCapabilities:
 * 1. Atomic conditional write OR verified exclusive editing guarantee.
 * 2. Placement of inert solid blocks without vertical support below.
 * 3. Air readability so empty space and final target verification are possible.
 */
export function checkAdapterPreconditions(capabilities: WorldCapabilities): Result<undefined> {
  if (!capabilities.conditionalWrite && !capabilities.exclusiveEditing) {
    return errFrom(
      "UNSUPPORTED",
      "World adapter must support either conditionalWrite or exclusiveEditing",
    );
  }

  if (!capabilities.placementWithoutSupport) {
    return errFrom(
      "UNSUPPORTED",
      "World adapter must support placementWithoutSupport for initial BUILD plans",
    );
  }

  if (!capabilities.readableBlocks.includes(AIR_BLOCK_ID)) {
    return errFrom(
      "UNSUPPORTED",
      `World adapter must be able to read "${AIR_BLOCK_ID}" for observation and final verification`,
    );
  }

  return ok(undefined);
}
