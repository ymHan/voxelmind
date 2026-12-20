# VoxelMind M2 09/12 검증 보고서 — 최종 평가 및 사후 대조 (`EVALUATING` + `Reconciliation`)

- 단계: M2 09/12 (‘최종 평가 및 사후 대조(EVALUATING + Reconciliation)’)
- 최종 판정: **PASS**
- 검증일: 2026-12-20
- 기준 문서: `AGENTS.md`, `docs/ROADMAP.md`, `docs/M2_PLAN.md`, `docs/REQUIREMENTS.md`, `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/SECURITY.md`, 채택 `ADR-0001`~`ADR-0008`
- 선행 기준선: M2 08/12 완료 (`HEAD 3079ea3`, `docs/M2_CANCELLATION_BUDGET_VERIFICATION.md`, 10개 패키지, 71개 테스트 파일, 349건)

---

## 1. 구현 개요 및 아키텍처 경계

M2 09/12는 M2 07/12의 `EXECUTING → EVALUATING` 인계(`EvaluationHandoffPayload`)와 M2 08/12의 단조 실행 예산(`ExecutionBudgetContext`)·30초/10초 사후 대조 예산(`ReconciliationBudgetContext`) 위에 **전체 `BuildPlan.target` 사후 최종 평가기**, **읽기 전용 제품 사후 대조(`Reconciliation`)**, **ADR-0008 / AT-10 8단계 영속 세계 격리 해제 오케스트레이션**을 연결했다.

| 패키지                        | 신규/수정 파일                                                                                                                                                                                                     | 역할 및 의존성                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/build-engine`     | `src/evaluator.ts`(신규), `src/reconciler.ts`(신규), `src/index.ts`                                                                                                                                                | 순수/DI 기반 전체 `BuildPlan.target` 최종 평가기(`compareTargetAgainstSnapshot`, `evaluateBuildPlanAfterExecution`), 읽기 전용 사후 대조(`reconcileTaskState`), ADR-0008 8단계 격리 해제 오케스트레이터(`reconcileAndReleaseWorldQuarantine`). 제품 의존성 `@voxelmind/shared` 단독 유지.                                                                                                                                                |
| `@voxelmind/agent-core`       | `src/reconciliation-coordinator.ts`(신규), `src/execution-runner.ts`, `src/execution-start.ts`, `src/service-bootstrap.ts`, `src/service-lifecycle.ts`, `src/task-view.ts`, `src/observability.ts`, `src/index.ts` | `ExecutionRunner`에 `enableFinalEvaluation` 경로 연결(`EVALUATING → COMPLETED/PARTIAL/FAILED/CANCELLED`, 동일 `executionId` 중복 평가 차단), `ReconciliationCoordinator` 및 `AgentCoreService.reconcileTask()`/`reconcileWorldQuarantine()`·`enableRestartReconciliation` 구현, `WorldGate.closureEvidence` 및 `TaskView.recoveryExcluded` 복원, `EVALUATION_COMPLETED`/`RECONCILIATION_COMPLETED`/`QUARANTINE_RELEASED` 감사 로그 연결. |
| `@voxelmind/cli` (`apps/cli`) | `src/service/bootstrap.ts`                                                                                                                                                                                         | `LocalTaskServiceOptions`에 `enableFinalEvaluation`, `enableRestartReconciliation`, `closureProofVerifier`, `observationProvenanceVerifier`, `onEvaluationTrace`, `onReconciliationTrace` 연결. 기존 M2 06(0-write)·M2 07(`EVALUATING` 정지) 기본 호환성 100% 유지.                                                                                                                                                                      |

---

## 2. 전체 `BuildPlan.target` 평가 알고리즘 (FR-09 / AT-01)

`packages/build-engine/src/evaluator.ts`의 `compareTargetAgainstSnapshot()` 및 `evaluateBuildPlanAfterExecution()`은 다음 절차로 실행 이후 전체 목표 상태를 결정론적으로 검증한다.

1. **사전 무결성 및 런타임 검사**: `verifyBuildPlanIntegrity(plan)`·`taskId`/`canonicalWorldId` 일치, 실행 소유권·`EVALUATING` 상태·취소·정책 버전·OS `flock`·저널 `READY`·격리 원인 0건·미해결 쓰기 0건을 확인한다.
2. **공유 실행 예산 적용**: `REVALIDATING` 진입 시 생성된 라이브 `ExecutionBudgetContext`를 그대로 공유한다(`EvaluationHandoffPayload.remainingExecutionMs`로 새 예산을 만들지 않음). `budget.isExhausted()` 또는 `nextCallTimeoutMs() <= 0`이면 신규 세계 읽기를 호출하지 않고 즉시 `TIMEOUT` 처리한다.
3. **실행 이후 전체 영역 재관찰 (쓰기 0회)**: `journal.getCommitSeq()`로 `startedAfterCommitSeq`를 먼저 기록한 뒤 `WorldPort.readWithEvidence()`(미지원 시 `WorldPort.read()`)로 승인된 `BuildPlan.region` 전체를 새로 읽는다. `AbortSignal` 무시 어댑터에도 `min(10s, remainingExecutionMs)` 단조 타임아웃이 동작한다.
4. **관찰 무결성·출처 검증**: `validateSnapshot()`, 정식 SHA-256 재계산, `worldId`·`region` 일치, 중복 좌표 부재, `ObservationReceipt`의 `startedAfterCommitSeq` 하한 및 `ObservationProvenanceVerifier`를 검증한다. 신뢰할 수 없는 관찰이면 모든 목표 좌표를 `targetUnverified`로 분류한다.
5. **전체 `BuildPlan.target` 전수 대조**:
   - 실제 쓰기가 수행된 좌표(예: 기준 집 80셀)
   - 사전 일치로 `plan.operations`에서 생략된 좌표
   - 명시적 공기 좌표(기준 집 출입구 2셀 + 실내 18셀 = 20셀)
   - `operations.length === 0`인 이미 완성된 계획의 모든 목표 좌표(100셀)
   - 관측값 누락은 `targetUnverified`, 기대 `BlockId` 불일치는 `targetMismatches`에 중복 없이 정식 `(y, x, z)` 오름차순으로 분류한다(`targetMismatches ∩ targetUnverified = ∅`).
6. **사후 마감·취소·정책·격리 재확인**: 계산 완료 직후와 최종 커밋 직전에도 취소·단조 마감·정책 변경·격리 유입을 재확인한다.

---

## 3. 최종 상태 판정표

| 조건                                                                                                                                                                                    | `ExecutionSummary.status`                      | `TaskPhase`                            | 대표 오류 코드                    | 비고                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------- | --------------------------------- | --------------------------------------------- |
| 전체 `target` 재관찰 신뢰·일치, `targetMismatches=0`, `targetUnverified=0`, `unknown=0`, `notIssued=0`, `confirmedNotApplied=0`, 격리 0건, 마감 내, 취소·정책 변경 없음, 영속 커밋 성공 | `COMPLETED`                                    | `COMPLETED`                            | 없음 (`errors: []`)               | 유일한 `COMPLETED` 허용 조건                  |
| 목표 불일치(`targetMismatches > 0`) 또는 누락/미검증(`targetUnverified > 0`)                                                                                                            | 변경/불명 > 0이면 `PARTIAL`, 0이면 `FAILED`    | `PARTIAL` / `FAILED`                   | `VERIFICATION_FAILED`             | 사전 일치 블록·명시 공기 변조 포함            |
| 최종 읽기 실패 또는 신뢰 불가 관찰                                                                                                                                                      | 변경/불명 > 0이면 `PARTIAL`, 0이면 `FAILED`    | `PARTIAL` / `FAILED`                   | `WORLD_UNAVAILABLE` / `FORBIDDEN` | 전체 `target` 좌표 `targetUnverified` 기록    |
| 평가 전·중·계산 중·커밋 직전 단조 마감 도달                                                                                                                                             | 변경/불명 > 0이면 `PARTIAL`, 0이면 `FAILED`    | `PARTIAL` / `FAILED`                   | `TIMEOUT`                         | 마감 후 신규 세계 호출 0회                    |
| 평가 중 또는 커밋 직전 명시적 취소                                                                                                                                                      | 변경/불명 > 0이면 `PARTIAL`, 0이면 `CANCELLED` | `PARTIAL` / `CANCELLED`                | `CANCELLED`                       | `CANCELLING` 영속 전이 준수, `COMPLETED` 금지 |
| 평가 중 정책 버전 변경                                                                                                                                                                  | 변경/불명 > 0이면 `PARTIAL`, 0이면 `FAILED`    | `PARTIAL` / `FAILED`                   | `POLICY_CHANGED`                  | `COMPLETED` 금지                              |
| `SUMMARY` 또는 최종 `PHASE_CHANGED` 영속 저장 실패                                                                                                                                      | `err(JOURNAL_ERROR)` 반환                      | `EVALUATING` (재시작 시 `INTERRUPTED`) | `JOURNAL_ERROR`                   | 거짓 `COMPLETED` 반환 금지                    |

---

## 4. 사후 대조(`Reconciliation`)와 원래 실행 결과 분리 (AT-04)

- `packages/build-engine/src/reconciler.ts`의 `reconcileTaskState()`와 `AgentCoreService.reconcileTask()`는 **30초 총 예산 / 10초 호출 예산**(`ReconciliationBudgetContext`, `allowWorldWrites: false`) 안에서 완전히 읽기 전용으로 동작한다.
- 다음 5가지 사실을 서로 독립적으로 기록한다:
  1. 현재 블록 상태 (`targetMismatches` / `targetUnverified`)
  2. 과거 쓰기 실제 적용 여부 (`writes[].outcome`)
  3. 쓰기 처리 종결 여부 (`writes[].processing`: `CLOSED` | `PENDING` | `UNKNOWN`)
  4. 변경 소유권 증거 (`ownershipEvidence` 보존; 현재 블록 일치만으로 소유권 추정 금지)
  5. 복구 제외 정보 (`recoveryExcluded`: 미종결 시 `UNRESOLVED_WRITE`, 종결되었으나 적용 불명/소유 증거 부재 시 `OWNERSHIP_UNPROVEN`)
- 결과는 별도의 `RECONCILIATION` 저널 이벤트로 영속 저장되며, 원래 `SUMMARY`와 `TaskPhase`(`TIMEOUT`/`PARTIAL`/`FAILED`/`CANCELLED`/`INTERRUPTED`)를 절대 `COMPLETED`로 덮어쓰지 않는다.

---

## 5. `UNKNOWN` 종결 및 ADR-0008 영속 세계 격리 해제 (AT-10)

`reconcileAndReleaseWorldQuarantine()` 및 `AgentCoreService.reconcileWorldQuarantine()`은 다음 8단계를 30초/10초 대조 예산 내에서 순차 검증한다.

1. `journal.listQuarantined(canonicalWorldId)`로 현재 격리 원인 전체 조회
2. 각 원인별 `WorldPort.resolve()` 호출 (재시작 전 이미 영속된 유효 `CLOSURE_VERIFIED`가 있으면 재검증 후 재사용)
3. `canonicalWorldId`·`operationId`·`closedAt`·`causalSeq` 결합 및 `ClosureProofVerifier` 검증
4. `journal.recordClosureVerified()`로 `CLOSURE_VERIFIED` (`commitSeq = C_i`) 선행 영속 저장
5. `journal.getCommitSeq()`로 `startedAfterCommitSeq >= max(C_i)` 확보 후 `WorldPort.readWithEvidence()`로 영향 좌표 전체 재관찰
6. `validateVerifiedObservation()`, `ObservationProvenanceVerifier`, `startedAfterCommitSeq >= C_i` 및 `obs.causalSeq > closure.causalSeq` 인과 순서 검증 (시각 문자열 비교만으로 증명 금지)
7. `journal.listQuarantined()` 재조회로 대조 도중 신규 격리 원인 유입 여부 확인
8. `journal.releaseQuarantine()` 단일 영속 커밋으로 증거·재관찰·격리 해제 원자 확정

위 조건 중 하나라도 미충족(일부 종결, 미종결 `PENDING`/`UNKNOWN`, 위조·타 세계 증거, 선행 `causalSeq`/종결 이전 읽기, 재관찰 실패, 대조 예산 초과, 신규 격리 원인 유입, 커밋 `JOURNAL_ERROR`)이면 세계 격리를 유지하며 격리 중 `BUILD`/`RECOVERY` 쓰기는 항상 **0회**다.

---

## 6. 10개 실제 OS `SIGKILL` 크래시 및 재시작 복구 검증 (Section 11)

실제 `FileJournal` + `LinuxFlockWorldLockPort` + 자식 프로세스(`apps/cli/test/helpers/evaluation-crash-worker.mjs`)에 실제 OS `SIGKILL`을 주입하고, 동일 `dataDir`로 서비스 2를 재시작해 검증했다.

| #   | `SIGKILL` 크래시 시점                                | 재시작 후 `TaskPhase` | 재시작 후 격리 상태                    | 자동 재발행 | 후속 대조 / 해제 검증                         |
| --- | ---------------------------------------------------- | --------------------- | -------------------------------------- | ----------: | --------------------------------------------- |
| 1   | 마지막 쓰기(`op[79]`) 적용 후 `WRITE_RESULT` 저장 전 | `INTERRUPTED`         | `QUARANTINED`                          |     **0회** | `reconcileTask` 기록, `INTERRUPTED` 유지      |
| 2   | `WRITE_RESULT(79)` 영속 저장 직후                    | `INTERRUPTED`         | `AVAILABLE`                            |     **0회** | `reconcileTask` 성공, `INTERRUPTED` 유지      |
| 3   | `EVALUATING` 진입 직후                               | `INTERRUPTED`         | `AVAILABLE`                            |     **0회** | `reconcileTask` 성공, `INTERRUPTED` 유지      |
| 4   | 전체 목표 재관찰 도중                                | `INTERRUPTED`         | `AVAILABLE`                            |     **0회** | `reconcileTask` 성공, `INTERRUPTED` 유지      |
| 5   | 평가 완료 후 최종 `SUMMARY` 커밋 전                  | `INTERRUPTED`         | `AVAILABLE`                            |     **0회** | `result !== COMPLETED`, `reconcileTask` 기록  |
| 6   | 최종 `SUMMARY`+`COMPLETED` 커밋 직후 응답 유실       | **`COMPLETED`**       | `AVAILABLE`                            |     **0회** | `execute` 재요청 시 캐시된 `COMPLETED` 반환   |
| 7   | `CLOSURE_VERIFIED` 부분 기록 도중                    | `PARTIAL`             | `QUARANTINED`                          |     **0회** | 불완전 꼬리 복구 후 격리 유지                 |
| 8   | `CLOSURE_VERIFIED` 영속 저장 후 재관찰 전            | `PARTIAL`             | `QUARANTINED` (`closureEvidence` 복원) |     **0회** | 구 `causalSeq` 거절 후 정상 재관찰·해제 성공  |
| 9   | 재관찰 완료 후 `releaseQuarantine` 커밋 전           | `PARTIAL`             | `QUARANTINED` (`closureEvidence` 복원) |     **0회** | 구 `causalSeq` 거절 후 정상 재관찰·해제 성공  |
| 10  | `releaseQuarantine` 영속 커밋 직후                   | `PARTIAL`             | **`AVAILABLE`**                        |     **0회** | 원래 `PARTIAL` 유지, 격리 해제 상태 영속 보존 |

---

## 7. AT-01 · AT-04 · AT-10 요구사항별 테스트 대응표

| 요구사항  | 검증 내용                                                                                                                                                                                                                                         | 테스트 파일 및 테스트명                                                                                                                                                                                                                                                                                     | 판정     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **AT-01** | 승인 전 쓰기 0회, 80블록 배치·100셀(출입구/실내 공기 20셀 포함) 일치·영역 밖 변경 0, `COMPLETED` 영속 저장 및 재시작 복원, 사전 일치 블록 및 명시 공기 외부 변조 탐지(`VERIFICATION_FAILED`), 0-op 계획 전체 검증, 최종 읽기 실패 시 완료 금지    | `build-engine/test/evaluator.test.ts` (2건), `agent-core/test/evaluation-and-reconciliation.test.ts` (`AT-01: completes 80-block small house...`, `Section 6-7: shares live 120s budget...`), `cli/test/evaluation-reconciliation-e2e.test.ts` (`AT-01: completes 80-block small house...`)                 | **PASS** |
| **AT-04** | 취소·연결 실패·응답 유실·최종 읽기 실패·평가 시간초과·쓰기 후 결과 저장 전 `SIGKILL` 종료, 재시작 후 `INTERRUPTED` 조회·자동 재발행 0회, 30s/10s 사후 대조 후 기존 실패 결과 유지 및 미확인·복구 제외 좌표 보존                                   | `build-engine/test/reconciler.test.ts` (`AT-04: reconcileTaskState separates...`), `agent-core/test/evaluation-and-reconciliation.test.ts` (`AT-04 & AT-10: product reconcileTask()...`), `cli/test/evaluation-reconciliation-e2e.test.ts` (`Section 11: recovers all 10 real OS child-process SIGKILL...`) | **PASS** |
| **AT-10** | `UNKNOWN` 후 공기 관찰 시 격리 유지, 지연 적용, 다중 쓰기 일부 종결 시 유지 및 전체 종결 시 해제, 타 세계·위조 증거·선행 `causalSeq`·재관찰 실패·신규 격리 원인·해제 커밋 실패 시 격리 유지, 재시작 안전성 및 격리 중 `BUILD`/`RECOVERY` 쓰기 0회 | `build-engine/test/reconciler.test.ts` (`AT-10/ADR-0008`, `AT-10/Section 10`), `agent-core/test/evaluation-and-reconciliation.test.ts` (`AT-04 & AT-10`), `cli/test/evaluation-reconciliation-e2e.test.ts` (`AT-10`, `Section 11`)                                                                          | **PASS** |

---

## 8. 테스트 통계, 잔여 제약 및 M2 10단계 인계 조건

- 선행 기준선(M2 08/12 `3079ea3`): **10개 패키지, 71개 테스트 파일, 349건** (전부 보존, 회귀 0건)
- M2 09/12 신규 테스트(**4개 파일, 11건**):
  - `@voxelmind/build-engine` (+2 파일, +5건): `test/evaluator.test.ts`(2건), `test/reconciler.test.ts`(3건)
  - `@voxelmind/agent-core` (+1 파일, +3건): `test/evaluation-and-reconciliation.test.ts`(3건)
  - `@voxelmind/cli` (+1 파일, +3건): `test/evaluation-reconciliation-e2e.test.ts`(3건; 크래시 워커 `test/helpers/evaluation-crash-worker.mjs`)
- 전체 합계: **10개 패키지, 75개 테스트 파일, 360건** (무캐시 `TURBO_FORCE=true pnpm test` 2회 연속 통과)
- **잔여 제약 (후속 단계)**:
  - M2 10: 제한된 복구 계획 생성·검증·실행(`TaskService.prepareRecovery`, `RecoveryGuard`, `verifyOwnership`, `AT-05`)
  - M2 11: 전체 CLI 명령 인터페이스(`prepare`/`get`/`approve`/`execute`/`cancel`/`recover`/`reconcile`) 및 경량 시뮬레이션 프로파일
  - M2 12: M2 전체 `AT-01~11` 통합 검증 및 CLI 데모 기록
  - M3~M5: 실제 Minecraft 서버, 실제 LLM 공급자, MCP 서버
- **M2 10단계 인계 API**:
  - `extractTaskSummaryFromEvents()`의 `ownershipEvidenceByOperationId`, `writeIntentsByOperationId`, `closureVerifiedByOperationId`, `recoveryExcluded`
  - `TaskView.recoveryExcluded`, `TaskView.reconciliation`, `TaskView.result`
  - `AgentCoreService.reconcileTask()`, `AgentCoreService.reconcileWorldQuarantine()`
  - `@voxelmind/build-engine`의 `compareTargetAgainstSnapshot()`, `evaluateBuildPlanAfterExecution()`, `reconcileTaskState()`, `reconcileAndReleaseWorldQuarantine()`
