/**
 * Explicit test-only entrypoint (`@voxelmind/journal-store/testing`).
 *
 * Production services MUST NOT import this module; they must acquire an OS-backed
 * `WorldOwnershipLease` (`kind: "OS_WORLD_LOCK"`, scheduled for M2 04).
 * `createIsolatedTestLease` is strictly for isolated temporary-directory tests and does
 * NOT provide cross-process mutual exclusion.
 */
export { createIsolatedTestLease } from "./paths.js";
