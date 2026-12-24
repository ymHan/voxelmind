# VoxelMind M4 `Q-02` 최종 의사결정서 (`M4_Q02_DECISIONS`)

- 상태: **확정 완료 (`Q-02` 설계 해소 · M4 02/12 `PASS` · `ADR-0012~0016` 채택 완료 — 제품 구현·실제 API 검증 전)**
- 작성일 / 01-B 보완일 / 02단계 확정일: **2026-12-22 / 2026-12-23 / 2026-12-23**
- 근거 문서: [REQUIREMENTS.md](REQUIREMENTS.md) §6 (`Q-02`), [M4_TECHNICAL_REVIEW.md](M4_TECHNICAL_REVIEW.md), [M4_PROVIDER_COMPARISON.md](M4_PROVIDER_COMPARISON.md), [M4_COST_ANALYSIS.md](M4_COST_ANALYSIS.md), [M4_PLAN.md](M4_PLAN.md)
- 관련 채택 ADR: [ADR-0012](adr/0012-llm-provider-architecture.md) ~ [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md) (**전원 `채택`**, 2026-12-23)

> **중요 고지 (설계 정책 확정 vs 실행 승인 분리)**
>
> 1. 본 문서의 `Q-02` 확정은 **아키텍처·예산·보안 설계 정책의 확정**이며, **유료 API 호출, 실제 외부 데이터 전송, Minecraft 세계 변경에 대한 승인이 아니다.**
> 2. M4 03~09단계는 **모의 공급자·합성 응답·오프라인 토크나이저 테스트만으로 구현·검증**하여 외부 네트워크 전송과 유료 호출을 `0회`로 유지한다. 실제 API 호출(M4 10~11단계)은 별도의 `0600` 키 구성, 명시적 외부 전송 동의(`consent.json`), 개별 테스트/건축 승인 이후에만 수행한다.
> 3. M4 01 초기안의 지원 종료·접근 제한 모델(`gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-4.1*`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`)은 전면 제외했다.

---

## 1. `Q-02` 최종 사용자 결정표 (19개 확정 항목, 확정일: 2026-12-23)

| #   | 결정 항목                    | 확정 설정                                        | 채택 근거 및 집행 규칙                                                                                                                                 | 연계 ADR                                                                                                                          |
| --- | ---------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **기본 공급자**              | **OpenAI**                                       | Responses API `strict: true` JSON Schema, 공식 `input_tokens.count`, 성숙한 `openai` TS SDK, 기본 학습 미사용, `Luna→Terra` 확장성                     | [ADR-0012](adr/0012-llm-provider-architecture.md)                                                                                 |
| 2   | **기본 모델**                | **`gpt-6-luna`**                                 | 공개 모델 지원 확인, 계정별 접근 미확인, 초저단가(`$0.10/$0.50`, 30m 캐시 쓰기 `$0.125`), 조절형 `reasoning.effort`(`none`~`max`). M4 10단계 실측 검증 | [ADR-0012](adr/0012-llm-provider-architecture.md), [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md) |
| 3   | **고품질 모델 후보**         | **`gpt-6.1-terra`**                              | 동일 공급자 내 시각 추론 특화·고품질 후보(`$1.00/$5.00`). 실측 미달·복잡 설계 시 명시적 설정 교체(단, 교체 시 비용 상한 재조정 필수)                   | [ADR-0012](adr/0012-llm-provider-architecture.md), [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md) |
| 4   | **초기 구현 범위**           | **공급자 1개, 모델 1개**                         | `packages/llm-provider/src/providers/openai/` + `gpt-6-luna` 단독 구현으로 초기 의존성·동의·검증 복잡도 최소화                                         | [ADR-0012](adr/0012-llm-provider-architecture.md)                                                                                 |
| 5   | **예비 공급자**              | **향후 Anthropic 또는 Google Paid**              | 초기 미구현; 필요 시 `LlmPort` 어댑터 추가(`claude-haiku-5-5`/`sonnet-5-6` 또는 `gemini-3.5-flash-lite` Paid)로 핵심 엔진 무수정 확장                  | [ADR-0012](adr/0012-llm-provider-architecture.md)                                                                                 |
| 6   | **로컬 AI**                  | **향후 선택적 지원**                             | 현재 PC WSL2에 CUDA·Linux ROCm 부재로 CPU 저속; M4 기본 미채택, 승인 없는 모델 다운로드 금지                                                           | [ADR-0012](adr/0012-llm-provider-architecture.md)                                                                                 |
| 7   | **모델 자동 전환**           | **금지**                                         | 고비용 모델 자동 승격, 타 공급자 자동 폴백, 종료 후 예고 없는 대체 모델 사용·자동 라우팅 전면 금지                                                     | [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md)                                                    |
| 8   | **작업당 토큰**              | **`8,000` 잠정 유지**                            | 현행 `NFR-03` 임의 상향 금지; M4 04(오프라인 토크나이저)·M4 10(실제 API) 실측 후 유지·조정 재검토                                                      | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 9   | **작업당 모델 호출**         | **최대 2회**                                     | 현행 `NFR-03` 유지; 실패·재시도 포함 전체 호출 수 집계                                                                                                 | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 10  | **모델 재시도**              | **최대 1회**                                     | `agent-core` `shouldRetryModelError()` 통제; 잔여 토큰·금액 충분 및 사용량 확인 시에만 허용 (`usageUncertain=true` 시 차단)                            | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 11  | **SDK 자동 재시도**          | **0회** (`maxRetries: 0`)                        | OpenAI SDK 기본 재시도(`2회`)를 영구 비활성화해 이중 재시도 및 예산 우회 차단                                                                          | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 12  | **요청당 비용 상한**         | **`$0.01`** (`10,000 μUSD`)                      | `gpt-6-luna` 8k 이론 상한(`$0.0040`, 최고 단가 기준)을 여유 수용하고 오설정 고비용 모델 호출을 사전 차단                                               | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 13  | **작업당 비용 상한**         | **`$0.02`** (`20,000 μUSD`)                      | 재시도 포함 작업 전체 상한(`gpt-6-luna` 일반 2회 `$0.0014`, 누적 8천 토큰의 이론 상한 `$0.0040` + 요청별 올림)                                         | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 14  | **일간 비용 상한**           | **`$0.50`** (`500,000 μUSD`)                     | **UTC 일(`YYYY-MM-DD`, 00:00Z 초기화)** 기준 영속 집계; **테스트 비용 포함** (`gpt-6-luna` 일반 ~714회/일)                                             | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 15  | **월간 비용 상한**           | **`$5.00`** (`5,000,000 μUSD`)                   | **UTC 월(`YYYY-MM`, 1일 00:00Z 초기화)** 기준 영속 집계; **테스트 비용 포함** (`gpt-6-luna` 일반 ~7,142회/월)                                          | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 16  | **M4 테스트 누적 비용 상한** | **`$1.00`** (`1,000,000 μUSD`)                   | 자동 초기화 없는 M4 테스트 누적 상한; **일간·월간 예산에 동시 포함(단일 원자 원장 집행으로 중복 차감 방지)**                                           | [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)                                                                         |
| 17  | **외부 전송**                | **최소 데이터와 상대 좌표**                      | `goal`, `regionSize`, 상대 좌표 압축 상태, `allowedBlocks`, JSON Schema만 전송. `worldId`·절대 좌표·비밀·경로·`goal` 민감정보 차단                     | [ADR-0015](adr/0015-external-data-consent-and-api-key-management.md)                                                              |
| 18  | **API 키**                   | **서비스 전용 `0600` 권한 제한 파일 우선**       | `0700` 디렉터리 내 `0600` 키 파일 우선(심볼릭 링크·`drvfs` 거절), 서비스 전용 환경 변수 보조, CLI 인자 `FORBIDDEN`, 로그 마스킹                        | [ADR-0015](adr/0015-external-data-consent-and-api-key-management.md)                                                              |
| 19  | **모델 버전**                | **제공되는 고정 버전 우선 및 응답 `model` 검증** | 공식 확인 ID(`gpt-6-luna`) 기준; 미존재 스냅샷 ID 임의 생성 금지, 계정 연동 후 `GET /v1/models` 확인 스냅샷만 고정; 응답 검증 필수                     | [ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md)                                                    |

---

## 2. OpenAI `gpt-6-luna` 공식 감사 및 사전 강제 한계 (2026-12-23)

1. **공식 지원 확인**: `gpt-6-luna` 공개 모델, Responses API(`POST /v1/responses`), `text.format` `type: "json_schema"` + `strict: true`, 계수 엔드포인트와 SDK 메서드(특정 모델·계정의 실제 성공은 미확인), 조절형 `reasoning.effort`(`none`, `low`, `medium`(기본), `high`, `xhigh`, `max`), 단가(Short `≤272K`: 입력 `$0.10`, 30m 캐시 쓰기 `$0.125`, 12h 캐시 쓰기 `$0.25`, 캐시 읽기 `$0.01`, 추론 포함 출력 `$0.50/1M`), `GET /v1/models`의 `shutdown_date` 속성 확인.
2. **원격 토큰 카운트 API의 외부 전송 경계**: `POST /v1/responses/input_tokens`도 사용자 목표와 압축 상태를 OpenAI 서버로 전송하므로 **유효한 `consent.json` 없이 호출 금지**한다. M4 03~09단계는 오프라인 토크나이저/모의 카운터만 사용한다.
3. **사전 예산 강제 가능 범위 vs 공급자 측 한계**:
   - **사전 강제 가능**: 정수 `micro-USD` 올림 계산 + `max_output_tokens`(추론 토큰 포함) + 최대 입력 단가(캐시 쓰기 할증 포함)로 호출 전 요청·작업·일·월·테스트 5개 버킷을 단일 원자 예약 잠금.
   - **공급자 측 한계**: ① 동기 호출이 이미 OpenAI 서버에 도달한 뒤 발생한 클라이언트 `AbortSignal`/타임아웃에 대해서는 서버 측 과금 `0원`을 보장할 수 없으므로 `usageUncertain=true` + 예약 최대액 보수 정산 + 후속 호출 차단을 강제한다. ② 응답 `model` 불일치 검출은 **이미 발생한 1회 외부 전송과 과금을 사전 예방하지 못하며**, 해당 응답 폐기·재시도 차단·보수 정산·감사 기록(`unexpectedModelRouting`)으로 후속 피해를 막는 Fail-Closed 방어선이다.

---

## 3. 확정 예산 기준 예상 사용량 (`gpt-6-luna`, 1 USD = 1,339 KRW 가정)

| 예산 항목                 | 확정 상한 (USD / μUSD / 가정 KRW)          | `gpt-6-luna` 일반 요청 (`2,000 / 1,000`, `$0.00070`) | `gpt-6-luna` 중형 요청 (`3,000 / 2,000`, `$0.00130`) | 비고                                                                              |
| ------------------------- | ------------------------------------------ | ---------------------------------------------------: | ---------------------------------------------------: | --------------------------------------------------------------------------------- |
| 요청당 상한               | **`$0.01`** (`10,000 μUSD`, `~13원`)       |                       1회 `$0.00070` (상한의 `7.0%`) |                      1회 `$0.00130` (상한의 `13.0%`) | 4천 입력 전량 30분 쓰기 + 4천 출력 `$0.00250` (25%), 8천 이론 상한 `$0.004` (40%) |
| 작업당 상한 (재시도 포함) | **`$0.02`** (`20,000 μUSD`, `~27원`)       |                  최대 2회 `$0.00140` (상한의 `7.0%`) |       1회 `$0.00130` _(잔여 토큰 부족으로 2회 차단)_ | 오설정 고비용 모델(`Terra` 등) 사전 차단                                          |
| 일간 상한 (UTC)           | **`$0.50`** (`500,000 μUSD`, `~670원`)     |                                         **714회/일** |                                         **384회/일** | 테스트 비용 포함, UTC `00:00Z` 초기화                                             |
| 월간 상한 (UTC)           | **`$5.00`** (`5,000,000 μUSD`, `~6,695원`) |                                       **7,142회/월** |                                       **3,846회/월** | 테스트 비용 포함, UTC 매월 1일 `00:00Z`                                           |
| M4 테스트 누적 상한       | **`$1.00`** (`1,000,000 μUSD`, `~1,339원`) |                     24종 × 3회(72회) ≈ `$0.05~$0.10` |                     24종 × 3회(72회) ≈ `$0.09~$0.15` | 일간·월간 예산에 포함, 자동 초기화 없음                                           |

---

## 4. 남은 미검증 항목 (M4 04·10단계 실측 예정) 및 M4 03단계 선행 조건

### 4.1 M4 04·10단계 실측 필요 항목

1. **공간·좌표·한국어 건축 설계 품질 (`35%` 미평가 영역)**: `gpt-6-luna`의 Minecraft 3D 건축 정확도는 M4 10단계 24종 평가 세트 실측 전까지 미확정(미달 시 명시적 설정 교체로 `gpt-6.1-terra` 검토 + 비용 상한 재조정).
2. **`8,000`토큰 잠정값 실측 검증**: M4 04단계(오프라인 토크나이저)와 M4 10단계(실제 API `usage`)에서 7종 형상 복잡도 및 24종 세트를 실측해 유지·조정 판단.
3. **`PLANNING` 호출 타임아웃 (`maxCallMs=10s`)**: 실제 API p95 응답 지연 실측 후 `NFR-02` 실행 예산(120s/10s)과 분리된 `modelCallTimeoutMs` 필요성 판단.
4. **OpenAI 날짜 고정 스냅샷 ID 및 계정 RPM/TPM**: 별도 허가 후 공개 ID와 계정 접근, 선택적 `shutdown_date` 및 실제 한도를 각각 확인한다. Luna의 날짜 고정 ID 제공은 미확인이다.

### 4.2 M4 03단계 구현 선행 조건 (모두 충족)

- `Q-02` 19개 항목 사용자 확정 완료 (2026-12-23)
- `ADR-0012~0016` 안전성 검토 통과 및 `채택` 완료 (2026-12-23)
- 기존 TypeScript 11패키지(428건) 및 Java 브리지(48건) 무회귀 기준선 유지
- **M4 03단계 범위**: `@voxelmind/llm-provider` 제품 패키지 골격(`@voxelmind/shared` 단독 워크스페이스 의존), `0600` 키 파일 우선 로더(심볼릭 링크·`drvfs`·`0644`·CLI 인자 차단), `consent.json` 동의 가드, `goal` 민감정보 로컬 차단기, 로컬 모델 수명주기·단가 레지스트리, 로그/오류 마스킹 단위 테스트(외부 API 호출·SDK 설치 아직 없음).

## 10-B3 공개 근거의 적용 범위

[재검토](M4_PROVIDER_EVIDENCE.md)는 공개 지원과 계정 권한을 분리한다. 단가와 기본 모델은 그대로 유지한다. 사전 비용 계산은 공식 과금 입력 상한과 계수 상한이 있을 때 적용할 수 있다. 기존 동의에 더해 독립 계수 동의와 실험별 예산·시도 승인이 필요하다. [ADR-0022](adr/0022-evaluation-approval-authority.md)는 제안이다.
