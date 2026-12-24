# M4 09/12 CLI 모델 설정·외부 전송 동의·비용 조회 검증

## 기준선과 범위

2026-12-23 `main`, HEAD `3290a87`. 시작 시 07·08 작업이 미커밋 상태였다. 추적 파일 24개 변경과 미추적 파일 11개를 유지했고 스테이징은 비어 있었다. [08단계](M4_SERVICE_INTEGRATION.md) 기준 12개 TypeScript 패키지, 107개 파일, 597건 중 CLI 62건, llm-provider 169건, agent-core 72건이었다. OpenAI SDK 7.80.0을 유지했다. [09단계 범위](M4_PLAN.md)와 [채택 정책](M4_Q02_DECISIONS.md)에 따라 실제 생성·원격 토큰 계수·사용자 데이터 전송·실제 키 접근·실제 사용자 동의 변경·실제 Minecraft 쓰기는 모두 0회다.

## 서비스와 프로필

[CLI](../apps/cli/src/cli-runner.ts)가 시작 시 세계와 AI를 각각 선택한다. 둘 다 기본값은 `simulation`이다. 기존 로컬 모델은 두 세계에서 그대로 동작한다. `minecraft` 세계의 `--config`는 브리지 설정 전용이다. 이 세계에서 `openai`를 선택하면 두 설정과 동의를 검사하고 브리지 접속 전에 차단한다. 세계나 AI 프로필을 클라이언트가 명시하면 인증한 같은 연결의 상태와 비교한다. 불일치 시 작업과 서비스 종료를 거절한다.

[서비스 조립부](../apps/cli/src/service/bootstrap.ts)는 엔드포인트 잠금 후 [모델 설정](../apps/cli/src/llm/profile.ts)을 열고 코어 종료 뒤 원장을 닫는다. 시작 실패 시에도 자원을 반납한다. `simulation` 세계의 제품 `openai` 서비스는 설정과 동의·원장을 확인할 수 있다. `transport=disabled`이며 `prepare`를 거부한다. 모의 응답이나 실제 API로 대체하지 않는다.

[테스트 조립부](../apps/cli/test/llm-fixtures.ts)만 `respond`를 주입한다. `transport=mock`에서 `createOfflineOpenAIProvider`가 시도별 `LlmAttemptFactory`를 제공한다. 기존 TaskService의 관찰, 정책 검증, 비용 예약, 설계, 계획 저장, 승인, 실행과 전체 목표 검증을 사용한다. [SDK 전송](../packages/llm-provider/src/providers/openai/client.ts)은 메모리 안에서 합성 응답만 처리한다. 제품 옵션과 환경 변수에는 모의 전송 선택 기능이 없다. 양쪽 모두 `providerVerified=false`, `externalRequests=false`다.

## 개인 파일과 동의

기본 `~/.config/voxelmind` 또는 `$XDG_CONFIG_HOME/voxelmind`에 서비스 사용자 소유 `0700` 디렉터리, `0600` 파일을 둔다. `provider.json`은 `openai`와 `gpt-6-luna`만 허용한다. [설정 계약](../packages/llm-provider/README.md)에 따라 `openai.key` 파일 우선, 없을 때만 서비스 전용 환경을 검사한다. 비밀정보 옵션은 `FORBIDDEN`이다. 키를 인자에 넣으면 CLI가 거부하기 전에도 셸 기록이나 프로세스 목록에 노출될 수 있다. 기존 로컬 시뮬레이션에서 목표에 섞인 키는 IPC 전 공통 마스킹을 거치고 OpenAI 요청은 차단한다.

[동의 명령](../apps/cli/src/llm/consent.ts)은 등록된 모델과 `transmissionScope`를 읽어 항목·목적·원격 계수·비용·철회 및 독립 승인을 안내한다. 대화형 터미널에서 `동의`를 입력해야 한다. 예시 입력·출력 각 1,000토큰의 캐시 없는 예상 비용은 $0.000600이다. 건축·복구 승인과 평가 예산은 따로 필요하다.

[저장 함수](../packages/llm-provider/src/consent-store.ts)는 열린 디렉터리를 잠그고 확인 전후의 디렉터리와 설정 파일 신원을 대조한다. `consent.json`에는 `provider`, `model`, `transmissionScopeHash`, `acceptedAt`만 기록한다. 임시 파일 동기화 후 기존 대상이 있으면 실패하는 링크 생성, 임시 이름 제거와 디렉터리 동기화를 거친다. 링크 수가 1인 파일만 읽는다. 사용자가 기존 동의를 철회한 다음 새 범위에 동의한다. 철회는 원장·감사를 삭제하지 않는다. 동일 OS 사용자가 직접 파일을 조작하거나 과거 사본으로 되돌리는 공격을 서명으로 판별하지는 않는다.

## 인증과 비용 조회

UDS와 세션 토큰은 `0600`이고 주체는 서비스가 결정한다. [IPC 계약](INTERFACES.md)은 버전 1을 유지한다. 기존 `service.status` 빈 요청에는 기존 필드만 반환한다. `includeLlm=true`를 요청한 클라이언트는 [닫힌 상태 스키마](../packages/shared/src/llm-status.ts)를 검증한다. 구형 서버의 해당 필드 거절에는 빈 요청으로 한 번 재조회한다. 모델 상태가 없으면 사용량을 추정하지 않는다. 인증정보, 원장 행과 입력 해시는 응답에 없다.

`llm budget`과 `llm usage`는 같은 집계를 반환한다. [원장](../packages/llm-provider/src/ledger.ts)은 설정 디렉터리의 `budget/budget-ledger.json`에 있다. 프로필이나 세계 데이터 경로, 모델 설정 파일 변경으로 평가 누계를 초기화하지 않는다. 서비스가 최초 생성하고 재시작 때 재개한다. 읽기 명령은 잠금 획득·복원·정산·시계 기록을 하지 않는다. 손상이나 조회 실패는 `budget: null`로 표시한다.

- 작업당 최대 8,000토큰, 2회 호출에 재시도 최대 1회가 포함된다. SDK 자동 재시도는 없다.
- 요청 $0.01, 작업 $0.02, UTC 일간 $0.50, 월간 $5.00, 평가 누적 $1.00이다. 금액은 정수 μUSD다.
- 예약·발행 중에는 예약액을 한 번만 차감한다. 정산 후에는 확정액, 불명 보수 정산액, 초과 정산액 중 하나를 반영한다. 관측 입력·출력 및 발행 표시 횟수는 전체 기간 합계다. 실제 데이터가 없는 불명 건을 토큰 실측치로 간주하지 않는다.
- 발행 표시 전 철회는 예약을 반환한다. 발행 표시를 저장하는 동안 철회되면 최종 동의 검사에서 전송을 막고 보수 정산한다. 이미 전송된 시도의 사용량은 정산하고 다음 시도부터 차단한다.

## 대표 시연

임시 HOME과 합성 파일만 사용했다. 별도 프로세스에서 `node apps/cli/dist/cli.js`에 다음 인자를 전달했다. 각 서비스는 포그라운드로 실행하고 다른 프로세스에서 조회했다. [사용자 가이드](CLI.md)에 `pnpm voxelmind` 사용법을 정리했다.

| 순서 | 실행한 인자                                                                                                                               | 확인 내용                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1    | `service start --profile simulation --llm-profile simulation --json`, `service status --json`, `llm budget --json`, `service stop --json` | 설정 없이 로컬 모델과 정상 종료                    |
| 2    | `service start --llm-profile openai --json`, `llm consent status --json`                                                                  | 무동의 시작 거부, 동의 없음                        |
| 3    | `llm consent grant`, `llm consent status --json`                                                                                          | 가상 터미널에서 명시적으로 확인하고 유효 동의 조회 |
| 4    | `service start --profile simulation --llm-profile openai --json`, `service status --json`, `llm budget`, `llm usage --json`               | 실제 전송 차단, 잔액 불변                          |
| 5    | `prepare --goal "돌 표식" --json`, `llm consent revoke --json`, `service status --json`, 같은 준비 요청, `service stop --json`            | 제품은 두 요청 모두 거부, 철회 즉시 반영           |

별도로 [모의 E2E](../apps/cli/test/llm-integration.test.ts)는 `runCli`와 실제 UDS를 사용했다. 테스트용 서비스에서만 다음 흐름을 확인했다.

1. 합성 동의 후 `prepare --goal "돌 표식 한 칸을 놓아 줘" --region 0,0,0:0,0,0 --llm-profile openai`로 등록했다. `get`에서 저장된 한 셀 계획과 `AWAITING_APPROVAL`을 확인했다.
2. 승인 없는 `execute`는 `APPROVAL_REQUIRED`이고 세계 쓰기는 0회였다. `approve`의 독립 확인 후 승인과 저장 계획 해시를 대조했다. 발급된 승인으로 `execute`를 호출하고 `get`에서 `COMPLETED`를 확인했다.
3. 합성 입력 500·출력 80토큰, 1회, 확정 90 μUSD가 서비스 감사·원장·CLI에서 일치했다. 잔여액은 일간 $0.499910, 월간 $4.999910, 평가 $0.999910이었다. 실제 청구는 없었다.
4. 철회 후 신규 준비와 무동의 재시작이 거부됐다. 다시 동의해 재시작한 뒤 누적액이 유지됐다.

## 장애와 보안 시험

| 요구 항목 | 검증 결과와 근거                                                                                                                                                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1~9       | 기본·명시적 simulation, 잘못된 조합·주입·중복·불일치 거절. [프로필](../apps/cli/test/minecraft-profile-config.test.ts), [모의 브리지](../apps/cli/test/minecraft-service-integration.test.ts)                                                                                                                                  |
| 10~16     | 권한·소유자·링크·교체·키 옵션·예외 및 출력 검사. 소유자 불일치는 실효 UID 모의로 검증. [CLI 개인 파일](../apps/cli/test/llm-consent.test.ts), [공급자 설정](../packages/llm-provider/test/config.test.ts)                                                                                                                      |
| 17~27     | 기본 거부, 파이프·EOF·취소, 명시적 저장·철회, 시각·모델·범위 오류, 기존 파일 보존. [동의](../apps/cli/test/llm-consent.test.ts)                                                                                                                                                                                                |
| 28~30     | 예약·발행 표시 직후와 재시도 전 철회, 재시작, 진행 중 응답 정산. [CLI 서비스](../apps/cli/test/llm-integration.test.ts), [시도별 검사](../packages/llm-provider/test/service-failures.test.ts)                                                                                                                                 |
| 31~34     | 구형 요청·응답, 인증 전 거절, 미지 필드·주체·정책 주입 거절, 텍스트·JSON 차단 안내. [IPC](../apps/cli/test/ipc-framing-and-protocol.test.ts), [모델 상태](../apps/cli/test/llm-integration.test.ts)                                                                                                                            |
| 35~41     | 예약 중 반복 조회 후 원본 바이트 동일, 불명·초과 분리, 손상 시 조회 불가. [한도 소진](../packages/llm-provider/test/service-ledger.test.ts), [UTC 경계와 복원](../packages/llm-provider/test/ledger.test.ts)                                                                                                                   |
| 42~50     | [기존 다중 프로세스 건축](../apps/cli/test/cli-integration-e2e.test.ts), [모의 승인·실행·취소·실패·비용](../apps/cli/test/llm-integration.test.ts), [복구](../apps/cli/test/recovery-e2e.test.ts), [대조](../apps/cli/test/evaluation-reconciliation-e2e.test.ts), [격리](../apps/cli/test/restart-and-quarantine-e2e.test.ts) |

개발 중 기존 로컬 목표 마스킹 회귀를 수정했다. 별도 터미널에서는 `/proc/self/fd` 링크를 비교해 정상 동의가 거절됐다. 열린 디렉터리를 `fstat`으로 대조하도록 고치고 디스크립터 번호 변경 시험과 실제 터미널 시연을 다시 실행했다. 테스트의 계획 해시·감사 필드 경로도 기존 계약에 맞췄다.

## 전체 품질 확인

**M4 09/12 PASS**. Node.js 24.13.1과 pnpm 12.21.0에서 기존 597건과 신규 36건을 모두 통과했다. CLI는 62건에서 98건으로 증가했다. 기존 시험의 단언을 완화하지 않았고 한도 소진 시험에는 잔액과 보수 정산 대조를 추가했다.

| 루트 명령                         | 종료 코드 | 실행 결과                      | Turbo 캐시 적중 |
| --------------------------------- | --------: | ------------------------------ | --------------: |
| `TURBO_FORCE=true pnpm build`     |         0 | 12개 빌드                      |            0/12 |
| `TURBO_FORCE=true pnpm typecheck` |         0 | 선행 빌드 11개, 타입 검사 12개 |            0/23 |
| `pnpm lint`                       |         0 | 루트 ESLint                    |       해당 없음 |
| `TURBO_FORCE=true pnpm test`      |         0 | 빌드 12개, 테스트 12개         |            0/24 |
| `pnpm format:check`               |         0 | 루트 Prettier                  |       해당 없음 |
| `git diff --check`                |         0 | 공백 오류 없음                 |       해당 없음 |
| `git status --short`              |         0 | 07·08 변경 포함, 스테이징 없음 |       해당 없음 |

| 실행 패키지       | 테스트 파일 |    통과 |
| ----------------- | ----------: | ------: |
| shared            |           6 |      94 |
| world-lock        |           1 |       5 |
| test-support      |           6 |      31 |
| world-engine      |           4 |      13 |
| design-engine     |           4 |      13 |
| voxel-engine      |           5 |      14 |
| build-engine      |          18 |      61 |
| minecraft-adapter |           4 |      20 |
| agent-core        |          16 |      72 |
| journal-store     |          10 |      43 |
| llm-provider      |          15 |     169 |
| cli               |          20 |      98 |
| **합계**          |     **109** | **633** |

기존 world-lock 자식 프로세스와 UDS 환경 제약을 고려해 전체 테스트는 일반 실행 환경에서 수행했다. 시간 제한 변경과 시험 생략은 없었다. Java와 Minecraft 브리지 코드는 변경하지 않아 Java 시험은 재실행하지 않았다. Paper 서버는 기동하지 않았다.

## M4 10 진입 경계

[24종 평가 계획](M4_EVALUATION_PLAN.md)의 오프라인 준비와 실제 실행은 별개다. 실제 실증 전에는 사용자 측의 안전한 키 설정, 본문과 원격 토큰 계수를 포함한 외부 전송 동의, 테스트 비용 한도와 개별 실행 승인이 필요하다. 실제 공급자 경로와 토큰·비용 검증도 후속 단계에 남아 있다. 평가를 시작하지 않았다. M6~M20 로드맵과 ADR-0017~0021의 Proposed 상태를 유지한다.
