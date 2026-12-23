import { expect, it } from "vitest";
import Ajv from "ajv";
import { validateDesign } from "@voxelmind/shared";
import { validateProviderDesignOutput } from "@voxelmind/design-engine";
import { compileBuildPlan } from "@voxelmind/voxel-engine";
import { validateBuildPlanForPolicy } from "@voxelmind/build-engine";
import { designWireSchema, expandDesignResponse, parseWireResponse } from "@voxelmind/llm-provider";
import { air, stone, wood, v, zero, value } from "./wire-fixtures.js";

import { cases, sample } from "./eval-fixtures.js";
const schema = new Ajv().compile(designWireSchema());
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
