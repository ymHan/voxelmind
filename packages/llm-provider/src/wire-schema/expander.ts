import {
  AIR_BLOCK_ID,
  errFrom,
  isPositionInRegion,
  positionKey,
  sortCellsCanonical,
  validateDesign,
  DESIGN_SCHEMA_VERSION,
  type Cell,
  type Design,
  type ModelWorldState,
  type Policy,
  type Result,
} from "@voxelmind/shared";
import { MAX_EXPANSION_WRITES, type Primitive } from "./schema.js";
import { parseWireResponse } from "./validator.js";
import { checkScope } from "./scope.js";

const bounds = (p: Primitive) => (p.op === "set_cell" ? { from: p.position, to: p.position } : p);
const timeout = () => errFrom("TIMEOUT", "설계 확장 시간 상한을 초과했습니다.");

export function expandDesignResponse(
  raw: string | Uint8Array,
  world: ModelWorldState,
  policy: Policy,
): Result<Design> {
  const response = parseWireResponse(raw);
  if (!response.ok) return response;
  const wire = response.value;
  if (wire.status !== "OK")
    return errFrom(
      wire.status,
      wire.status === "NEEDS_INPUT" ? "추가 설계 정보가 필요합니다." : "지원하지 않는 설계입니다.",
    );
  const scope = checkScope(world, policy);
  if (!scope.ok) return scope;
  const { state, allowed, regionSize, maxVolume, maxChanges } = scope.value;
  const { region } = state;
  const deadline = performance.now() + 50;
  let visits = 0;
  for (const p of wire.primitives) {
    const { from, to } = bounds(p);
    if (!allowed.has(p.block)) return errFrom("FORBIDDEN", "정책에서 허용하지 않은 블록입니다.");
    if (to.x >= regionSize.dx || to.y >= regionSize.dy || to.z >= regionSize.dz)
      return errFrom("OUT_OF_BOUNDS", "명령이 요청 영역을 벗어났습니다.");
    // 축이 각각 1~16임을 확인한 뒤 외곽 명령도 내부 순회까지 포함해 계산한다.
    visits += (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1);
    if (visits > MAX_EXPANSION_WRITES)
      return errFrom("LIMIT_EXCEEDED", "누적 확장 상한을 초과했습니다.");
  }
  const cells = new Map<string, Cell>();
  const min = region.min;
  let count = 0;
  for (const p of wire.primitives) {
    const { from, to } = bounds(p);
    for (let y = from.y; y <= to.y; y++)
      for (let x = from.x; x <= to.x; x++)
        for (let z = from.z; z <= to.z; z++) {
          if (count++ % 128 === 0 && performance.now() > deadline) return timeout();
          const side = x === from.x || x === to.x || z === from.z || z === to.z;
          if (p.op === "walls_box" && !side) continue;
          if (p.op === "hollow_box" && !side && y !== from.y && y !== to.y) continue;
          const position = { x: min.x + x, y: min.y + y, z: min.z + z };
          if (
            !Object.values(position).every(Number.isSafeInteger) ||
            !isPositionInRegion(position, region)
          )
            return errFrom("OUT_OF_BOUNDS", "절대 좌표 변환에 실패했습니다.");
          cells.set(positionKey(position), { position, block: p.block });
          if (cells.size > maxVolume) return errFrom("LIMIT_EXCEEDED", "목표 셀 수 초과");
        }
  }
  const existing = new Map(state.exceptions.map((c) => [positionKey(c.position), c.block]));
  let changes = 0;
  for (const [key, cell] of cells) {
    const before = existing.get(key) ?? state.defaultBlock;
    if (before === cell.block) continue;
    if (before !== AIR_BLOCK_ID) return errFrom("UNSUPPORTED", "기존 고체를 변경할 수 없습니다.");
    if (++changes > maxChanges) return errFrom("LIMIT_EXCEEDED", "실제 변경 수 초과");
  }
  const design = validateDesign({
    schemaVersion: DESIGN_SCHEMA_VERSION,
    region,
    target: sortCellsCanonical([...cells.values()]),
  });
  return performance.now() > deadline ? timeout() : design;
}
