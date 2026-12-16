/**
 * Explicit test-only entrypoint (`@voxelmind/journal-store/testing`).
 *
 * Production services MUST NOT import this module; they must acquire an OS-backed
 * `WorldOwnershipLease` (`kind: "OS_WORLD_LOCK"` via `@voxelmind/world-lock`).
 * `createIsolatedTestLease`, `createIsolatedTestFileJournal`, and
 * `createIsolatedTestFileJournalRouter` are strictly for isolated temporary-directory tests
 * and do NOT provide cross-process mutual exclusion.
 */
import {
  FileJournal,
  FileJournalRouter,
  authorizeIsolatedTestJournalOptions,
  type FileJournalOptions,
  type FileJournalRouterOptions,
} from "./file-journal.js";

export { createIsolatedTestLease } from "./paths.js";

export function createIsolatedTestFileJournal(options: FileJournalOptions): FileJournal {
  return new FileJournal(authorizeIsolatedTestJournalOptions({ ...options }));
}

export function createIsolatedTestFileJournalRouter(
  options: FileJournalRouterOptions,
): FileJournalRouter {
  return new FileJournalRouter(authorizeIsolatedTestJournalOptions({ ...options }));
}
