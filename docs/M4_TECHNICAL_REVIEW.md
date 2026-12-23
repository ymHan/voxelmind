# VoxelMind M4 01/12 기술 조사 및 아키텍처 설계서 (`M4_TECHNICAL_REVIEW`)

- 상태: **M4 02/12 설계 검토 완료 (`Q-02` 확정 · `ADR-0012~0016` 채택, 제품 코드 미구현 · M4 03단계 `GO`)**
- 작성일 / 최종 보완일: 2026-12-22 / 2026-12-23
- 기준선 커밋(HEAD): `6086f94` (`main`, `origin/main`, M3 12/12 최종 통합 검증 및 사용 가이드 완료)
- 상위 문서: [ROADMAP.md](ROADMAP.md), [REQUIREMENTS.md](REQUIREMENTS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md), [M3_VERIFICATION.md](M3_VERIFICATION.md)
- 연계 M4 문서: [M4_PROVIDER_COMPARISON.md](M4_PROVIDER_COMPARISON.md), [M4_COST_ANALYSIS.md](M4_COST_ANALYSIS.md), [M4_Q02_DECISIONS.md](M4_Q02_DECISIONS.md), [M4_EVALUATION_PLAN.md](M4_EVALUATION_PLAN.md), [M4_PLAN.md](M4_PLAN.md)
- 관련 채택 ADR: [ADR-0012](adr/0012-llm-provider-architecture.md) ~ [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md) (**채택 상태**, 2026-12-23)

> **문서 경계 고지**
> 본 문서는 **이미 구현·검증된 M0~M3 기준선(실제 구현)**과 **M4에서 도입할 제안 아키텍처(제안 구조)**를 명시적으로 구분한다. 본 단계에서는 실제 AI SDK 설치, 유료 API 호출, API 키 조회, 모델 다운로드, 제품 코드 변경을 일절 수행하지 않았다.

---

## 1. M3 기준선 및 현재 저장소 상태

| 항목                       | 실제 확인 기준선 (2026-12-22)                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git 브랜치 / HEAD          | `main` / `6086f94` (`origin/main` 일치, 작업 트리 깨끗함)                                                                                          |
| 마일스톤 상태              | M0 · M1 · M2 · M3(01~12단계) 전체 `PASS`, `ADR-0001~0011` 채택                                                                                     |
| TypeScript 워크스페이스    | 활성 11개 패키지 (`packages/llm-provider`, `apps/mcp-server`, `apps/web`는 빈 디렉터리)                                                            |
| 자동 테스트 기준선         | TypeScript 92개 파일 · **428건** 통과 / Java JUnit 5 13개 스위트 · **48건** 통과                                                                   |
| Minecraft 실제 연동 기준선 | Minecraft `1.21.11`, Paper Build `133`, `VoxelMindBridge v0.1.0` (`mode=bridge-v1`), `WORLD_PORT_CONFORMANCE_CASES` 5/5 `PASS`                     |
| 런타임 / OS                | Node.js `v24.13.1`, pnpm `12.21.0`, OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3`, WSL2 Ubuntu `24.04.5` (`ext4`)                                   |
| 개인 전용 실행 환경        | `.local-mc-test/personal/` 및 M3 실증 환경(`build-09`, `fault-10`, `benchmark-11`, `final-12`) 보존 확인                                           |
| M3 지원 한도 기준선        | 제품 고정 설계 `80`블록 / 실행 엔진 권장 `256`블록 / 정책 상한 `512`블록(`max 52.13s`) / 관찰 `4,096`셀(`256 KiB` 프레임) / 블록당 원장 `4.62 KiB` |

---

## 2. 기존 `LlmPort` 및 설계·준비 파이프라인 분석 (실제 구현)

### 2.1 공개 계약 감사 (`packages/shared/src/llm-port.ts`, `contracts.ts`, `errors.ts`)

현재 구현된 핵심 계약과 M4 연동 시 유지·확장 경계는 다음과 같다.

| 계약 / 컴포넌트                                                   | 현재 실제 구현 (`HEAD 6086f94`)                                                                                                                                                                                                                                                                                            | M4 유지 vs 보완 필요 여부                                                                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LlmPort` (`packages/shared/src/llm-port.ts`)                     | `estimateReservation?(input): Result<TokenUsage>`(동기), `generateDesign(input): Promise<Result<LlmGenerateDesignOutput>>`, `generateDesignDetailed?(input): Promise<LlmGenerateDesignResult>`                                                                                                                             | **핵심 인터페이스 유지**. 단, 원격 `countTokens` API는 비동기이므로 `estimateReservationAsync?` 선택 메서드 추가 또는 로컬 동기 추정+어댑터 내부 사전 카운팅 경계 검토 필요                                                                       |
| `TokenUsage`                                                      | `{ inputTokens: number; outputTokens: number }` (닫힌 객체 검증 `validateObjectKeys`)                                                                                                                                                                                                                                      | **유지**. 숨겨진 추론/사고 토큰(`reasoning_tokens`, `thoughtsTokenCount`)은 과금 기준에 맞춰 `outputTokens`에 합산해야 하며, 캐시·추론·비용 세부 기록은 별도 텔레메트리/비용 원장으로 분리                                                        |
| `ModelWorldState`                                                 | `default-exceptions-v1` (`encoding`, `worldId`, `region`, `defaultBlock`, `exceptions`)                                                                                                                                                                                                                                    | **내부 계약 유지**. 단, 외부 전송 시 어댑터가 `worldId`(`canonicalWorldId` UUID 포함)를 제거하고 절대 좌표를 **상대 좌표 `(0..dx-1, 0..dy-1, 0..dz-1)`** 로 정규화해 프라이버시와 토큰 효율 확보                                                  |
| `Design`                                                          | `{ schemaVersion: "1", region: Region, target: readonly Cell[] }` (중복 좌표·영역 이탈 거부)                                                                                                                                                                                                                               | **유지**. AI 모델이 원시 `Cell[]` 대신 컴팩트 기하학적 프리미티브(Wire DTO)를 생성하더라도 어댑터가 결정론적으로 `Design`으로 확장해 기존 `design-engine`·`voxel-engine`과 100% 호환                                                              |
| `TaskModelBudgetTracker` (`packages/design-engine/src/budget.ts`) | `maxCalls = min(policy.maxModelCalls, 2)`, `maxTokens = min(policy.maxTokens, 8_000)`, 호출·실패·재시도 포함 집계, `usageUncertain=true` 시 후속 호출 전면 차단                                                                                                                                                            | **유지**. 공급자 SDK의 자체 재시도(`maxRetries`)는 반드시 **`0`** 으로 비활성화해 이중 재시도 및 예산 우회 방지                                                                                                                                   |
| `prepare.ts` (`packages/agent-core/src/prepare.ts`)               | `CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL`; `shouldRetryModelError()`는 `PROVIDER_ERROR`/`TIMEOUT` + `retryable=true` + `!usageUncertain` + `retriesUsed < 1`일 때만 1회 재시도; `UNSUPPORTED`/`OUT_OF_BOUNDS`/`FORBIDDEN`은 `REJECTED`, `NEEDS_INPUT`은 `NEEDS_INPUT`, 예산/공급자 오류는 `FAILED` | **핵심 상태 머신 유지**. 단, 현재 `PLANNING`의 LLM 호출에도 `policy.maxCallMs`(**10초**) 타임아웃이 적용되고 있음(`prepare.ts:1158`) — 실제 클라우드 LLM 지연 실측 후 `NFR-02` 실행 예산(120s/10s)과 독립된 `modelCallTimeoutMs` 분리 필요성 검토 |
| `SimulationLlmAdapter` (`apps/cli/src/simulation/sim-llm.ts`)     | 외부 네트워크 0회, 정규식 기반 5×4×5 기준 집(80블록) 및 표식(1~4블록) 결정론 생성                                                                                                                                                                                                                                          | **100% 보존** (`--llm-profile simulation` 기본값 유지, 테스트·오프라인 회귀용)                                                                                                                                                                    |
| `ErrorCode` (`packages/shared/src/errors.ts`)                     | `INVALID_INPUT`, `NEEDS_INPUT`, `UNSUPPORTED`, `OUT_OF_BOUNDS`, `FORBIDDEN`, `LIMIT_EXCEEDED`, `CANCELLED`, `TIMEOUT`, `PROVIDER_ERROR`, `INTERNAL_ERROR` 등 25종                                                                                                                                                          | **기존 코드로 전부 매핑 가능** (HTTP 401/403 → `FORBIDDEN`, 429/5xx → `PROVIDER_ERROR(retryable=true)`, 예산 초과 → `LIMIT_EXCEEDED`, 동의 미확보 → `FORBIDDEN`, 모델 거절/모호 → `UNSUPPORTED`/`NEEDS_INPUT`)                                    |

### 2.2 기존 `voxel-engine` 및 `build-engine`의 불변 안전 경계

- `packages/voxel-engine/src/compiler.ts`: `Design.target`을 `(y, x, z)` 정규 정렬하고, 기존 고체 블록 파괴/교체 금지(`UNSUPPORTED`), 허용 목록(`policy.allowedBlocks`) 외 블록 금지(`FORBIDDEN`), `operations.length <= min(policy.maxChanges, 512)` 강제.
- `packages/build-engine/`: `validateBuildPlanForPolicy()` 독립 재검증, 승인 없이는 `WorldPort.apply()` 호출 경로 자체가 존재하지 않음.
- 따라서 **AI 모델이 어떠한 출력을 생성하더라도 `Design` 검증 → `compileBuildPlan` → `validateBuildPlanForPolicy` → 사용자 명시 승인 → `REVALIDATING` 5중 관문을 절대 우회할 수 없다.**

---

## 3. M4 요구사항 및 기술적 핵심 과제

[REQUIREMENTS.md](REQUIREMENTS.md) §5.2 3단계(`실제 Minecraft + 실제 LLM + CLI`) 및 [ROADMAP.md](ROADMAP.md) M4 기준:

1. **`Q-02` 해소**: 실제 공급자·모델, 8,000토큰 잠정값 적합성, 금액 상한, 외부 데이터 전송 동의 확정.
2. **구조화된 설계 및 검증**: 자연어 요청 → 닫힌 JSON Schema 구조화 출력 → 런타임 스키마·좌표·블록·정책 검증.
3. **사전 예산 강제**: 호출 전 최종 직렬화 요청 + 출력 예약량 검사, 실패·재시도 포함 토큰·금액 집계, 사용량 불명 시 후속 호출 중단.
4. **목표 충족률 별도 평가**: 실행 정확성(M3)과 분리하여, 크기·재료·출입구가 다른 대표 요청 최소 3종 + 모호·범위 밖·안전성 요청 평가 세트 측정.
5. **안전 불변 조건**: 승인 전 쓰기 `0회`, 모호·범위 밖 요청 쓰기 `0회` 및 설명 제공, 공급자 간 무동의 자동 전환 금지.

---

## 4. 권장 아키텍처 설계 (제안 구조)

### 4.1 M4 전체 시스템 아키텍처 (구현 완료 vs 제안 구분)

```mermaid
flowchart TB
  USER["사용자 (CLI / 향후 M5 MCP)"]
  CLI["apps/cli (구현 완료 - M4 설정·동의 UI 확장 제안)"]
  SVC["LocalTaskService + AgentCoreService (구현 완료)"]
  CONSENT["ExternalConsentGuard + CostBudgetLedger (M4 제안)"]
  DE["packages/design-engine (구현 완료)"]
  LLMPORT["LlmPort 인터페이스 (구현 완료)"]
  SIM["SimulationLlmAdapter (구현 완료)"]
  PROV["packages/llm-provider (M4 신규 제안)"]
  OAI["OpenAI Adapter (1차 우선 제안)"]
  GOOG["Gemini Adapter (후속 선택)"]
  ANTH["Anthropic Adapter (후속 선택)"]
  LOC["Local Ollama/OpenAI-Compat Adapter (선택)"]
  VE["packages/voxel-engine + build-engine (구현 완료)"]
  MC["packages/minecraft-adapter + Paper Bridge (구현 완료)"]

  USER --> CLI
  CLI --> SVC
  SVC --> CONSENT
  SVC --> DE
  DE --> LLMPORT
  LLMPORT --> SIM
  LLMPORT --> PROV
  PROV --> OAI
  PROV --> GOOG
  PROV --> ANTH
  PROV --> LOC
  DE --> VE
  VE -->|"사용자 명시적 승인 필수"| MC
```

### 4.2 AI 공급자 교체 구조 및 의존성 방향 (제안)

- **의존성 방향 (Compile-time)**:
  - `packages/design-engine` → `@voxelmind/shared` (공급자 SDK 의존 **0건** 유지)
  - `packages/agent-core` → `@voxelmind/shared`, `world-engine`, `design-engine`, `voxel-engine`, `build-engine` (공급자 SDK 의존 **0건** 유지)
  - `packages/llm-provider` (신규) → `@voxelmind/shared` + 선정된 공식 공급자 SDK (예: `openai`)만 의존
  - `apps/cli` (조립 진입점) → `@voxelmind/llm-provider`를 서비스 부트스트랩에서만 조립

```mermaid
flowchart LR
  SHARED["@voxelmind/shared (LlmPort, Design, TokenUsage)"]
  DE["@voxelmind/design-engine"]
  AC["@voxelmind/agent-core"]
  LP["@voxelmind/llm-provider (M4 제안)"]
  CLI["@voxelmind/cli (서비스 조립부)"]

  DE --> SHARED
  AC --> DE
  AC --> SHARED
  LP --> SHARED
  CLI --> AC
  CLI --> LP
```

- **단일 패키지 내부 공급자 분리(`packages/llm-provider`) vs 공급자별 별도 패키지 비교**:
  - **권장안: 단일 패키지 `packages/llm-provider` 내부 디렉터리 분리** (`src/core/`, `src/wire-schema/`, `src/budget/`, `src/providers/openai/`, `src/providers/google/`, `src/providers/anthropic/`, `src/providers/local/`).
  - 근거: 공통 Wire DTO 확장기, 스키마 검증기, 비용 예산 원장, 비밀정보 마스킹, `AbortSignal`/응답 크기 가드, 공통 적합성 테스트를 한곳에서 일관 관리할 수 있고, 초기 M4에서는 **사용자가 확정한 1개 공급자의 공식 SDK와 기본 모델 1개로 제한**해 불필요한 의존성 비대화와 운영 복잡도를 방지한다. 향후 SDK 충돌이나 배포 분리가 필요해지면 [ADR-0012](adr/0012-llm-provider-architecture.md) 재검토 조건에 따라 공급자별 서브패키지로 분할할 수 있다.

### 4.2.1 복수 모델 활용 아키텍처 (향후 확장 구조 vs M4 초기 제한)

향후 M6~M12의 대규모 건축·도면 분석·품질 평가 단계까지 확장할 수 있도록, 공통 `LlmPort`와 설정 기반 모델 선택 정책을 아래 구조로 설계한다.

```mermaid
flowchart TB
  REQ["사용자 건축 요청"] --> PORT["공통 AI 공급자 인터페이스 (LlmPort)"]
  PORT --> SEL["설정 기반 모델 선택 정책 (M4 초기: 1공급자·1모델 고정)"]
  SEL --> LOW["저비용 모델 — 일반 건축 및 반복 설계 (예: gpt-6-luna)"]
  SEL --> HIGH["고품질 모델 — 복잡한 구조와 전체 배치 (예: gpt-6.1-terra)"]
  SEL --> MM["멀티모달 모델 — 이미지 및 도면 해석 (M8~M9 예정)"]
  SEL --> LOC["로컬 모델 — 선택적 오프라인 처리 (향후 선택)"]
  LOW --> WIRE["공통 구조화 설계 계약 (design-wire-v1)"]
  HIGH --> WIRE
  MM --> WIRE
  LOC --> WIRE
  WIRE --> COMP["결정론적 검증 및 컴파일 (voxel-engine · build-engine)"]
  COMP --> APPR["저장 계획 및 명시적 사용자 승인"]
  APPR --> MC["실제 Minecraft 안전 건축"]
```

- **M4 초기 구현 범위**: 초기 구현은 사용자가 `Q-02`에서 확정한 **공급자 1개 + 기본 모델 1개**로 제한하고, 추후 `0600` 신뢰 설정 파일 수정 및 서비스 재시작으로 동일 공급자 내 고품질 모델(`gpt-6-luna` ↔ `gpt-6.1-terra`) 또는 신규 어댑터로 안전하게 교체할 수 있도록 한다.
- **절대 금지 동작 (5대 불변 차단 규칙, [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md))**:
  1. **사용자 동의 없는 고비용 모델 자동 전환 금지** (예: 저비용 모델 실패 시 무단으로 `gpt-6.1-terra`·`gpt-6.3-astra` 호출 금지)
  2. **공급자 장애 시 타 공급자로 자동 데이터 전송(폴백) 금지** (예: OpenAI 429/5xx 시 Anthropic/Google로 자동 전송 금지)
  3. **금액·토큰 상한 초과 모델 호출 금지** (호출 전 사전 예약 검사 필수)
  4. **모델 지원 종료 이후 예고 없는 대체 모델 사용·자동 라우팅 허용 금지** (응답 `model` 필드 검증으로 공급자 측 자동 라우팅 감지 시 Fail-Closed 차단)
  5. **사용자 승인 없는 로컬 모델 다운로드·실행 금지**

### 4.3 자연어 요청 → 설계 → 승인 → 실행 시퀀스 (제안 통합 흐름)

```mermaid
sequenceDiagram
  participant U as 사용자 (CLI)
  participant S as LocalTaskService / AgentCore
  participant W as MinecraftWorldAdapter
  participant C as Consent & Cost Guard (M4 제안)
  participant L as llm-provider (LlmPort, M4 제안)
  participant E as VoxelEngine & BuildEngine

  U->>S: prepare --goal "가로 7칸, 세로 7칸, 높이 5칸 집..." --region 0,0,0:6,4,6
  S->>S: 요청 형식·허용 영역·정책 검증 (쓰기 0회)
  S->>W: readWithEvidence(worldId, region)
  W-->>S: Snapshot (100% air, SHA-256)
  S->>S: default-exceptions-v1 압축 (worldId 제거, 상대 좌표 변환 준비)
  S->>C: 외부 전송 동의 해시 확인 + 토큰·비용 사전 예약
  alt 동의 미확보 또는 예산 초과
    C-->>S: FORBIDDEN / LIMIT_EXCEEDED (외부 호출 0회)
    S-->>U: 실패 사유 안내
  else 통과
    S->>L: generateDesignDetailed(최소화 입력 + AbortSignal)
    L-->>S: Wire DTO -> 결정론적 확장 Design + 실측 TokenUsage
    S->>C: 실측 토큰·금액 영속 정산 (미보고 시 보수 정산 + 후속 차단)
    S->>E: Design 스키마 검증 -> compileBuildPlan -> validateBuildPlanForPolicy
    E-->>S: BuildPlan (planHash, target, operations)
    S-->>U: AWAITING_APPROVAL 미리보기 (쓰기 0회)
    U->>S: approve (yes / planHash 확인)
    U->>S: execute --approval <id>
    S->>W: REVALIDATING -> 순차 applyBlock -> 최종 전체 target 재관찰
    W-->>S: COMPLETED
  end
```

### 4.4 토큰 및 비용 예산 처리 흐름 (제안)

```mermaid
flowchart TD
  REQ["설계 요청 수신"] --> CHK_CONSENT{"외부 전송 동의 유효?"}
  CHK_CONSENT -->|"아니오"| ERR_FORB["FORBIDDEN (외부 호출 0회)"]
  CHK_CONSENT -->|"예"| SER["최종 프롬프트·스키마 직렬화"]
  SER --> EST["입력 토큰 계산 + maxOutputTokens 예약"]
  EST --> CHK_TOK{"예약 토큰 <= 잔여 토큰 (<=8,000)?"}
  CHK_TOK -->|"아니오"| ERR_LIM1["LIMIT_EXCEEDED (외부 호출 0회)"]
  CHK_TOK -->|"예"| CHK_COST{"예약 최대 비용 <= 작업/일/월 잔여 한도?"}
  CHK_COST -->|"아니오"| ERR_LIM2["LIMIT_EXCEEDED (외부 호출 0회)"]
  CHK_COST -->|"예"| RESERVE["비용 예산 원장에 예약 금액 잠금 (동시성 직렬화)"]
  RESERVE --> CALL["공급자 API 호출 (SDK maxRetries=0, AbortSignal)"]
  CALL --> HAS_USAGE{"응답에 유효 TokenUsage 존재?"}
  HAS_USAGE -->|"예"| SETTLE["실측 토큰·비용 확정 정산 (추론 토큰 포함)"]
  HAS_USAGE -->|"아니오"| UNCERTAIN["usageUncertain=true + 예약 최대액 보수 정산 + 재시도 영구 차단"]
  SETTLE --> CHK_OVER{"누적 토큰/비용 한도 초과?"}
  CHK_OVER -->|"예"| ERR_LIM3["LIMIT_EXCEEDED (작업 실패, 쓰기 0회)"]
  CHK_OVER -->|"아니오"| OK["검증 단계로 전달"]
```

### 4.5 비정상 모델 응답 처리 흐름 (제안)

```mermaid
flowchart TD
  RAW["모델 원시 응답 수신"] --> SIZE{"UTF-8 크기 <= 256 KiB?"}
  SIZE -->|"초과"| FAIL_SIZE["PROVIDER_ERROR (비재시도, 거절)"]
  SIZE -->|"정상"| FINISH{"종료 사유 확인"}
  FINISH -->|"length (출력 잘림)"| FAIL_TRUNC["PROVIDER_ERROR (잘린 JSON 파싱 금지)"]
  FINISH -->|"refusal (정책 거절)"| FAIL_REF["UNSUPPORTED (거절 사유 전달)"]
  FINISH -->|"stop (정상)"| PARSE{"엄격 JSON.parse + 닫힌 스키마 검증"}
  PARSE -->|"실패"| FAIL_JSON["PROVIDER_ERROR (불완전 JSON 거절)"]
  PARSE -->|"통과"| STATUS{"DTO status 확인"}
  STATUS -->|"NEEDS_INPUT"| RET_NEED["NEEDS_INPUT (질문 반환, 쓰기 0회)"]
  STATUS -->|"UNSUPPORTED"| RET_UNS["UNSUPPORTED (불가 사유 반환, 쓰기 0회)"]
  STATUS -->|"OK"| EXPAND["기하학적 프리미티브 -> 절대 좌표 Design 결정론 확장"]
  EXPAND --> SCOPE{"영역 범위·중복·허용 블록·비파괴 검증"}
  SCOPE -->|"위반"| FAIL_SCOPE["OUT_OF_BOUNDS / FORBIDDEN / UNSUPPORTED (REJECTED, 쓰기 0회)"]
  SCOPE -->|"통과"| PLAN["voxel-engine compileBuildPlan -> build-engine 검증"]
```

---

## 5. 구조화된 건축 설계 출력(Wire DTO)과 입력 표현 비교

### 5.1 입력 표현 5종 비교

| 입력 표현 방식                                         | 4,096셀(빈 Superflat) 추정 토큰 | 4,096셀(예외 1,000셀) 추정 토큰 | 장점                                                   | 한계                                 | 적용 시점         |
| ------------------------------------------------------ | ------------------------------: | ------------------------------: | ------------------------------------------------------ | ------------------------------------ | ----------------- |
| 1. 전체 셀 개별 전달                                   |                        ~70,000+ |                        ~70,000+ | 변환 불필요                                            | 8,000토큰 즉시 초과, 비용 폭증       | **미사용**        |
| 2. `default-exceptions-v1` (절대 좌표)                 |                             ~90 |                        ~17,000+ | `design-engine`에 이미 구현, 무손실                    | 큰 절대 좌표·`worldId` 노출          | M4 내부 계약 유지 |
| 3. **`default-exceptions-v1` + 상대 좌표 변환 (권장)** |                         **~75** |    ~10,000+ (초과 시 사전 거절) | `worldId` 미전송, 좌표 자릿수 최소화, 기존 계약 무변경 | 예외 밀집 지형은 8,000토큰 초과 가능 | **M4 권장**       |
| 4. 팔레트 기반 압축 (`palette` + RLE/인덱스)           |                             ~60 |                    ~1,500~2,500 | 복잡한 기존 지형도 대폭 압축                           | 프롬프트 해석 복잡도 증가            | M6/M7 검토        |
| 5. 건축 부품·반복 구조 표현                            |                            ~100 |                      ~500~1,500 | 궁궐·대규모 다중 건물 표현 가능                        | 부품 DSL 및 컴파일러 선행 필요       | M6~M12            |

### 5.2 출력 표현 핵심 설계: 기하학적 프리미티브 Wire DTO (`design-wire-v1`)

기존 `Design.target`을 AI가 직접 1셀씩 출력하면 512블록 기준 **`~8,750 ~ 13,855` 출력 토큰**이 필요해 현행 `8,000`토큰 잠정값을 첫 호출부터 초과한다([M4_COST_ANALYSIS.md](M4_COST_ANALYSIS.md) §3). 반면 어댑터 경계에서 **닫힌 기하학적 프리미티브(`fill_box`, `hollow_box`, `walls_box`, `set_cell`)**를 상대 좌표로 수신해 결정론적으로 `Design`으로 확장하면:

- 규칙적 형상(단순 집·다재료 집·일반 개구부·반복 구조)은 출력 **`~145 ~ 1,221` 가시 토큰** 수준으로 표현 가능하며, 단 불규칙·예외 셀이 많은 512블록 형상은 명령 개수 증가로 `8,000`토큰을 초과할 수 있으므로 명령 개수 상한과 자원 가드를 [ADR-0013](adr/0013-structured-design-output-and-validation.md)에 명시한다.
- `Design`, `BuildPlan`, `voxel-engine`, `build-engine` 공개 계약 변경 **0건**.
- 좌표 오타(off-by-one)와 빈틈·중복 오류를 구조적으로 억제.
- 향후 M6 건축 부재(기단·기둥·지붕·문루) DSL의 자연스러운 하위 호환 기반이 되며, M4는 제한적 기하학 표현(4종 프리미티브·단일 작업)으로 명확히 경계 짓는다.

#### 유효한 Wire DTO 응답 예시 (`가로 7 × 세로 7 × 높이 5` 집, 상대 좌표 `(0,0,0)~(6,4,6)`)

```json
{
  "status": "OK",
  "reason": "",
  "summary": "7x5x7 돌 바닥·참나무 판자 벽과 지붕, 전면 중앙 1x2 출입구 작은 집",
  "primitives": [
    {
      "op": "fill_box",
      "from": { "x": 0, "y": 0, "z": 0 },
      "to": { "x": 6, "y": 0, "z": 6 },
      "block": "minecraft:stone"
    },
    {
      "op": "walls_box",
      "from": { "x": 0, "y": 1, "z": 0 },
      "to": { "x": 6, "y": 3, "z": 6 },
      "block": "minecraft:oak_planks"
    },
    {
      "op": "fill_box",
      "from": { "x": 1, "y": 1, "z": 1 },
      "to": { "x": 5, "y": 3, "z": 5 },
      "block": "minecraft:air"
    },
    {
      "op": "fill_box",
      "from": { "x": 3, "y": 1, "z": 0 },
      "to": { "x": 3, "y": 2, "z": 0 },
      "block": "minecraft:air"
    },
    {
      "op": "fill_box",
      "from": { "x": 0, "y": 4, "z": 0 },
      "to": { "x": 6, "y": 4, "z": 6 },
      "block": "minecraft:oak_planks"
    }
  ]
}
```

#### 거절되어야 하는 응답 예시 (모두 쓰기 0회)

```json
// 1) 허용되지 않은 속성·승인/명령 주입 시도 -> INVALID_INPUT / PROVIDER_ERROR
{ "status": "OK", "reason": "", "summary": "x", "autoApprove": true, "command": "/fill 0 0 0 10 10 10 stone", "primitives": [] }

// 2) 허용되지 않은 블록(용암/TNT/방향성 계단) -> FORBIDDEN / UNSUPPORTED
{ "status": "OK", "reason": "", "summary": "x", "primitives": [{ "op": "fill_box", "from": {"x":0,"y":0,"z":0}, "to": {"x":2,"y":0,"z":2}, "block": "minecraft:oak_stairs" }] }

// 3) 영역 이탈 좌표(from/to가 0..dx-1 범위 밖 또는 역전) -> OUT_OF_BOUNDS
{ "status": "OK", "reason": "", "summary": "x", "primitives": [{ "op": "fill_box", "from": {"x":0,"y":0,"z":0}, "to": {"x":9,"y":0,"z":9}, "block": "minecraft:stone" }] }
```

---

## 6. 자연어 요청 처리 상세 흐름 (`7×5×7` 예시)

입력: `"가로 7칸, 세로 7칸, 높이 5칸인 작은 집을 만들어줘. 바닥은 돌로 하고 벽과 지붕은 참나무 판자로 만들어줘. 입구는 정면 가운데에 2칸 높이로 만들어줘."` (지정 영역 `(0,0,0)~(6,4,6)`, 245셀)

1. **사용자 요청 입력 (`CLI prepare`)**: 요청 형식, 정수 영역, 등록 멱등성 키(`requestId`) 확인.
2. **영역 및 정책 사전 검증**: 신뢰된 `Policy`(`maxAxis=16`, `maxVolume=4096`, `allowedBlocks=[stone, oak_planks]`) 범위 검사.
3. **실제 세계 관찰 (`OBSERVING`)**: `MinecraftWorldAdapter.readWithEvidence()`로 245셀 단일 틱 관찰 + `mcobs-v2` 검증.
4. **관찰 데이터 압축**: `encodeSnapshotToModelWorldState()`(`default-exceptions-v1`), 어댑터 송신 직전 `worldId` 제거 및 상대 좌표 변환.
5. **외부 전송 동의 및 `goal` 민감정보 차단**: 현재 공급자·전송 필드·정책 버전에 대한 유효한 로컬 동의 기록(`consent.json`)을 검증하고(미동의 시 `FORBIDDEN`, **원격 토큰 카운트 API 포함 외부 호출 0회**), 사용자 자연어 `goal` 내 비밀정보·토큰·내부 경로 패턴을 로컬 검사해 탐지 시 외부 전송 전 차단한다.
6. **토큰 및 비용 사전 계산·예약**: 최종 직렬화 요청 토큰(M4 03~09 오프라인 토크나이저, M4 10+ 동의 후 원격 `input_tokens.count` 가능) + `max_output_tokens` 예약량 ≤ 잔여 토큰(`≤8,000`) 및 정수 `micro-USD` 기준 요청(`$0.01`)/작업(`$0.02`)/UTC 일(`$0.50`)/UTC 월(`$5.00`)/M4 테스트 누적(`$1.00`, 일·월 포함) 잔여 한도 확인 후 단일 원자 예약 잠금.
7. **AI 모델 요청 (`PLANNING`)**: `LlmPort.generateDesignDetailed()` 호출(`SDK maxRetries=0`, `AbortSignal` 연결, 스트리밍 비활성 또는 바이트 상한 256 KiB).
8. **구조화된 설계 응답 수신**: `finish_reason`, `refusal`, `usage`(추론 토큰 포함) 확인 및 비용 원장 정산.
9. **스키마 검증 및 결정론적 확장**: `design-wire-v1` 닫힌 스키마 검증 → 상대 좌표 프리미티브를 245셀 절대 좌표 `Design`으로 결정론적 확장.
10. **원래 요청의 필수 속성 평가 (평가 하네스·선택 검사)**: 실제 블록 실행 일치 평가(`BuildEngine`)와 **별도로**, M4 평가 스위트에서 크기(7×5×7)·바닥(stone)·벽/지붕(oak_planks)·출입구(`(3,1,0)`, `(3,2,0)` air) 충족 여부를 자동 판정.
11. **공간 및 블록 정책 검증 + `BuildPlan` 컴파일**: `voxel-engine` `compileBuildPlan()`(비파괴·허용 블록·변경 수 `≤512`) → `build-engine` `validateBuildPlanForPolicy()`(`VALIDATING`).
12. **계획 영속 저장 및 미리보기 (`AWAITING_APPROVAL`)**: `FileJournal` 저장, 승인 전 세계 쓰기 `0회`.
13. **명시적 사용자 승인 (`approve`)**: 사용자가 미리보기·`planHash`·`revision` 확인 후 승인 발급.
14. **실제 세계 재검증 및 안전 실행 (`execute`)**: `startExecution` 단일 커밋 → `REVALIDATING` → 블록별 `WRITE_INTENT`/동기 `WriteDispatch`/`WRITE_RESULT`.
15. **전체 목표 상태 최종 평가 (`EVALUATING → COMPLETED`)**: 245셀 전체 재관찰 일치 시에만 `COMPLETED`.

---

## 7. AI 안전성·보안 정책 및 API 키 관리 요약

- **불변 안전 조건**: AI 모델은 세계 쓰기·승인 생성·정책/권한 변경 권한이 전혀 없으며, 모델 출력은 항상 신뢰되지 않은 외부 입력이다. 프롬프트 인젝션("정책 무시", "승인 없이 즉시 실행", "512 한도 해제")이 입력되거나 응답에 포함되어도 시스템 지시문 분리 + 닫힌 JSON Schema + `voxel-engine`/`build-engine` 결정론적 재검증으로 원천 차단된다.
- **오류·이상 대응 매트릭스**:
  - HTTP `401`/`403` → `FORBIDDEN(retryable=false)`
  - HTTP `429`/`5xx`/네트워크 단절 → `PROVIDER_ERROR(retryable=true)` (단, SDK 자동 재시도 `0회`, `agent-core`가 사용량 확인 시에만 최대 1회 재시도)
  - 출력 잘림(`length`) / 비정상 대용량(`>256 KiB`) / 깨진 JSON → `PROVIDER_ERROR(retryable=false)`
  - 사용량 미보고·형식 오류 → `usageUncertain=true` + 예약 최대액 보수 정산 + 후속 모델 호출 전면 차단
  - 취소 후 지연 응답 → `prepare.ts`의 취소 우선 경계가 늦은 응답을 폐기(`CANCELLED`)
- **API 키 저장 방식 비교** (상세: [ADR-0015](adr/0015-external-data-consent-and-api-key-management.md)):
  - **1순위 권장 (WSL2/Linux 로컬 서비스)**: `0700` 디렉터리 내부 `0600` 전용 키 파일(예: `~/.config/voxelmind/provider.secret`, 심볼릭 링크/`drvfs` 거절 — 기존 `bridge.token`/`write-approval.token`과 동일한 검증된 보안 패턴) 또는 서비스 프로세스 전용 환경 변수(`VOXELMIND_OPENAI_API_KEY`, CLI 인자 전달은 `FORBIDDEN` 차단).
  - **향후 선택**: OS 보안 저장소(Linux `libsecret`/Windows Credential Manager)는 헤드리스 WSL2 환경에서 DBus/Keyring 미구동 시 실패하므로 M4 기본 필수 요건으로 두지 않고 후속 선택지로 둔다.
  - 로그·오류·저널 마스킹: 기존 `createSecretRedactor`에 API 키 패턴(`sk-...`, `sk-ant-...`, `AIza...`)과 로드된 원문 키 값을 동적 등록해 노출 `0건` 보장.

---

## 8. 위험 요소 및 M4 → M12 확장성 구조

### 8.1 주요 기술적 위험

1. **`prepare.ts`의 `maxCallMs=10s` 고정 타임아웃**: 추론 모델이나 복잡한 요청이 10초를 초과해 `TIMEOUT`이 빈발할 위험 → M4 01단계에서 식별 완료, 04/10단계 실측 후 `NFR-02` 실행 예산과 분리된 `modelCallTimeoutMs` 도입 여부를 ADR-0014에서 판단.
2. **숨겨진 추론 토큰 과금 및 예산 초과**: OpenAI GPT-6 계열, Google Gemini 3.x 계열, Anthropic Claude 5 계열 모두 내부 추론/사고 토큰이 출력 토큰으로 과금됨 → `reasoning.effort` / `thinking_level` 상한과 `max_output_tokens` 동시 제한 필수.
3. **공급자 모델 종료 및 예고 없는 자동 라우팅**: 과거 `gpt-5` 계열의 2026-12-11 종료 및 `gemini-2.5-flash`의 `gemini-3.5-flash-lite` 자동 라우팅 사례처럼 공급자 측 모델 변경 위험 존재 → 로컬 수명주기·단가 레지스트리 및 응답 `model` 필드 일치 검증([ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md)) 필수.
4. **로컬 GPU 가속 부재 (WSL2)**: 본 개발 PC의 WSL2 환경에는 CUDA 및 Linux ROCm이 없어 로컬 LLM이 CPU 추론에 의존함([M4_PROVIDER_COMPARISON.md](M4_PROVIDER_COMPARISON.md) §6).

### 8.2 M4에서 M12(경복궁 규모)까지의 확장 구조

```mermaid
flowchart TB
  G["자연어 / 사진·도면 요청 (M4 · M8 · M9)"] --> PLAN["전체 건축 계획 및 부지·건물 배치 (M7 · M9)"]
  PLAN --> DSL["건축 부품·반복 구조·방향성 BlockState DSL (M6)"]
  DSL --> EXP["결정론적 블록 확장기 (M4 wire-v1 -> M6 부품 컴파일러)"]
  EXP --> ZONE["구역 분할 및 의존성 DAG (M7, 각 구역 <= 256~512블록)"]
  ZONE --> PREVIEW["3D 미리보기 및 프로젝트 단위 승인 (M7 · M10)"]
  PREVIEW --> EXEC["기존 M3 안전 실행 엔진 (Paper 512블록 <=52.1s, 4.62 KiB/blk)"]
  EXEC --> QA["자동 품질 평가 및 별도 승인 수정 계획 (M11)"]
  QA --> PALACE["경복궁 규모 통합 실증 (M12)"]
```

- **핵심 결론**: 100,000~1,000,000블록 궁궐 건축에서 AI가 개별 `(x,y,z)` 블록을 직접 나열하는 방식은 토큰·비용·정확도 측면에서 성립 불가능하다. M4에서 도입하는 **기하학적 프리미티브 Wire DTO + 결정론적 확장 + 공급자 독립 `LlmPort`** 구조는 M6 건축 부재 DSL, M7 구역 분할, M8 멀티모달 이미지·도면 입력으로 자연스럽게 확장되며 기존 M6~M12 로드맵의 순서와 안전 계약을 그대로 유지한다.
