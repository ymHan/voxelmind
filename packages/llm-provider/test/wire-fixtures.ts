import type { ModelWorldState, Policy, Result } from "@voxelmind/shared";
export const air = "minecraft:air",
  stone = "minecraft:stone",
  wood = "minecraft:oak_planks";
export const v = (x: number, y: number, z: number) => ({ x, y, z });
export const zero = v(0, 0, 0);
export const box = (op: string, from = zero, to = v(2, 2, 2), block = stone) => ({
  op,
  from,
  to,
  block,
});
export const set = (position = zero, block = stone) => ({ op: "set_cell", position, block });
export const wire = (...primitives: unknown[]) =>
  JSON.stringify({ status: "OK", summary: "합성 집", reason: "", primitives });
export function scope(max = v(15, 15, 15), min = zero) {
  const region = { min, max };
  const worldId = "local-world-99";
  const state: ModelWorldState = {
    worldId,
    region,
    encoding: "default-exceptions-v1",
    defaultBlock: air,
    exceptions: [],
  };
  const policy: Policy = {
    region,
    worldId,
    allowedBlocks: [stone, wood],
    version: "test-policy",
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120000,
    maxCallMs: 10000,
    maxTokens: 8000,
    maxModelCalls: 2,
  };
  return { state, policy };
}
export function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + " " + result.error.message);
  return result.value;
}
