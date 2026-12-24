# M4 10-B 실제 API 실증 준비 상태

2026-12-24 KST · **NO-GO** · 생성 0회 · 원격 계수 0회 · 인증 API 0회 · 실지출 $0

[10-B1 계약 검토](M4_EVALUATION_CONTRACT_REVIEW.md)에서 비용 원장의 UTC 경계·역행 방어, S04 거절 근거와 로컬 질문의 CLI 전달을 모의 환경에서 검증했다. 분모 및 거절 계약은 Proposed다. [10-B2 호출 안전성](M4_LIVE_CALL_SAFETY.md)에서 SDK 계수·생성, 권한과 영속 비용을 메모리 전송으로 검증했다. `inspectLiveReadiness()`의 제품 판정은 NO-GO다. 10-B2에서는 공개 자료를 다시 조회하지 않았으며 아래 표는 10-A 조사 기록이다.

[10-A 모의 평가](M4_EVALUATION_DRY_RUN.md)와 [Q-02](M4_Q02_DECISIONS.md), [채택 ADR](adr/README.md) 0012~0016을 적용한다. 공개 자료, 설치된 SDK와 합성 환경만 확인했다. 모델 교체, 예산 변경, 실증 및 M4 11 진입 승인은 없다.

## 10-B3 독립 재검토

2026-12-24 [공식 근거](M4_PROVIDER_EVIDENCE.md)에서 모델과 Standard Short 단가는 일치했다. 계수 자체의 요금·보존과 실제 청구 상한은 미확인이다. 준비 검사에서 등록값 일치와 문서 날짜·계정·실측·승인 상태를 분리했다. [승인원](M4_APPROVAL_AUTHORITY.md)은 시험 전용이며 [실증 비용 합계](M4_LIVE_EVALUATION_PLAN.md)는 미확정이다.

## 공식 근거 재확인

아래 **각 링크의 확인일은 모두 2026-12-24**다. 문서에 명시된 지원 범위와 계정에서 실제 동작하는지는 별도로 판단한다.

| 항목          | 근거 등급과 출처                                                                                                                                                                                                          | 확인 내용 및 남은 조건                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 모델        | 공식 문서 확인 · [모델 카드](https://developers.openai.com/api/docs/models/gpt-6-luna)                                                                                                                                    | `gpt-6-luna`가 공개 목록에 있다. 무료 티어 미지원, 유료 티어 한도가 게시됐다. 컨텍스트 1,050,000, 최대 출력 128,000이다. 해당 계정의 권한·속도 한도는 미확인이다.                                                                                                                                                                                                |
| 2 엔드포인트  | 공식 문서 확인 · [모델 기능](https://developers.openai.com/api/docs/models/gpt-6-luna), [Responses 생성](https://developers.openai.com/api/reference/resources/responses/methods/create)                                  | Responses API와 텍스트 출력 지원. 이번 요청은 비스트리밍이고 도구를 쓰지 않는다.                                                                                                                                                                                                                                                                                 |
| 3 구조화 출력 | 공식 문서 확인 · [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs), [모델 기능](https://developers.openai.com/api/docs/models/gpt-6-luna)                                            | `text.format`에 `json_schema`와 `strict=true`를 사용한다. 루트 객체, 모든 필드 필수, 각 객체 `additionalProperties=false`가 필요하다. 거부·미완료 상태를 따로 처리한다.                                                                                                                                                                                          |
| 4 스키마      | 공식 문서 확인 · [허용 부분집합](https://developers.openai.com/api/docs/guides/structured-outputs)                                                                                                                        | 문자열·수·정수·불리언·객체·배열, enum, 중첩 anyOf, $defs/$ref, 수치 범위·배수, 문자열 패턴·형식, 배열 길이 제한 등을 지원한다. 루트 anyOf와 if/then/else, allOf, not, dependentRequired/Schemas는 사용하지 않는다. 깊이 10, 루트·정의별 속성 5,000, 이름·문자열 등 총 120,000자, enum 합계 1,000, 단일 문자열 enum이 250개 초과면 합산 15,000자 제한에 유의한다. |
| 5 추론        | 공식 문서 확인 · [모델 카드](https://developers.openai.com/api/docs/models/gpt-6-luna)                                                                                                                                    | `reasoning.effort`는 none, low, medium(기본), high, xhigh, max다. 현 직렬화는 생략한다.                                                                                                                                                                                                                                                                          |
| 6 샘플링      | 공식 문서 확인 · [배포 지침](https://developers.openai.com/api/docs/guides/deployment-checklist)                                                                                                                          | 추론이 none이 아닐 때 temperature, top_p, top_logprobs를 생략한다. 현재 모두 생략하며 이 모델에서 임의의 값을 강제할 수 있다고 가정하지 않는다.                                                                                                                                                                                                                  |
| 7 출력 한도   | 공식 문서 확인 · [추론](https://developers.openai.com/api/docs/guides/reasoning), [생성 요청](https://developers.openai.com/api/reference/resources/responses/methods/create)                                             | `max_output_tokens`는 추론과 가시 출력 등을 합친 한도다. 가시 문자열 길이로 전체 출력을 계산할 수 없다. 추론만으로 한도에 도달해도 비용이 들 수 있다.                                                                                                                                                                                                            |
| 8 과금        | 공식 문서 확인 · [가격표](https://developers.openai.com/api/docs/pricing), [추론 과금](https://developers.openai.com/api/docs/guides/reasoning)                                                                           | Standard Short는 캐시 포함 입력 272,000 이하에 적용된다. 백만 토큰당 일반 입력/출력/읽기/30분 쓰기/12시간 쓰기는 USD 0.10/0.50/0.01/0.125/0.25다. 초과 시 전체 요청에 Long 0.20/0.75/0.02/0.25/0.50이 적용된다. 추론은 출력에 이미 포함된다.                                                                                                                     |
| 9 원격 계수   | 공식 문서 확인 · [계수 안내](https://developers.openai.com/api/docs/guides/token-counting), [계수 API](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count)           | POST `/v1/responses/input_tokens`는 모델과 입력·지시문·도구·구조화 형식 등을 받아 `input_tokens`를 반환한다. 생성 본문 전체를 그대로 허용하지 않는다.                                                                                                                                                                                                            |
| 10 계수 비용  | 미확인 · [계수 API](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count), [가격표](https://developers.openai.com/api/docs/pricing)                                    | 호출 자체의 무료 여부, 확정 단가·최대 청구액과 실제 생성 과금량의 상한 보증을 확인하지 못했다. 비용 값은 null이다.                                                                                                                                                                                                                                               |
| 11 인코딩     | 미확인 · [공식 tiktoken 매핑](https://raw.githubusercontent.com/openai/tiktoken/main/tiktoken/model.py), [토큰 안내](https://developers.openai.com/api/docs/guides/token-counting)                                        | 확인한 공개 매핑에서 Luna에 직접 대응하는 인코딩을 확정하지 못했다. 대체 BPE는 로컬 측정용이다.                                                                                                                                                                                                                                                                  |
| 12 캐시       | 공식 문서 확인 · [캐시 안내](https://developers.openai.com/api/docs/guides/prompt-caching), [가격표](https://developers.openai.com/api/docs/pricing)                                                                      | 기본 30분 쓰기 1.25배, 12시간 쓰기 2.5배는 각각 해당 입력의 총단가다. 읽기·쓰기·일반 입력을 중복 합산하지 않는다. 캐시 수명은 전체 데이터 삭제 시한을 보장하지 않는다.                                                                                                                                                                                           |
| 13 라우팅     | 공식 문서 확인 · [응답 객체](https://developers.openai.com/api/reference/resources/responses/methods/retrieve)                                                                                                            | 응답 model은 생성에 사용된 모델 ID다. 별칭이 영구히 같은 가중치로 라우팅된다는 근거는 미확인이다. 등록 ID와 다르거나 누락되면 결과를 수용하지 않는다.                                                                                                                                                                                                            |
| 14 SDK        | 공식 SDK 코드 확인 · [재시도](https://github.com/openai/openai-node#retries), [시간 제한](https://github.com/openai/openai-node#timeouts), [클라이언트](https://github.com/openai/openai-node/blob/v7.80.0/src/client.ts) | 설치된 openai 7.80.0은 기본 재시도 2회, timeout 10분이며 연결 오류·408·409·429·5xx 등에서 재시도할 수 있다. 프로젝트는 0회와 최대 10초, 별도 중단 신호를 사용한다.                                                                                                                                                                                               |
| 15 수명주기   | 공식 문서 확인 · [지원 종료 목록](https://developers.openai.com/api/docs/deprecations), [스냅샷](https://developers.openai.com/api/docs/models/gpt-6-luna)                                                                | Luna 자체의 종료 예정일과 날짜 고정 ID는 확인하지 못했다. 공개 별칭만 유지한다. 계정 확인과 공식 등록 검토 전 임의 버전을 만들지 않는다.                                                                                                                                                                                                                         |
| 16 데이터     | 공식 문서 확인 · [데이터 통제](https://developers.openai.com/api/docs/guides/your-data)                                                                                                                                   | API 데이터는 기본 학습에 사용되지 않는다. 일반적인 남용 모니터링 로그 보존은 최대 30일, Responses 기본 애플리케이션 상태는 최소 30일이다. `store:false`를 사용해도 무보존이 보장되지 않는다. 계수 경로의 독립 보존 조건 및 계정별 예외는 미확인이다.                                                                                                             |

**공식 SDK 코드 확인(2026-12-24)**. 설치본 [계수 타입](https://github.com/openai/openai-node/blob/v7.80.0/src/resources/responses/input-tokens.ts)에는 `store`와 `max_output_tokens`가 없다. [Responses 타입](https://github.com/openai/openai-node/blob/v7.80.0/src/resources/responses/responses.ts)에는 입력 캐시 읽기·쓰기 및 선택적 수명별 상세, 출력 추론 상세가 있다. 타입이 모든 실응답에서 완전한 사용량을 보장하지 않는다.

**오프라인 테스트 확인**. [모델 레지스트리](../packages/llm-provider/src/registry.ts) 단가표 `2026-12-23.1`은 위 Standard Short와 일치한다. 기존 검증일과 가격·상한은 바꾸지 않았다. [스키마 변환](../packages/llm-provider/src/providers/openai/schema.ts)은 알려진 조건부 규칙만 공급자 스키마에서 분리하고 로컬 원본으로 재검사한다. [SDK 클라이언트](../packages/llm-provider/src/providers/openai/client.ts)는 `offline.invalid`와 메모리 fetch만 사용한다. [어댑터](../packages/llm-provider/src/providers/openai/adapter.ts)의 `createOfflineOpenAIAdapter`와 [서비스 공급자](../packages/llm-provider/src/providers/openai/provider.ts)의 `createOfflineOpenAIProvider` 모두 모의 응답 함수가 필요하다. [CLI 프로필](../apps/cli/src/llm/profile.ts)은 제품에서 이 함수를 제공하지 않아 준비를 거부한다. `offlineProfile.providerVerified=false`, `externalRequests=false`다.

## 실제 계수와 발행 전 필요한 설계

아래는 **기술적 추론 및 추가 구현 조건**이다. 제품에 실제 호출 경로나 승인 대체 플래그를 만들지 않았다.

1. 공식 대응 인코딩이 확인돼도 로컬 문자열 BPE에는 공급자의 메시지 포장, 숨은 형식, 스키마 처리 차이가 남는다. [대체 측정기](../packages/llm-provider/src/tokenizer.ts)의 gpt-tokenizer 4.1.2 `o200k_base`와 UTF-8 바이트는 해당 로컬 BPE에서만 비교할 수 있다. 입력 바이트 + 출력 1,000으로 실과금 상한을 보장할 수 없다.
2. 사용자·실험·요청·회차·재시도 범위와 금액·유효기간에 묶인 예산 승인 및 실행 승인을 별도로 검증해야 한다. 외부 전송 동의에 더해 원격 계수의 목적·필드·비용·보존과 별도 동의를 확인한다. 현 [동의 기록](../packages/llm-provider/src/consent.ts)은 공급자·모델·범위 해시와 시각만 포함한다. 개별 계수 승인, 예산 승인, 실행 승인을 증명할 수 없다. 계수 자체의 상한과 원장 예약이 없으면 계수부터 중단한다.
3. [최종 요청](../packages/llm-provider/src/providers/openai/request.ts)의 모델, 지시문, 목표·크기·상대 압축 블록·허용 목록을 담은 input, 전체 text.format과 스키마를 고정한다. 도구·이전 대화·비밀·절대 좌표·경로·계정 정보는 추가하지 않는다. 10-A는 생성 직렬화와 공통 필드 계수 투영을 별도로 고정하고 두 값의 변경을 거절한다. 생성에만 있는 필드는 `store:false`와 `max_output_tokens:1000`이다. 새 필드는 승인된 대응표와 검증 없이는 거부해야 한다.
4. 실제 경로에는 계수 결과를 두 본문 해시, 고정 모델·스키마·가격·정책·동의 버전 및 만료 시각에 묶어야 한다. 두 발행 직전에 각각 최신 동의·승인, 민감정보, 정책, 취소, 모델 수명, 가격, 잔여 토큰·예산과 SDK가 직렬화한 바이트를 재검사한다. 불일치 시 폐기한다. 원격 계수와 생성 사이의 서버 포장·모델 변경까지 포함한 공식 상한 증거가 필요하다.
5. 검증된 최대 입력과 추론 포함 최대 출력을 더해 잔여 8,000 이내인지 검사한다. 가능한 가장 높은 캐시 쓰기 단가를 포함해 요청·작업·UTC 일·월·평가 예산을 영속 원장에 먼저 예약하고 발행을 표시한다. 원격 계수 비용도 별도로 누적하며 정책상 호출 횟수 귀속은 사전에 확정한다. 사용자 승인이 있어도 안전 근거가 없으면 진행하지 않는다.
6. **실제 API 실측 필요** 항목은 계정 권한, 실제 서빙 ID, strict 스키마 수용, 토큰 상세·계수 대응, 잘림, 응답 시간, 공간 정확도, 최종 청구 대조다. 계정 조회도 별도 허가 후에만 한다. 실측 자체로 사전 상한 부재를 정당화할 수 없다.

## 생성 비용 시나리오

[산출 코드](../packages/llm-provider/test/evaluation/forecast.ts)는 [비용 함수](../packages/llm-provider/src/cost.ts)로 요청마다 정수 μUSD 올림을 수행한다. [영속 원장](../packages/llm-provider/src/ledger.ts)은 임시 합성 저장소만 썼다. USD 기준이며 Codex 구독료, 환율 환산, 세금, 지역·우선 처리 가산 및 원격 계수는 포함하지 않는다. 실제 잔액은 미조회다.

| 가정                                                     |                   24종 1회 USD |                   24종 3회 USD |
| -------------------------------------------------------- | -----------------------------: | -----------------------------: |
| 로컬 2건 제외, 최초 22건 무캐시                          |                       0.002680 |                       0.008040 |
| 같은 발행의 혼합 캐시 모의 원장 정산                     |                       0.002628 |                       0.007884 |
| 전체 입력 읽기 가정                                      |                       0.001438 |                       0.004314 |
| 전체 입력 30분 쓰기 가정                                 |                       0.003024 |                       0.009072 |
| 전체 입력 12시간 쓰기 가정                               |                       0.004746 |                       0.014238 |
| 정상 10건만 한 번씩 재시도, 총 32건 무캐시               |                       0.004390 |                       0.013170 |
| 32건 전부 읽기 / 30분 쓰기 / 12시간 쓰기                 | 0.002560 / 0.004897 / 0.007431 | 0.007680 / 0.014691 / 0.022293 |
| 최초 예약 합계                                           |                       0.023700 |                       0.071100 |
| 허용 재시도까지 예약 합계                                |                       0.034631 |                       0.103893 |
| 동일 본문·최대 출력·12시간 쓰기, 재시도 가능한 최대 정산 |                       0.034624 |                       0.103872 |
| 8,000토큰만으로 잡은 보수 한도                           |                       0.088010 |                       0.264030 |
| 금액 한도만 적용한 외곽 한도                             |                       0.320000 |                       0.960000 |
| 원격 계수                                                |                         미확인 |                         미확인 |

- 입력/출력 추정은 최초 13,780/2,587, 재시도 포함 20,293/4,695다. 재시도는 같은 분량을 가정했다. 캐시 극단값은 단가 민감도 비교이며 실제 적중을 예측하지 않는다. 로컬 차단 2건은 모든 경우 생성 비용 0이다.
- 예약은 입력 바이트와 출력 1,000에 최악 단가를 적용한다. N10은 3,015+1,000을 두 번 예약하려면 첫 확정 사용량이 3,985 이하여야 한다. 첫 입력을 2,985로 제한한 최대 정산을 별도 원장에서 검증했다. 불명 정산 후 재시도는 금지한다. 예약 합계는 동시 미정산 잔액과 다르다.
- 가장 비싼 출력 단가 0.5μUSD로 8,000토큰을 모두 계산해 작업당 4,000μUSD, 두 번 발행할 수 있는 열 작업에는 분리 올림 여유 1μUSD씩을 더했다. 요청 $0.01, 작업 $0.02 금액 한도만 적용하면 3회 96건에 $0.96이다. 이는 토큰 제한을 함께 적용한 전망보다 느슨하다.
- 빈 합성 원장 기준 재시도 예약 합계는 UTC 일 $0.50의 20.78%, 월 $5의 2.08%, 평가 $1의 10.39%다. 금액 한도만 본 $0.96은 하루에 불가능하다. M4 11 대표 3작업에 작업당 $0.02씩 **최소 $0.06 별도 보류를 제안**한다. 재설계·추가 작업·계수는 별도 산정해야 한다. $0.96과 $0.06을 더하면 평가 상한을 초과한다. 실제 잔액·승인액이 부족하면 축소·증액 없이 중단한다.

## 준비 판정과 실행 전 절차

| 항목                | 상태   | 근거 또는 조치                                   |
| ------------------- | ------ | ------------------------------------------------ |
| 모델 공개 제공      | 준비   | 단일 등록 ID 및 공개 문서 확인                   |
| 계정 접근·버전      | 미확인 | 실제 권한·스냅샷·한도 조회 전                    |
| 입력·출력 과금 상한 | 차단   | 계수 비용 및 과금 상한 증거 부족                 |
| 실제 과금 규칙      | 미확인 | 표준 단가 확인, 계정·계수·청구 상세 미확인       |
| 공급자 요청 안전성  | 차단   | 합성 권한·계수만 검증, 실제 승인원과 송신 미구현 |
| 제품 전송 경로      | 차단   | SDK 모의 전용, CLI 준비 거절                     |
| 실제 키             | 미확인 | 조회·입력하지 않음                               |
| 전송·계수 동의      | 차단   | 실제 동의 미조회, 독립 계수 승인 검증 필요       |
| 테스트 예산 승인    | 차단   | 상한 결정과 개별 지출 승인을 분리                |
| 개별 실행 승인      | 차단   | 사용자 명시 승인 없음                            |
| 분모·합격 기준      | 차단   | 24/22 분모, S04 근거 및 질문 기준 채택 필요      |

먼저 분모·S04·질문 전달 기준을 결정한다. 그 뒤 계수 과금·데이터 처리·토큰 상한 근거를 확보하고 실제 전송·승인 검증 경로를 별도 검토·시험한다. 다음은 **향후 사용자가 직접 준비할 때의 참고 명령**이다. 10-A부터 10-B3까지 실제 설정으로 실행하지 않았다.

1. [CLI 설정](CLI.md)에 따라 Linux 개인 설정 디렉터리 `$XDG_CONFIG_HOME/voxelmind` 또는 `~/.config/voxelmind`를 사용한다. 본인 소유 디렉터리 0700과 일반 파일 0600을 유지한다. `provider.json`에는 `{"provider":"openai","model":"gpt-6-luna"}`만 둔다. 키는 신뢰된 개인 `openai.key`에 안전하게 제공하거나 파일 부재 시에만 서비스의 `VOXELMIND_OPENAI_API_KEY`를 사용한다. 키를 채팅·옵션·목표·셸 이력·저장소에 넣지 않는다.
2. `pnpm voxelmind llm consent status --json`으로 범위를 검토한다. 사용자가 동의할 때만 `pnpm voxelmind llm consent grant`에서 내용을 읽고 직접 `동의`를 입력한다. 별도 계수 승인 절차가 준비되기 전에는 계수하지 않는다. 철회는 `pnpm voxelmind llm consent revoke`로 하며 이미 발행한 비용의 정산은 계속한다.
3. `pnpm voxelmind service start --profile simulation --llm-profile openai`는 현 버전에서 상태 조회용이다. 다른 터미널에서 `pnpm voxelmind service status --json`, `pnpm voxelmind llm budget`, `pnpm voxelmind llm usage --json`으로 서비스 소유 원장의 일·월·평가 잔액, 불명·초과, 차단 상태를 확인한다. 이 값은 공급자 청구 잔액과 별도다.
4. 계정 권한과 가격을 허가된 방법으로 재확인하고 M4 11 보류액을 반영한 실험 예산을 승인한다. 후보 명단·입력 해시·모델·횟수·중단 조건까지 확정한 뒤 **별도로 해당 실행을 명시 승인**한다. 현재는 시작 명령이 없다.

### 중단과 오류 처리

동의 철회·정책 변경·본문 불일치·수명 종료·가격 변경·한도 부족·원장 장애·취소 시 즉시 중단한다. 미발행 예약만 해제한다. 이미 발행했다면 확정 사용량으로 정산하고 모호한 경우 예약액을 보수 반영해 후속 호출을 막는다. 사용량 초과는 초과 상태와 비용을 기록한다. 모델 불일치, 비밀 노출, 안전 위반은 실험을 중지하고 원인을 조사한다. 인증 오류는 설정을 재확인한다. 잘림·스키마 오류·시간 초과·무응답은 실패 분모에 남긴다. 재시도는 사용량이 확정되고 기존 정책이 허용하는 일시 장애에 한해 서비스에서 최대 한 번만 가능하다. 자동 모델 전환, 세계 쓰기 및 임의의 재발행은 금지한다.
