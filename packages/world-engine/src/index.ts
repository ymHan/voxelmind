export {
  SNAPSHOT_HASH_VERSION,
  compareVec3,
  computeSnapshotHash,
  isSha256Hex,
  serializeCanonicalSnapshot,
  sortCellsCanonical,
  type SnapshotHashInput,
  type SnapshotHashVersion,
} from "@voxelmind/shared";

export {
  createNormalizedSnapshot,
  verifySnapshotIntegrity,
  type CreateSnapshotInput,
  type ExpectedSnapshotScope,
} from "./snapshot.js";

export {
  NFR01_MAX_OBSERVATION_AXIS,
  NFR01_MAX_OBSERVATION_VOLUME,
  observeWorld,
  validateObservationRequest,
  type ObservationRequest,
  type ObserveWorldInput,
} from "./observation.js";

export {
  CELL_CHANGE_KINDS,
  diffSnapshots,
  type CellChangeKind,
  type CellDiff,
  type SnapshotDiff,
} from "./diff.js";
