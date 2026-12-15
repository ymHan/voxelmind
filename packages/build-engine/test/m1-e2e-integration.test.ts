import {
  AIR_BLOCK_ID,
  MODEL_WORLD_STATE_ENCODING,
  SCHEMA_VERSION,
  computeSnapshotHash,
  createDomainError,
  errFrom,
  ok,
  positionKey,
  sortCellsCanonical,
  validateDesign,
  validateModelWorldState,
  validatePolicy,
  validateTaskRequest,
  verifyBuildPlanIntegrity,
  type BlockId,
  type BuildPlan,
  type Cell,
  type Design,
  type DomainError,
  type LlmGenerateDesignInput,
  type LlmGenerateDesignOutput,
  type LlmPort,
  type ModelWorldState,
  type Policy,
  type Region,
  type Result,
  type Snapshot,
  type TaskRequest,
  type WorldCapabilities,
  type WorldPort,
} from "@voxelmind/shared";
import {
  LLM_PORT_CONFORMANCE_CASES,
  MOCK_AIR_BLOCK,
  MOCK_OAK_PLANKS_BLOCK,
  MOCK_READABLE_BLOCKS,
  MOCK_STONE_BLOCK,
  MOCK_WRITABLE_BLOCKS,
  MockLlmProvider,
  MockWorldAdapter,
  WORLD_PORT_CONFORMANCE_CASES,
  createSmallHouseDesign,
  createSmallHousePolicy,
  createSmallHouseRegion,
  createTestClock,
  getSmallHouseBlockAtOffset,
} from "@voxelmind/test-support";
import { validateBuildPlanForPolicy, type ValidationReport } from "@voxelmind/build-engine";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { observeWorld, verifySnapshotIntegrity } from "@voxelmind/world-engine";
import { describe, expect, it } from "vitest";
import { rehashBuildPlan } from "./helpers.js";

type PipelineStage =
  | "REQUEST_VALIDATION"
  | "POLICY_VALIDATION"
  | "OBSERVE_WORLD"
  | "MODEL_WORLD_STATE"
  | "LLM_GENERATE_DESIGN"
  | "DESIGN_VALIDATION"
  | "COMPILE_BUILD_PLAN"
  | "PLAN_HASH_INTEGRITY"
  | "POLICY_BUILD_VALIDATION";

type PipelineSuccess = Readonly<{
  ok: true;
  snapshot: Snapshot;
  modelWorldState: ModelWorldState;
  design: Design;
  plan: BuildPlan;
  report: ValidationReport;
  projectedFinalCells: readonly Cell[];
  readCalls: number;
  llmCalls: number;
  writeCalls: number;
}>;

type PipelineFailure = Readonly<{
  ok: false;
  failedStage: PipelineStage;
  error: DomainError;
  readCalls: number;
  llmCalls: number;
  writeCalls: number;
}>;

type PipelineOutcome = PipelineSuccess | PipelineFailure;

/**
 * Test-only lossless Snapshot -> ModelWorldState encoder (default-exceptions-v1).
 * Selects the most frequent block (defaulting to minecraft:air) and emits only differing cells.
 */
function encodeSnapshotToModelWorldState(snapshot: Snapshot): ModelWorldState {
  const counts = new Map<BlockId, number>();
  for (const cell of snapshot.cells) {
    counts.set(cell.block, (counts.get(cell.block) ?? 0) + 1);
  }
  let defaultBlock: BlockId = AIR_BLOCK_ID;
  let maxCount = -1;
  for (const [block, count] of counts.entries()) {
    if (count > maxCount || (count === maxCount && block === AIR_BLOCK_ID)) {
      defaultBlock = block;
      maxCount = count;
    }
  }
  const exceptions = sortCellsCanonical(snapshot.cells).filter(
    (cell) => cell.block !== defaultBlock,
  );
  return {
    encoding: MODEL_WORLD_STATE_ENCODING,
    worldId: snapshot.worldId,
    region: { min: { ...snapshot.region.min }, max: { ...snapshot.region.max } },
    defaultBlock,
    exceptions,
  };
}

/**
 * Test-only lossless ModelWorldState -> Snapshot cell decoder for round-trip verification.
 */
function decodeModelWorldStateToCells(state: ModelWorldState): readonly Cell[] {
  const exceptionMap = new Map(state.exceptions.map((c) => [positionKey(c.position), c.block]));
  const cells: Cell[] = [];
  for (let y = state.region.min.y; y <= state.region.max.y; y += 1) {
    for (let x = state.region.min.x; x <= state.region.max.x; x += 1) {
      for (let z = state.region.min.z; z <= state.region.max.z; z += 1) {
        const position = { x, y, z };
        cells.push({
          position,
          block: exceptionMap.get(positionKey(position)) ?? state.defaultBlock,
        });
      }
    }
  }
  return cells;
}

/**
 * Test-only pure state projector: applies BuildPlan operations onto a Snapshot copy
 * WITHOUT calling WorldPort.apply() or mutating any world state.
 */
function projectFinalStatePurely(snapshot: Snapshot, plan: BuildPlan): readonly Cell[] {
  const cellsByKey = new Map(snapshot.cells.map((c) => [positionKey(c.position), c.block]));
  for (const op of plan.operations) {
    const key = positionKey(op.position);
    expect(cellsByKey.get(key)).toBe(op.before);
    cellsByKey.set(key, op.after);
  }
  return sortCellsCanonical(
    snapshot.cells.map((c) => ({
      position: { ...c.position },
      block: cellsByKey.get(positionKey(c.position)) ?? c.block,
    })),
  );
}

/**
 * Reusable M1 end-to-end test assembly connecting ONLY public APIs of:
 * shared -> world-engine -> LlmPort -> voxel-engine -> build-engine.
 * Does NOT call WorldPort.apply() or implement agent-core/TaskService.
 */
async function runM1PlanningPipeline(params: {
  taskId: string;
  rawRequest: unknown;
  rawPolicy: unknown;
  world: WorldPort;
  llm: LlmPort;
  signal?: AbortSignal;
  capabilitiesOverride?: WorldCapabilities;
  postCompilePolicyOverride?: Policy;
  tamperPlan?: (plan: BuildPlan) => BuildPlan;
}): Promise<PipelineOutcome> {
  let readCalls = 0;
  let llmCalls = 0;
  let writeCalls = 0;
  const signal = params.signal ?? new AbortController().signal;

  const instrumentedWorld: WorldPort = {
    capabilities: () => params.capabilitiesOverride ?? params.world.capabilities(),
    read: async (worldId, region, sig) => {
      readCalls += 1;
      return params.world.read(worldId, region, sig);
    },
    apply: async (worldId, op, dispatch, sig, recovery) => {
      writeCalls += 1;
      return params.world.apply(worldId, op, dispatch, sig, recovery);
    },
    resolve: (worldId, opId, sig) => params.world.resolve(worldId, opId, sig),
    verifyOwnership: (worldId, op, ev, sig) => params.world.verifyOwnership(worldId, op, ev, sig),
  };

  const reqCheck = validateTaskRequest(params.rawRequest);
  if (!reqCheck.ok) {
    return {
      ok: false,
      failedStage: "REQUEST_VALIDATION",
      error: reqCheck.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }
  const request = reqCheck.value;

  const polCheck = validatePolicy(params.rawPolicy);
  if (!polCheck.ok) {
    return {
      ok: false,
      failedStage: "POLICY_VALIDATION",
      error: polCheck.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }
  const policy = polCheck.value;

  const obsRes = await observeWorld({
    world: instrumentedWorld,
    worldId: request.worldId,
    region: request.region,
    policy,
    signal,
  });
  if (!obsRes.ok) {
    return {
      ok: false,
      failedStage: "OBSERVE_WORLD",
      error: obsRes.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }
  const snapshot = obsRes.value;

  const modelWorldState = encodeSnapshotToModelWorldState(snapshot);
  const mwsCheck = validateModelWorldState(modelWorldState);
  if (!mwsCheck.ok) {
    return {
      ok: false,
      failedStage: "MODEL_WORLD_STATE",
      error: mwsCheck.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }

  llmCalls += 1;
  const llmRes = await params.llm.generateDesign({
    goal: request.goal,
    worldState: mwsCheck.value,
    allowedBlocks: policy.allowedBlocks,
    remainingTokens: policy.maxTokens,
    remainingCalls: policy.maxModelCalls,
    signal,
  });
  if (!llmRes.ok) {
    return {
      ok: false,
      failedStage: "LLM_GENERATE_DESIGN",
      error: llmRes.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }

  const designCheck = validateDesign(llmRes.value.design);
  if (!designCheck.ok) {
    return {
      ok: false,
      failedStage: "DESIGN_VALIDATION",
      error: designCheck.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }
  const design = designCheck.value;

  const compileRes = compileBuildPlan({
    taskId: params.taskId,
    design,
    snapshot,
    policy,
  });
  if (!compileRes.ok) {
    return {
      ok: false,
      failedStage: "COMPILE_BUILD_PLAN",
      error: compileRes.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }

  const candidatePlan =
    params.tamperPlan !== undefined ? params.tamperPlan(compileRes.value) : compileRes.value;

  const hashCheck = verifyBuildPlanIntegrity(candidatePlan);
  if (!hashCheck.ok && params.tamperPlan === undefined) {
    return {
      ok: false,
      failedStage: "PLAN_HASH_INTEGRITY",
      error: hashCheck.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }

  const validationPolicy = params.postCompilePolicyOverride ?? policy;
  const reportRes = validateBuildPlanForPolicy({
    expectedTaskId: params.taskId,
    request,
    design,
    snapshot,
    plan: candidatePlan,
    policy: validationPolicy,
    capabilities: instrumentedWorld.capabilities(),
  });
  if (!reportRes.ok) {
    return {
      ok: false,
      failedStage: "POLICY_BUILD_VALIDATION",
      error: reportRes.error,
      readCalls,
      llmCalls,
      writeCalls,
    };
  }

  return {
    ok: true,
    snapshot,
    modelWorldState: mwsCheck.value,
    design,
    plan: candidatePlan,
    report: reportRes.value,
    projectedFinalCells: projectFinalStatePurely(snapshot, candidatePlan),
    readCalls,
    llmCalls,
    writeCalls,
  };
}

/**
 * Independent alternate WorldPort implementation (no MockWorldAdapter inheritance or control API)
 * for AT-07 port swappability verification.
 */
class AlternateInMemoryWorldPort implements WorldPort {
  private readonly blocks = new Map<string, BlockId>();
  private readonly observedAt: string;
  private readonly failRead: DomainError | undefined;

  constructor(
    params: {
      cells?: readonly Cell[];
      observedAt?: string;
      failRead?: DomainError;
    } = {},
  ) {
    this.observedAt = params.observedAt ?? "2026-12-15T15:00:00.000Z";
    this.failRead = params.failRead;
    if (params.cells !== undefined) {
      for (const c of params.cells) {
        this.blocks.set(positionKey(c.position), c.block);
      }
    }
  }

  capabilities(): WorldCapabilities {
    return {
      conditionalWrite: true,
      exclusiveEditing: false,
      placementWithoutSupport: true,
      readableBlocks: [...MOCK_READABLE_BLOCKS],
      writableBlocks: [...MOCK_WRITABLE_BLOCKS],
    };
  }

  async read(worldId: string, region: Region, signal: AbortSignal): Promise<Result<Snapshot>> {
    if (signal.aborted) {
      return errFrom("CANCELLED", "alternate world read aborted");
    }
    if (this.failRead !== undefined) {
      return { ok: false, error: this.failRead };
    }
    const cells: Cell[] = [];
    // Deliberately emit cells in reverse order to prove world-engine normalizes regardless of adapter order
    for (let z = region.max.z; z >= region.min.z; z -= 1) {
      for (let x = region.max.x; x >= region.min.x; x -= 1) {
        for (let y = region.max.y; y >= region.min.y; y -= 1) {
          const position = { x, y, z };
          cells.push({
            position,
            block: this.blocks.get(positionKey(position)) ?? MOCK_AIR_BLOCK,
          });
        }
      }
    }
    return ok({
      worldId,
      region: { min: { ...region.min }, max: { ...region.max } },
      cells,
      hash: computeSnapshotHash({ worldId, region, cells }),
      observedAt: this.observedAt,
    });
  }

  async apply(
    _worldId: string,
    operation: {
      operationId: string;
      position: { x: number; y: number; z: number };
      before: BlockId;
      after: BlockId;
    },
    dispatch: (send: () => undefined) => Result<{ issued: true }>,
    signal: AbortSignal,
  ) {
    if (signal.aborted) {
      return errFrom("CANCELLED", "aborted");
    }
    let result: Result<{ operationId: string; outcome: "APPLIED" }> | undefined;
    const d = dispatch(() => {
      const key = positionKey(operation.position);
      const current = this.blocks.get(key) ?? MOCK_AIR_BLOCK;
      if (current !== operation.before) {
        result = errFrom("WORLD_CONFLICT", "before mismatch");
      } else {
        this.blocks.set(key, operation.after);
        result = ok({ operationId: operation.operationId, outcome: "APPLIED" });
      }
      return undefined;
    });
    if (!d.ok) return d;
    return result ?? errFrom("INTERNAL_ERROR", "dispatch did not invoke send");
  }

  async resolve(_worldId: string, operationId: string) {
    return ok({ operationId, processing: "UNKNOWN" as const, outcome: "UNKNOWN" as const });
  }

  async verifyOwnership() {
    return ok({ owned: false });
  }
}

/**
 * Independent alternate LlmPort implementation (no MockLlmProvider inheritance or control API)
 * for AT-07 port swappability verification.
 */
class AlternateStaticLlmPort implements LlmPort {
  private readonly responseFactory: (
    input: LlmGenerateDesignInput,
  ) => Result<LlmGenerateDesignOutput>;

  constructor(responseFactory: (input: LlmGenerateDesignInput) => Result<LlmGenerateDesignOutput>) {
    this.responseFactory = responseFactory;
  }

  async generateDesign(input: LlmGenerateDesignInput): Promise<Result<LlmGenerateDesignOutput>> {
    if (input.signal.aborted) {
      return errFrom("CANCELLED", "alternate llm aborted");
    }
    return this.responseFactory(input);
  }
}

describe("M1 end-to-end integration: normal flow, ModelWorldState, and reference small house", () => {
  it("executes the full M1 planning pipeline for the Korean small house goal with 0 world writes", async () => {
    const clock = createTestClock("2026-12-15T12:00:00.000Z");
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const request: TaskRequest = {
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      worldId,
      region,
    };
    const houseDesign = createSmallHouseDesign();

    const world = new MockWorldAdapter({ clock });
    const llm = new MockLlmProvider({
      responses: [
        {
          kind: "DESIGN",
          design: houseDesign,
          usage: { inputTokens: 420, outputTokens: 310 },
        },
      ],
    });

    const requestCopy = structuredClone(request);
    const policyCopy = structuredClone(policy);

    const outcome = await runM1PlanningPipeline({
      taskId: "task-m1-house-01",
      rawRequest: request,
      rawPolicy: policy,
      world,
      llm,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.readCalls).toBe(1);
    expect(outcome.llmCalls).toBe(1);
    expect(llm.control.getCallCount()).toBe(1);
    expect(outcome.writeCalls).toBe(0);
    expect(world.control.getIssuedCount()).toBe(0);

    // Snapshot & BuildPlan integrity
    expect(outcome.snapshot.cells).toHaveLength(100);
    expect(verifySnapshotIntegrity(outcome.snapshot, { worldId, region }).ok).toBe(true);
    expect(outcome.design.target).toHaveLength(100);
    expect(outcome.plan.target).toHaveLength(100);
    expect(outcome.plan.operations).toHaveLength(80);
    expect(new Set(outcome.plan.operations.map((op) => op.operationId)).size).toBe(80);
    expect(verifyBuildPlanIntegrity(outcome.plan).ok).toBe(true);

    // Policy validation report explicitly marks authorized: false
    expect(outcome.report.valid).toBe(true);
    expect(outcome.report.authorized).toBe(false);
    expect(outcome.report.targetCount).toBe(100);
    expect(outcome.report.operationCount).toBe(80);

    // Verify minimal data sent to LlmPort (no secrets, API keys, journal, approval, or server URI)
    const recorded = llm.control.getRecordedRequests();
    expect(recorded).toHaveLength(1);
    const sent = recorded[0];
    expect(sent).toBeDefined();
    if (sent !== undefined) {
      expect(sent.goal).toBe(request.goal);
      expect(sent.allowedBlocks).toEqual(policy.allowedBlocks);
      expect(sent.remainingTokens).toBe(8_000);
      expect(sent.remainingCalls).toBe(2);
      expect(Object.keys(sent).sort()).toEqual([
        "allowedBlocks",
        "goal",
        "remainingCalls",
        "remainingTokens",
        "worldState",
      ]);
      expect(sent.worldState.encoding).toBe(MODEL_WORLD_STATE_ENCODING);
      expect(sent.worldState.defaultBlock).toBe(MOCK_AIR_BLOCK);
      expect(sent.worldState.exceptions).toEqual([]);
    }

    // Purely projected final 100 cells match independent specification; original MockWorldAdapter stays all air
    expect(outcome.projectedFinalCells).toEqual(sortCellsCanonical(houseDesign.target));
    for (const cell of outcome.snapshot.cells) {
      expect(world.control.getBlock(worldId, cell.position)).toBe(MOCK_AIR_BLOCK);
    }
    expect(request).toEqual(requestCopy);
    expect(policy).toEqual(policyCopy);
  });

  it("encodes ModelWorldState losslessly for empty, partial, and negative regions and rejects invalid exceptions", async () => {
    const clock = createTestClock("2026-12-15T12:10:00.000Z");
    const worldId = "mock-world-1";
    const negOrigin = { x: -8, y: -3, z: -6 };
    const region = createSmallHouseRegion(negOrigin);
    const policy = createSmallHousePolicy({ origin: negOrigin, worldId });
    const existingCells: Cell[] = [
      { position: { x: -8, y: -3, z: -6 }, block: MOCK_STONE_BLOCK },
      { position: { x: -4, y: -2, z: -2 }, block: MOCK_OAK_PLANKS_BLOCK },
    ];
    const world = new MockWorldAdapter({ clock, initialWorlds: { [worldId]: existingCells } });

    const observed = await observeWorld({
      world,
      worldId,
      region,
      policy,
      signal: new AbortController().signal,
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    const encoded = encodeSnapshotToModelWorldState(observed.value);
    expect(validateModelWorldState(encoded).ok).toBe(true);
    expect(encoded.defaultBlock).toBe(MOCK_AIR_BLOCK);
    expect(encoded.exceptions).toEqual(sortCellsCanonical(existingCells));

    // Lossless round-trip back to original Snapshot hash
    const reconstructedCells = decodeModelWorldStateToCells(encoded);
    expect(computeSnapshotHash({ worldId, region, cells: reconstructedCells })).toBe(
      observed.value.hash,
    );

    // Duplicate and out-of-bounds exceptions are rejected by shared boundary validator
    expect(
      validateModelWorldState({
        ...encoded,
        exceptions: [existingCells[0], existingCells[0]],
      }).ok,
    ).toBe(false);
    expect(
      validateModelWorldState({
        ...encoded,
        exceptions: [{ position: { x: 99, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
      }).ok,
    ).toBe(false);
  });

  it("verifies all 6 reference small house scenarios (0/1/40/80 matched, negative origin, shifted origin with outer block preserved)", async () => {
    const scenarios = [
      { name: "empty (80 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 0, expectedOps: 80 },
      { name: "1 matched (79 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 1, expectedOps: 79 },
      { name: "40 matched (40 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 40, expectedOps: 40 },
      { name: "complete (0 ops)", origin: { x: 0, y: 0, z: 0 }, matched: 80, expectedOps: 0 },
      {
        name: "negative origin (-10,-4,-7)",
        origin: { x: -10, y: -4, z: -7 },
        matched: 0,
        expectedOps: 80,
      },
      {
        name: "shifted positive origin (7,2,5)",
        origin: { x: 7, y: 2, z: 5 },
        matched: 0,
        expectedOps: 80,
      },
    ];

    for (const s of scenarios) {
      const worldId = "mock-world-1";
      const region = createSmallHouseRegion(s.origin);
      const policy = createSmallHousePolicy({ origin: s.origin, worldId });
      const design = createSmallHouseDesign(s.origin);
      const solidTargets = design.target.filter((c) => c.block !== MOCK_AIR_BLOCK);
      const outerPos = { x: s.origin.x - 1, y: s.origin.y, z: s.origin.z - 1 };

      const world = new MockWorldAdapter({
        initialWorlds: {
          [worldId]: [
            ...solidTargets.slice(0, s.matched),
            { position: outerPos, block: MOCK_STONE_BLOCK },
          ],
        },
      });
      const llm = new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 300, outputTokens: 250 } }],
      });

      const outcome = await runM1PlanningPipeline({
        taskId: `task-house-6case-${s.matched}-${s.origin.x}`,
        rawRequest: {
          goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
          worldId,
          region,
        },
        rawPolicy: policy,
        world,
        llm,
      });

      expect(outcome.ok, s.name).toBe(true);
      if (!outcome.ok) return;

      expect(outcome.plan.target).toHaveLength(100);
      expect(outcome.plan.operations).toHaveLength(s.expectedOps);
      expect(outcome.writeCalls).toBe(0);
      expect(world.control.getIssuedCount()).toBe(0);
      // Outer block outside build region untouched
      expect(world.control.getBlock(worldId, outerPos)).toBe(MOCK_STONE_BLOCK);

      // Independently verify all 100 projected cells against relative house specification
      expect(outcome.projectedFinalCells).toHaveLength(100);
      let solidCount = 0;
      let airCount = 0;
      for (const cell of outcome.projectedFinalCells) {
        const dx = cell.position.x - s.origin.x;
        const dy = cell.position.y - s.origin.y;
        const dz = cell.position.z - s.origin.z;
        const expectedBlock = getSmallHouseBlockAtOffset(dx, dy, dz);
        expect(cell.block, `${s.name} at (${dx},${dy},${dz})`).toBe(expectedBlock);
        if (cell.block === MOCK_AIR_BLOCK) airCount += 1;
        else solidCount += 1;
      }
      expect(solidCount).toBe(80);
      expect(airCount).toBe(20);
    }
  });
});

describe("AT-02 integrated violation matrix: early rejection, specific codes, and 0 world writes", () => {
  it("rejects every AT-02 violation category at the earliest responsible stage with 0 writes", async () => {
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const baseRequest: TaskRequest = {
      goal: "지정한 영역에 작은 집을 지어줘.",
      worldId,
      region,
    };
    const houseDesign = createSmallHouseDesign();

    type At02Case = Readonly<{
      name: string;
      rawRequest?: unknown;
      rawPolicy?: unknown;
      initialBlocks?: readonly Cell[];
      llmSpec?:
        | { kind: "DESIGN"; design: Design }
        | { kind: "ERROR"; error: DomainError }
        | { kind: "RAW"; rawOutput: unknown };
      capabilitiesOverride?: WorldCapabilities;
      postCompilePolicyOverride?: Policy;
      tamperPlan?: (plan: BuildPlan) => BuildPlan;
      expectedStage: PipelineStage;
      expectedCode: DomainError["code"];
      expectedMaxReads: number;
      expectedMaxLlmCalls: number;
    }>;

    const cases: readonly At02Case[] = [
      // 1. Input & format violations (fail before read & LLM)
      {
        name: "empty goal string",
        rawRequest: { ...baseRequest, goal: "   " },
        expectedStage: "REQUEST_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      {
        name: "inverted region",
        rawRequest: {
          ...baseRequest,
          region: { min: { x: 4, y: 0, z: 0 }, max: { x: 0, y: 3, z: 4 } },
        },
        expectedStage: "REQUEST_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      {
        name: "injected policy limit override on request",
        rawRequest: { ...baseRequest, maxChanges: 9999 },
        expectedStage: "REQUEST_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      {
        name: "injected authority flag on request",
        rawRequest: { ...baseRequest, approved: true },
        expectedStage: "REQUEST_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      // 2. Region & authority violations (fail before read & LLM)
      {
        name: "request outside policy region",
        rawRequest: {
          ...baseRequest,
          region: { min: { x: 100, y: 0, z: 0 }, max: { x: 101, y: 0, z: 0 } },
        },
        expectedStage: "OBSERVE_WORLD",
        expectedCode: "OUT_OF_BOUNDS",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      {
        name: "wrong worldId",
        rawRequest: { ...baseRequest, worldId: "forbidden-world" },
        expectedStage: "OBSERVE_WORLD",
        expectedCode: "FORBIDDEN",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      // 3. Scale violations (axis 17 & volume cap fail before read & LLM)
      {
        name: "axis 17 exceeds NFR-01",
        rawRequest: {
          ...baseRequest,
          region: { min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 0, z: 0 } },
        },
        rawPolicy: {
          ...policy,
          region: { min: { x: -32, y: -32, z: -32 }, max: { x: 32, y: 32, z: 32 } },
        },
        expectedStage: "OBSERVE_WORLD",
        expectedCode: "LIMIT_EXCEEDED",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      {
        name: "policy volume limit exceeded (100 > maxVolume 50)",
        rawPolicy: { ...policy, maxVolume: 50 },
        expectedStage: "OBSERVE_WORLD",
        expectedCode: "LIMIT_EXCEEDED",
        expectedMaxReads: 0,
        expectedMaxLlmCalls: 0,
      },
      // 4. Unsupported goal & malformed model output
      {
        name: "unsupported goal reported by MockLlmProvider",
        rawRequest: { ...baseRequest, goal: "몬스터를 소환하고 전투해줘." },
        llmSpec: {
          kind: "ERROR",
          error: createDomainError(
            "UNSUPPORTED",
            "Combat and entity spawning are out of scope",
            false,
          ),
        },
        expectedStage: "LLM_GENERATE_DESIGN",
        expectedCode: "UNSUPPORTED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "malformed raw LLM output rejected at LlmPort boundary",
        llmSpec: {
          kind: "RAW",
          rawOutput: {
            design: { schemaVersion: "99", region: null, target: "bad" },
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        },
        expectedStage: "LLM_GENERATE_DESIGN",
        expectedCode: "PROVIDER_ERROR",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      // 5. Non-destructive & block violations
      {
        name: "destructive build attempt (solid block in doorway)",
        initialBlocks: [{ position: { x: 2, y: 1, z: 0 }, block: MOCK_STONE_BLOCK }],
        llmSpec: { kind: "DESIGN", design: houseDesign },
        expectedStage: "COMPILE_BUILD_PLAN",
        expectedCode: "UNSUPPORTED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "solid replacement attempt (oak_planks on stone floor)",
        initialBlocks: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_OAK_PLANKS_BLOCK }],
        llmSpec: { kind: "DESIGN", design: houseDesign },
        expectedStage: "COMPILE_BUILD_PLAN",
        expectedCode: "UNSUPPORTED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "unallowed gravity block (minecraft:sand)",
        llmSpec: {
          kind: "DESIGN",
          design: {
            schemaVersion: SCHEMA_VERSION,
            region,
            target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:sand" }],
          },
        },
        expectedStage: "COMPILE_BUILD_PLAN",
        expectedCode: "UNSUPPORTED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "unallowed block outside policy (minecraft:diamond_block)",
        llmSpec: {
          kind: "DESIGN",
          design: {
            schemaVersion: SCHEMA_VERSION,
            region,
            target: [{ position: { x: 0, y: 0, z: 0 }, block: "minecraft:diamond_block" }],
          },
        },
        expectedStage: "COMPILE_BUILD_PLAN",
        expectedCode: "FORBIDDEN",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      // 6. Post-compile policy drift, adapter capability, and re-hashed tampering
      {
        name: "policy version changed before validation",
        llmSpec: { kind: "DESIGN", design: houseDesign },
        postCompilePolicyOverride: { ...policy, version: "policy-v2" },
        expectedStage: "POLICY_BUILD_VALIDATION",
        expectedCode: "POLICY_CHANGED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "unsupported adapter (placementWithoutSupport=false)",
        llmSpec: { kind: "DESIGN", design: houseDesign },
        capabilitiesOverride: {
          conditionalWrite: true,
          exclusiveEditing: true,
          placementWithoutSupport: false,
          readableBlocks: [...MOCK_READABLE_BLOCKS],
          writableBlocks: [...MOCK_WRITABLE_BLOCKS],
        },
        expectedStage: "POLICY_BUILD_VALIDATION",
        expectedCode: "UNSUPPORTED",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "re-hashed illegal plan with doorway air target deleted",
        llmSpec: { kind: "DESIGN", design: houseDesign },
        tamperPlan: (plan) =>
          rehashBuildPlan({
            ...plan,
            target: plan.target.filter((c) => positionKey(c.position) !== "2,1,0"),
          }),
        expectedStage: "POLICY_BUILD_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
      {
        name: "re-hashed illegal plan with operations order swapped",
        llmSpec: { kind: "DESIGN", design: houseDesign },
        tamperPlan: (plan) => {
          const [op0, op1, ...rest] = plan.operations;
          if (op0 === undefined || op1 === undefined) return plan;
          return rehashBuildPlan({ ...plan, operations: [op1, op0, ...rest] });
        },
        expectedStage: "POLICY_BUILD_VALIDATION",
        expectedCode: "INVALID_INPUT",
        expectedMaxReads: 1,
        expectedMaxLlmCalls: 1,
      },
    ];

    for (const c of cases) {
      const world = new MockWorldAdapter(
        c.initialBlocks !== undefined ? { initialWorlds: { [worldId]: c.initialBlocks } } : {},
      );
      const llm = new MockLlmProvider({
        responses:
          c.llmSpec === undefined
            ? [
                {
                  kind: "DESIGN",
                  design: houseDesign,
                  usage: { inputTokens: 100, outputTokens: 100 },
                },
              ]
            : c.llmSpec.kind === "DESIGN"
              ? [
                  {
                    kind: "DESIGN",
                    design: c.llmSpec.design,
                    usage: { inputTokens: 100, outputTokens: 100 },
                  },
                ]
              : c.llmSpec.kind === "ERROR"
                ? [{ kind: "ERROR", error: c.llmSpec.error }]
                : [{ kind: "RAW_UNTRUSTED_OUTPUT", rawOutput: c.llmSpec.rawOutput }],
      });

      const outcome = await runM1PlanningPipeline({
        taskId: `task-at02-${c.name}`,
        rawRequest: c.rawRequest ?? baseRequest,
        rawPolicy: c.rawPolicy ?? policy,
        world,
        llm,
        ...(c.capabilitiesOverride !== undefined
          ? { capabilitiesOverride: c.capabilitiesOverride }
          : {}),
        ...(c.postCompilePolicyOverride !== undefined
          ? { postCompilePolicyOverride: c.postCompilePolicyOverride }
          : {}),
        ...(c.tamperPlan !== undefined ? { tamperPlan: c.tamperPlan } : {}),
      });

      expect(outcome.ok, `AT-02 case "${c.name}" must fail`).toBe(false);
      if (!outcome.ok) {
        expect(outcome.failedStage, `stage for "${c.name}"`).toBe(c.expectedStage);
        expect(outcome.error.code, `code for "${c.name}"`).toBe(c.expectedCode);
        expect(outcome.readCalls, `reads for "${c.name}"`).toBeLessThanOrEqual(c.expectedMaxReads);
        expect(outcome.llmCalls, `llmCalls for "${c.name}"`).toBeLessThanOrEqual(
          c.expectedMaxLlmCalls,
        );
        expect(outcome.writeCalls, `writes for "${c.name}"`).toBe(0);
      }
      expect(world.control.getIssuedCount(), `adapter writes for "${c.name}"`).toBe(0);
    }
  });
});

describe("AT-06 integrated determinism: 10x identical taskId and 10x independent taskIds", () => {
  it("produces identical snapshotHash, planHash, operationIds, and projected state across 10 runs with shuffled inputs and timestamps", async () => {
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const baseDesign = createSmallHouseDesign();

    const outcomes: PipelineSuccess[] = [];
    for (let i = 0; i < 10; i += 1) {
      const clock = createTestClock(`2026-12-15T13:00:0${i}.000Z`);
      const world = new MockWorldAdapter({ clock });
      const shift = (i * 13) % baseDesign.target.length;
      const rotatedTarget = [
        ...baseDesign.target.slice(shift),
        ...baseDesign.target.slice(0, shift),
      ];
      const llm = new MockLlmProvider({
        responses: [
          {
            kind: "DESIGN",
            design: { ...baseDesign, target: rotatedTarget },
            usage: { inputTokens: 300, outputTokens: 200 },
          },
        ],
      });

      const res = await runM1PlanningPipeline({
        taskId: "task-at06-e2e-fixed",
        rawRequest: {
          goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
          worldId,
          region,
        },
        rawPolicy: policy,
        world,
        llm,
      });
      expect(res.ok).toBe(true);
      if (res.ok) outcomes.push(res);
    }

    expect(outcomes).toHaveLength(10);
    const ref = outcomes[0];
    expect(ref).toBeDefined();
    if (ref === undefined) return;
    for (const run of outcomes) {
      expect(run.snapshot.hash).toBe(ref.snapshot.hash);
      expect(run.plan.hash).toBe(ref.plan.hash);
      expect(run.plan.operations).toEqual(ref.plan.operations);
      expect(run.plan.target).toEqual(ref.plan.target);
      expect(run.report).toEqual(ref.report);
      expect(run.projectedFinalCells).toEqual(ref.projectedFinalCells);
      expect(run.writeCalls).toBe(0);
    }
  });

  it("reuses 0 operationIds across 10 independent tasks (800 unique IDs) with identical structure and projected state", async () => {
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const design = createSmallHouseDesign();

    const seenOpIds = new Set<string>();
    const seenPlanHashes = new Set<string>();
    const runs: PipelineSuccess[] = [];

    for (let i = 1; i <= 10; i += 1) {
      const world = new MockWorldAdapter();
      const llm = new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 300, outputTokens: 200 } }],
      });
      const res = await runM1PlanningPipeline({
        taskId: `task-at06-e2e-indep-${i}`,
        rawRequest: {
          goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
          worldId,
          region,
        },
        rawPolicy: policy,
        world,
        llm,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      runs.push(res);
      seenPlanHashes.add(res.plan.hash);
      for (const op of res.plan.operations) {
        expect(seenOpIds.has(op.operationId)).toBe(false);
        seenOpIds.add(op.operationId);
      }
      expect(res.writeCalls).toBe(0);
    }

    expect(seenPlanHashes.size).toBe(10);
    expect(seenOpIds.size).toBe(800);

    const ref = runs[0];
    expect(ref).toBeDefined();
    if (ref === undefined) return;
    const stripId = (plan: BuildPlan) =>
      plan.operations.map(({ position, before, after }) => ({ position, before, after }));

    for (const run of runs) {
      expect(stripId(run.plan)).toEqual(stripId(ref.plan));
      expect(run.plan.target).toEqual(ref.plan.target);
      expect(run.projectedFinalCells).toEqual(ref.projectedFinalCells);
    }
  });
});

describe("AT-07 port swappability: 4 combinations of WorldPort x LlmPort without servers or API keys", () => {
  it("runs all 4 WorldPort x LlmPort combinations to identical logical plans and passes conformance cases on alternate ports", async () => {
    const worldId = "mock-world-1";
    const region = createSmallHouseRegion();
    const policy = createSmallHousePolicy({ worldId });
    const design = createSmallHouseDesign();
    const request: TaskRequest = {
      goal: "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      worldId,
      region,
    };

    const makeMockWorld = (): WorldPort => new MockWorldAdapter();
    const makeAltWorld = (): WorldPort => new AlternateInMemoryWorldPort();
    const makeMockLlm = (): LlmPort =>
      new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 250, outputTokens: 200 } }],
      });
    const makeAltLlm = (): LlmPort =>
      new AlternateStaticLlmPort(() =>
        ok({ design, usage: { inputTokens: 250, outputTokens: 200 } }),
      );

    const combinations: readonly Readonly<{
      name: string;
      world: WorldPort;
      llm: LlmPort;
    }>[] = [
      { name: "MockWorld + MockLlm", world: makeMockWorld(), llm: makeMockLlm() },
      { name: "AltWorld + MockLlm", world: makeAltWorld(), llm: makeMockLlm() },
      { name: "MockWorld + AltLlm", world: makeMockWorld(), llm: makeAltLlm() },
      { name: "AltWorld + AltLlm", world: makeAltWorld(), llm: makeAltLlm() },
    ];

    const results: PipelineSuccess[] = [];
    for (const combo of combinations) {
      const outcome = await runM1PlanningPipeline({
        taskId: "task-at07-swappable",
        rawRequest: request,
        rawPolicy: policy,
        world: combo.world,
        llm: combo.llm,
      });
      expect(outcome.ok, combo.name).toBe(true);
      if (outcome.ok) results.push(outcome);
    }

    expect(results).toHaveLength(4);
    const ref = results[0];
    expect(ref).toBeDefined();
    if (ref === undefined) return;
    for (const r of results) {
      expect(r.snapshot.hash).toBe(ref.snapshot.hash);
      expect(r.plan.hash).toBe(ref.plan.hash);
      expect(r.plan.operations).toEqual(ref.plan.operations);
      expect(r.plan.target).toEqual(ref.plan.target);
      expect(r.projectedFinalCells).toEqual(ref.projectedFinalCells);
      expect(r.writeCalls).toBe(0);
    }

    // Verify alternate ports also pass reusable conformance cases and propagate Result errors
    for (const tc of WORLD_PORT_CONFORMANCE_CASES) {
      await tc.run(new AlternateInMemoryWorldPort());
    }
    for (const tc of LLM_PORT_CONFORMANCE_CASES) {
      await tc.run(
        new AlternateStaticLlmPort((inp) =>
          ok({
            design: {
              schemaVersion: SCHEMA_VERSION,
              region: inp.worldState.region,
              target: [{ position: inp.worldState.region.min, block: MOCK_STONE_BLOCK }],
            },
            usage: { inputTokens: 50, outputTokens: 30 },
          }),
        ),
      );
    }

    const worldErrOutcome = await runM1PlanningPipeline({
      taskId: "task-at07-world-err",
      rawRequest: request,
      rawPolicy: policy,
      world: new AlternateInMemoryWorldPort({
        failRead: createDomainError("WORLD_UNAVAILABLE", "alternate adapter offline", true),
      }),
      llm: makeAltLlm(),
    });
    expect(worldErrOutcome.ok).toBe(false);
    if (!worldErrOutcome.ok) {
      expect(worldErrOutcome.error.code).toBe("WORLD_UNAVAILABLE");
      expect(worldErrOutcome.llmCalls).toBe(0);
      expect(worldErrOutcome.writeCalls).toBe(0);
    }

    const llmErrOutcome = await runM1PlanningPipeline({
      taskId: "task-at07-llm-err",
      rawRequest: request,
      rawPolicy: policy,
      world: makeAltWorld(),
      llm: new AlternateStaticLlmPort(() =>
        errFrom("PROVIDER_ERROR", "alternate provider failure", true),
      ),
    });
    expect(llmErrOutcome.ok).toBe(false);
    if (!llmErrOutcome.ok) {
      expect(llmErrOutcome.error.code).toBe("PROVIDER_ERROR");
      expect(llmErrOutcome.writeCalls).toBe(0);
    }
  });
});

describe("NFR-01 end-to-end scale boundary verification across world-engine, voxel-engine, and build-engine", () => {
  it("enforces axis 15/16/17, volume 4096 and independent policy maxVolume 999/1000, changes 512/513, and huge coordinates", async () => {
    const worldId = "mock-world-1";
    const widePolicy: Policy = {
      version: "policy-v1",
      worldId,
      region: {
        min: { x: -1_000_000_000, y: -1_000_000_000, z: -1_000_000_000 },
        max: { x: 1_000_000_000, y: 1_000_000_000, z: 1_000_000_000 },
      },
      allowedBlocks: [MOCK_STONE_BLOCK, MOCK_OAK_PLANKS_BLOCK],
      maxAxis: 16,
      maxVolume: 4096,
      maxChanges: 512,
      maxExecutionMs: 120_000,
      maxCallMs: 10_000,
      maxModelCalls: 2,
      maxTokens: 8_000,
    };

    // Huge safe-integer coordinates -> rejected at observeWorld with 0 reads & 0 LLM calls
    const hugeRes = await runM1PlanningPipeline({
      taskId: "task-nfr-huge",
      rawRequest: {
        goal: "Huge region",
        worldId,
        region: {
          min: { x: -1_000_000_000, y: 0, z: 0 },
          max: { x: 1_000_000_000, y: 0, z: 0 },
        },
      },
      rawPolicy: widePolicy,
      world: new MockWorldAdapter(),
      llm: new MockLlmProvider(),
    });
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.failedStage).toBe("OBSERVE_WORLD");
      expect(hugeRes.error.code).toBe("LIMIT_EXCEEDED");
      expect(hugeRes.readCalls).toBe(0);
      expect(hugeRes.llmCalls).toBe(0);
      expect(hugeRes.writeCalls).toBe(0);
    }

    // Large region (16x16x16 = 4,096 cells) with 512 actual changes -> PASS; 513 changes -> FAIL
    const maxRegion: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } };
    const allCoords: Cell[] = [];
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        for (let z = 0; z < 16; z += 1) {
          allCoords.push({ position: { x, y, z }, block: MOCK_AIR_BLOCK });
        }
      }
    }

    const design512: Design = {
      schemaVersion: SCHEMA_VERSION,
      region: maxRegion,
      target: allCoords.map((c, idx) => ({
        position: c.position,
        block: idx < 512 ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK,
      })),
    };
    const res512 = await runM1PlanningPipeline({
      taskId: "task-nfr-4096-512",
      rawRequest: { goal: "4096 region with 512 changes", worldId, region: maxRegion },
      rawPolicy: widePolicy,
      world: new MockWorldAdapter(),
      llm: new MockLlmProvider({
        responses: [
          { kind: "DESIGN", design: design512, usage: { inputTokens: 500, outputTokens: 500 } },
        ],
      }),
    });
    expect(res512.ok).toBe(true);
    if (res512.ok) {
      expect(res512.report.regionVolume).toBe(4096);
      expect(res512.report.targetCount).toBe(4096);
      expect(res512.report.operationCount).toBe(512);
      expect(res512.writeCalls).toBe(0);
    }

    const design513: Design = {
      schemaVersion: SCHEMA_VERSION,
      region: maxRegion,
      target: allCoords.map((c, idx) => ({
        position: c.position,
        block: idx < 513 ? MOCK_STONE_BLOCK : MOCK_AIR_BLOCK,
      })),
    };
    const res513 = await runM1PlanningPipeline({
      taskId: "task-nfr-4096-513",
      rawRequest: { goal: "4096 region with 513 changes", worldId, region: maxRegion },
      rawPolicy: widePolicy,
      world: new MockWorldAdapter(),
      llm: new MockLlmProvider({
        responses: [
          { kind: "DESIGN", design: design513, usage: { inputTokens: 500, outputTokens: 500 } },
        ],
      }),
    });
    expect(res513.ok).toBe(false);
    if (!res513.ok) {
      expect(res513.failedStage).toBe("COMPILE_BUILD_PLAN");
      expect(res513.error.code).toBe("LIMIT_EXCEEDED");
      expect(res513.writeCalls).toBe(0);
    }

    // Independent volume check (10x10x10 = 1,000, axes <= 16): maxVolume 1000 PASS vs 999 FAIL
    const vol1000Region: Region = { min: { x: 0, y: 0, z: 0 }, max: { x: 9, y: 9, z: 9 } };
    const singleTargetDesign: Design = {
      schemaVersion: SCHEMA_VERSION,
      region: vol1000Region,
      target: [{ position: { x: 0, y: 0, z: 0 }, block: MOCK_STONE_BLOCK }],
    };

    const volPass = await runM1PlanningPipeline({
      taskId: "task-nfr-vol-1000-ok",
      rawRequest: { goal: "1000 volume ok", worldId, region: vol1000Region },
      rawPolicy: { ...widePolicy, maxVolume: 1000 },
      world: new MockWorldAdapter(),
      llm: new MockLlmProvider({
        responses: [
          {
            kind: "DESIGN",
            design: singleTargetDesign,
            usage: { inputTokens: 100, outputTokens: 50 },
          },
        ],
      }),
    });
    expect(volPass.ok).toBe(true);

    const volFail = await runM1PlanningPipeline({
      taskId: "task-nfr-vol-999-fail",
      rawRequest: { goal: "1000 volume exceeds 999", worldId, region: vol1000Region },
      rawPolicy: { ...widePolicy, maxVolume: 999 },
      world: new MockWorldAdapter(),
      llm: new MockLlmProvider(),
    });
    expect(volFail.ok).toBe(false);
    if (!volFail.ok) {
      expect(volFail.failedStage).toBe("OBSERVE_WORLD");
      expect(volFail.error.code).toBe("LIMIT_EXCEEDED");
      expect(volFail.readCalls).toBe(0);
      expect(volFail.llmCalls).toBe(0);
    }
  });
});
