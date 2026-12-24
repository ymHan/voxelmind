import { expect, it, vi } from "vitest";
import Ajv from "ajv";
import {
  designWireSchema,
  expandDesignResponse,
  parseWireResponse,
  serializeDesignRequest,
  MAX_RESPONSE_BYTES,
} from "@voxelmind/llm-provider";
import { air, stone, wood, v, zero, box, set, wire, scope, value } from "./wire-fixtures.js";
const { state, policy } = scope();
const expand = (...items: unknown[]) => expandDesignResponse(wire(...items), state, policy);
const schema = new Ajv().compile(designWireSchema());
const valid = { status: "OK", reason: "", summary: "집", primitives: [set()] };

it("닫힌 스키마와 로컬 검증기가 네 명령의 필드 누락·추가, 매크로와 명령 주입을 거절한다", () => {
  for (const p of [box("fill_box"), box("hollow_box"), box("walls_box"), set()]) {
    const doc = { ...valid, primitives: [p] };
    expect(schema(doc)).toBe(true);
    expect(parseWireResponse(JSON.stringify(doc)).ok).toBe(true);
    for (const bad of [
      { ...p, approval: true },
      { ...p, command: "/fill" },
      { ...p, block: undefined },
      { ...p, op: "repeat", items: [p] },
      { ...p, op: "macro" },
      { ...p, block: "/setblock" },
      { ...p, block: "minecraft:tnt" },
    ]) {
      const input = { ...valid, primitives: [bad] };
      expect(schema(JSON.parse(JSON.stringify(input)))).toBe(false);
      expect(parseWireResponse(JSON.stringify(input)).ok).toBe(false);
    }
  }
  for (const change of [
    { autoApprove: true },
    { status: "OTHER" },
    { summary: undefined },
    { reason: undefined },
    { primitives: undefined },
    { primitives: [{ ...set(), position: { ...zero, extra: 0 } }] },
  ]) {
    const text = JSON.stringify({ ...valid, ...change });
    expect(schema(JSON.parse(text))).toBe(false);
    expect(parseWireResponse(text).ok).toBe(false);
  }
});
it("질문과 거절에는 설명과 빈 배열만 허용하고 부분 설계를 반환하지 않는다", () => {
  for (const status of ["NEEDS_INPUT", "UNSUPPORTED"]) {
    const doc = { status, reason: "크기를 알려 주세요.", summary: "", primitives: [] };
    expect(schema(doc)).toBe(true);
    expect(parseWireResponse(JSON.stringify(doc)).ok).toBe(true);
    expect(expandDesignResponse(JSON.stringify(doc), state, policy)).toMatchObject({
      ok: false,
      error: { code: status },
    });
    for (const change of [{ reason: " " }, { primitives: [set()] }]) {
      expect(schema({ ...doc, ...change })).toBe(false);
      expect(parseWireResponse(JSON.stringify({ ...doc, ...change })).ok).toBe(false);
    }
  }
  for (const change of [
    { reason: "질문" },
    { summary: " " },
    { primitives: [] },
    { summary: "/fill 0 0 0" },
    { summary: "<script>alert(1)</script>" },
  ])
    expect(parseWireResponse(JSON.stringify({ ...valid, ...change })).ok).toBe(false);
});
it("UTF-8 바이트 경계를 파싱 전에 검사하고 손상·잘림·중복 키를 거절한다", () => {
  const text = wire(set());
  const padded = text.padEnd(text.length + MAX_RESPONSE_BYTES - Buffer.byteLength(text), " ");
  expect(parseWireResponse(padded.slice(0, -1)).ok).toBe(true);
  expect(parseWireResponse(Buffer.from(padded)).ok).toBe(true);
  const parse = vi.spyOn(JSON, "parse");
  try {
    const result = parseWireResponse(padded + " ");
    expect(parse).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
  } finally {
    parse.mockRestore();
  }
  for (const raw of [
    text.slice(0, -1),
    "{",
    text + text,
    Buffer.from([0xff]),
    text.replace('"x":0', '"x":2,"x":0'),
    text.replace('"x":0', '"x":1.00000000000000001'),
  ]) {
    expect(parseWireResponse(raw).ok).toBe(false);
  }
});
it("안전하지 않은 수와 역전 범위, 영역 밖 좌표, 후행 오류를 모두 거절한다", () => {
  for (const x of ["1", 0.5, -1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, 16]) {
    const result = expand(set(), set({ x, y: 0, z: 0 } as typeof zero));
    expect(result.ok).toBe(false);
    expect("value" in result).toBe(false);
  }
  for (const from of [v(1, 0, 0), v(0, 1, 0), v(0, 0, 1)])
    expect(expand(box("fill_box", from, zero)).ok).toBe(false);
  const small = scope(v(1, 1, 1));
  expect(expandDesignResponse(wire(box("fill_box")), small.state, small.policy).ok).toBe(false);
  const huge = scope(v(Number.MAX_SAFE_INTEGER, 0, 0), v(Number.MIN_SAFE_INTEGER, 0, 0));
  expect(expandDesignResponse(wire(set()), huge.state, huge.policy).ok).toBe(false);
});
it("안전 정수 끝의 절대 위치로 변환하고 정책 높이 밖은 거절한다", () => {
  const x = Number.MAX_SAFE_INTEGER;
  const high = scope(v(x, 2, 0), v(x - 2, 0, -2));
  const last = wire(set(v(2, 2, 2)));
  expect(value(expandDesignResponse(last, high.state, high.policy)).target[0]?.position).toEqual(
    v(x, 2, 0),
  );
  expect(
    expandDesignResponse(last, high.state, {
      ...high.policy,
      region: { min: high.state.region.min, max: v(x, 1, 0) },
    }).ok,
  ).toBe(false);
});
it("외곽과 수직 벽은 내부를 생략하며 모서리를 중복하지 않는다", () => {
  for (const [op, n] of [
    ["fill_box", 27],
    ["hollow_box", 26],
    ["walls_box", 24],
  ] as const) {
    const { target } = value(expand(box(op)));
    expect(target).toHaveLength(n);
    expect(target.some((c) => c.position.x === 1 && c.position.z === 1 && c.position.y === 1)).toBe(
      op === "fill_box",
    );
    expect(target.some((c) => c.position.x === 1 && c.position.z === 1 && c.position.y === 0)).toBe(
      op !== "walls_box",
    );
    for (const to of [v(0, 2, 2), v(2, 2, 0), v(2, 0, 2), zero]) {
      const result = value(expand(box(op, zero, to)));
      expect(result.target.length).toBe(to === zero ? 1 : op === "walls_box" && to.y === 0 ? 8 : 9);
    }
  }
});
it("명시 공기와 미지정 칸을 구분하고 배열 마지막 명령만 채택한다", () => {
  const p = v(1, 1, 1);
  const result = value(expand(box("hollow_box"), set(p, wood), set(p, air), set(p, air)));
  expect(result.target).toHaveLength(27);
  expect(result.target.filter((c) => c.block === air)).toEqual([{ position: p, block: air }]);
  expect(value(expand(set(p, air), set(p, wood))).target).toEqual([{ position: p, block: wood }]);
});
it("명령 256개 및 누적 부피 8192회까지 허용하고 반복 덮어쓰기 초과를 차단한다", () => {
  expect(value(expand(...Array(256).fill(set()))).target).toHaveLength(1);
  expect(expand(...Array(257).fill(set())).ok).toBe(false);
  const full = box("fill_box", zero, state.region.max, air);
  expect(value(expand(full, full)).target).toHaveLength(4096);
  expect(expand(full, full, set(zero, air))).toMatchObject({
    ok: false,
    error: { code: "LIMIT_EXCEEDED" },
  });
  // 16³ 영역의 모든 좌표를 쓴 뒤 고유한 4097번째 셀은 반드시 경계를 넘는다.
  expect(expand(full, set(v(16, 0, 0), air))).toMatchObject({
    ok: false,
    error: { code: "OUT_OF_BOUNDS" },
  });
  const oversized = scope(v(16, 15, 15));
  expect(expandDesignResponse(wire(full), oversized.state, oversized.policy).ok).toBe(false);
  const extras = Array.from({ length: 4097 }, (_, i) => ({
    position: v(i % 16, Math.floor(i / 256), Math.floor(i / 16) % 16),
    block: stone,
  }));
  expect(expandDesignResponse(wire(full), { ...state, exceptions: extras }, policy).ok).toBe(false);
});
it("변경 512개와 513개를 구분하고 더 낮은 정책을 적용한다", () => {
  const half = box("fill_box", zero, v(15, 1, 15));
  expect(value(expand(half)).target).toHaveLength(512);
  expect(expand(half, set(v(0, 2, 0)))).toMatchObject({
    ok: false,
    error: { code: "LIMIT_EXCEEDED" },
  });
  for (const limit of [
    { maxAxis: 15 },
    { maxVolume: 4095 },
    { maxChanges: 511 },
    { allowedBlocks: [wood] },
  ]) {
    expect(expandDesignResponse(wire(half), state, { ...policy, ...limit }).ok).toBe(false);
  }
  expect(
    expandDesignResponse(wire(set(zero, air)), { ...state, defaultBlock: stone }, policy).ok,
  ).toBe(false);
});
it("확장 시간 제한을 넘기면 목표를 폐기한다", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(51);
  try {
    expect(expand(set())).toMatchObject({ ok: false, error: { code: "TIMEOUT" } });
  } finally {
    clock.mockRestore();
  }
});

const request = {
  goal: "돌 바닥과 참나무 벽을 만들어 줘.",
  allowedBlocks: [wood, stone],
  remainingCalls: 2,
  remainingTokens: 8000,
  worldState: state,
};
it("원점·세계·순서가 달라도 같은 상대 입력을 생성하고 허용 항목만 직렬화한다", () => {
  const version = (x: number, reverse: boolean) => {
    const { state, policy } = scope(v(x + 4, 3, x + 4), v(x, 0, x));
    const worldId = "private-" + x;
    const exceptions = [
      { position: v(x + 2, 1, x + 1), block: wood },
      { position: v(x, 0, x), block: stone },
    ];
    const data = {
      ...request,
      worldState: { ...state, worldId, exceptions: reverse ? exceptions.reverse() : exceptions },
      allowedBlocks: reverse ? [stone, wood] : [wood, stone],
      principalId: "secret-user",
      approvalId: "private",
      journal: "hidden",
      endpoint: "hidden",
    };
    return value(serializeDesignRequest(data, { ...policy, worldId }));
  };
  const text = version(-9080, true);
  expect(text).toBe(version(12345, false));
  const payload = JSON.parse(text);
  expect(Object.keys(payload)).toEqual([
    "instructions",
    "goal",
    "regionSize",
    "relativeCompressedBlocks",
    "allowedBlocks",
    "outputJsonSchema",
  ]);
  expect(payload.relativeCompressedBlocks.exceptions).toEqual([
    [0, 0, 0, stone],
    [2, 1, 1, wood],
  ]);
  expect(text).not.toMatch(
    /9080|12345|worldId|private|secret-user|hidden|remainingTokens|approvalId|journal|principalId/,
  );
});
it("민감한 목표·영역 밖 예외·허용 목록 주입 시 모델 입력을 생성하지 않는다", () => {
  for (const goal of [
    "sk-proj-synthetic",
    "/home/person/file",
    "C:\\Users\\test",
    "사용자 test@example.org",
    "principalId=abc",
    "local-world-99",
    "100 0 200",
    "(100,0,-5)에 설치",
    "bridgeToken=private",
  ]) {
    expect(serializeDesignRequest({ ...request, goal }, policy).ok).toBe(false);
  }
  expect(
    serializeDesignRequest(
      {
        ...request,
        worldState: { ...state, exceptions: [{ position: v(16, 0, 0), block: stone }] },
      },
      policy,
    ).ok,
  ).toBe(false);
  expect(serializeDesignRequest({ ...request, allowedBlocks: ["minecraft:tnt"] }, policy).ok).toBe(
    false,
  );
});

it("외곽 명령은 이전 내부 지정을 지우지 않으며 최종 상태로만 변경 수를 계산한다", () => {
  const center = v(1, 1, 1);
  const raw = wire(
    set(center, wood),
    box("hollow_box", zero, v(2, 2, 2), air),
    set(zero, stone),
    set(zero, air),
  );
  const result = value(expandDesignResponse(raw, state, { ...policy, maxChanges: 1 }));
  expect(result.target.filter((c) => c.block !== air)).toEqual([{ position: center, block: wood }]);
});

it("스키마 반환 객체 변조는 후속 요청과 명령 검증에 영향을 주지 않는다", () => {
  const copy = designWireSchema();
  copy.required.pop();
  copy.$defs.block.enum.push("minecraft:lava");
  expect(designWireSchema().required).toHaveLength(4);
  expect(schema({ ...valid, primitives: [set(zero, "minecraft:lava")] })).toBe(false);
  expect(expand(set(zero, "minecraft:lava")).ok).toBe(false);
});

it("추가 질문은 로컬 어휘로만 구성하고 불분명하거나 민감한 내용은 일반 문구로 대체한다", () => {
  const ask = (reason: string) =>
    expandDesignResponse(
      JSON.stringify({ status: "NEEDS_INPUT", summary: "", primitives: [], reason }),
      state,
      policy,
    );
  for (const [reason, topic] of [
    ["크기를 알려 주세요.", "가로, 세로, 높이"],
    ["재료를 알려 주세요.", "돌 또는 참나무 판자"],
    ["위치를 알려 주세요.", "배치 위치"],
    ["어떤 건물을 지을까요?", "건축물의 종류와 형태"],
  ] as const) {
    const result = ask(reason);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "NEEDS_INPUT", message: expect.stringContaining(topic) },
    });
    expect(JSON.stringify(result)).not.toContain(reason);
  }
  for (const reason of [
    "private",
    "어떻게 할까요?",
    "크기와 승인 정보를 알려 주세요.",
    "재료 sk-synthetic-only",
    "위치\u001b[2J",
    "크기\u202e",
    "재료와 비밀번호",
    "위치 /tmp/private",
  ]) {
    expect(ask(reason)).toMatchObject({
      ok: false,
      error: { code: "NEEDS_INPUT", message: "추가 설계 정보가 필요합니다." },
    });
  }
  expect(ask("크기 /execute")).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
});
