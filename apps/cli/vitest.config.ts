import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // E2E tests in @voxelmind/cli run real FileJournal fsyncs, OS flock, UDS IPC,
    // and multi-process SIGKILL crash recovery; bound worker concurrency and set
    // an appropriate I/O timeout to prevent WSL2 fsync contention flakes.
    testTimeout: 30_000,
    hookTimeout: 15_000,
    maxWorkers: 4,
  },
});
