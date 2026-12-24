# M4 07/12 응답·오류·취소·재시도 검증

2026-12-23 · 공식 SDK 모의 장애 주입 **PASS** · 08단계 **GO** (미착수)

## 기준선과 정상화

시작 시 `main`의 HEAD는 `3290a87`, 06단계 완료 커밋은 `5f26d90`이었다. 작업 트리와 인덱스 차이는 없었다. Node.js 24.13.1, pnpm 12.21.0, 설치된 `openai@7.80.0`을 사용했다. [06단계 기록](M4_OPENAI_VERIFICATION.md)의 TypeScript 12패키지 100파일 506건 중 공급자 패키지 8파일 78건을 수정 전에 다시 실행해 통과를 확인했다.

- [오류 변환기](../packages/llm-provider/src/providers/openai/errors.ts)에서 타입 단언 후 바로 속성을 읽어 `null`과 `undefined`는 각각 `TypeError`를 던졌고, 일반 객체 `{status: 429}`도 재시도 후보가 됐다. 해당 파일 Prettier 검사도 종료 코드 1이었다. 실제 예외와 SDK 클래스 확인, 속성 접근 실패 처리, 고정 메시지로 수정했다.
- [어댑터](../packages/llm-provider/src/providers/openai/adapter.ts)의 기존 catch는 HTTP 상태를 모두 버렸다. 취소·동의 철회 처리 후 SDK 예외를 변환하고 `ErrResult`와 관측 정보를 같은 수준에서 반환한다. 누락됐던 오류 테스트를 포함해 3파일을 추가했다. 체크포인트 복원 없이 시작 트리에서 작업했다.
- [응답 검증](../packages/llm-provider/src/providers/openai/response.ts)은 완료 상태에 섞인 `finish_reason`, 추론 항목의 요약 배열과 출력의 주석 배열 누락을 거절한다. [사용량 검증](../packages/llm-provider/src/providers/openai/usage.ts)은 명시적으로 잘못된 캐시 수명 내역과 생략을 구분한다. [원장](../packages/llm-provider/src/ledger.ts)은 비용 불명 시에도 확인된 합계를 저장하며 재시작 시 명시적 `cache: null`을 캐시 0으로 재해석하지 않는다.

## 오류 분류와 실제 재시도

| SDK 예외 또는 HTTP 상태              | 반환 코드      | 기본 retryable | 모의 검증                                      |
| ------------------------------------ | -------------- | -------------- | ---------------------------------------------- |
| 400, 404, 409, 422                   | PROVIDER_ERROR | false          | 단일 발행, 재시도 후보 제외                    |
| 401, 403                             | FORBIDDEN      | false          | 확인된 비용 정산 후 재시도 0회                 |
| 408, 504                             | TIMEOUT        | true           | 시간 제한 적용, 504 확정 사용량에서 1회 재시도 |
| 429, 500, 502, 503                   | PROVIDER_ERROR | true           | 확정 사용량과 예산이 허용하면 최대 1회         |
| APIConnectionTimeoutError            | TIMEOUT        | true           | 발행 후 사용량 불명 시 차단                    |
| APIConnectionError                   | PROVIDER_ERROR | false          | 단절 후 확정 근거가 없으면 불명                |
| APIUserAbortError, 사용자 취소       | CANCELLED      | false          | 지연 성공·오류 폐기                            |
| 기타 상태, 일반 객체, 예외 판별 실패 | PROVIDER_ERROR | false          | 원본 본문·헤더·원인 미노출                     |

SDK의 연결 시간 초과는 연결 오류의 하위 클래스이므로 먼저 검사한다. `retryable`은 후보 표시다. 모델 불일치 시 `unexpectedModelRouting`으로 폐기하고, 예약 초과는 `LIMIT_EXCEEDED`로 차단한다. 합계만 확인되고 캐시가 불명인 실패는 일반 포트 호출자에게도 재시도 불가로 전달한다.

테스트 호출자가 [서비스 판단 함수](../packages/agent-core/src/budget.ts)와 [공통 추적기](../packages/shared/src/model-budget.ts)를 공개 API로 사용했다. SDK와 개별 요청의 `maxRetries`는 각각 0이다. 사용량 확정, 정책·취소 검사, 잔여 호출과 재시도 횟수, 다음 요청 전체의 토큰·비용 예약, 권한과 동의 재검증이 필요하다. 작업당 8,000토큰·2회 호출·재시도 1회, 호출당 최대 10초를 적용했다. 요청·작업·UTC 일·UTC 월·평가 한도는 각각 10,000·20,000·500,000·5,000,000·1,000,000 μUSD다. [Q-02](M4_Q02_DECISIONS.md) · [ADR-0014](adr/0014-token-and-cost-budget-enforcement.md)

## 발행과 정산 경계

| 시점                                  | 확인한 동작                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| 예약 전 또는 예약 거절                | 모의 전송 0회. 확실한 미전송은 입력·출력 0, 불확실성 false                                   |
| 예약 후 발행 표시 전 취소             | 호출자가 예약 1회 해제. 중복 해제와 정산 거절                                                |
| 발행 표시 후 SDK 전송 직전            | 본문 일치와 동의 재검사. 철회 시 전송 0회. 이미 표시한 시도는 호출자가 정산                  |
| 발행 후 연결 단절·무응답·관측 전 취소 | 사용량 생략, 불명 true, 예약 최대액 반영, 재시작 후에도 해당 작업 차단                       |
| HTTP 실패·잘못된 설계·관측 직후 취소  | 설계 폐기, 확인된 토큰과 캐시 보존. 입력 500·출력 80의 두 시도 뒤 6,840토큰·0회 잔여         |
| 합계 확인, 캐시 불명 또는 모델 불일치 | 12시간 캐시 예약의 최대액 보수 정산, 합계와 불명 상태 동시 복원                              |
| 실제 예약 초과                        | 출력 1,001 대 예약 1,000을 오류 응답에서도 기록. 초과 이후 전역 신규 예약·발행 차단          |
| 저장 실패·프로세스 종료               | 미완료 예약·발행은 재시작 시 보수 정산. 확정 기록의 동일 정산은 멱등, 상충하는 재정산은 거절 |

## 장애 주입 매트릭스

아래 32종은 장애 종류별 집계다. 동일 상태의 사용량 유무나 입력 변형은 한 종류로 계산했다. 신규 테스트는 오류 17건, 재시도·원장 17건, 취소 6건이다.

| 번호  | 장애 유형                                              | 실행 근거와 확인값                                                                                                                                                                                                                                                                       |
| ----- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01~12 | HTTP 400·401·403·404·408·409·422·429·500·502·503·504   | [오류 테스트](../packages/llm-provider/test/openai-errors.test.ts)에서 각 상태의 코드·후보·사용량·전송 1회·전역 fetch 0회 확인. [재시도 테스트](../packages/llm-provider/test/openai-retry.test.ts)에서 429·500의 사용량 유무, 두 번째 실패와 잔액 확인                                  |
| 13~14 | 연결 단절, SDK 시간 초과                               | [오류 테스트](../packages/llm-provider/test/openai-errors.test.ts)에서 중첩 예외와 AbortError 주입, 미확정 사용량 확인. 일반 객체·위조 원형·접근자 예외도 검증                                                                                                                           |
| 15~18 | 잘못된 JSON, 빈 응답, 중복 키, 256 KiB 초과            | [오류 테스트](../packages/llm-provider/test/openai-errors.test.ts)와 [기존 SDK 테스트](../packages/llm-provider/test/openai.test.ts)에서 이스케이프 중복 키, 한글 UTF-8 초과, 유효 사용량 보존과 설계 폐기 확인                                                                          |
| 19~22 | 출력 잘림, 거절, 미지원 출력, 모델 불일치              | [기존 SDK 테스트](../packages/llm-provider/test/openai.test.ts)와 [응답 경계](../packages/llm-provider/test/openai-errors.test.ts)에서 incomplete·max_output_tokens·length, refusal, 도구 출력, 필수 필드와 모델 대조                                                                    |
| 23~26 | 사용량 누락, 추론 수량 오류, 캐시 내역 오류, 예약 초과 | [기존 SDK 테스트](../packages/llm-provider/test/openai.test.ts)와 [원장 연계](../packages/llm-provider/test/openai-retry.test.ts)에서 불명·합계·초과 구분과 재시작 후 차단 확인                                                                                                          |
| 27~29 | 잔여 토큰 부족, 일간 비용 부족, 호출 횟수 소진         | [재시도 테스트](../packages/llm-provider/test/openai-retry.test.ts)에서 추가 전송 0회. [한도 검사](../packages/llm-provider/test/budget.test.ts)와 [영속 원장](../packages/llm-provider/test/ledger.test.ts)에서 정수 비용 경계, 동시 예약, 저장 실패와 강제 종료 복원 확인              |
| 30~32 | 발행 전 취소, 발행 후 취소, 동의 철회                  | [취소 테스트](../packages/llm-provider/test/openai-cancellation.test.ts), [요청 격리](../packages/llm-provider/test/openai-isolation.test.ts), [기존 SDK 테스트](../packages/llm-provider/test/openai.test.ts)에서 예약 반환, 첫 중단 사유, 지연 응답과 재정산 거절, 발행 전 재검증 확인 |

가짜 시계로 9,999ms와 10,000ms에서 취소·기한 만료 순서를 바꿨다. 신호를 무시한 전송에서도 타이머와 부모 리스너가 0개로 돌아왔다. 동일 목표·역순 완료, A만 실패 또는 취소, B 정상 완료에서 각 설계·오류·사용량과 신호를 대조했다. 같은 본문의 두 작업은 A의 최대 예약액과 B의 실측 비용을 독립 정산했고 지연·중복 응답 뒤 정산 호출 수는 총 2회였다.

## 외부 호출 차단과 범위

[클라이언트](../packages/llm-provider/src/providers/openai/client.ts)는 합성 인증과 고정 `.invalid` 주소의 POST /responses만 메모리 전송에 연결했다. 기존 SDK 테스트에서 인증 환경 자동 조회 0회, 클라이언트와 요청의 자동 재시도 0회, 전역 fetch 호출 0회를 확인했다. 12개 매니페스트와 제품 소스 검색에서 SDK 의존과 import는 공급자 패키지에만 있었다. 실제 AI 호출·원격 계수·실제 동의 생성·Minecraft 서버 기동·세계 변경은 0건이다. Java와 브리지 코드는 변경하지 않아 Java 검증은 재실행하지 않았다.

## 전체 회귀

루트 강제 실행에서 기존 100파일 506건과 신규 3파일 40건을 합쳐 **12패키지 103파일 546건 통과, 실패 0건**을 확인했다. 테스트 명령의 Turbo 24개 작업은 12개 빌드와 12개 테스트를 포함한다.

| 명령                                     | 최종 종료 코드 | 캐시 적중 / 작업 | 실행 범위                  |
| ---------------------------------------- | -------------: | ---------------: | -------------------------- |
| `TURBO_FORCE=true pnpm build`            |              0 |             0/12 | 12패키지                   |
| `TURBO_FORCE=true pnpm typecheck`        |              0 |             0/22 | 12패키지 및 선행 빌드 10개 |
| `pnpm lint`                              |              0 |        해당 없음 | 루트 ESLint                |
| `TURBO_FORCE=true pnpm test`             |              0 |             0/24 | 12패키지 103파일 546건     |
| `pnpm format:check`                      |              0 |        해당 없음 | 루트 Prettier              |
| `git diff --check`, `git status --short` |           각 0 |        해당 없음 | 작업 트리                  |

패키지별 파일 수/통과 건수는 shared 6/94, world-lock 1/5, test-support 6/31, world-engine 4/13, design-engine 4/13, voxel-engine 5/14, build-engine 18/61, minecraft-adapter 4/20, agent-core 16/72, journal-store 10/43, llm-provider 11/118, cli 18/62다.

첫 전체 테스트는 샌드박스에서 [world-lock 자식 프로세스 검사](../packages/world-lock/test/world-lock.test.ts)의 종료 코드는 0이었으나 출력이 기대값 `0` 대신 빈 문자열이어서 종료 코드 1로 중단됐다. 일반 실행 환경에서 같은 명령으로 통과했다. journal-store의 5초 제한 시간 초과는 재현되지 않았다. 첫 전체 서식 검사는 원장과 어댑터의 서식 차이로 종료 코드 1이었고 두 파일을 정리한 후 재검사했다. 기존 테스트·시간 제한·단언은 수정하지 않았다.

## 08단계 진입 조건

[07단계 완료 조건](M4_PLAN.md)인 장애 15종 이상 전수 통과와 자동 재발행·예산 우회 0건을 충족했다. 08단계의 서비스 주입과 감사 로그 통합은 미착수다. `providerVerified=false`이며 실제 모델의 strict 수락, 라우팅, 토큰·과금량, 실환경 지연은 향후 별도 실증 범위다.
