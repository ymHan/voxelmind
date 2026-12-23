import {
  AIR_BLOCK_ID,
  INITIAL_SUPPORTED_BUILD_BLOCKS,
  NFR01_DEFAULT_MAX_AXIS,
  type Vec3,
} from "@voxelmind/shared";

export const MAX_PRIMITIVES = 256;
export const MAX_EXPANSION_WRITES = 8192;
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const boxOps = ["fill_box", "hollow_box", "walls_box"] as const;
export type Primitive =
  | Readonly<{ op: (typeof boxOps)[number]; from: Vec3; to: Vec3; block: string }>
  | Readonly<{ op: "set_cell"; position: Vec3; block: string }>;
export type WireResponse =
  | Readonly<{ status: "OK"; reason: ""; summary: string; primitives: readonly Primitive[] }>
  | Readonly<{
      status: "NEEDS_INPUT" | "UNSUPPORTED";
      reason: string;
      summary: string;
      primitives: readonly [];
    }>;

function closed<T extends Record<string, unknown>>(properties: T) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
const coordinate = { type: "integer", minimum: 0, maximum: NFR01_DEFAULT_MAX_AXIS - 1 };
const point = { $ref: "#/$defs/point" };
const block = { $ref: "#/$defs/block" };
const box = closed({ op: { type: "string", enum: boxOps }, from: point, to: point, block });
const cell = closed({ op: { type: "string", enum: ["set_cell"] }, position: point, block });
const schema = {
  ...closed({
    status: { type: "string", enum: ["OK", "NEEDS_INPUT", "UNSUPPORTED"] },
    reason: { type: "string" },
    summary: { type: "string" },
    primitives: {
      type: "array",
      maxItems: MAX_PRIMITIVES,
      description: "배열 순서대로 적용하고 중첩 좌표는 마지막 명령을 따른다.",
      items: { anyOf: [box, cell] },
    },
  }),
  if: { properties: { status: { const: "OK" } } },
  then: {
    properties: { reason: { const: "" }, summary: { pattern: "\\S" }, primitives: { minItems: 1 } },
  },
  else: { properties: { reason: { pattern: "\\S" }, primitives: { maxItems: 0 } } },
  $defs: {
    point: closed({ x: coordinate, y: coordinate, z: coordinate }),
    block: { type: "string", enum: [AIR_BLOCK_ID, ...INITIAL_SUPPORTED_BUILD_BLOCKS] },
  },
};
export const responseKeys = schema.required;
export const boxKeys = box.required;
export const cellKeys = cell.required;

// 외부에서 스키마를 수정해도 후속 요청과 검증에 영향을 주지 않는다.
export function designWireSchema() {
  return structuredClone(schema);
}
