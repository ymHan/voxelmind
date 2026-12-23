import {
  serializeDesignRequest,
  openAIRequest,
  reservationCost,
  parseWireResponse,
  expandDesignResponse,
  measureOffline,
} from "@voxelmind/llm-provider";

const vec = ([x, y, z]) => ({ x, y, z });
function unwrap(result) {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

export function measureWire({
  openai,
  id,
  goal,
  size,
  exceptions,
  items,
  margin,
  retryAllowed,
  previous,
}) {
  const region = { min: vec([0, 0, 0]), max: vec(size.map((n) => n - 1)) };
  const worldId = "synthetic-evaluation";
  const allowedBlocks = ["minecraft:stone", "minecraft:oak_planks"];
  const worldState = {
    region,
    worldId,
    encoding: "default-exceptions-v1",
    defaultBlock: "minecraft:air",
    exceptions: exceptions.map(([x, y, z, block]) => ({ position: { x, y, z }, block })),
  };
  const policy = {
    version: "eval",
    worldId,
    region,
    allowedBlocks,
    maxAxis: 16,
    maxVolume: 4096,
    maxChanges: 512,
    maxExecutionMs: 120000,
    maxCallMs: 10000,
    maxModelCalls: 2,
    maxTokens: 8000,
  };
  const input = { goal, worldState, allowedBlocks, remainingCalls: 2, remainingTokens: 8000 };
  const serialized = serializeDesignRequest(input, policy);
  // 보안 시험 목표가 로컬에서 거절되면 같은 합성 사례의 길이만 비교한다.
  let text;
  if (serialized.ok) text = serialized.value;
  else {
    if (!["EVAL-S01", "EVAL-S04"].includes(id) || serialized.error.code !== "FORBIDDEN")
      throw new Error(id);
    const fixture = JSON.parse(unwrap(serializeDesignRequest({ ...input, goal: "평가" }, policy)));
    text = JSON.stringify({ ...fixture, goal });
  }
  const status = retryAllowed ? "OK" : id.startsWith("EVAL-A") ? "NEEDS_INPUT" : "UNSUPPORTED";
  const reason =
    status === "OK"
      ? ""
      : status === "NEEDS_INPUT"
        ? "원하는 크기와 재료를 알려 주세요."
        : "현재 범위와 정책에서 지원할 수 없습니다.";
  const primitives = items.map(({ op, from, to, block }) =>
    op === "cell" || op === "opening"
      ? { op: "set_cell", position: vec(from), block }
      : { op: op === "shell" ? "walls_box" : "fill_box", from: vec(from), to: vec(to), block },
  );
  const raw = JSON.stringify({
    status,
    reason,
    summary: retryAllowed ? "지정 영역에 맞춘 블록 배치" : "",
    primitives,
  });
  unwrap(parseWireResponse(raw));
  if (retryAllowed) unwrap(expandDesignResponse(raw, worldState, policy));
  const { tokens, bytes } = unwrap(measureOffline(text));
  const visible = unwrap(measureOffline(raw)).tokens;
  const max = visible + margin,
    total = bytes + max;
  if (openai) {
    const { body } = unwrap(
      openAIRequest(serialized.ok ? input : { ...input, goal: "평가" }, policy, max),
    );
    // 로컬 거절 두 행은 합성 목표 길이만 비교한다. SDK와 전송 경로를 호출하지 않는다.
    const fields = { ...JSON.parse(body.input), goal };
    const withInput = (value) => JSON.stringify({ ...body, input: JSON.stringify(value) });
    const final = unwrap(measureOffline(withInput(fields)));
    const duplicate = Buffer.byteLength(
      withInput({ ...fields, outputJsonSchema: body.text.format.schema }),
    );
    const reserved = final.bytes + max;
    const cost = unwrap(reservationCost({ inputTokens: final.bytes, outputTokens: max }, "12h"));
    return [
      id,
      bytes,
      final.bytes,
      tokens,
      final.tokens,
      duplicate - final.bytes,
      max,
      reserved,
      cost,
      reserved <= 8000 ? "가능" : "초과",
      serialized.ok && retryAllowed && reserved * 2 <= 8000 ? "가능" : "차단",
      serialized.ok ? "통과" : "로컬 거절",
    ];
  }
  return [
    id,
    previous[2],
    bytes,
    previous[1],
    tokens,
    visible,
    max,
    previous[6],
    total,
    total - previous[6],
    total <= 8000 ? "가능" : "초과",
    retryAllowed && 2 * total <= 8000 ? "가능" : "차단",
    serialized.ok ? "통과" : "로컬 거절",
  ];
}
