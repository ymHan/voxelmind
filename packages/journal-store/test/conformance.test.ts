import { FileJournalRouter, createIsolatedTestLease } from "@voxelmind/journal-store";
import {
  InMemoryJournal,
  JOURNAL_PORT_CONFORMANCE_CASES,
  createTestClock,
} from "@voxelmind/test-support";
import { afterEach, describe, it } from "vitest";
import { cleanupTempDir, makeTempDataDir } from "./helpers.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      cleanupTempDir(dir);
    }
  }
});

describe("JournalPort conformance suite (unmodified shared cases)", () => {
  for (const testCase of JOURNAL_PORT_CONFORMANCE_CASES) {
    it(`FileJournalRouter passes: ${testCase.name}`, async () => {
      const dataDir = makeTempDataDir();
      tempDirs.push(dataDir);
      const clock = createTestClock("2026-12-15T00:00:00.000Z");
      const router = new FileJournalRouter({
        dataDir,
        leaseFactory: (worldId) => createIsolatedTestLease(worldId, clock.now()),
        clock,
      });
      try {
        await testCase.run(router);
      } finally {
        await router.closeAll();
      }
    });

    it(`InMemoryJournal baseline matches: ${testCase.name}`, async () => {
      const journal = new InMemoryJournal({
        clock: createTestClock("2026-12-15T00:00:00.000Z"),
      });
      await testCase.run(journal);
    });
  }
});
