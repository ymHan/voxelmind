import path from "node:path";
import { errFrom, ok, type Result } from "./errors.js";
import { isNonEmptyId, isNonEmptyString, isUtcIsoTimestamp } from "./primitives.js";
import { computeWorldKey } from "./world-key.js";

export const WORLD_LOCK_STATUSES = ["HELD", "RELEASED", "LOST"] as const;
export type WorldLockStatus = (typeof WORLD_LOCK_STATUSES)[number];

export const WORLD_OWNERSHIP_LEASE_KINDS = ["OS_WORLD_LOCK", "ISOLATED_TEST_LEASE"] as const;
export type WorldOwnershipLeaseKind = (typeof WORLD_OWNERSHIP_LEASE_KINDS)[number];

export type WorldLockVerifyOptions = Readonly<{
  verifyPathInode?: boolean;
}>;

/**
 * Runtime ownership proof required before opening/reading/writing a durable world journal.
 * Production services MUST supply a trusted OS_WORLD_LOCK lease issued by a WorldLockPort
 * backed by an in-process kernel flock(2) FD.
 * ISOLATED_TEST_LEASE is strictly for isolated temporary-directory tests and is rejected
 * by default in production FileJournal / AgentCore paths.
 */
export interface WorldOwnershipLease {
  readonly kind: WorldOwnershipLeaseKind;
  readonly canonicalWorldId: string;
  readonly worldKey: string;
  readonly acquiredAt: string;
  readonly dataDir?: string;
  isHeld(options?: WorldLockVerifyOptions): boolean;
  assertHeld(options?: WorldLockVerifyOptions): Result<true>;
}

export type WorldLockAcquireInput = Readonly<{
  dataDir: string;
  canonicalWorldId: string;
}>;

/**
 * Exclusive OS lock handle owned directly by the local task service process.
 * Raw file descriptors are NEVER exposed on this public contract.
 */
export interface WorldLockHandle {
  readonly canonicalWorldId: string;
  readonly worldKey: string;
  readonly dataDir: string;
  readonly acquiredAt: string;
  getStatus(): WorldLockStatus;
  isHeld(options?: WorldLockVerifyOptions): boolean;
  assertHeld(options?: WorldLockVerifyOptions): Result<true>;
  toOwnershipLease(): WorldOwnershipLease;
  getAttachedConsumerCount(): number;
  release(): Result<true>;
}

export interface WorldLockPort {
  acquire(input: WorldLockAcquireInput): Result<WorldLockHandle>;
}

interface TrustedLeaseRecord {
  readonly kind: WorldOwnershipLeaseKind;
  readonly canonicalWorldId: string;
  readonly worldKey: string;
  readonly dataDir: string | undefined;
  readonly acquiredAt: string;
  readonly verifyHeld: (options?: WorldLockVerifyOptions) => Result<true>;
  readonly attachConsumer: ((consumer: object) => Result<true>) | undefined;
  readonly detachConsumer: ((consumer: object) => void) | undefined;
}

const TRUSTED_OWNERSHIP_LEASES = new WeakMap<WorldOwnershipLease, TrustedLeaseRecord>();

export type CreateBrandedLeaseInput = Readonly<{
  kind: WorldOwnershipLeaseKind;
  canonicalWorldId: string;
  worldKey: string;
  acquiredAt: string;
  dataDir?: string;
  verifyHeld: (options?: WorldLockVerifyOptions) => Result<true>;
  attachConsumer?: (consumer: object) => Result<true>;
  detachConsumer?: (consumer: object) => void;
  isolatedTestRelease?: () => void;
}>;

/**
 * Issues a frozen, runtime-branded WorldOwnershipLease backed by a module-private WeakMap.
 * Plain JS objects claiming kind="OS_WORLD_LOCK" cannot pass verifyWorldOwnershipLease().
 */
export function createBrandedWorldOwnershipLease(
  input: CreateBrandedLeaseInput,
): Result<WorldOwnershipLease> {
  if (input.kind !== "OS_WORLD_LOCK" && input.kind !== "ISOLATED_TEST_LEASE") {
    return errFrom("INVALID_INPUT", "Invalid WorldOwnershipLease kind");
  }
  if (!isNonEmptyId(input.canonicalWorldId)) {
    return errFrom("INVALID_INPUT", "canonicalWorldId must be a non-empty trimmed ID");
  }
  const keyRes = computeWorldKey(input.canonicalWorldId);
  if (!keyRes.ok) {
    return keyRes;
  }
  if (input.worldKey !== keyRes.value) {
    return errFrom("INVALID_INPUT", "worldKey does not match canonicalWorldId");
  }
  if (!isUtcIsoTimestamp(input.acquiredAt)) {
    return errFrom("INVALID_INPUT", "acquiredAt must be a UTC ISO 8601 timestamp");
  }

  let resolvedDataDir: string | undefined;
  if (input.dataDir !== undefined) {
    if (!isNonEmptyString(input.dataDir)) {
      return errFrom("INVALID_INPUT", "dataDir must be a non-empty path when provided");
    }
    resolvedDataDir = path.resolve(input.dataDir);
  } else if (input.kind === "OS_WORLD_LOCK") {
    return errFrom("INVALID_INPUT", "OS_WORLD_LOCK lease MUST be bound to a resolved dataDir");
  }

  if (input.kind === "OS_WORLD_LOCK" && input.isolatedTestRelease !== undefined) {
    return errFrom("INVALID_INPUT", "OS_WORLD_LOCK lease must not attach isolatedTestRelease");
  }

  const record: TrustedLeaseRecord = {
    kind: input.kind,
    canonicalWorldId: input.canonicalWorldId,
    worldKey: input.worldKey,
    dataDir: resolvedDataDir,
    acquiredAt: input.acquiredAt,
    verifyHeld: input.verifyHeld,
    attachConsumer: input.attachConsumer,
    detachConsumer: input.detachConsumer,
  };

  const leaseObj: Record<string, unknown> = {
    kind: record.kind,
    canonicalWorldId: record.canonicalWorldId,
    worldKey: record.worldKey,
    acquiredAt: record.acquiredAt,
    ...(resolvedDataDir !== undefined ? { dataDir: resolvedDataDir } : {}),
    isHeld(options?: WorldLockVerifyOptions): boolean {
      return record.verifyHeld(options).ok;
    },
    assertHeld(options?: WorldLockVerifyOptions): Result<true> {
      return record.verifyHeld(options);
    },
  };
  if (input.kind === "ISOLATED_TEST_LEASE" && input.isolatedTestRelease !== undefined) {
    leaseObj["release"] = input.isolatedTestRelease;
  }

  const lease = Object.freeze(leaseObj) as unknown as WorldOwnershipLease;

  TRUSTED_OWNERSHIP_LEASES.set(lease, record);
  return ok(lease);
}

export type VerifyWorldOwnershipLeaseInput = Readonly<{
  canonicalWorldId: string;
  worldKey: string;
  dataDir: string;
  allowIsolatedTestLease?: boolean;
  verifyPathInode?: boolean;
}>;

/**
 * Verifies that a WorldOwnershipLease is:
 * 1. Runtime-issued (present in the private WeakMap — rejects forged plain JS objects)
 * 2. Of an allowed kind (OS_WORLD_LOCK required unless allowIsolatedTestLease is explicitly true)
 * 3. Bound to the exact canonicalWorldId, worldKey, and (for OS_WORLD_LOCK or when set) dataDir
 * 4. Currently held according to the underlying kernel/lease verification callback
 */
export function verifyWorldOwnershipLease(
  lease: unknown,
  expected: VerifyWorldOwnershipLeaseInput,
): Result<Readonly<{ kind: WorldOwnershipLeaseKind }>> {
  if (typeof lease !== "object" || lease === null) {
    return errFrom("FORBIDDEN", "WorldOwnershipLease is missing or invalid");
  }

  const record = TRUSTED_OWNERSHIP_LEASES.get(lease as WorldOwnershipLease);
  if (record === undefined) {
    return errFrom(
      "FORBIDDEN",
      "WorldOwnershipLease is not a trusted runtime-issued ownership object",
    );
  }

  if (record.kind === "ISOLATED_TEST_LEASE" && expected.allowIsolatedTestLease !== true) {
    return errFrom(
      "FORBIDDEN",
      "ISOLATED_TEST_LEASE is rejected in production mode; a real OS_WORLD_LOCK is required",
    );
  }

  if (
    record.canonicalWorldId !== expected.canonicalWorldId ||
    record.worldKey !== expected.worldKey
  ) {
    return errFrom(
      "FORBIDDEN",
      "WorldOwnershipLease does not match requested canonicalWorldId/worldKey",
    );
  }

  const expectedDataDir = path.resolve(expected.dataDir);
  if (record.kind === "OS_WORLD_LOCK") {
    if (record.dataDir === undefined || record.dataDir !== expectedDataDir) {
      return errFrom("FORBIDDEN", "OS_WORLD_LOCK lease is bound to a different storage dataDir");
    }
  } else if (record.dataDir !== undefined && record.dataDir !== expectedDataDir) {
    return errFrom("FORBIDDEN", "WorldOwnershipLease is bound to a different storage dataDir");
  }

  const heldCheck = record.verifyHeld({
    verifyPathInode: expected.verifyPathInode ?? true,
  });
  if (!heldCheck.ok) {
    return heldCheck;
  }

  return ok({ kind: record.kind });
}

export function attachWorldLeaseConsumer(
  lease: WorldOwnershipLease,
  consumer: object,
): Result<true> {
  const record = TRUSTED_OWNERSHIP_LEASES.get(lease);
  if (record === undefined) {
    return errFrom(
      "FORBIDDEN",
      "Cannot attach consumer to an untrusted WorldOwnershipLease object",
    );
  }
  if (record.attachConsumer === undefined) {
    return ok(true);
  }
  return record.attachConsumer(consumer);
}

export function detachWorldLeaseConsumer(lease: WorldOwnershipLease, consumer: object): void {
  const record = TRUSTED_OWNERSHIP_LEASES.get(lease);
  if (record === undefined || record.detachConsumer === undefined) {
    return;
  }
  record.detachConsumer(consumer);
}
