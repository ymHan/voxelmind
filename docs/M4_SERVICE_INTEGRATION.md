# M4 08/12 DesignEngine 및 TaskService 모의 공급자 통합

2026-12-23 · **PASS** · M4 09 진입 가능 (**GO**, 미착수)

## 1. 작업 기준선

`main`의 HEAD는 `3290a87`이었다. 시작 시 [07단계](M4_ERROR_VERIFICATION.md) 미커밋 수정 10개와 미추적 4개가 있었고 인덱스 차이는 없었다. 기존 TypeScript 12패키지 103파일 546건 중 공급자 테스트는 11파일 118건이었다. Node.js 24.13.1, pnpm 12.21.0, 공식 SDK `openai@7.80.0`과 합성 응답을 사용했다.

## 2. 서비스 조립과 의존성

기본 CLI의 `SimulationLlmAdapter`는 기존 `LlmPort`로 동작한다. [테스트 조립 계층](../packages/llm-provider/test/service-fixtures.ts)에서 명시적으로 [모의 공급자 팩터리](../packages/llm-provider/src/providers/openai/provider.ts)를 `AgentCoreServiceConfig.llmPort`에 주입했다. 이 계층이 서비스 수명 동안 원장 잠금을 소유한다. 사용자 작업 요청으로 공급자, 모델, 엔드포인트나 전송 함수를 지정할 수 없다. 실패 시 대체 공급자를 호출하지 않는다.

`agent-core`는 [공통 타입](../packages/shared/src/llm-port.ts)을 통해 호출별 포트와 감사 정보를 받는다. `llm-provider`의 런타임 워크스페이스 의존성은 `shared` 하나다. 기존 테스트 전용 `agent-core`에 `journal-store`와 `world-lock`을 테스트 전용으로 연결해 실제 임시 파일과 OS 잠금을 검증했다. 12개 매니페스트의 제품·개발 의존 그래프를 위상 정렬해 12개 모두 방문했고 Turbo 빌드도 완료했다. 제품 소스와 매니페스트를 검색해 핵심 8개 패키지의 SDK 의존과 타 패키지 내부 경로 참조가 0건임을 확인했다. [ADR-0012](adr/0012-llm-provider-architecture.md)

## 3. 준비와 승인 흐름

```mermaid
flowchart TD
  A["TaskService.prepare · 요청과 정책 확인"] --> B["작업 등록 · 세계 관찰"]
  B --> C["PLANNING · 호출별 LlmPort"]
  C --> D["DesignEngine · 압축 상태와 잔여 예산"]
  D --> E["설정·동의·민감정보 검사 · 최종 본문 예약"]
  E --> F["작업 권한·잠금·격리·정책·동의·취소 재검사"]
  F --> G["발행 표시 · 공식 SDK 메모리 전송"]
  G --> H["응답·사용량 검증 · 상대 설계 확장"]
  H --> I["비용 정산 · DesignEngine 출력 검사"]
  I --> J["서비스 토큰 집계와 감사"]
  J -->|확정된 일시 실패와 잔여 예산| C
  J -->|거절·불명·취소| K["계획 채택 차단"]
  J -->|성공| L["계획 컴파일 · 정책 검증 · PLAN 저장"]
  L --> M["get · AWAITING_APPROVAL"]
  M --> N["독립 확인과 issueApproval"]
  N --> O["execute · 재검증 · 전체 목표 평가"]
```

[준비 조정자](../packages/agent-core/src/prepare.ts)는 요청 등록 이후 백그라운드에서 관찰하고 호출마다 최신 정책과 예산을 확인한다. [DesignEngine](../packages/design-engine/src/design.ts)은 손실 없이 압축한 세계 상태를 포트에 넘긴다. [어댑터](../packages/llm-provider/src/providers/openai/adapter.ts)는 SDK 직렬화 본문을 대조한 뒤 소유자·단계·revision과 서비스 환경을 재검사한다. 같은 버전의 정책 내용 변경도 차단한다. 전송 직전에 설정 파일, 모델 수명, 동의, 취소를 확인한다. 구조화 응답은 기존 검증기와 확장기를 한 번 거쳐 기존 설계 계약으로 돌아온다.

외부 전송 동의는 모델 요청에만 적용한다. 저장된 계획 조회 시 저널에 승인 기록이 없는 상태를 `authorized=false`로 확인했다. `TaskView`에 별도 승인 플래그를 추가하지 않았다. 승인 없는 실행은 `APPROVAL_REQUIRED`로 거절되고 테스트 확인 경계에서 계획 해시와 revision에 묶인 증명을 생성한 뒤에만 승인했다. 시작 커밋, 쓰기 의도, 직전 검증, UNKNOWN 격리와 사후 대조는 기존 실행 경로를 사용한다. [실행 계약](INTERFACES.md)

## 4. 호출·토큰·비용 정산 경계

```mermaid
stateDiagram-v2
  [*] --> reserved: 토큰과 5개 비용 한도 통과
  reserved --> released: 미발행 확정
  reserved --> issued: 직전 검사 후 1회 표시
  issued --> settled: 사용량과 비용 확정
  issued --> uncertain: 토큰 또는 캐시 과금 불명
  issued --> overrun: 관측량이나 비용 초과
  reserved --> uncertain: 재시작 시 미완료
  issued --> uncertain: 재시작 시 미정산
  settled --> [*]
  released --> [*]
  uncertain --> [*]: 해당 작업 차단
  overrun --> [*]: 전체 신규 발행 차단
```

- 기존 `callDispatched`는 포트 호출을 곧 발행으로 보았다. 이제 미발행 표시, 불명 false, 입력·출력 0이 일치할 때만 발행 집계를 생략한다. 기존 포트의 생략 동작은 1회 집계다. 신뢰된 서비스는 고유 시도 ID와 작업 ID를 원장에만 연결한다.
- [작업 추적기](../packages/shared/src/model-budget.ts)는 발행된 시도의 확인 토큰을 한 번 누적한다. [영속 원장](../packages/llm-provider/src/ledger.ts)은 재시작을 고려해 이력을 독립 검증하고 요청별 비용을 한 번 반영한다. 예약은 12시간 캐시 쓰기 상한을 적용한 보류액이다. 정산 때 보류액을 실측 비용으로 교체한다. 추론은 출력에, 캐시 읽기·쓰기는 입력에 포함된다.
- 입력 500·출력 80, 읽기 50·30분 쓰기 20·12시간 쓰기 10은 88 μUSD다. 확정 실패와 성공 각 1회 뒤 2회, 1,160토큰, 176 μUSD, 잔여 0회·6,840토큰을 확인했다. 요청·작업·UTC 일·UTC 월·평가 상한은 10,000·20,000·500,000·5,000,000·1,000,000 μUSD다. [Q-02](M4_Q02_DECISIONS.md) · [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)
- 토큰 자체가 불명이면 사용량을 생략한다. 합계가 확인되고 캐시 또는 모델 근거가 불명이면 합계와 `usageUncertain=true`를 함께 전달한다. 두 경우 모두 최대 예약액을 반영하고 해당 작업을 차단한다. 초과 시 관측값을 저장하고 후속 신규 예약과 발행을 전역 차단한다.
- 원장 저장 실패는 정상 작업 저널에 `FAILED / JOURNAL_ERROR`로 기록한다. 정산 저장 직전 원자 교체 실패를 주입해 계획 미채택, 닫힌 원장의 후속 요청 차단과 재개 시 최대액 복원을 확인했다. 원장의 재개 모드는 `resume`이다.

## 5. 재시도·시간·감사

[서비스 정책](../packages/agent-core/src/budget.ts)이 재시도를 결정한다. SDK·개별 요청 자동 재시도는 0이다. 작업당 최대 2회·8,000토큰, 재시도 1회다. 실패 정산, 불명 여부, 취소와 정책을 확인한 뒤 다음 시도에서 본문 전체를 다시 예약하고 동의와 권한을 다시 확인한다. 401·403은 재시도하지 않는다. 408·504는 TIMEOUT, 429·500·502·503은 일시 오류 후보다. [07단계 오류표](M4_ERROR_VERIFICATION.md)

호출 기한은 정책과 10초 중 작은 값이다. 9,999ms에 취소한 후 10,000ms에 만료되면 뒤늦은 타이머가 취소 사유를 덮어쓰던 문제를 수정했다. 중단된 모의 포트는 지연된 전송과 독립적으로 정산을 마친다. 서비스는 취소 후 응답을 채택하지 않는다. 기존 실행 예산 120초와 개별 10초는 [실행 시작 경로](../packages/agent-core/src/execution-start.ts)에서 별도로 설정한다.

[TaskAuditLogger](../packages/agent-core/src/observability.ts)의 `MODEL_CALL_RECORDED`는 시도 기록이다. `callDispatched`로 실제 발행을 구분한다. 모의 프로필·공급자·모델, 재시도, 호출 횟수, 입력·출력·누적 토큰과 잔여량, 캐시·추론 상세, 예약·정산 μUSD와 상태, 불명 여부, 경과 시간과 결과 코드를 기록한다. 서비스가 보유한 이력과 JSON 직렬화한 감사 수신 기록을 검사했다. 내부 작업·세계 ID는 로컬 감사에만 사용하며 요청 원문, 원본 응답, 인증 헤더는 로그에서 제외한다. 장기 비용 복원 근거는 영속 원장이다.

## 6. 대표 건축물

[합성 설계](../packages/llm-provider/test/eval-fixtures.ts)와 [서비스 검증](../packages/llm-provider/test/service-planning.test.ts)에서 음수 원점, 상대 좌표 요청, 같은 요청 ID 재등록, 실제 FileJournal의 PLAN과 조회 결과, 승인 전 쓰기, 최종 모의 세계 상태 및 영역 밖 표식 블록을 대조했다. 각 요청은 입력 500·출력 600토큰, 348 μUSD로 정산했다.

| 사례               | 초기 조건    | 전체 목표 | 변경 | 승인 전 쓰기 | 최종 상태 |
| ------------------ | ------------ | --------: | ---: | -----------: | --------- |
| EVAL-N01 기준 집   | 공기         |       100 |   80 |            0 | COMPLETED |
| EVAL-N02 확장형 집 | 공기         |       245 |  168 |            0 | COMPLETED |
| EVAL-N03 돌 창고   | 공기         |        96 |   76 |            0 | COMPLETED |
| EVAL-N01 기준 집   | 돌 바닥 25셀 |       100 |   55 |            0 | COMPLETED |

## 7. 필수 시나리오와 근거

번호는 요청의 38개 인수 항목에 대응한다. 신규 테스트는 4파일 51건이다.

| 번호            | 확인 사항                                                                                       | 근거                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1               | 기본 simulation 서비스 기동, 승인·실행·복구                                                     | 기존 [CLI 통합](../apps/cli/test/cli-integration-e2e.test.ts), [프로필 경계](../apps/cli/test/simulation-profile-and-boundary.test.ts)                                                                                      |
| 2, 8, 35        | SDK 모의 전송, 4건의 실제 비용과 사용량, 승인 전 실행 거절                                      | [계획·실행 9건](../packages/llm-provider/test/service-planning.test.ts)                                                                                                                                                     |
| 3~7             | 동의 누락·철회·범위 변경, 설정·모델·공급자 불일치, 수명 종료, 민감 목표와 설정 주입 차단        | [권한·오류 21건](../packages/llm-provider/test/service-failures.test.ts)                                                                                                                                                    |
| 9~11, 21~22, 24 | 첫 실패 후 성공, 두 번째 실패, 잔여 토큰 부족, 401·403·408·429·500·502·503·504, 재시도 전 철회  | [서비스 재시도](../packages/llm-provider/test/service-failures.test.ts)                                                                                                                                                     |
| 12~13           | 요청·작업 한도 +1 μUSD 거절을 예약 단계에 주입하고 발행 0회 확인                                | [원장 통합 12건](../packages/llm-provider/test/service-ledger.test.ts), [기존 비용 경계](../packages/llm-provider/test/budget.test.ts)                                                                                      |
| 14~16           | 일간·월간·평가 한도별 합성 이력 재개 후 LIMIT_EXCEEDED, 잔액 불변                               | [원장 통합](../packages/llm-provider/test/service-ledger.test.ts)                                                                                                                                                           |
| 17~20, 23       | 429·500·단절 사용량 불명, 캐시 불명·모델 불일치, 출력 초과, 저장 실패 복원                      | [원장 통합](../packages/llm-provider/test/service-ledger.test.ts)                                                                                                                                                           |
| 25~29           | 등록 전·관찰 후·예약 후·발행 후·정산 중·재시도 직전 취소, 타임아웃, 지연 성공과 오류, 정책 변경 | [취소·경쟁 9건](../packages/llm-provider/test/service-cancellation.test.ts), [예약 직후 검사](../packages/llm-provider/test/service-failures.test.ts)                                                                       |
| 30~34           | 모호함 NEEDS_INPUT, 영역 밖·미허용 블록 REJECTED, 잘못된 JSON·변경 초과 FAILED                  | [설계 검증](../packages/llm-provider/test/service-planning.test.ts)                                                                                                                                                         |
| 36~38           | 실패 시 쓰기 0회, 같은 목표의 작업별 신호·원장·감사 분리, 인증정보와 원문 미노출                | [작업 분리](../packages/llm-provider/test/service-cancellation.test.ts), [감사 수신 검사](../packages/llm-provider/test/service-failures.test.ts), [기존 동시 호출](../packages/llm-provider/test/openai-isolation.test.ts) |

현재 단가와 8,000토큰 상한에서는 단일 요청과 작업의 금액 한도에 도달할 수 없다. 12~13은 실제 `checkCostLimits`의 거절 결과를 사용했다. 14~16은 실제 4,000 μUSD 예약에서 만든 합성 이력을 원장에 복원했다. 월 한도 시험은 UTC 10일간 1,250건을 분산해 시험 당일 지출이 0인 상태에서 월간 5,000,000 μUSD 차단을 검증했다. 테스트 전용 임시 디렉터리만 사용했다.

## 8. 회귀 결과와 범위

최종 TypeScript 회귀는 12패키지 107파일 597건이다. 기존 103파일 546건과 신규 4파일 51건을 포함한다. 공급자 패키지는 기존 118건과 신규 51건으로 총 169건이다.

| 루트 명령                                | 종료 코드 | 캐시 적중 / 작업 | 실행 범위                  |
| ---------------------------------------- | --------: | ---------------: | -------------------------- |
| `TURBO_FORCE=true pnpm build`            |         0 |             0/12 | 12패키지                   |
| `TURBO_FORCE=true pnpm typecheck`        |         0 |             0/22 | 12패키지 및 선행 빌드 10개 |
| `pnpm lint`                              |         0 |        해당 없음 | 루트 ESLint                |
| `TURBO_FORCE=true pnpm test`             |         0 |             0/24 | 빌드 12개와 테스트 12개    |
| `pnpm format:check`                      |         0 |        해당 없음 | 루트 Prettier              |
| `git diff --check`, `git status --short` |      각 0 |        해당 없음 | 작업 트리                  |

패키지별 파일 수/통과 건수는 shared 6/94, world-lock 1/5, test-support 6/31, world-engine 4/13, design-engine 4/13, voxel-engine 5/14, build-engine 18/61, minecraft-adapter 4/20, agent-core 16/72, journal-store 10/43, llm-provider 15/169, cli 18/62다. [07단계](M4_ERROR_VERIFICATION.md)의 world-lock 자식 출력 제약을 고려해 전체 테스트는 일반 실행 환경에서 수행했다. Java와 브리지 코드 변경이 없어 Java 테스트는 재실행하지 않았다.

[08단계 조건](M4_PLAN.md)을 충족했다. CLI 설정·동의·비용 조회 통합은 09단계 범위로 미착수다. 제품 CLI의 모델 경로는 simulation이다. 메모리 전송과 합성 설정으로 검증했으며 `providerVerified=false`다. 실제 AI API·원격 계수·실제 키 조회·실제 동의 생성·Minecraft 기동·실제 세계 변경은 0건이다. 실제 모델의 설계 품질, strict 수락, 토큰·과금과 지연은 별도 실증 범위다.
