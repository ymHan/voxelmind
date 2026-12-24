# VoxelMind 공급자 설정과 전송 전 검사

M4 03~05단계에서는 [Q-02](../../docs/M4_Q02_DECISIONS.md)와 [ADR-0013](../../docs/adr/0013-structured-design-output-and-validation.md), [ADR-0015](../../docs/adr/0015-external-data-consent-and-api-key-management.md), [ADR-0016](../../docs/adr/0016-model-selection-version-pinning-and-provider-switching.md)의 오프라인 검사만 제공한다. 09단계에서 동의 파일의 생성과 철회를 추가했다. 공급자 설정과 키는 읽기 전용이다. 네트워크 요청은 보내지 않는다.

## 서비스 설정

서비스 부트스트랩이 저장소 밖의 전용 디렉터리 절대 경로를 `loadProviderConfig`에 전달한다. Linux/WSL2에서 정규화된 경로와 `/proc`이 필요하다. 서비스 실효 사용자 소유의 디렉터리(`0700`)와 일반 파일(`0600`, UTF-8, 최대 16 KiB)만 읽는다. 심볼릭 링크, 파일의 추가 하드 링크, drvfs·9p와 마운트 판별 실패는 거절한다.

- `provider.json`은 `{"provider":"openai","model":"gpt-6-luna"}` 두 필드만 받는다. 변경 시 서비스를 재시작한다. 엔드포인트, 폴백, 정책, 키는 설정이나 요청으로 주입할 수 없다.
- `openai.key`가 없을 때만 서비스 환경의 `VOXELMIND_OPENAI_API_KEY`를 확인한다. 로컬 형식 검사는 `sk-` 뒤 영숫자·하이픈·밑줄 16~509자, `sk-ant-` 제외, 파일에 한해 마지막 LF 또는 CRLF 한 번 허용이다. 계정 유효성은 검사하지 않는다. CLI에 키를 입력하면 거절되더라도 셸 기록에 남을 수 있다.
- 키 원문은 공개 설정에 포함하지 않는다. 진단용 메시지는 `redactor.redactText`, 도메인 오류는 `redactor.redactDomainError`를 통과시킨다. 외부 예외는 `redactor.fromException`으로 고정 오류로 변환한다. 원본 요청, 응답, 예외 객체, 전체 목표를 로깅하지 않는다.

## 동의와 민감정보

`authorize({ operation, goal })`은 생성(`generate`)과 원격 카운트(`count`)에 공통으로 적용한다. 성공 결과에는 고정 엔드포인트와 경고만 있다. 송신 직전에 매번 호출하며 결과를 저장하거나 재사용하지 않는다. 동의와 BUILD·RECOVERY 승인은 서로 대체할 수 없다.

`consent.json`에는 문자열 `provider`, `model`, `transmissionScopeHash`, `acceptedAt`만 허용한다. 시각은 UTC ISO 8601 초 또는 밀리초 단위(Z)이며 미래 시각은 거절한다. 해시는 공개된 `transmissionScope` 순서 그대로 `JSON.stringify`한 UTF-8 바이트의 SHA-256 소문자 16진수다. 목표, 영역 크기, 상대 좌표 압축 상태, 허용 블록, 출력 JSON Schema의 의미나 범위가 바뀌면 해당 항목 식별자를 갱신하고 재동의를 받는다. 파일 삭제로 철회하면 다음 검사부터 차단한다. 해시는 전송 범위 비교용이며 파일을 쓸 수 있는 동일 사용자에 대한 서명 검증 기능은 없다.

목표는 NFKC 정규화 후 등록 키, 공급자 키 접두사, 인증 헤더, 비밀번호·토큰 표기, 승인 ID·서명, 브리지 증거, 월드 ID·UUID, 긴 토큰 후보(영숫자 32자 이상 또는 하이픈·밑줄 포함 43자 이상), 드라이브·UNC 경로와 절대 경로를 검사한다. Linux 경로는 시작·공백·구분자 뒤의 슬래시와 주요 경로 접두사를 찾는다. 일반 좌표와 블록 ID는 허용한다. 인코딩·분할·난독화, 짧은 무표식 비밀, 문장에 붙은 특수 경로는 놓칠 수 있고 긴 식별자는 오탐할 수 있다. 이 검사는 후속 송신 페이로드의 필드 제한과 상대 좌표 검증을 대체하지 않는다.

## 모델과 단가

단가표 `2026-12-23.1`은 Q-02 §2의 Short 구간을 사용한다. 백만 토큰당 정수 μUSD로 입력 100,000, 출력 500,000, 캐시 읽기 10,000, 30분 쓰기 125,000, 12시간 쓰기 250,000이다. 예를 들어 30분 쓰기는 토큰당 0.125 μUSD다. 비용 계산기는 항목별 토큰 수와 단가의 곱을 정수로 합한 뒤 1,000,000으로 나누어 μUSD 단위로 올림한다.

종료일과 가격 변경일은 UTC 기준이다. 종료 예정 및 가격 변경 예정은 경고하고 종료일 또는 미반영 가격 변경일에 도달하면 차단한다. 응답의 모델 ID는 `validateResponseModel`로 정확히 대조한다. 불일치 시 `unexpectedModelRouting` 오류로 응답을 폐기하고 재시도하지 않는다. 이미 발생한 전송이나 과금은 되돌릴 수 없다. 모의 어댑터는 확인된 사용량과 불명 상태를 반환한다. 08단계에서 서비스 정산과 작업 감사를 연결했다.

## M4 04 오프라인 예산

`measureOffline`은 최종 문자열의 비교용 BPE 토큰 수와 UTF-8 바이트 수를 분리한다. `createOfflineEstimator`는 서비스가 제공한 직렬화 함수와 최대 출력량으로 동기 `LlmPort.estimateReservation`을 구성한다. 공식 Luna 인코딩과 공급자 포장 상한을 확인하지 못했으므로 `runOfflineCall`은 모의 응답만 받는다. [측정 보고서](../../docs/M4_OFFLINE_BUDGET.md)에 가정과 재현 절차를 기록했다. 원격 카운트에도 03단계의 동의 검사가 필요하다.

- 신뢰된 서비스가 별도 절대 경로로 `openBudgetLedger(path, "create")`를 한 번 호출한다. 새 디렉터리만 허용한다. 재시작은 동일 경로에 `"resume"`을 사용한다. 기존 원장 누락·손상 시 호출을 중단하며 빈 파일로 복구하지 않는다. Linux의 `/proc`과 `/usr/bin/flock`이 필요하다. 서비스가 디렉터리 잠금을 독점하고 종료할 때 `close()`를 호출한다.
- 각 시도에 고유한 요청 ID를 부여한다. 동일 작업 ID에 대해 기존 `TaskModelBudgetTracker`가 더 낮은 정책과 누적 8,000토큰·2회 한도를 적용한다. 재시도는 최대 한 번이며 `agent-core`가 결정한다. 모의 호출은 자체 재시도를 하지 않는다. `limits`, 평가 여부, 캐시 설정은 신뢰된 서비스에서 지정한다.
- `reserve`는 금액과 토큰, 단가 버전·단가표, ID와 입력의 다이제스트를 저장한다. `issue`는 실제 발행 직전 한 번만 허용하는 발행 표시다. 발행 표시 전에 미발행이 확실할 때만 `release`한다. `settle`은 확정 사용량을 예약 당시 단가로 계산해 차액을 반환한다. 캐시 사용 시 읽기와 두 쓰기 수량을 모두 제공해야 한다. `TokenUsage`에는 입력·출력 합계 두 필드만 둔다.
- `budget-ledger.json` 버전 1은 0600 임시 파일 동기화, 원자 교체, 디렉터리 동기화 후 재확인한다. 읽기·저장 실패 시 해당 핸들을 닫는다. 체크섬은 손상 탐지용이며 동일 사용자에 의한 정상 파일의 과거 버전 복원까지 탐지하지 못한다. 전체 스냅샷 32 MiB 한도에 도달하면 차단한다. 미완료 임시 파일은 복원 대상으로 사용하지 않는다.
- 일·월은 UTC 예약일에 귀속하며 이전 날짜에 예약한 미발행분은 다음 날 발행하지 않는다. 경계 후 정산도 예약일에 반영한다. 평가 비용은 한 기록에서 해당 일·월과 무기한 평가 누계에 함께 반영한다. 시각이 마지막 영속 변경 시각보다 이르면 신규 예약·발행을 중단하고 기존 정산과 반환만 허용한다.
- 재시작 때 남은 예약·발행분은 발행 표시 시각을 보존하며 최대액으로 보수 정산한다. 취소·통신 장애 등으로 사용량이 불명확하면 `usageUncertain`으로 해당 작업을 계속 차단한다. 예약 초과 시 관측된 사용량과 금액을 보존하고 전체 신규 예약·발행을 중단한다. 초과 토큰만 확인되고 캐시 정보가 불명확하면 관측 토큰의 최고 입력 단가 추정액과 예약액 중 큰 값을 사용한다.

## M4 05 구조화 설계

`serializeDesignRequest(input, policy)`는 고정 지시, 검사한 목표, `regionSize`, `relativeCompressedBlocks`, `allowedBlocks`, `outputJsonSchema`만 JSON으로 만든다. 압축 예외는 상대 `[x,y,z,block]`을 y·x·z 순으로 정렬한다. 세계 ID, 원점, 예산, 인증 정보, 요청 객체의 다른 필드는 복사하지 않는다. 허용한 고체와 목표 상태 표시용 공기를 구분한다. 정책의 세계 ID와 영역, 기존 민감정보 규칙, 이메일·식별자 표기·영역 밖 좌표도 검사한다. 자유 문장에 숨긴 개인정보와 절대 좌표의 의미를 모두 판별할 수는 없다. 실제 송신 경로와 연결하지 않았다.

`designWireSchema()`는 매번 독립된 스키마를 반환한다. `parseWireResponse(raw)`는 UTF-8 바이트 또는 문자열을 받아 256 KiB 이하에서만 파싱한다. 중복 키, 정수 이외 숫자 표기, 알 수 없는 속성을 거절한다. `OK`에는 빈 `reason`, 비어 있지 않은 `summary`와 명령 배열이 필요하다. `NEEDS_INPUT`과 `UNSUPPORTED`는 비어 있지 않은 `reason`과 빈 배열을 요구한다. `summary`는 모든 상태에 필요한 문자열이다.

`expandDesignResponse(raw, worldState, policy)`는 원문을 다시 검증하고 `OK`만 기존 `Design`으로 변환한다. 세 박스의 `from`과 `to`는 양 끝을 포함하고 `set_cell`은 `position` 하나를 사용한다. 각 좌표는 상대 정수 `{x,y,z}`다. 모든 명령은 `op`, `block`을 포함한다.

| 명령         | 적용되는 좌표                                                            |
| ------------ | ------------------------------------------------------------------------ |
| `fill_box`   | 박스 안의 모든 셀                                                        |
| `hollow_box` | x·y·z 중 한 축이라도 끝점인 셀. 어느 축이든 길이 1이면 전체              |
| `walls_box`  | x 또는 z가 끝점인 셀. x나 z 길이 1이면 전체, 높이만 1이면 한 층의 테두리 |
| `set_cell`   | 지정 셀 한 개                                                            |

모서리는 명령당 한 번만 쓴다. 내부 생략은 미지정이며 앞 명령의 결과를 유지한다. 빈 내부와 출입구를 목표에 포함하려면 `minecraft:air`를 명시한다. 마지막 명령이 이기며 확정된 목표로 비파괴·변경 수를 검사한다. [상한 근거와 검증 보고서](../../docs/M4_WIRE_VERIFICATION.md)에 15개 안전 조건과 측정 결과를 기록했다.

## M4 06 OpenAI SDK 모의 어댑터

`createOfflineOpenAIAdapter({ policy, config, maxOutputTokens, issue, respond })`는 [공식 SDK 모의 검증](../../docs/M4_OPENAI_VERIFICATION.md) 전용이다. 호출마다 합성 키, 고정 `.invalid` 주소, 주입한 메모리 전송 함수로 독립 클라이언트를 만든다. 실제 키를 인자로 받거나 기본 네트워크 전송으로 전환하는 기능은 없다. 테스트 설정은 임시 디렉터리와 합성 환경 객체로 구성한다.

1. `openAIRequest`는 측정용 본문과 직렬화 문자열을 반환한다. 이 함수만으로 동의나 예산이 확인되지는 않는다. `estimateReservation`은 같은 문자열의 UTF-8 바이트 수와 최대 출력을 더해 남은 예산을 검사한다. `providerVerified`는 계속 `false`다.
2. `generateDesignDetailed`는 동의 확인 후 신뢰된 호출자의 `issue(serialized, maxOutputTokens)`를 실행한다. 호출자는 시도별로 요청 ID를 따로 붙여 원장에 예약하고 발행 표시를 남긴다. 요청 본문을 시도 ID로 쓰지 않는다. SDK가 만든 바이트와 동의를 다시 확인한 후에만 `respond(serialized, signal)`에서 합성 HTTP 상태와 JSON을 받는다. SDK와 요청의 자동 재시도는 모두 0회다.
3. 성공 시 `value.usage`, 실패 시 `usage`와 바깥의 `cache` 및 `usageUncertain`을 읽는다. 캐시 내역 누락에 대비해 원장의 `cacheMode`는 `12h`로 예약한다. 발행 표시가 있는 시도만 호출자가 한 번 정산한다. 사용량 불명 또는 모델 불일치로 캐시 근거가 없으면 확인한 합계는 보존하고 원장의 불명 처리에 맡긴다. 확실한 미전송만 0으로 표시한다.
4. `generateDesign`은 기존 `LlmPort`의 일반 호출 경로다. 단독 어댑터의 호출자가 정산을 담당한다. 서비스에서는 아래 08단계 팩터리가 정산을 맡는다.

실제 모델의 인코딩·포장 비용과 strict 수락 여부는 미검증이다. 모의 시험 통과로 실제 호출이나 원격 계수를 허용하지 않는다.

## M4 07 오류와 재시도

공식 SDK 예외만 HTTP 상태로 분류한다. 401·403은 `FORBIDDEN`, 408·504와 SDK 시간 초과는 `TIMEOUT`, 사용자 중단은 `CANCELLED`다. 429·500·502·503과 시간 초과는 재시도 후보다. 일반 연결 단절, 나머지 HTTP 오류와 알 수 없는 예외는 재시도하지 않는다. 오류 메시지는 고정 문구로 반환한다. [상태별 표와 장애 주입 결과](../../docs/M4_ERROR_VERIFICATION.md)

- 호출마다 첫 중단 사유를 보존하고 타이머와 취소 리스너를 정리한다. 발행 후 사용량을 확인하지 못하면 `usage`를 생략한다. 이미 확인한 합계는 실패·취소에서도 보존한다. 캐시 근거가 불완전하거나 다른 모델로 라우팅된 경우에는 합계와 `usageUncertain=true`가 함께 올 수 있다.
- 호출자는 미발행이 확실한 예약만 반환한다. 발행 표시 후에는 상세 결과로 한 번 정산한다. 캐시를 `12h`로 예약하고 캐시 근거가 없으면 원장은 확인된 합계와 `cache: null`을 함께 저장한다. 불명 상태는 예약 최대액을 반영하고 해당 작업을 차단한다. 초과가 확인되면 관측값을 기록하고 전체 신규 예약과 발행을 중단한다.
- 재시도는 `agent-core`의 `shouldRetryModelError`와 사용량 확정, 다음 시도의 권한·동의·토큰·비용 검사를 모두 통과해야 한다. 공급자 패키지는 테스트에서만 이 공개 함수를 사용한다. SDK 및 개별 요청의 자동 재시도는 0회다.

## M4 08 작업 서비스 통합

신뢰된 조립 계층에서 `createOfflineOpenAIProvider({ config, ledger, maxOutputTokens, respond })`의 반환값을 `AgentCoreServiceConfig.llmPort`에 지정한다. 모델·주소·전송 함수는 작업 입력으로 받지 않는다. 모의 전송 함수와 합성 설정을 사용하며 `providerVerified=false`다. [서비스 조립 예시](test/service-fixtures.ts)

조립 계층은 서비스 시작 전에 원장을 열고 준비 작업을 종료한 뒤 닫는다. 각 시도는 독립 ID로 평가 예산에 예약한다. 발행 직전 서비스 검증과 동의 검사를 통과하면 발행 표시를 남기고 모의 전송한다. 미발행 예약은 해제하고 발행한 시도는 결과 반환 전에 한 번 정산한다. 서비스는 상세 결과와 감사 내역을 읽어 작업 토큰을 집계한다. 원장 저장 실패 시 계획 채택과 후속 발행을 차단한다. [서비스 통합 검증](../../docs/M4_SERVICE_INTEGRATION.md)

## M4 09 CLI와 원장 조회

[CLI 통합 검증](../../docs/M4_CLI_INTEGRATION.md)과 [사용법](../../docs/CLI.md)을 참고한다. `checkSelection`과 `inspectConsent`는 키 없이 설정과 동의 상태만 검사한다. `beginConsent`가 반환한 저장 함수는 명시적 확인 후에만 호출한다. 설정이나 디렉터리 교체, 기존 동의 덮어쓰기를 거절한다. `revokeConsent`는 유효한 모델 설정이 없어도 안전한 동의 파일만 제거한다. 발행 표시 후 전송 직전에도 철회를 검사한다.

서비스가 설정 디렉터리의 `budget` 하위 경로를 단독 소유한다. `BudgetLedger.summary()`는 같은 핸들에서 UTC 일·월, 평가 누적 잔액과 전체 기간의 예약·정산 내역, 관측 토큰 합계만 반환한다. 오류 시 잔액은 미확인이다. 조회는 원장을 열거나 복원하거나 시계를 갱신하지 않는다. 제품에는 `respond`가 주입되지 않으며 실제 공급자 검증은 미완료다.

## M4 10-B1 오프라인 회귀와 평가

- `openBudgetLedger(directory, mode)`의 기본 벽시계는 호출마다 `Date.now()`를 조회한다. 테스트 조립부는 선택적 세 번째 인자 `{ clock }`으로 UTC 밀리초 콜백을 전달한다. 별도의 옵션 타입은 패키지 진입점에 공개하지 않는다. 사용자 설정·CLI·요청에서는 주입할 수 없다. [시험 시계](test/ledger-fixtures.ts)는 서비스 제한 시간에 영향을 주지 않는다.
- 원장은 1970~9999년의 정수 밀리초만 허용한다. 역행하면 예약과 발행을 차단하며 저장된 최고 시각을 낮추지 않는다. 시각 오류 시 저장소를 초기화하지 않는다. 사용량 불명·예약일 정산과 재시작 규칙을 유지한다.
- `NEEDS_INPUT`의 구체적인 질문은 제한된 한국어 어휘에서 로컬 문구로 변환한다. 불명확한 입력은 기존 일반 문구로 처리한다. 원시 응답·자격 증명·제어 문자를 전달하지 않는다.
- 파일 저널·원장 동기화 경합을 줄이기 위해 패키지 기본 테스트는 CLI와 동일하게 최대 4개 워커를 병렬 실행한다. 실제 파일 저널을 사용하는 4개 건축 통합 시험의 제한만 15초다. 제품의 공급자 호출 제한은 10초로 유지한다.
- 루트에서 `pnpm --filter @voxelmind/llm-provider eval:dry`를 실행하면 전용 4파일 102건에 보고서 저장 검사가 포함된다. 일반 실행은 저장 검사 한 건만 조건부 제외한다. [모의 결과](../../docs/M4_EVALUATION_DRY_RUN.md)와 [기존 기준 및 Proposed](../../docs/M4_EVALUATION_CONTRACT_REVIEW.md)를 참고한다. 실제 공급자 발행과 원격 계수는 차단 상태다.

## M4 10-B2 계수·생성 모의 검증

`inspectLiveReadiness()`는 개인 설정을 읽지 않고 제품의 NO-GO 사유를 항목별로 반환한다. `openAIRequestPair`는 허용 필드 투영과 두 직렬화 해시를 제공한다. 내부 모의 시험은 SDK의 계수와 기존 생성 어댑터를 같은 원장에 연결한다. v1 원장은 첫 계수 예약에서 v2로 바뀐다. [권한·비용·복원 계약](../../docs/M4_LIVE_CALL_SAFETY.md)과 실제 API의 미확인 항목을 구분한다.

저장소 빌드 후 `pnpm --filter @voxelmind/llm-provider exec vitest run test/counted.test.ts test/counted-ledger.test.ts`로 격리된 시험을 실행한다. 실제 실행 명령은 없다.

## M4 10-B3 오프라인 승인 시험

[승인원](../../docs/M4_APPROVAL_AUTHORITY.md)은 비공개 시험 조립부에서만 사용한다. `inspectLiveReadiness()`의 configuration과 publicEvidence는 내부 설정과 [공식 관측](../../docs/M4_PROVIDER_EVIDENCE.md)을 구분한다. blockers와 decision은 키 없이 확인할 수 있다. 실제 실행 명령은 없다. 빌드 후 `pnpm --filter @voxelmind/llm-provider exec vitest run test/authority.test.ts test/approval-storage.test.ts`로 복원과 권한을 검증한다.
