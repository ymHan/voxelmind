import { errFrom, ok, type Result } from "@voxelmind/shared";

/**
 * Process-wide registry ensuring no two independent storage coordinators can open
 * the same (resolvedDataDir, worldKey) concurrently inside a single process.
 */
const ACTIVE_COORDINATORS = new Set<string>();

export function makeCoordinatorRegistryKey(resolvedDataDir: string, worldKey: string): string {
  return `${resolvedDataDir}\u0000${worldKey}`;
}

export function acquireProcessCoordinatorSlot(
  resolvedDataDir: string,
  worldKey: string,
): Result<() => void> {
  const key = makeCoordinatorRegistryKey(resolvedDataDir, worldKey);
  if (ACTIVE_COORDINATORS.has(key)) {
    return errFrom(
      "BUSY",
      `World journal "${worldKey}" is already open by an active storage coordinator in this process`,
    );
  }
  ACTIVE_COORDINATORS.add(key);
  let released = false;
  return ok(() => {
    if (!released) {
      released = true;
      ACTIVE_COORDINATORS.delete(key);
    }
  });
}

/**
 * Single FIFO async serialization queue per world.
 * Guarantees at most one mutating operation executes at a time, and an error in one
 * operation never breaks the queue for subsequent diagnostic/rejection handling.
 */
export class WorldWriteCoordinator {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(
      () => operation(),
      () => operation(),
    );
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
