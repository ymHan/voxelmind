import {
  AIR_BLOCK_ID,
  DESIGN_SCHEMA_VERSION,
  errFrom,
  getRegionSize,
  ok,
  sortCellsCanonical,
  type BlockId,
  type Cell,
  type Design,
  type LlmGenerateDesignInput,
  type LlmGenerateDesignOutput,
  type LlmPort,
  type Result,
  type TokenUsage,
  type Vec3,
} from "@voxelmind/shared";

const HOUSE_WIDTH = 5;
const HOUSE_HEIGHT = 4;
const HOUSE_DEPTH = 5;

const UNSUPPORTED_GOAL_PATTERNS: readonly RegExp[] = [
  /\b(?:tnt|lava|water|command_block|redstone|destroy|delete|demolish|clear\s+all|nuke)\b/i,
  /(?:용암|물|명령\s*블록|파괴|철거|삭제|폭파)/,
];

const HOUSE_GOAL_PATTERNS: readonly RegExp[] = [
  /\b(?:house|cabin|cottage|shelter|home|hut|building|small\s+house)\b/i,
  /(?:집|주택|오두막|건축|지붕|바닥|벽)/,
];

const MARKER_GOAL_PATTERNS: readonly RegExp[] = [
  /\b(?:marker|plinth|sample\s+blocks?|test\s+blocks?)\b/i,
  /(?:표식|표지\s*블록|시험\s*블록|소형\s*블록)/,
];

export function buildSimulationSmallMarkerDesign(params: {
  region: Design["region"];
  primaryBlock: BlockId;
  secondaryBlock: BlockId;
}): Design {
  const { region, primaryBlock, secondaryBlock } = params;
  const cells: Cell[] = [];
  let idx = 0;
  for (let y = region.min.y; y <= region.max.y; y += 1) {
    for (let x = region.min.x; x <= region.max.x; x += 1) {
      for (let z = region.min.z; z <= region.max.z; z += 1) {
        cells.push({
          position: { x, y, z },
          block: idx % 2 === 0 ? primaryBlock : secondaryBlock,
        });
        idx += 1;
      }
    }
  }
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    region: {
      min: { ...region.min },
      max: { ...region.max },
    },
    target: sortCellsCanonical(cells),
  };
}

/**
 * Generates the canonical deterministic 5x4x5 small house design anchored at `origin`:
 * - 25 floor cells: `floorBlock` (default `minecraft:stone`) at y = 0
 * - 30 wall cells: `wallBlock` (default `minecraft:oak_planks`) at y = 1..2 perimeter,
 *   with a 1x2 front doorway (minecraft:air) at (x = 2, y = 1..2, z = 0)
 * - 18 interior air cells at y = 1..2, x = 1..3, z = 1..3
 * - 25 roof cells: `wallBlock` at y = 3
 * Total = 100 explicit cells (80 solid + 20 explicit air).
 */
export function buildSimulationSmallHouseDesign(params: {
  origin: Vec3;
  region: Design["region"];
  floorBlock: BlockId;
  wallBlock: BlockId;
}): Design {
  const { origin, region, floorBlock, wallBlock } = params;
  const cells: Cell[] = [];

  for (let dy = 0; dy < HOUSE_HEIGHT; dy += 1) {
    for (let dx = 0; dx < HOUSE_WIDTH; dx += 1) {
      for (let dz = 0; dz < HOUSE_DEPTH; dz += 1) {
        const position: Vec3 = {
          x: origin.x + dx,
          y: origin.y + dy,
          z: origin.z + dz,
        };

        let block: BlockId;
        if (dy === 0) {
          block = floorBlock;
        } else if (dy === HOUSE_HEIGHT - 1) {
          block = wallBlock;
        } else {
          const isPerimeter =
            dx === 0 || dx === HOUSE_WIDTH - 1 || dz === 0 || dz === HOUSE_DEPTH - 1;
          const isDoorway = dx === 2 && dz === 0 && (dy === 1 || dy === 2);
          if (isDoorway || !isPerimeter) {
            block = AIR_BLOCK_ID;
          } else {
            block = wallBlock;
          }
        }

        cells.push({ position, block });
      }
    }
  }

  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    region: {
      min: { ...region.min },
      max: { ...region.max },
    },
    target: sortCellsCanonical(cells),
  };
}

function estimateSimulationTokens(input: LlmGenerateDesignInput): TokenUsage {
  const goalTokens = Math.max(12, Math.ceil(input.goal.length / 3));
  const stateTokens = 80 + input.worldState.exceptions.length * 6;
  const inputTokens = 160 + goalTokens + stateTokens;
  const outputTokens = 240;
  return { inputTokens, outputTokens };
}

/**
 * Lightweight deterministic local simulation LlmPort (M2 11).
 *
 * - Makes ZERO external network/LLM API calls
 * - Standalone production implementation with zero test-only package dependencies
 * - Supports the deterministic 5x4x5 small house reference design within the requested region
 * - Strictly honors remainingCalls and remainingTokens budgets (NFR-03)
 * - Clearly rejects unsupported requests or undersized regions
 */
export class SimulationLlmAdapter implements LlmPort {
  async generateDesign(input: LlmGenerateDesignInput): Promise<Result<LlmGenerateDesignOutput>> {
    if (input.signal.aborted) {
      return errFrom("CANCELLED", "Simulation design generation cancelled");
    }

    if (input.remainingCalls < 1) {
      return errFrom("LIMIT_EXCEEDED", "Model call budget exhausted (remainingCalls < 1)");
    }

    const estimatedUsage = estimateSimulationTokens(input);
    const totalNeeded = estimatedUsage.inputTokens + estimatedUsage.outputTokens;
    if (totalNeeded > input.remainingTokens) {
      return errFrom(
        "LIMIT_EXCEEDED",
        `Simulation design request (${totalNeeded} tokens) exceeds remaining token budget (${input.remainingTokens})`,
      );
    }

    const goal = input.goal.trim();
    if (goal.length === 0) {
      return errFrom("NEEDS_INPUT", "Architectural goal description cannot be empty");
    }

    for (const pat of UNSUPPORTED_GOAL_PATTERNS) {
      if (pat.test(goal)) {
        return errFrom(
          "UNSUPPORTED",
          "Local simulation profile only supports non-destructive solid house construction (destructive or dynamic blocks are unsupported)",
        );
      }
    }

    const isMarkerGoal = MARKER_GOAL_PATTERNS.some((pat) => pat.test(goal));
    const isHouseGoal = HOUSE_GOAL_PATTERNS.some((pat) => pat.test(goal));
    if (!isHouseGoal && !isMarkerGoal) {
      return errFrom(
        "NEEDS_INPUT",
        "Local simulation model currently supports deterministic 5x4x5 small house or 1..4-block marker goals (e.g., '작은 집을 지어줘' / '돌 표식 블록'); external LLM is not connected in M3",
      );
    }

    const size = getRegionSize(input.worldState.region);
    if (isMarkerGoal && !isHouseGoal) {
      const volume = size.x * size.y * size.z;
      if (volume < 1 || volume > 4) {
        return errFrom(
          "NEEDS_INPUT",
          `Small marker goal requires a bounded 1..4 cell region (requested volume=${volume})`,
        );
      }
      const allowed = new Set<BlockId>(input.allowedBlocks);
      const primaryBlock: BlockId | undefined = allowed.has("minecraft:stone")
        ? "minecraft:stone"
        : input.allowedBlocks[0];
      const secondaryBlock: BlockId | undefined = allowed.has("minecraft:oak_planks")
        ? "minecraft:oak_planks"
        : primaryBlock;
      if (primaryBlock === undefined || secondaryBlock === undefined) {
        return errFrom("UNSUPPORTED", "No allowed non-air solid blocks available for design");
      }
      const design = buildSimulationSmallMarkerDesign({
        region: input.worldState.region,
        primaryBlock,
        secondaryBlock,
      });
      return ok({ design, usage: estimatedUsage });
    }

    if (size.x < HOUSE_WIDTH || size.y < HOUSE_HEIGHT || size.z < HOUSE_DEPTH) {
      return errFrom(
        "NEEDS_INPUT",
        `Requested region size (${size.x}x${size.y}x${size.z}) is smaller than the minimum 5x4x5 simulation house footprint`,
      );
    }

    const allowed = new Set<BlockId>(input.allowedBlocks);
    const floorBlock: BlockId | undefined = allowed.has("minecraft:stone")
      ? "minecraft:stone"
      : input.allowedBlocks[0];
    const wallBlock: BlockId | undefined = allowed.has("minecraft:oak_planks")
      ? "minecraft:oak_planks"
      : floorBlock;

    if (floorBlock === undefined || wallBlock === undefined) {
      return errFrom("FORBIDDEN", "No allowed solid blocks are available in policy");
    }

    const design = buildSimulationSmallHouseDesign({
      origin: input.worldState.region.min,
      region: input.worldState.region,
      floorBlock,
      wallBlock,
    });

    return ok({
      design,
      usage: estimatedUsage,
    });
  }
}
