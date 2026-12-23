# ADR-0012: 실제 LLM 공급자 및 공급자 독립 아키텍처 (`Q-02`)

- 상태: **채택 (`Accepted`)** — M4 02/12 사용자 `Q-02` 확정 및 안전성 검토 통과 (구현 전)
- 작성일 / 보완·채택일: 2026-12-22 / 2026-12-23
- 적용 범위: `packages/llm-provider`, `apps/cli` (서비스 진입점 조립부)
- 관련 문서: [M4_TECHNICAL_REVIEW.md](../M4_TECHNICAL_REVIEW.md), [M4_PROVIDER_COMPARISON.md](../M4_PROVIDER_COMPARISON.md), [M4_Q02_DECISIONS.md](../M4_Q02_DECISIONS.md), [ADR-0002](0002-provider-world-boundaries.md)

## 1. 배경

M0~M3까지 VoxelMind는 `@voxelmind/shared`의 `LlmPort` 뒤에 로컬 고정 모델(`SimulationLlmAdapter`)을 연결해 Minecraft 실행·복구·격리 안전 계약을 검증했다. M4에서는 실제 AI 모델을 연결하되 [ADR-0002](0002-provider-world-boundaries.md)의 "핵심 엔진은 공급자 SDK를 참조하지 않는다"는 경계를 유지해야 한다.

## 2. 해결해야 하는 문제

1. OpenAI, Google Gemini, Anthropic Claude, 로컬 Ollama 등 서로 다른 SDK·인증·응답 형식을 `LlmPort` 하나로 격리하는 패키지 구조를 결정해야 한다.
2. M4 초기에 불필요한 다중 SDK 의존성·테스트 부담을 피하면서도 향후 공급자 교체 및 M8 멀티모달 확장이 가능해야 한다.
3. 기본 공급자 장애 시 사용자 동의 없이 타 공급자로 데이터를 전송하는 무동의 폴백을 차단해야 한다.

## 3. 선택 가능한 대안

- **대안 A (권장): 단일 제품 패키지 `packages/llm-provider` 내부 디렉터리 분리** (`src/core/`, `src/wire-schema/`, `src/budget/`, `src/providers/<selected>/`). M4 초기에는 사용자가 `Q-02`에서 확정한 **1개 공급자 SDK와 1개 기본 모델로 제한**하고, 향후 설정 기반 모델 선택 정책(저비용 / 고품질 / 멀티모달 / 로컬)으로 확장할 수 있게 공통 인터페이스를 유지한다.
- **대안 B**: 공급자별 독립 패키지 (`packages/llm-openai`, `packages/llm-google`, `packages/llm-anthropic`, `packages/llm-local`). 패키지·빌드 설정이 초기부터 급증한다.
- **대안 C**: `apps/cli` 내부에 공급자 SDK 직접 구현. 향후 M5 MCP 서버 및 재사용 경계 위반.

## 4. 공급자별 제약 (2026-12-23 공식 문서 확인)

- OpenAI (`openai` SDK, 활성 GPT-6 계열: `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.3-astra`): Responses API `strict: true`, `responses.input_tokens.count`, 조절형 `reasoning.effort`(`none`~`max`), `maxRetries: 0`, `AbortSignal` 네이티브 지원(단, GPT-6 30m/12h 캐시 쓰기 할증 유의). _(구 `gpt-5` 계열은 2026-12-11 종료되어 제외)_
- Anthropic (`@anthropic-ai/sdk`, 활성 Claude 5 계열: `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6`): `output_config.format`, 무료 `count_tokens`, 불변 고정 모델 ID(≥4.6), `maxRetries: 0`, `AbortSignal` 지원(프롬프트 캐시 쓰기 1.25×/2× 할증 유의).
- Google (`@google/genai`, 활성 Paid Tier: `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-3.1-flash-lite`): Paid Tier 전용(Free Tier 학습 사용으로 제외), `responseJsonSchema`, `countTokens` 지원, 구버전 자동 라우팅 이력이 있어 응답 `model` 검증 필수(`gemini-3.1-flash-lite`는 `2027-05-07` 종료 예정; `3.5+`에서 `temperature`/`top_p` deprecated). _(구 `gemini-2.5-flash`/`lite`는 자동 라우팅·신규 접근 제한으로 제외)_
- DeepSeek: 신규 경로에서 `json_schema` 지원이 문서화되었으나 공식 원격 `count_tokens` 부재·UTC 피크 `2×` 변동 요금제·관할/학습 제외 보장 불명확으로 1차 기본 후보 제외.
- 로컬 Ollama: `Qwen3.5`/`Qwen3.8`/`Qwen4`, `Gemma 4`(Apache 2.0) 등 최신 오픈웨이트 지원하나 현재 개발 PC의 WSL2에 CUDA/ROCm 부재로 CPU 저속 추론(향후 선택적 오프라인 보조 대안, 승인 없는 모델 다운로드 금지).

## 5. 채택 결정 (2026-12-23 확정)

- 기존 빈 디렉터리 `packages/llm-provider`를 활성 제품 패키지(`@voxelmind/llm-provider`)로 구성하고, **단일 패키지 내부 공급자 격리 구조(대안 A)** 를 채택한다.
- `packages/llm-provider`의 런타임 워크스페이스 의존성은 `@voxelmind/shared` 단독으로 제한하고, 핵심 엔진(`shared`, `world-engine`, `design-engine`, `voxel-engine`, `build-engine`, `journal-store`, `agent-core`, `minecraft-adapter`)에는 공급자 SDK 의존성을 `0건`으로 유지한다.
- 기존 `LlmPort` 공개 계약과 `SimulationLlmAdapter`(`--llm-profile simulation`)는 100% 하위 호환을 유지하며, 비동기 토큰 사전 계산이 필요한 경우 선택적 확장(`estimateReservationAsync?`) 또는 어댑터 내부 사전 검사 경계로만 도입한다.
- **M4 초기 구현 확정 범위 (`Q-02`)**: **공급자 1개(`OpenAI`) + 기본 모델 1개(`gpt-6-luna`)** 만 구현한다(`src/providers/openai/`). 고품질 모델 후보는 동일 공급자 내 `gpt-6.1-terra`(명시적 설정 교체·예산 재조정 필요), 향후 예비 공급자는 Anthropic 또는 Google Paid, 로컬 AI는 향후 선택적 지원으로 유지한다.
- 사용자 동의 없는 고비용 모델 자동 전환, 공급자 장애 시 타 공급자 자동 데이터 전송, 금액 상한 초과 호출, 지원 종료 후 예고 없는 대체 모델 사용, 승인 없는 로컬 모델 다운로드를 모두 금지한다.
- 본 ADR 채택은 아키텍처 정책 확정이며 유료 API 호출, 외부 데이터 전송, Minecraft 세계 변경에 대한 승인이 아니다.

## 6. 장점 및 단점

- **장점**: 공통 스키마·확장기·비용 원장·마스킹·적합성 스위트를 중복 없이 일관 유지; 초기 의존성 최소화; `apps/cli`와 향후 M5 `apps/mcp-server`가 동일 패키지 재사용.
- **단점**: 향후 3개 이상 공급자 SDK를 동시 설치할 경우 패키지 의존성 트리가 커질 수 있음(필요 시 서브패키지 분할 가능).

## 7. 보안 영향

- SDK와 API 키 로딩을 `packages/llm-provider` + 서비스 부트스트랩으로만 격리하여 핵심 엔진·클라이언트·저널로의 키 유입을 원천 차단한다.
- 무동의 타 공급자 자동 전환 금지로 외부 데이터 유출 경계를 보존한다.

## 8. 비용 영향

- 1개 확정 공급자 SDK 집중으로 M4 10단계 실증 비용을 단일 계정의 테스트 예산 안에서 통제할 수 있다.

## 9. 기존 계약과의 호환성

- 기존 `LlmPort`, `Design`, `SimulationLlmAdapter`, `--profile simulation`과 100% 하위 호환된다.

## 10. M6~M12 확장성

- 향후 M8 이미지·도면 입력 시 `LlmPort`에 선택적 멀티모달 입력 메서드를 확장하거나 `packages/llm-provider/src/providers/google/` 어댑터를 추가해 기존 엔진 변경 없이 확장 가능하다.

## 11. 검증 방법 및 완료 조건

- 패키지 의존성 감사: 핵심 8개 패키지 내 공급자 SDK 임포트 `0건`, `@voxelmind/test-support` 제품 런타임 의존 `0건`(M4 03·06·12단계).
- 모의 HTTP/스텁 기반 `LlmPort` 공통 적합성 스위트 및 기존 `SimulationLlmAdapter` 무회귀 100% 통과(M4 06·08단계).

## 12. 검토 결과 및 재검토 조건

- **M4 02/12 검토·채택 근거 (2026-12-23)**: 사용자 `Q-02` 확정(OpenAI `gpt-6-luna` 단독 초기 구현, 무동의 전환 금지)과 `ADR-0002` 경계 준수를 확인하고 채택했다.
- **재검토 조건**: 동시 지원 공급자가 3개 이상으로 늘어나거나 SDK 간 의존성 충돌 발생 시 공급자별 서브패키지 분할을 재검토한다.
