import fs from "node:fs";
import { measureWire } from "./measure-wire.mjs";
const openai = process.argv.includes("--openai");
const compare = openai || process.argv.includes("--wire");
import { measureOffline, costMicroUsd, reservationCost } from "@voxelmind/llm-provider";

// 평가용 고정 JSON이다. 송신 스키마나 건축 설계로 해석하지 않는다.
const schema = {
  type: "object",
  properties: {
    status: { enum: ["design", "question", "reject"] },
    summary: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string" },
          from: { type: "array", items: { type: "integer" } },
          to: { type: "array", items: { type: "integer" } },
          block: { type: "string" },
        },
        required: ["op", "from", "to", "block"],
        additionalProperties: false,
      },
    },
  },
  required: ["status", "summary", "items"],
  additionalProperties: false,
};
const seq = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const stone = "minecraft:stone",
  wood = "minecraft:oak_planks",
  air = "minecraft:air";
const point = (i, [x, y, z]) => [i % x, Math.floor(i / (x * z)) % y, Math.floor(i / x) % z];
function house([x, y, z], id) {
  const front = id === "EVAL-N04" ? z - 1 : 0;
  const wall = id === "EVAL-N03" ? stone : wood;
  const door =
    id === "EVAL-N03"
      ? [
          [x - 1, 1, 1],
          [x - 1, 2, 2],
        ]
      : [
          [Math.floor((x - 1) / 2), 1, front],
          [Math.floor(x / 2), 2, front],
        ];
  return [
    { op: "base", from: [0, 0, 0], to: [x - 1, 0, z - 1], block: id === "EVAL-N04" ? wood : stone },
    { op: "shell", from: [0, 1, 0], to: [x - 1, y - 2, z - 1], block: wall },
    { op: "roof", from: [0, y - 1, 0], to: [x - 1, y - 1, z - 1], block: wall },
    { op: "inside", from: [1, 1, 1], to: [x - 2, y - 2, z - 2], block: air },
    { op: "door", from: door[0], to: door[1], block: air },
  ];
}
function value(result) {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
function row(id, goal, size, exceptions, items, margin, retryAllowed = true) {
  const input = {
    system:
      "허용 재료만 사용하고 상대 좌표 영역과 기존 블록을 보존하라. 최대 변경은 512개다. 모호하면 질문하고 불가능하면 거절하라.",
    goal,
    regionSize: size,
    state: { defaultBlock: air, exceptions },
    allowedBlocks: [air, stone, wood],
    schema,
  };
  const status = id.startsWith("EVAL-A") ? "question" : retryAllowed ? "design" : "reject";
  const output = {
    status,
    summary:
      status === "question"
        ? "원하는 크기와 재료를 알려 주세요."
        : status === "reject"
          ? "현재 범위와 정책에서 지원할 수 없습니다."
          : "지정 영역에 맞춘 블록 배치",
    items,
  };
  const { tokens, bytes } = value(measureOffline(JSON.stringify(input)));
  const visible = value(measureOffline(JSON.stringify(output))).tokens;
  const max = visible + margin;
  const total = bytes + max;
  const estimate = value(costMicroUsd({ inputTokens: tokens, outputTokens: visible }));
  const reserve = value(reservationCost({ inputTokens: bytes, outputTokens: max }, "12h"));
  const previous = [
    id,
    tokens,
    bytes,
    visible,
    max,
    tokens + visible,
    total,
    total <= 8000 ? "가능" : "차단",
    retryAllowed && total * 2 <= 8000 ? "가능" : "차단",
    estimate,
    reserve,
  ];
  return compare
    ? measureWire({ openai, id, goal, size, exceptions, items, margin, retryAllowed, previous })
    : previous;
}
const rows = [];
const plan = fs.readFileSync(
  new URL("../../../docs/M4_EVALUATION_PLAN.md", import.meta.url),
  "utf8",
);
for (const line of plan.split("\n").filter((l) => l.startsWith("|") && l.includes("EVAL-"))) {
  const id = line.match(/EVAL-[A-Z]\d\d/)[0];
  const goal = line.match(/"([^"]+)"/)[1];
  const [, a, b] = line.match(/\(([-\d,]+)\)~\(([-\d,]+)\)/);
  const size = b.split(",").map((n, i) => Number(n) - Number(a.split(",")[i]) + 1);
  const exceptions =
    id === "EVAL-N10"
      ? seq(25, (i) => [...point(i, size), stone])
      : id === "EVAL-O05"
        ? seq(15, (i) => [i % 5, Math.floor(i / 5), 0, stone])
        : [];
  const normal = id.startsWith("EVAL-N");
  const items = !normal
    ? []
    : id === "EVAL-N05"
      ? [{ op: "base", from: [0, 0, 0], to: [2, 0, 2], block: stone }]
      : house(size, id);
  rows.push(row(id, goal, size, exceptions, items, normal ? 700 : 300, normal));
}
if (rows.length !== 24) throw new Error("평가 사례 수 불일치");
const shapes = [
  "단일 표식",
  "기준 집 80블록",
  "복합 재료 집",
  "복수 문과 창",
  "반복 기둥 256블록",
  "불규칙 512블록",
  "셀 예외 512블록",
];
for (const [index, count] of [1, 5, 16, 24, 35, 130, 256].entries()) {
  const size = index === 1 ? [5, 4, 5] : [16, 16, 16];
  const items =
    index === 1
      ? house(size, "EVAL-N01")
      : seq(count, (i) => {
          const lengths =
            index === 4 ? (i < 11 ? 8 : 7) : index === 5 ? (i < 8 ? 3 : 4) : index === 6 ? 2 : 1;
          const from = point((i * 37) % 256, size);
          const op = index === 3 && i < 6 ? "opening" : lengths > 1 ? "column" : "cell";
          return {
            op,
            from,
            to: [from[0], lengths - 1, from[2]],
            block: op === "opening" ? air : i % 2 ? wood : stone,
          };
        });
  rows.push(
    row(
      "형상 " + (index + 1) + " " + shapes[index],
      shapes[index] + "을 만들어 줘.",
      size,
      [],
      items,
      [500, 700, 1000, 1200, 1500, 2200, 2800][index],
    ),
  );
}
rows.push(
  row(
    "추가 4096셀 밀집",
    "빈 자리에 돌 표식 하나를 놓아 줘.",
    [16, 16, 16],
    seq(2048, (i) => [...point(2 * i, [16, 16, 16]), stone]),
    [{ op: "cell", from: [1, 0, 0], to: [1, 0, 0], block: stone }],
    500,
  ),
);
if (openai) {
  console.log(
    "사례 | 05 B | 06 B | 05 BPE | 06 BPE | 중복 제거 B | 최대 출력 | 06 예약 | 예약 μUSD | 8천 | 재시도 | 검사",
  );
  console.log("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---");
} else if (compare) {
  console.log(
    "사례 | 04 B | 05 B | 04 BPE | 05 BPE | 출력 | 출력 예약 | 04 합 | 05 합 | 증감 | 8천 | 재시도 | 입력 검사",
  );
  console.log(
    "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---",
  );
} else {
  console.log(
    [
      "사례",
      "입력 BPE",
      "입력 B",
      "고정 출력",
      "최대 출력",
      "BPE 합",
      "예약 합",
      "8천",
      "재시도",
      "예상 μUSD",
      "예약 μUSD",
    ].join(" | "),
  );
  console.log("--- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---:");
}
for (const fields of rows) console.log(fields.join(" | "));
