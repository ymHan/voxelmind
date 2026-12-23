import { isDeepStrictEqual } from "node:util";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { designWireSchema } from "../../wire-schema/schema.js";

// v1에서 로컬 검증으로만 남길 조건의 정확한 형태다. 변경 시 재검토한다.
const localRules = {
  if: { properties: { status: { const: "OK" } } },
  then: {
    properties: { reason: { const: "" }, summary: { pattern: "\\S" }, primitives: { minItems: 1 } },
  },
  else: { properties: { reason: { pattern: "\\S" }, primitives: { maxItems: 0 } } },
};
const keywords = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "anyOf",
  "enum",
  "minimum",
  "maximum",
  "maxItems",
  "description",
  "$defs",
  "$ref",
]);

function supported(node: Record<string, unknown>, defs: object): boolean {
  if (Object.keys(node).some((k) => !keywords.has(k))) return false;
  if (
    node.type === "object" &&
    (node.additionalProperties !== false ||
      !isDeepStrictEqual(node.required, Object.keys(node.properties as object)))
  )
    return false;
  if (
    typeof node.$ref === "string" &&
    (!node.$ref.startsWith("#/$defs/") || !Object.hasOwn(defs, node.$ref.slice(8)))
  )
    return false;
  for (const group of [node.properties, node.$defs, node.anyOf]) {
    if (group && !Object.values(group).every((child) => supported(child, defs))) return false;
  }
  return !node.items || supported(node.items as Record<string, unknown>, defs);
}

export function openAISchema(
  source: unknown = designWireSchema(),
): Result<Record<string, unknown>> {
  const invalid = () => errFrom("UNSUPPORTED", "검토되지 않은 출력 스키마입니다.");
  const canonical = designWireSchema();
  if (!isDeepStrictEqual(source, canonical)) return invalid();
  // 호출자 객체를 복사하거나 수정하지 않고 독립적인 표준 정의에서 투영한다.
  const { if: condition, then, else: otherwise, ...schema } = canonical;
  if (
    !isDeepStrictEqual({ if: condition, then, else: otherwise }, localRules) ||
    schema.type !== "object" ||
    "anyOf" in schema ||
    !supported(schema, schema.$defs)
  )
    return invalid();
  return ok(schema);
}
