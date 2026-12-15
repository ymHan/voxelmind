export { createDeferred, createTestClock, type SignalGate, type TestClock } from "./clock.js";

export {
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_READABLE_BLOCKS,
  MOCK_STONE_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  cloneCell,
  cloneRegion,
  cloneVec3,
  createTestApproval,
  createTestBuildPlan,
  createTestDesign,
  createTestOperation,
  createTestPolicy,
  createTestRegion,
  createTestTaskRequest,
} from "./fixtures/index.js";

export {
  DEFAULT_SMALL_HOUSE_ORIGIN,
  SMALL_HOUSE_AIR_COUNT,
  SMALL_HOUSE_DEPTH_Z,
  SMALL_HOUSE_HEIGHT_Y,
  SMALL_HOUSE_SOLID_COUNT,
  SMALL_HOUSE_TOTAL_CELLS,
  SMALL_HOUSE_WIDTH_X,
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  getSmallHouseBlockAtOffset,
  type EmptyHouseSnapshotOptions,
  type SmallHousePolicyOptions,
} from "./fixtures/small-house.js";

export {
  MockWorldAdapter,
  createMockClosureProofVerifier,
  createMockObservationProvenanceVerifier,
  type IssuedWriteRecord,
  type MockWorldControl,
  type MockWorldOptions,
  type MockWriteFault,
} from "./mock-world.js";

export {
  MockLlmProvider,
  type MockLlmControl,
  type MockLlmOptions,
  type MockLlmResponseSpec,
  type RecordedLlmRequest,
} from "./mock-llm.js";

export {
  InMemoryJournal,
  type InMemoryJournalControl,
  type InMemoryJournalOptions,
  type JournalCommitFault,
  type SeedQuarantinedWriteInput,
} from "./in-memory-journal.js";

export {
  JOURNAL_PORT_CONFORMANCE_CASES,
  JOURNAL_QUARANTINE_CONFORMANCE_CASES,
  LLM_PORT_CONFORMANCE_CASES,
  WORLD_PORT_CONFORMANCE_CASES,
  type ConformanceCase,
  type JournalQuarantineConformanceTarget,
} from "./conformance.js";
