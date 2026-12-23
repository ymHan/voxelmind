import {
  AIR_BLOCK_ID,
  errFrom,
  isInitialSupportedBuildBlock,
  ok,
  validateBlockId,
  validateVec3,
  NFR01_DEFAULT_MAX_AXIS,
  type Result,
  type Vec3,
} from "@voxelmind/shared";
import {
  MAX_PRIMITIVES,
  MAX_RESPONSE_BYTES,
  boxKeys,
  boxOps,
  cellKeys,
  responseKeys,
  type Primitive,
  type WireResponse,
} from "./schema.js";

const invalid = () => errFrom("INVALID_INPUT", "구조화된 설계 응답 형식이 잘못되었습니다.");
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
function relative(p: Vec3) {
  return [p.x, p.y, p.z].every((n) => n >= 0 && n < NFR01_DEFAULT_MAX_AXIS);
}
function primitive(value: unknown): Result<Primitive> {
  const single =
    typeof value === "object" && value !== null && "op" in value && value.op === "set_cell";
  if (!exact(value, single ? cellKeys : boxKeys)) return invalid();
  const block = validateBlockId(value.block);
  if (!block.ok) return invalid();
  if (block.value !== AIR_BLOCK_ID && !isInitialSupportedBuildBlock(block.value))
    return errFrom("FORBIDDEN", "지원하지 않는 블록입니다.");
  const start = validateVec3(single ? value.position : value.from);
  if (!start.ok) return invalid();
  const from = start.value;
  if (!relative(from)) return errFrom("OUT_OF_BOUNDS", "상대 좌표 범위를 벗어났습니다.");
  if (single) return ok({ op: "set_cell", position: from, block: block.value });
  const op = boxOps.find((name) => name === value.op);
  const end = validateVec3(value.to);
  if (!op || !end.ok) return invalid();
  const to = end.value;
  if (!relative(to)) return errFrom("OUT_OF_BOUNDS", "상대 좌표 범위를 벗어났습니다.");
  if (from.x > to.x || from.y > to.y || from.z > to.z) return invalid();
  return ok({ op, from, to, block: block.value });
}

// 파싱 결과에서 사라지는 중복 키와 정수로 반올림되는 소수 표기를 원문에서 검사한다.
function canonicalTokens(text: string) {
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(
    /"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
  )) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (stack.length >= 4) return false;
      stack.push(new Set());
    } else if (token === "}" || token === "]") stack.pop();
    else if (token.endsWith(":")) {
      const keys = stack.at(-1);
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (!keys || keys.has(key)) return false;
      keys.add(key);
    } else if (!token.startsWith('"') && !/^-?\d+$/.test(token)) return false;
  }
  return true;
}

export function parseWireResponse(raw: string | Uint8Array): Result<WireResponse> {
  if (typeof raw !== "string" && !(raw instanceof Uint8Array)) return invalid();
  if ((typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength) > MAX_RESPONSE_BYTES)
    return errFrom("LIMIT_EXCEEDED", "설계 응답이 256 KiB를 초과합니다.");
  let value: unknown;
  try {
    const text =
      typeof raw === "string"
        ? raw
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    if (!text.isWellFormed()) return invalid();
    value = JSON.parse(text);
    if (!canonicalTokens(text)) return invalid();
  } catch {
    return invalid();
  }
  if (!exact(value, responseKeys)) return invalid();
  const { status, reason, summary, primitives } = value;
  if (typeof reason !== "string" || typeof summary !== "string" || !Array.isArray(primitives))
    return invalid();
  for (const field of [reason, summary]) {
    if (
      !field.isWellFormed() ||
      /(?:^|\s)\/(?:fill|setblock|execute|summon|op)\b|<script\b|\$\{/i.test(field)
    )
      return invalid();
  }
  if (status === "NEEDS_INPUT" || status === "UNSUPPORTED") {
    if (!reason.trim() || primitives.length) return invalid();
    return ok({ status, reason, summary, primitives: [] });
  }
  if (status !== "OK" || reason !== "" || !summary.trim() || !primitives.length) return invalid();
  if (primitives.length > MAX_PRIMITIVES)
    return errFrom("LIMIT_EXCEEDED", "명령 수 상한을 초과했습니다.");
  const result: Primitive[] = [];
  for (const item of primitives) {
    const checked = primitive(item);
    if (!checked.ok) return checked;
    result.push(checked.value);
  }
  return ok({ status, reason, summary, primitives: result });
}
