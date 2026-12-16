import {
  createBrandedWorldOwnershipLease,
  type Result,
  type WorldLockVerifyOptions,
  type WorldOwnershipLease,
} from "@voxelmind/shared";

export type IssueOsWorldLeaseInput = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  dataDir: string;
  acquiredAt: string;
  verifyHeld: (options?: WorldLockVerifyOptions) => Result<true>;
  attachConsumer: (consumer: object) => Result<true>;
  detachConsumer: (consumer: object) => void;
}>;

/**
 * Issues a trusted, runtime-branded OS_WORLD_LOCK WorldOwnershipLease bound to a
 * live in-process kernel flock(2) handle and its resolved storage dataDir.
 */
export function issueOsWorldOwnershipLease(
  input: IssueOsWorldLeaseInput,
): Result<WorldOwnershipLease> {
  return createBrandedWorldOwnershipLease({
    kind: "OS_WORLD_LOCK",
    canonicalWorldId: input.canonicalWorldId,
    worldKey: input.worldKey,
    dataDir: input.dataDir,
    acquiredAt: input.acquiredAt,
    verifyHeld: input.verifyHeld,
    attachConsumer: input.attachConsumer,
    detachConsumer: input.detachConsumer,
  });
}
