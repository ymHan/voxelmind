# VoxelMind M2 08/12 검증 보고서 — 취소 및 시간·예산 관리

- 단계: M2 08/12 (‘취소 및 시간·예산 관리’)
- 최종 판정: **PASS**
- 검증일: 2026-12-20
- 기준 문서: `AGENTS.md`, `docs/ROADMAP.md`, `docs/M2_PLAN.md`, `docs/REQUIREMENTS.md`, `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/SECURITY.md`, 채택 `ADR-0001`~`ADR-0008`
- 선행 기준선: M2 07/12 완료 (`docs/M2_SEQUENTIAL_EXECUTION_VERIFICATION.md`, 10개 패키지, 67개 테스트 파일, 334건)

---

## 1. 검증 목적 및 기존 구현 감사 결과

M2 08/12는 M2 07/12에서 구축한 순차 실행 엔진과 동기 `WriteDispatch` 경계 위에 **단조 시계 기반 실행·사후 대조 예산 관리**, **전 생애주기 취소·정책 갱신 직렬화**, **미응답/신호 무시 어댑터 타임아웃 안전성**, **NFR-07 구조화 로그 추적성과 비밀정보 보호**를 완성하는 단계다.

### 기존 구현 사전 감사 (재사용 vs 신규 보완)

| 구분                 | 기존 구현 (M2 05~07)                                                                       | M2 08/12 보완 내용                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 시계·타이머          | `clock.ts` (`MonotonicWallClock`, `TimerScheduler`, `createScopedCallSignalWithScheduler`) | 기존 인터페이스 재사용, `prepare.ts`에 `TimerScheduler` 주입 및 `OBSERVING`/`PLANNING` `AbortSignal`-무시 어댑터 타임아웃/취소 레이스 보호 연결                                |
| 실행 예산            | `revalidation.ts` (`ExecutionBudgetContext`, 120s/10s)                                     | `elapsedMs()`·`snapshot()` 추가, `raceWithMonotonicCallTimeout()` 적용, `EVALUATING` 전이 저널 지연 반영 및 사전 마감 차단                                                     |
| 실행기 취소/타임아웃 | `executor.ts` (`Promise.race` 타임아웃 폴백), `dispatch-gate.ts`                           | `onParentAbort` 취소 폴백 + `isCallTimedOut` 동기 `WriteDispatch` 검사 추가(10초 호출 타임아웃 직후 `abort` 핸들러 내 동기 `dispatch(send)` 시도 원천 차단)                    |
| 정책 갱신            | `policyProvider` 콜백만 존재 (제품 런타임 갱신 경로 부재)                                  | `policy-watch.ts` (`WorldPolicyCoordinator`) + `AgentCoreService.updateWorldPolicy()` 구현 및 `ExecutionRuntimeContext` 동기 연동                                              |
| 사후 대조 예산       | 미구현                                                                                     | `deadline.ts` (`ReconciliationBudgetContext`, 30s/10s, 읽기 전용 강제, `AgentCoreService.createReconciliationBudget()`)                                                        |
| 로그 추적·비밀정보   | 미구현                                                                                     | `observability.ts` (`TaskAuditLogger`, `SecretRedactor`, API 키·JWT·URL 자격·JSON/camelCase 키·UDS `session.token`·`appr_*`/`vmsig_*` 멱등 마스킹) 및 `ipc/protocol.ts` 동기화 |

---

## 2. 단조 시계와 실행 예산 관리 (NFR-02)

- **시작 기준점**: 승인 소비 및 `EXECUTION_STARTED` 영속 커밋이 확정된 `REVALIDATING` 진입 시점부터 단일 `ExecutionBudgetContext`를 시작하며 `EXECUTING` 및 `EVALUATING` 인계까지 동일 예산을 공유한다.
- **제외 구간**: `CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL` 준비 시간 및 최대 300,000ms 승인 대기 시간은 실행 120,000ms 예산에 포함하지 않는다.
- **재초기화 금지**: 상태 전이, 재시도, 동일 `approvalId` 재요청, 서비스 내 중복 조회 모두 기존 실행 예산을 초기화하지 않는다.
- **저널 대기 포함**: `WRITE_INTENT`/`WRITE_RESULT` `fdatasync` 대기 시간도 단조 시계 경과 시간에 포함된다.
- **시스템 시계 변경 차단**: `nowWallMs()`를 10분 뒤로 돌리거나 앞으로 점프시켜도 `nowMonoMs()` 기반 `remainingMs()`·`isExhausted()`는 전혀 변동되지 않는다.
- **정확한 경계 판정**:
  - `deadline - 2,500ms`: `remainingMs === 2,500`, `nextCallTimeoutMs === min(10_000, 2_500) === 2,500`, `isExhausted === false`
  - `deadline - 1ms`: `remainingMs === 1`, `nextCallTimeoutMs === 1`, `isExhausted === false`
  - `deadline` (`120,000ms`): `remainingMs === 0`, `nextCallTimeoutMs === 0`, `isExhausted === true` → 신규 세계 호출 즉시 차단
  - `deadline + 1ms`: `remainingMs === 0`, `isExhausted === true`
- **마감 이후 필수 안전 처리 유지**: 저널 `WRITE_INTENT` 저장 중 마감이 도달하면 `WorldPort.apply()`는 호출하지 않되 `WRITE_RESULT(NOT_ISSUED, TIMEOUT)`와 `SUMMARY`/`PARTIAL`은 정상 영속 기록하여 불필요한 격리를 남기지 않는다. 최종 `WRITE_RESULT(79)` 저장 중 마감이 도달하면 `EVALUATING`으로 넘어가지 않고 `PARTIAL(TIMEOUT)`로 종결한다(`COMPLETED` 금지).

---

## 3. 취소 상태 전이 및 멱등성

| 취소 발생 구간                                                          | 영속 전이 및 처리                                                                 | 실제 쓰기 | 최종 상태                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------: | ------------------------------------------- |
| `PREPARING` (`CREATED`/`OBSERVING`/`PLANNING`/`VALIDATING`/`PLAN` 저장) | `CANCELLING → CANCELLED`, 늦은 관찰·모델 응답의 상태 복원 차단                    |         0 | `CANCELLED`                                 |
| `AWAITING_APPROVAL` / 승인·시작 경쟁                                    | `CANCELLING → CANCELLED`, 승인 만료 타이머 정리, 이후 승인·실행 거절              |         0 | `CANCELLED`                                 |
| `REVALIDATING` 중                                                       | `CANCELLING → CANCELLED`                                                          |         0 | `CANCELLED`                                 |
| `WRITE_INTENT` 저장 대기 중                                             | `REVISION_CONFLICT` 감지 후 중단 (의도 0건)                                       |         0 | `CANCELLED` / `PARTIAL`                     |
| `WRITE_INTENT` 영속 직후 `apply()` 전                                   | `WRITE_RESULT(NOT_ISSUED, CANCELLED)` 영속 저장                                   |         0 | `CANCELLED` / `PARTIAL`                     |
| 어댑터 `PREPARE_GATE` / `dispatch` 직전                                 | 동기 `WriteDispatch` 차단, `WRITE_RESULT(NOT_ISSUED, CANCELLED)`                  | 대상 op 0 | `CANCELLED` (변경 0) / `PARTIAL` (변경 ≥ 1) |
| `send()` 완료 이후                                                      | `NOT_ISSUED` 소급 금지, `APPLIED` 또는 `UNKNOWN` 보존, 후속 op 차단               |    후속 0 | `PARTIAL`                                   |
| `WRITE_RESULT` 저장 대기 중                                             | `persistWriteResult()`가 `REVISION_CONFLICT` 재시도로 결과 영속화 후 후속 op 차단 |    후속 0 | `PARTIAL` (변경/불명 ≥ 1) / `CANCELLED`     |
| 작업 간 경계 / `EVALUATING` 인계 전후                                   | `confirmedApplied > 0 \|\| unknown > 0`이면 `PARTIAL`, 0이면 `CANCELLED`          |    후속 0 | `PARTIAL` / `CANCELLED`                     |
| 10회 동시 `cancel()` 및 종결 후 재요청                                  | `CANCELLING` 전이 정확히 1건, 종결 후 `accepted: false` 반환 (멱등)               |         0 | 동일 종결 유지                              |
| 시작 커밋 후 클라이언트 `signal` 종료                                   | 명시적 `cancel()`과 구분되어 실행 계속 진행                                       | 정상 완료 | `EVALUATING`                                |

---

## 4. 취소·정책 변경·`WriteDispatch` 동기 직렬화

- **제품 정책 갱신 경로 (`WorldPolicyCoordinator` + `AgentCoreService.updateWorldPolicy()`)**:
  - `WorldRegistry.resolve()`로 별칭을 정규화하고 `validatePolicy()` 및 `policy.worldId === canonicalWorldId`를 검증한다(미등록 세계·타 세계·비정상 정책 거절).
  - 유효한 정책 갱신 시 동일 이벤트 루프 턴 안에서 구독된 `ExecutionStartCoordinator.notifyPolicyUpdatedSync()`가 활성 `ExecutionRuntimeContext.markPolicyUpdatedSync(nextVersion)`을 동기 갱신한다.
- **`WriteDispatch` 11개 동기 검사 유지**: `disposed`, 중복/재진입, `SingleUseWritePermit`, 종료, 실행기 소유권, `executionId`, 취소/`signal`, `phase === "EXECUTING"`, 단조 시계 마감, 저널 `READY`, OS `flock`, 단일 활성 의도 격리, 동기 정책(`policyUpdatedVersion` + 현재 `Policy` 내용), 어댑터 능력을 `await` 없이 일괄 검사한다.
- **경쟁 검증**: `PREPARE_GATE` 중 `service.updateWorldPolicy("localhost:25565", v2)` 호출 시 대상 op 발행 0회 + `NOT_ISSUED(POLICY_CHANGED)` + `POLICY_UPDATED` 감사 로그 기록; `cancel()`과 동시 호출 시에도 전송 0회 및 안전한 종결을 확인했다.

---

## 5. 타임아웃·`AbortSignal` 무시 어댑터 및 `UNKNOWN` 격리

- **`REVALIDATING` 중 `AbortSignal` 무시 어댑터**: `raceWithMonotonicCallTimeout()`이 `min(10s, remaining)` 시점에 타임아웃 정착, 0 쓰기, 0 타이머 잔존, 0 미처리 rejection, 늦은 응답 무시.
- **전송 전(`sendCalled === false`) 미응답/`AbortSignal` 무시 어댑터**: 호출 마감 시 `isCallTimedOut` 동기 검사와 `dispatchHandle.dispose()` 즉시 적용 → `NOT_ISSUED(TIMEOUT)` → `abort` 콜백 내부 동기 `dispatch()` 및 타임아웃 이후 보관된 `dispatch()` 재호출 모두 `TIMEOUT`/`FORBIDDEN`(0 전송) → 늦은 reject에도 미처리 Promise rejection 0건.
- **전송 후(`sendCalled === true`) 미응답/`AbortSignal` 무시 어댑터**: 호출 마감·전체 마감 동시 도달 시 `UNKNOWN(TIMEOUT)` 영속 기록 → `PARTIAL` → 세계 영속 격리(`QUARANTINED`) → 늦은 `ok(APPLIED)` 응답 및 늦은 reject가 도착해도 중복 `WRITE_RESULT` 0건, 격리 유지, 미처리 Promise rejection 0건.
- **실제 `FileJournal` + `LinuxFlock` 재시작 격리 보존**: 전송 후 `TIMEOUT` 발생 뒤 서비스 종료 및 동일 `dataDir` 재시작 시 `QUARANTINED` 상태가 그대로 유지되고 신규 건축 요청이 `WORLD_QUARANTINED`로 차단됨을 검증했다.

---

## 6. 사후 대조 전용 시간 예산 (30초 / 10초)

`packages/agent-core/src/deadline.ts`의 `createReconciliationBudgetContext()` 및 `AgentCoreService.createReconciliationBudget()`으로 M2 09 평가/대조 인계용 독립 예산을 구현했다.

- **총 예산**: 최대 **30,000ms** (`NFR02_RECONCILIATION_MAX_TOTAL_MS`), 상한 초과 요청 시 30,000ms로 강제 클램프.
- **개별 읽기 호출 한도**: `min(10,000ms, remainingReconciliationMs)` (`NFR02_RECONCILIATION_MAX_CALL_MS`).
- **실행 예산과 완전 독립**: 120초 실행 예산이 이미 `exhausted === true`인 상태에서도 30초 사후 대조 예산이 새로 시작된다.
- **읽기 전용 강제**: `mode: "READ_ONLY_RECONCILIATION"`, `allowWorldWrites: false`, `runReadCall()`은 읽기 콜백만 수용하며 `WorldPort.apply`를 호출하지 않는다.
- **단조 시계·신호 무시 보호**: 시스템 시계 역행에 면역이며, 미응답 읽기 어댑터 타임아웃 시 `TIMEOUT` 반환 후 미검증 좌표로 남기고 타이머를 정리한다.

---

## 7. 모델·작업 규모·승인 만료 회귀 검증

- **NFR-01 규모 제한**: 축 16 허용 / 17 거절(`LIMIT_EXCEEDED`, LLM·쓰기 0회), 영역 4,096좌표, 변경 512 허용 / 513 거절 유지.
- **NFR-03 모델 예산**: 작업당 최대 2회·합계 8,000토큰, 실패·재시도 사용량 합산, 출력 예약량 사전 검사, 사용량 불명(`usageUncertain`) 시 추가 호출 즉시 차단(총 1회로 중단), 클라이언트 임의 정책 덮어쓰기 차단 유지.
- **승인 만료 및 잠금 해제**: 미발급 대기 5분 만료(`APPROVAL_TIMEOUT`) 및 발급 승인 만료(`APPROVAL_EXPIRED`) 구분, 만료 후 작업 잠금 해제로 후속 `prepare()` 정상 수락 확인.
- **다중 CLI 경쟁 및 `requestId` 멱등성**: 실제 UDS IPC 환경에서 동일 `requestId` 재제출 시 기존 `taskId` 복원, 다른 입력은 `INVALID_INPUT` 거절, 타 CLI의 신규 `prepare`는 `BUSY` 거절하면서 `getTask`/`cancelTask` 허용 확인.

---

## 8. 로그 추적성 및 비밀정보 보호 (NFR-07 / SECURITY §5)

`packages/agent-core/src/observability.ts`의 `TaskAuditLogger`와 `createSecretRedactor()`를 전 구간에 연결했다.

- **추적 필드**: `timestamp`, `event`, `taskId`, `worldId`, `executionId`, `planHash`, `operationId`, `phase`, `fromPhase`, `toPhase`, `budgetKind`, `elapsedMs`, `remainingBudgetMs`, `outcome`, `errorCode`, `reason`, `modelCallsUsed`, `tokensUsed`, `confirmedAppliedCount`, `confirmedNotAppliedCount`, `notIssuedCount`, `unknownCount`, `policyVersion`, `previousPolicyVersion`.
- **비밀정보 차단**:
  - OpenAI/Anthropic/Google/GitHub/Slack/AWS 키 패턴, `Bearer`/`Basic`/`Token` 헤더, 독립 JWT(`eyJ...`), URL 자격(`://user:pass@`), `password`/`api_key`/`apiKey`/`token`/`secret` 할당문 및 JSON 따옴표 키, `appr_*` 승인 ID, `vmsig_*` 확인 서명 및 `secretValuesToRedact`(UDS 실제 32바이트 `session.token` 자동 포함)을 멱등적으로 `[REDACTED]` 치환(이중 마스킹 시 `[REDACTED]]` 변형 없음).
  - 가짜 비밀값(`sk-live-...`, `sk-ant-...`, `AIza...`, `AKIA...`, `ghp_...`, `Bearer ...`, JWT, URL 비밀번호, JSON `"password"`, `apiKey=...`, `token=...`, `VOXELMIND_ENV_API_SECRET_555666`, 실시간 `session.token`)을 LLM·WorldPort 오류에 주입한 테스트에서 감사 로그, `TaskView.latestError`, `ExecutionSummary.errors`, 영속 저널, IPC 응답 전체에서 노출 **0건**을 확인했다.

---

## 9. AT 및 NFR 요구사항별 테스트 대응표

| 요구사항                           | 검증 내용                                                                                                                                                                                                                                                   | 테스트 파일 및 테스트명                                                                                                                                                                                                                                                                                                                                                                                                                                                | 판정     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **AT-08**                          | 규모(축 16/17, 4,096, 512/513), 120s/10s 마감 직전·도달·초과, 모델 2회/8,000토큰·실패 합산·출력 예약 사전 검사·불명 차단·클라이언트 한도 위조 차단, 두 CLI `BUSY` 및 조회·취소, `APPROVAL_TIMEOUT`/`APPROVAL_EXPIRED` 잠금 해제, 추적 로그 및 비밀정보 제외 | `agent-core/test/deadline-and-budget.test.ts` (`NFR-02/AT-08: enforces exact deadline - 1ms / deadline / deadline + 1ms...`), `agent-core/test/cancellation-and-policy-watch.test.ts` (`AT-08/NFR-01/NFR-03/Section 8: enforces model call...`), `agent-core/test/observability-and-redaction.test.ts` (`NFR-07/AT-08: records complete structured audit trail...`), `cli/test/budget-cancellation-e2e.test.ts` (`AT-08/AT-11/NFR-05/NFR-07: dual UDS CLI clients...`) | **PASS** |
| **AT-11**                          | `requestId` 멱등성·충돌 거절, `OBSERVING`/`PLANNING`(신호 무시 포함)·`PLAN` 저장·승인/시작 경쟁·재검증·의도·어댑터 준비·결과 저장·`EVALUATING` 인계 전후 취소, 정책 변경·마감 경쟁 시 `NOT_ISSUED` 및 전송 0회, 10중 동시 취소 멱등성, 만료 사유·잠금 구분  | `agent-core/test/cancellation-and-policy-watch.test.ts` (`AT-11/Section 4` 2건, `AT-11/Section 5` 2건), `agent-core/test/execution-cancellation.test.ts` (6건), `cli/test/budget-cancellation-e2e.test.ts` (`AT-08/AT-11/NFR-05/NFR-07`)                                                                                                                                                                                                                               | **PASS** |
| **NFR-02**                         | 단조 시계 120s/10s 실행 예산, `deadline - 1ms / 0 / +1ms`, 시계 역행 면역, 호출 마감 동기 `dispatch` 차단, `REVALIDATING`·`EXECUTING`·저널·`EVALUATING` 공유, 30s/10s 사후 대조 전용 예산(`29,999 / 30,000 / 30,001ms`, 4종 사유) 분리                      | `agent-core/test/deadline-and-budget.test.ts` (6건), `cli/test/budget-cancellation-e2e.test.ts` (`AT-04/AT-10/NFR-02`)                                                                                                                                                                                                                                                                                                                                                 | **PASS** |
| **NFR-07**                         | `taskId`, `executionId`, `planHash`, `operationId`, 단계, 시각, 경과/남은 예산, 오류 코드, 모델 호출/토큰, 변경/미확인 수 기록 및 API 키·JWT·URL 자격·JSON 키·세션 토큰·승인 ID·서명 제외                                                                   | `agent-core/test/observability-and-redaction.test.ts` (2건), `cli/test/budget-cancellation-e2e.test.ts` (`AT-08/AT-11/NFR-05/NFR-07`)                                                                                                                                                                                                                                                                                                                                  | **PASS** |
| **AT-04 / NFR-01 / NFR-03 (회귀)** | 전송 후 타임아웃 `UNKNOWN` 영속 격리 및 재시작 보존, 512/513·축 16/17·4,096, 모델 2회/8,000토큰·실패 합산·출력 예약·불명 차단, 06단계 0-write 및 07단계 크래시 복구                                                                                         | `agent-core/test/deadline-and-budget.test.ts`, `agent-core/test/cancellation-and-policy-watch.test.ts`, `cli/test/budget-cancellation-e2e.test.ts`, `cli/test/sequential-execution-e2e.test.ts`, `build-engine/test/limits.test.ts`, `design-engine/test/budget.test.ts`                                                                                                                                                                                               | **PASS** |

---

## 10. 테스트 통계 및 잔여 제약

- 선행 기준선(M2 07/12 `4ce3f16`): **10개 패키지, 67개 테스트 파일, 334건** (전부 보존, 회귀 0건)
- M2 08/12 신규 테스트(**4개 파일, 15건**):
  - `@voxelmind/agent-core` (+3 파일, +13건): `deadline-and-budget.test.ts`(6건), `cancellation-and-policy-watch.test.ts`(5건), `observability-and-redaction.test.ts`(2건)
  - `@voxelmind/cli` (+1 파일, +2건): `budget-cancellation-e2e.test.ts`(2건)
- 전체 합계: **10개 패키지, 71개 테스트 파일, 349건** (무캐시 `TURBO_FORCE=true pnpm test` 2회 연속 통과)
- **잔여 제약 (후속 단계)**:
  - M2 09: 전체 `target` 재관찰 최종 평가기(`EVALUATING → COMPLETED` / `VERIFICATION_FAILED`) 및 제품용 `Reconciliation` 오케스트레이션
  - M2 10: 제한된 복구 엔진(`prepareRecovery`, `RecoveryGuard`, `AT-05`)
  - M2 11: 전체 CLI 명령 UI 및 경량 시뮬레이션 프로파일
  - M3~M5: 실제 Minecraft 서버, 실제 LLM 공급자 및 요금 한도, MCP 서버
