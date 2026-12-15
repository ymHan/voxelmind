import {
  AIR_BLOCK_ID,
  SCHEMA_VERSION,
  computeBuildPlanHash,
  computeOperationId,
  computeSnapshotHash,
  sortCellsCanonical,
  type BlockId,
  type BuildPlan,
  type BuildPlanHashInput,
  type Cell,
  type Design,
  type Operation,
  type Policy,
  type Region,
  type Snapshot,
  type TaskRequest,
  type WorldCapabilities,
} from "@voxelmind/shared";
import {
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_READABLE_BLOCKS,
  MOCK_STONE_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  createEmptyHouseSnapshot,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
} from "@voxelmind/test-support";
import { type ValidateBuildPlanForPolicyInput } from "@voxelmind/build-engine";

export function createDefaultCapabilities(
  overrides: Partial<WorldCapabilities> = {},
): WorldCapabilities {
  return {
    conditionalWrite: true,
    exclusiveEditing: true,
    placementWithoutSupport: true,
    readableBlocks: [...MOCK_READABLE_BLOCKS],
    writableBlocks: [...MOCK_WRITABLE_BLOCKS],
    ...overrides,
  };
}

export function buildSnapshotForRegion(
  worldId: string,
  region: Region,
  overrides: readonly Cell[] = [],
  observedAt = "2026-12-15T12:00:00.000Z",
): Snapshot {
  const overrideMap = new Map(
    overrides.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c.block]),
  );
  const cells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        const key = `${x},${y},${z}`;
        cells.push({
          position: { x, y, z },
          block: overrideMap.get(key) ?? AIR_BLOCK_ID,
        });
      }
    }
  }
  return {
    worldId,
    region,
    cells,
    hash: computeSnapshotHash({ worldId, region, cells }),
    observedAt,
  };
}

/**
 * Independently assembles a structurally valid BUILD plan from design + snapshot for testing
 * build-engine directly (even for designs that voxel-engine itself would reject).
 */
export function assembleRawBuildPlan(params: {
  taskId: string;
  design: Design;
  snapshot: Snapshot;
  policyVersion: string;
  worldId?: string;
  operations?: readonly Operation[];
}): BuildPlan {
  const worldId = params.worldId ?? params.snapshot.worldId;
  const canonicalTarget = sortCellsCanonical(params.design.target);
  const snapByPos = new Map(
    params.snapshot.cells.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c.block]),
  );

  const operations: readonly Operation[] =
    params.operations ??
    canonicalTarget
      .filter((c) => {
        const before = snapByPos.get(`${c.position.x},${c.position.y},${c.position.z}`);
        return before !== undefined && before !== c.block;
      })
      .map((c) => {
        const before =
          snapByPos.get(`${c.position.x},${c.position.y},${c.position.z}`) ?? AIR_BLOCK_ID;
        return {
          operationId: computeOperationId({
            kind: "BUILD",
            worldId,
            taskId: params.taskId,
            position: c.position,
            before,
            after: c.block,
          }),
          position: { ...c.position },
          before,
          after: c.block,
        };
      });

  const withoutHash: BuildPlanHashInput = {
    schemaVersion: SCHEMA_VERSION,
    kind: "BUILD",
    taskId: params.taskId,
    worldId,
    region: { min: { ...params.design.region.min }, max: { ...params.design.region.max } },
    snapshotHash: params.snapshot.hash,
    policyVersion: params.policyVersion,
    target: canonicalTarget,
    operations,
  };

  return {
    ...withoutHash,
    hash: computeBuildPlanHash(withoutHash),
  };
}

export function rehashBuildPlan(plan: BuildPlan): BuildPlan {
  return {
    ...plan,
    hash: computeBuildPlanHash(plan),
  };
}

export function createSmallHouseValidationBundle(
  taskId = "task-house-val-1",
): ValidateBuildPlanForPolicyInput {
  const worldId = "mock-world-1";
  const region = createSmallHouseRegion();
  const policy: Policy = createSmallHousePolicy({ worldId });
  const request: TaskRequest = {
    goal: "Build a 5x5x4 reference house",
    worldId,
    region,
  };
  const design = createSmallHouseDesign();
  const snapshot = createEmptyHouseSnapshot({ worldId });
  const plan = assembleRawBuildPlan({
    taskId,
    design,
    snapshot,
    policyVersion: policy.version,
  });
  const capabilities = createDefaultCapabilities();

  return {
    expectedTaskId: taskId,
    request,
    design,
    snapshot,
    plan,
    policy,
    capabilities,
  };
}

export function createSingleBlockBundle(
  params: {
    taskId?: string;
    block?: BlockId;
    before?: BlockId;
    policy?: Partial<Policy>;
    capabilities?: Partial<WorldCapabilities>;
  } = {},
): ValidateBuildPlanForPolicyInput {
  const taskId = params.taskId ?? "task-single-1";
  const worldId = params.policy?.worldId ?? "mock-world-1";
  const region: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
  const policy: Policy = {
    version: "policy-v1",
    worldId,
    region: { min: { x: -16, y: -16, z: -16 }, max: { x: 16, y: 16, z: 16 } },
    allowedBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
    ...params.policy,
  };
  const request: TaskRequest = { goal: "Place single block", worldId, region };
  const targetBlock = params.block ?? MOCK_STONE_BLOCK;
  const design: Design = {
    schemaVersion: SCHEMA_VERSION,
    region,
    target: [{ position: { x: 0, y: 0, z: 0 }, block: targetBlock }],
  };
  const snapshot = buildSnapshotForRegion(
    worldId,
    region,
    params.before !== undefined ? [{ position: { x: 0, y: 0, z: 0 }, block: params.before }] : [],
  );
  const plan = assembleRawBuildPlan({
    taskId,
    design,
    snapshot,
    policyVersion: policy.version,
  });
  return {
    expectedTaskId: taskId,
    request,
    design,
    snapshot,
    plan,
    policy,
    capabilities: createDefaultCapabilities(params.capabilities),
  };
}
