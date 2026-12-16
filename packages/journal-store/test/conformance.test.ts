import {
  createIsolatedTestFileJournalRouter,
  createIsolatedTestLease,
} from "@voxelmind/journal-store/testing";
import {
  InMemoryJournal,
  JOURNAL_PORT_CONFORMANCE_CASES,
  JOURNAL_QUARANTINE_CONFORMANCE_CASES,
  MockWorldAdapter,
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
      const router = createIsolatedTestFileJournalRouter({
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

describe("JournalPort ADR-0008 quarantine conformance suite (FileJournalRouter vs InMemoryJournal)", () => {
  for (let i = 0; i < JOURNAL_QUARANTINE_CONFORMANCE_CASES.length; i += 1) {
    const testCase = JOURNAL_QUARANTINE_CONFORMANCE_CASES[i];
    if (testCase === undefined) continue;

    it(`FileJournalRouter passes: ${testCase.name}`, async () => {
      const dataDir = makeTempDataDir();
      tempDirs.push(dataDir);
      const clock = createTestClock("2026-12-15T01:00:00.000Z");
      const world = new MockWorldAdapter({ clock });
      const router = createIsolatedTestFileJournalRouter({
        dataDir,
        leaseFactory: (worldId) => createIsolatedTestLease(worldId, clock.now()),
        clock,
        closureProofVerifier: world.control.verifyClosureProof,
        observationProvenanceVerifier: world.control.verifyObservationProvenance,
      });
      try {
        await testCase.run({ journal: router, world, worldId: `file-q-conf-${i}` });
      } finally {
        await router.closeAll();
      }
    });

    it(`InMemoryJournal baseline matches: ${testCase.name}`, async () => {
      const clock = createTestClock("2026-12-15T01:00:00.000Z");
      const world = new MockWorldAdapter({ clock });
      const journal = new InMemoryJournal({
        clock,
        closureProofVerifier: world.control.verifyClosureProof,
        observationProvenanceVerifier: world.control.verifyObservationProvenance,
      });
      await testCase.run({ journal, world, worldId: `mem-q-conf-${i}` });
    });
  }
});
