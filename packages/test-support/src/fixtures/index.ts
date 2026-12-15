import {
  SCHEMA_VERSION,
  computeBuildPlanHash,
  computeSnapshotHash,
  type Approval,
  type BlockId,
  type BuildPlan,
  type Cell,
  type Design,
  type Operation,
  type Policy,
  type Region,
  type TaskRequest,
  type Vec3,
} from "@voxelmind/shared";

export const MOCK_AIR_BLOCK: BlockId = "minecraft:air";
export const MOCK_STONE_BLOCK: BlockId = "minecraft:stone";
export const MOCK_OAK_PLANKS_BLOCK: BlockId = "minecraft:oak_planks";

export const MOCK_READABLE_BLOCKS: readonly BlockId[] = [
  MOCK_AIR_BLOCK,
  MOCK_STONE_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
];

export const MOCK_WRITABLE_BLOCKS: readonly BlockId[] = [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK];

export function cloneVec3(vec: Vec3): Vec3 {
  return { x: vec.x, y: vec.y, z: vec.z };
}

export function cloneRegion(region: Region): Region {
  return {
    min: cloneVec3(region.min),
    max: cloneVec3(region.max),
  };
}

export function cloneCell(cell: Cell): Cell {
  return {
    position: cloneVec3(cell.position),
    block: cell.block,
  };
}

export function createTestRegion(
  min: Vec3 = { x: 0, y: 0, z: 0 },
  max: Vec3 = { x: 4, y: 3, z: 4 },
): Region {
  return { min: cloneVec3(min), max: cloneVec3(max) };
}

export function createTestPolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    version: "policy-v1",
    worldId: "mock-world-1",
    region: createTestRegion({ x: -16, y: -16, z: -16 }, { x: 16, y: 16, z: 16 }),
    allowedBlocks: [...MOCK_WRITABLE_BLOCKS],
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120_000,
    maxCallMs: 10_000,
    maxModelCalls: 2,
    maxTokens: 8_000,
    ...overrides,
  };
}

export function createTestTaskRequest(overrides: Partial<TaskRequest> = {}): TaskRequest {
  const base: TaskRequest = {
    goal: "Build a small test structure",
    worldId: "mock-world-1",
    region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
  };
  return { ...base, ...overrides };
}

export function createTestDesign(overrides: Partial<Design> = {}): Design {
  return {
    schemaVersion: SCHEMA_VERSION,
    region: createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
    target: [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
    ],
    ...overrides,
  };
}

export function createTestOperation(overrides: Partial<Operation> = {}): Operation {
  return {
    operationId: "task-1:op-0",
    position: { x: 0, y: 0, z: 0 },
    before: MOCK_AIR_BLOCK,
    after: MOCK_STONE_BLOCK,
    ...overrides,
  };
}

export function createTestBuildPlan(overrides: Partial<BuildPlan> = {}): BuildPlan {
  const worldId = overrides.worldId ?? "mock-world-1";
  const region = overrides.region ?? createTestRegion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  const defaultSnapshotCells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        defaultSnapshotCells.push({ position: { x, y, z }, block: MOCK_AIR_BLOCK });
      }
    }
  }
  const snapshotHash =
    overrides.snapshotHash ?? computeSnapshotHash({ worldId, region, cells: defaultSnapshotCells });

  const baseWithoutHash = {
    schemaVersion: SCHEMA_VERSION,
    kind: overrides.kind ?? ("BUILD" as const),
    taskId: overrides.taskId ?? "task-1",
    ...(overrides.sourceTaskId !== undefined ? { sourceTaskId: overrides.sourceTaskId } : {}),
    worldId,
    region: cloneRegion(region),
    snapshotHash,
    policyVersion: overrides.policyVersion ?? "policy-v1",
    target: overrides.target ?? [
      { position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK },
      { position: { x: 1, y: 0, z: 0 }, block: MOCK_AIR_BLOCK },
    ],
    operations: overrides.operations ?? [createTestOperation()],
  };

  return {
    ...baseWithoutHash,
    hash: overrides.hash ?? computeBuildPlanHash(baseWithoutHash),
  };
}

export function createTestApproval(plan: BuildPlan, overrides: Partial<Approval> = {}): Approval {
  return {
    taskId: plan.taskId,
    planHash: plan.hash,
    worldId: plan.worldId,
    region: cloneRegion(plan.region),
    snapshotHash: plan.snapshotHash,
    policyVersion: plan.policyVersion,
    principalId: "test-principal",
    expiresAt: "2026-12-15T00:05:00.000Z",
    ...overrides,
  };
}
