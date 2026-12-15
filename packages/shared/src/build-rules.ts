import { type BlockId } from "./primitives.js";

export const AIR_BLOCK_ID: BlockId = "minecraft:air";

export const INITIAL_SUPPORTED_BUILD_BLOCKS = ["minecraft:stone", "minecraft:oak_planks"] as const;

export type InitialSupportedBuildBlock = (typeof INITIAL_SUPPORTED_BUILD_BLOCKS)[number];

const INITIAL_SUPPORTED_BUILD_BLOCK_SET: ReadonlySet<BlockId> = new Set(
  INITIAL_SUPPORTED_BUILD_BLOCKS,
);

export const NFR01_DEFAULT_MAX_AXIS = 16;
export const NFR01_DEFAULT_MAX_VOLUME = 4096;
export const NFR01_DEFAULT_MAX_CHANGES = 512;

const UNSUPPORTED_DYNAMIC_BLOCKS: ReadonlySet<BlockId> = new Set([
  "minecraft:sand",
  "minecraft:red_sand",
  "minecraft:gravel",
  "minecraft:anvil",
  "minecraft:chipped_anvil",
  "minecraft:damaged_anvil",
  "minecraft:dragon_egg",
  "minecraft:water",
  "minecraft:lava",
  "minecraft:tnt",
  "minecraft:command_block",
  "minecraft:repeating_command_block",
  "minecraft:chain_command_block",
  "minecraft:redstone_wire",
  "minecraft:piston",
  "minecraft:sticky_piston",
  "minecraft:chest",
  "minecraft:trapped_chest",
  "minecraft:hopper",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:furnace",
  "minecraft:spawner",
]);

export function isInitialSupportedBuildBlock(block: BlockId): block is InitialSupportedBuildBlock {
  return INITIAL_SUPPORTED_BUILD_BLOCK_SET.has(block);
}

export function isUnsupportedDynamicBlock(block: BlockId): boolean {
  return UNSUPPORTED_DYNAMIC_BLOCKS.has(block) || block.endsWith("_concrete_powder");
}
