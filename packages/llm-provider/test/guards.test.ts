import { inspect } from "node:util";
import { expect, it } from "vitest";
import {
  checkGoal,
  createProviderRedactor,
  checkLifecycle,
  registeredModel,
  validateResponseModel,
} from "@voxelmind/llm-provider";

it("한국어 건축 요청, 블록 ID, 상대 좌표와 크기 표현을 허용한다", () => {
  for (const goal of [
    "minecraft:brown_wool과 minecraft:brown_mushroom_block으로 장식해 줘",
    "minecraft:waxed_weathered_chiseled_copper로 지어 줘",
    "5×4×5 크기의 한옥을 지어 줘",
    "(-2, 0, 3)에 minecraft:oak_planks를 놓아 줘",
    "돌/나무로 2층 집을 짓고 1/2은 유리로 해 줘",
    "minecraft:stone 벽에 창문을 내 줘",
  ])
    expect(checkGoal(goal).ok).toBe(true);
});

it("목표의 자격 증명, 승인 증거, 월드 ID, 운영체제 경로를 로컬 차단한다", () => {
  for (const value of [
    "sk-proj-test",
    "sk-ant-example",
    "AIzaExample",
    "bridgeToken=abc",
    "bridge-token " + "q".repeat(32),
    "e".repeat(32),
    "writeApprovalToken: xyz",
    "appr_example",
    "vmsig_example",
    "mcown-v2-abc",
    "mccls-v2-abc",
    "mcobs-v2-abc",
    "a".repeat(64),
    "Bearer abc",
    "password=p",
    "mc-paper:test",
    "C:\\Users\\name",
    "D:/work/test",
    "\\\\server\\share",
    "/home/user/test",
    "/custom",
    "/mnt/c/개인",
  ]) {
    expect(checkGoal("설계 " + value).ok).toBe(false);
  }
});

it("로그, DomainError, 중첩 예외와 직렬화에서 등록한 값 및 키 패턴을 제거한다", () => {
  const literal = "private" + "-fixture";
  const redact = createProviderRedactor([literal]);
  const values = [
    literal,
    "sk-" + "a".repeat(24),
    "sk-ant-" + "b".repeat(25),
    "AIza" + "c".repeat(24),
  ];
  const message = values.join(" ");
  const nested = new Error(message, { cause: { headers: { authorization: message } } });
  const output = [
    redact.redactText(message),
    redact.redactDomainError({ code: "FORBIDDEN", message, retryable: false }),
    redact.fromException(nested),
    redact,
  ];
  expect(values.some((value) => (inspect(output) + JSON.stringify(output)).includes(value))).toBe(
    false,
  );
});

it("종료 상태와 UTC 종료일을 거절하고 예정 변경은 경고한다", () => {
  const entry = {
    ...registeredModel,
    lifecycleStatus: "deprecated" as const,
    sunsetDate: "2027-01-01",
    priceEffectiveChanges: [
      {
        effectiveDate: "2027-02-01",
        microUsdPerMillionTokens: registeredModel.microUsdPerMillionTokens,
      },
    ],
  };
  expect(checkLifecycle({ ...registeredModel, lifecycleStatus: "sunset" }).ok).toBe(false);
  expect(checkLifecycle(entry, "2027-01-01").ok).toBe(false);
  expect(checkLifecycle({ ...entry, sunsetDate: null }, "2027-02-01").ok).toBe(false);
  const early = checkLifecycle(entry, "2026-12-23");
  expect(early.ok && early.value.length).toBe(2);
});

it("백만 토큰당 정수 마이크로달러로 캐시 할증과 읽기 단가를 보존한다", () => {
  expect(registeredModel.microUsdPerMillionTokens).toEqual({
    input: 100000,
    output: 500000,
    cacheRead: 10000,
    cacheWrite30m: 125000,
    cacheWrite12h: 250000,
  });
});

it("응답 모델 누락과 자동 라우팅을 재시도 불가 오류로 폐기한다", () => {
  expect(validateResponseModel("gpt-6-luna").ok).toBe(true);
  for (const model of [undefined, "gpt-6.1-terra", "gpt-6-luna-latest"])
    expect(validateResponseModel(model)).toEqual({
      ok: false,
      error: { code: "PROVIDER_ERROR", message: "unexpectedModelRouting", retryable: false },
    });
});
