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

// 공급자 문장을 인용하지 않는다. 한정된 한국어 질문 어휘에서 확인한 항목만 로컬 문장으로 조립한다.
function clarification(reason: string, policy: Policy) {
  const fallback = "추가 설계 정보가 필요합니다.";
  if (reason.length > 160 || /[^가-힣 ,·?？.]/u.test(reason)) return fallback;
  const words = reason
    .trim()
    .split(/[ ,·?？.]+/u)
    .filter(Boolean);
  const topics = new Set<string>();
  const dimension = /^(크기|치수|가로|세로|높이|폭|깊이)$/u;
  for (const word of words) {
    const stem = word.replace(/(?:에는|으로|에서|까지|의|과|와|을|를|이|가|에|은|는|로)$/u, "");
    if (dimension.test(word) || dimension.test(stem)) topics.add("size");
    else if (/^(재료|자재|블록)$/u.test(stem)) topics.add("material");
    else if (/^(위치|배치|어디|장소)$/u.test(stem) || word === "배치할까요") topics.add("position");
    else if (/^(종류|유형|형태|모양|건축물|건물)$/u.test(stem)) topics.add("type");
    else if (/^(입구|출입구|문)$/u.test(stem)) topics.add("door");
    else if (
      !/^(돌과|돌|참나무|판자|중|원하는|어떤|어떻게|쓰고|할까요|만들까요|지을까요|알려|주시겠어요|주세요|알려주세요|필요합니다|필요해요|선택해|정할까요|인가요)$/u.test(
        word,
      )
    )
      return fallback;
  }
  const fields: string[] = [];
  if (topics.has("type")) fields.push("건축물의 종류와 형태");
  if (topics.has("size")) fields.push("크기(가로, 세로, 높이)");
  if (topics.has("material")) {
    const choices =
      Array.isArray(policy?.allowedBlocks) &&
      policy.allowedBlocks.includes("minecraft:stone") &&
      policy.allowedBlocks.includes("minecraft:oak_planks");
    fields.push(choices ? "재료(돌 또는 참나무 판자)" : "허용 목록에서 사용할 재료");
  }
  if (topics.has("door")) fields.push("출입구 위치");
  else if (topics.has("position")) fields.push("배치 위치");
  return fields.length ? "다음 항목을 알려 주시겠어요? " + fields.join(", ") + "." : fallback;
}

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
      wire.status === "NEEDS_INPUT"
        ? clarification(wire.reason, policy)
        : "지원하지 않는 설계입니다.",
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
