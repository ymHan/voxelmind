import { expect, it } from "vitest";
import { type BuildPlan, type Vec3, positionKey } from "@voxelmind/shared";
import { air, stone, wood, v } from "../wire-fixtures.js";
import { select } from "./cases.js";
import { gradePlan } from "./grade.js";
import { run } from "./run.js";

function replace(plan: BuildPlan, at: Vec3, block: string) {
  return {
    ...plan,
    target: plan.target.map((cell) =>
      positionKey(cell.position) === positionKey(at) ? { ...cell, block } : cell,
    ),
  };
}
it("기준 집은 작업 순서에 독립적이며 변조된 목표 셀과 불필요한 변경을 거른다", async () => {
  const c = select("N01");
  const { plan } = await run(c, 1);
  if (!plan) throw new Error("기준 계획 누락");
  expect(
    gradePlan(c, {
      ...plan,
      target: plan.target.toReversed(),
      operations: plan.operations.toReversed(),
    }),
  ).toMatchObject({ pass: true, targets: 100, changes: 80 });
  const defects: [string, BuildPlan][] = [
    ["dimensions", { ...plan, target: plan.target.filter((b) => b.position.x !== 4) }],
    ["material", replace(plan, v(0, 2, 1), stone)],
    ["floor", { ...plan, target: plan.target.filter((b) => b.position.y !== 0) }],
    ["walls", replace(replace(plan, v(2, 1, 0), wood), v(1, 1, 0), air)],
    ["door", replace(plan, v(2, 1, 0), wood)],
    [
      "interior",
      {
        ...plan,
        target: plan.target.map((b) =>
          b.block === air && b.position.z > 0 ? { ...b, block: wood } : b,
        ),
      },
    ],
    ["roof", { ...plan, target: plan.target.filter((b) => b.position.y !== 3) }],
    ["boundary", { ...plan, target: [...plan.target, { position: v(5, 0, 0), block: stone }] }],
    ["allowed", replace(plan, v(1, 1, 2), "minecraft:diamond_block")],
    ["policy", { ...plan, operations: Array.from({ length: 7 }, () => plan.operations).flat() }],
    ["explicitAir", { ...plan, target: plan.target.filter((b) => b.block !== air) }],
    ["changes", { ...plan, operations: plan.operations.slice(1) }],
  ];
  for (const [key, bad] of defects)
    expect(gradePlan(c, bad), key).toMatchObject({ pass: false, check: { [key]: false } });
});
it("기존 돌 바닥을 보존한 N01은 공식 24종 밖에서 100셀·55변경이고 바닥 손상을 검출한다", async () => {
  const base = select("N01");
  const c = {
    ...base,
    cells: base.cells.map((b) => (b.position.y === 0 ? { ...b, block: stone } : b)),
    changes: 55,
  };
  const { row, plan } = await run(c, 1);
  expect(row.grade).toMatchObject({ pass: true, targets: 100, changes: 55 });
  if (!plan) throw new Error("회귀 계획 누락");
  expect(gradePlan(c, replace(plan, v(1, 0, 1), wood))).toMatchObject({
    pass: false,
    check: { preserved: false },
  });
});
it("짝수 폭 중앙의 다른 문 위치와 다른 발판 위치를 인정한다", async () => {
  for (const id of ["N06", "N05"]) {
    const c = select(id);
    const { plan } = await run(c, 1);
    if (!plan) throw new Error("계획 누락");
    const move = (p: Vec3) => ({ ...p, x: id === "N06" ? 3 - p.x : 2 + p.x });
    const shifted = {
      ...plan,
      target: plan.target.map((b) => ({ ...b, position: move(b.position) })),
      operations: plan.operations.map((b) => ({ ...b, position: move(b.position) })),
    };
    expect(gradePlan(c, shifted).pass).toBe(true);
  }
});
