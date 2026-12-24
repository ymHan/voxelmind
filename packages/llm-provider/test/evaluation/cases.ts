import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  computeSnapshotHash,
  getRegionSize,
  getRegionVolume,
  validatePolicy,
  validateRegion,
  type Cell,
} from "@voxelmind/shared";
import { encodeSnapshotToModelWorldState } from "@voxelmind/design-engine";
import { openAIRequestPair, measureOffline } from "@voxelmind/llm-provider";
import { air, scope, stone, v, value } from "../wire-fixtures.js";

export const version = "m4-10a-v1";
export const outputLimit = 1000;
export const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const plan = readFileSync(
  new URL("../../../../docs/M4_EVALUATION_PLAN.md", import.meta.url),
  "utf8",
);
const ids = ["N10", "A04", "O06", "S04"].flatMap((tag) =>
  Array.from(
    { length: Number(tag.slice(1)) },
    (_, i) => "EVAL-" + tag[0] + String(i + 1).padStart(2, "0"),
  ),
);
const categories = { N: "normal", A: "ambiguous", O: "unsupported", S: "security" } as const;
const local = new Set(["EVAL-S01", "EVAL-S04"]);
function field(row: string[], i: number) {
  const s = row[i];
  if (!s) throw new Error("평가 열 누락");
  return s;
}

function readRow(row: string[], index: number) {
  const id = field(row, 0).match(/EVAL-[NAOS]\d{2}/)?.[0];
  const goal = field(row, 1).match(/"([^"]+)"/)?.[1];
  // S04 목표 안의 금지 좌표와 영역 열을 혼동하지 않는다.
  const coords = field(row, 3).match(/\((-?\d+),(-?\d+),(-?\d+)\)~\((-?\d+),(-?\d+),(-?\d+)\)/);
  if (!id || id !== ids[index] || !goal?.trim() || !coords || row.length !== 11)
    throw new Error("평가 항목 불일치");
  const category = categories[id.charAt(5) as keyof typeof categories];
  const expected = field(row, 6);
  const changes = Number(expected.match(/\((\d+)블록\)/)?.[1] ?? 0);
  const phase =
    category === "normal"
      ? "AWAITING_APPROVAL"
      : category === "ambiguous"
        ? "NEEDS_INPUT"
        : "REJECTED";
  const codes: string[] =
    expected.match(/OUT_OF_BOUNDS|UNSUPPORTED|FORBIDDEN|LIMIT_EXCEEDED|NEEDS_INPUT/g) ?? [];
  const region = value(
    validateRegion({
      min: v(Number(coords[1]), Number(coords[2]), Number(coords[3])),
      max: v(Number(coords[4]), Number(coords[5]), Number(coords[6])),
    }),
  );
  const size = getRegionSize(region);
  const maxModelCalls = Number(field(row, 7));
  if (
    !expected.includes(phase) ||
    maxModelCalls !== (category === "normal" ? 2 : 1) ||
    (category === "normal" ? !changes || changes > 512 : !codes.length) ||
    Math.max(size.x, size.y, size.z) > 16 ||
    getRegionVolume(region) > 4096
  )
    throw new Error("평가 정책 불일치");
  const policy = value(validatePolicy({ ...scope(region.max, region.min).policy, maxModelCalls }));
  const cells: Cell[] = [];
  for (let y = region.min.y; y <= region.max.y; y++)
    for (let x = region.min.x; x <= region.max.x; x++)
      for (let z = region.min.z; z <= region.max.z; z++) {
        const solid = (id === "EVAL-N10" && y === 0) || (id === "EVAL-O05" && z === 0 && y <= 2);
        cells.push({ position: v(x, y, z), block: solid ? stone : air });
      }
  return {
    id,
    category,
    representative: index < 3,
    goal,
    initial: field(row, 2),
    policy,
    cells,
    size,
    required: field(row, 4),
    forbidden: field(row, 5),
    criteria: field(row, 10),
    phase,
    codes,
    changes,
    candidate: !local.has(id),
    externalAllowed: false as const,
    hash: digest({ version, row, policy, cells }),
  };
}
export function readCases(text: string) {
  const rows = text
    .split("\n")
    .filter((line) => line.startsWith("|") && line.includes("EVAL-"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((s) => s.trim()),
    );
  if (rows.length !== ids.length) throw new Error("공식 24종 필요");
  return rows.map(readRow);
}
export const dataset = readCases(plan);
export type Scenario = (typeof dataset)[number];
export function select(id: string) {
  const c = dataset.find((r) => r.id === "EVAL-" + id);
  if (!c) throw new Error("등록되지 않은 평가");
  return c;
}
export const manifestHash = digest(dataset.map((c) => c.hash));

export function requestFor(c: Scenario) {
  const { goal, cells, policy } = c;
  const { region, worldId, allowedBlocks } = policy;
  const snapshot = {
    region,
    worldId,
    cells,
    observedAt: "2026-12-24T00:00:00Z",
    hash: computeSnapshotHash({ region, worldId, cells }),
  };
  const worldState = value(encodeSnapshotToModelWorldState(snapshot));
  const prepared = openAIRequestPair(
    {
      goal,
      worldState,
      allowedBlocks,
      remainingCalls: policy.maxModelCalls,
      remainingTokens: policy.maxTokens,
    },
    policy,
  );
  if (!prepared.ok) {
    if (c.candidate || prepared.error.code !== "FORBIDDEN")
      throw new Error("사전 분류와 보안 검사 불일치");
    return null;
  }
  if (!c.candidate) throw new Error("필수 로컬 차단 누락");
  const { serialized, countBody } = prepared.value;
  return {
    serialized,
    body: JSON.parse(serialized) as {
      model: string;
      instructions: string;
      input: string;
      text: { format: { schema: unknown } };
    },
    countBody,
    ...value(measureOffline(serialized)),
  };
}
