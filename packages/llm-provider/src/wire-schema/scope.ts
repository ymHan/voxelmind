import {
  AIR_BLOCK_ID,
  errFrom,
  isInitialSupportedBuildBlock,
  isRegionSubset,
  NFR01_DEFAULT_MAX_AXIS,
  NFR01_DEFAULT_MAX_VOLUME,
  NFR01_DEFAULT_MAX_CHANGES,
  ok,
  validateModelWorldState,
  validatePolicy,
  type ModelWorldState,
  type Policy,
} from "@voxelmind/shared";

// 신뢰된 정책 영역의 y 범위를 서비스에서 허용한 세계 높이로 사용한다.
export function checkScope(world: ModelWorldState, policy: Policy) {
  if (!Array.isArray(world?.exceptions) || world.exceptions.length > NFR01_DEFAULT_MAX_VOLUME)
    return errFrom("LIMIT_EXCEEDED", "압축 상태 크기를 초과했습니다.");
  const state = validateModelWorldState(world),
    trusted = validatePolicy(policy);
  if (!state.ok || !trusted.ok)
    return errFrom("INVALID_INPUT", "세계 상태 또는 정책이 잘못되었습니다.");
  const { region, worldId } = state.value;
  const p = trusted.value;
  if (worldId !== p.worldId || !isRegionSubset(region, p.region))
    return errFrom("OUT_OF_BOUNDS", "정책 영역을 벗어났습니다.");
  const length = (axis: "x" | "y" | "z") =>
    BigInt(region.max[axis]) - BigInt(region.min[axis]) + 1n;
  const dx = length("x"),
    dy = length("y"),
    dz = length("z");
  const axisMax = Math.min(NFR01_DEFAULT_MAX_AXIS, p.maxAxis);
  const maxVolume = Math.min(NFR01_DEFAULT_MAX_VOLUME, p.maxVolume);
  if (dx > axisMax || dy > axisMax || dz > axisMax || dx * dy * dz > maxVolume)
    return errFrom("LIMIT_EXCEEDED", "영역 크기가 한도를 초과했습니다.");
  const allowedBlocks = p.allowedBlocks.filter(isInitialSupportedBuildBlock).sort();
  return ok({
    state: state.value,
    allowed: new Set<string>([AIR_BLOCK_ID, ...allowedBlocks]),
    regionSize: { dx: Number(dx), dy: Number(dy), dz: Number(dz) },
    maxVolume,
    maxChanges: Math.min(NFR01_DEFAULT_MAX_CHANGES, p.maxChanges),
  });
}
