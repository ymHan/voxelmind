import { expect, it } from "vitest";
import Ajv from "ajv";
import { computeSnapshotHash, validateDesign, type Cell, type Vec3 } from "@voxelmind/shared";
import {
  encodeSnapshotToModelWorldState,
  validateProviderDesignOutput,
} from "@voxelmind/design-engine";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { designWireSchema, expandDesignResponse, parseWireResponse } from "@voxelmind/llm-provider";
import { air, stone, wood, v, zero, box, wire, scope, value } from "./wire-fixtures.js";

const schema = new Ajv().compile(designWireSchema());
const cases = [
  {
    id: "EVAL-N01",
    size: [5, 4, 5],
    floor: 25,
    timber: 55,
    empty: 20,
    changes: 80,
    door: [v(2, 1, 0), v(2, 2, 0)],
  },
  {
    id: "EVAL-N02",
    size: [7, 5, 7],
    floor: 49,
    timber: 119,
    empty: 77,
    changes: 168,
    door: [v(3, 1, 0), v(3, 2, 0)],
  },
  {
    id: "EVAL-N03",
    size: [6, 4, 4],
    floor: 76,
    timber: 0,
    empty: 20,
    changes: 76,
    door: [v(5, 1, 1), v(5, 2, 2)],
  },
] as const;
function sample(example: (typeof cases)[number], origin: Vec3, existing: string = air) {
  const {
    size: [dx, dy, dz],
    door,
    id,
  } = example;
  const absolute = (x: number, y: number, z: number) => v(x + origin.x, y + origin.y, z + origin.z);
  const { policy } = scope(absolute(dx - 1, dy - 1, dz - 1), origin);
  const { region, worldId } = policy;
  const cells: Cell[] = [];
  for (let y = 0; y < dy; y++)
    for (let x = 0; x < dx; x++)
      for (let z = 0; z < dz; z++) {
        cells.push({ position: absolute(x, y, z), block: y === 0 ? existing : air });
      }
  const snapshot = {
    region,
    worldId,
    cells,
    observedAt: "2026-12-23T00:00:00Z",
    hash: computeSnapshotHash({ region, worldId, cells }),
  };
  const wall = id === "EVAL-N03" ? stone : wood;
  const raw = wire(
    box("fill_box", zero, v(dx - 1, 0, dz - 1)),
    box("walls_box", v(0, 1, 0), v(dx - 1, dy - 2, dz - 1), wall),
    box("fill_box", v(1, 1, 1), v(dx - 2, dy - 2, dz - 2), air),
    box("fill_box", door[0], door[1], air),
    box("fill_box", v(0, dy - 1, 0), v(dx - 1, dy - 1, dz - 1), wall),
  );
  const state = value(encodeSnapshotToModelWorldState(snapshot));
  return { snapshot, policy, raw, state };
}

for (const example of cases)
  it(example.id + " 재료, 내부, 출입구 및 비승인 계획을 독립 검증한다", () => {
    const {
      id,
      size: [dx, dy, dz],
    } = example;
    const origin = id === "EVAL-N01" ? zero : v(-32, -4, -18);
    const { snapshot, policy, raw, state } = sample(example, origin);
    expect(schema(JSON.parse(raw))).toBe(true);
    expect(parseWireResponse(raw).ok).toBe(true);
    const design = value(expandDesignResponse(raw, state, policy));
    expect(value(expandDesignResponse(raw, state, policy))).toEqual(design);
    expect(validateDesign(design).ok).toBe(true);
    const { region, worldId } = policy;
    value(
      validateProviderDesignOutput(
        { design, usage: { inputTokens: 1000, outputTokens: 600 } },
        { region, remainingTokens: 8000 },
      ),
    );
    const plan = value(compileBuildPlan({ taskId: id, design, snapshot, policy }));
    const report = value(
      validateBuildPlanForPolicy({
        expectedTaskId: id,
        request: { goal: "집", region, worldId },
        design,
        snapshot,
        plan,
        policy,
        capabilities: {
          conditionalWrite: true,
          exclusiveEditing: false,
          placementWithoutSupport: true,
          readableBlocks: [air, stone, wood],
          writableBlocks: [stone, wood],
        },
      }),
    );
    expect(report).toMatchObject({
      authorized: false,
      targetCount: dx * dy * dz,
      operationCount: example.changes,
    });
    expect(plan.target).toEqual(design.target);
    const count = (block: string) => design.target.filter((c) => c.block === block).length;
    expect([count(stone), count(wood), count(air)]).toEqual([
      example.floor,
      example.timber,
      example.empty,
    ]);
    for (const { position, block } of design.target) {
      const x = position.x - origin.x,
        y = position.y - origin.y,
        z = position.z - origin.z;
      const door =
        (y === 1 || y === 2) &&
        (id === "EVAL-N03" ? x === 5 && (z === 1 || z === 2) : z === 0 && x === Math.floor(dx / 2));
      const interior = x > 0 && x < dx - 1 && z > 0 && z < dz - 1 && y > 0 && y < dy - 1;
      const expected = door || interior ? air : y === 0 || id === "EVAL-N03" ? stone : wood;
      expect(block).toBe(expected);
    }
  });

it("기존 돌 바닥은 100셀 목표에 남고 55개만 변경한다", () => {
  const { snapshot, policy, raw, state } = sample(cases[0], zero, stone);
  const design = value(expandDesignResponse(raw, state, policy));
  const plan = value(compileBuildPlan({ taskId: "existing", design, snapshot, policy }));
  expect(plan.target).toHaveLength(100);
  expect(plan.operations).toHaveLength(55);
});
it("확장기와 기존 컴파일러 양쪽에서 고체 교체를 거절한다", () => {
  const { snapshot, policy, raw, state } = sample(cases[0], zero, wood);
  expect(expandDesignResponse(raw, state, policy)).toMatchObject({
    ok: false,
    error: { code: "UNSUPPORTED" },
  });
  const design = value(
    expandDesignResponse(raw, { ...state, exceptions: [], defaultBlock: air }, policy),
  );
  expect(compileBuildPlan({ taskId: "existing", design, snapshot, policy })).toMatchObject({
    ok: false,
    error: { code: "UNSUPPORTED" },
  });
});
