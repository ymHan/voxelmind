# VoxelMind M2 07/12 검증 보고서 — 순차 블록 실행 엔진 및 실제 쓰기 발행 안전 경계

- 단계: M2 07/12 (‘순차 블록 실행 엔진 및 실제 쓰기 발행 안전 경계 구현’)
- 최종 판정: **PASS**
- 검증일: 2026-12-20
- 기준 문서: `AGENTS.md`, `docs/ROADMAP.md`, `docs/M2_PLAN.md`, `docs/REQUIREMENTS.md`, `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/SECURITY.md`, 채택 `ADR-0001`~`ADR-0008`
- 선행 기준선: M2 06/12 완료 (`docs/M2_APPROVAL_EXECUTION_VERIFICATION.md`, 10개 패키지, 58개 테스트 파일, 302건)

---

## 1. 검증 목적과 범위

M2 07/12의 목적은 M2 06/12에서 검증한 신뢰된 사용자 승인 영속 저장, 원자적 `JournalPort.startExecution()`, 전체 요청 영역 `REVALIDATING` 인계 경계(`ValidatedExecutionHandoff`) 뒤에 제품용 순차 블록 실행 엔진을 연결하여, **격리된 `MockWorldAdapter` 모의 세계**에 기준 집 80개 블록을 안전하게 순차 배치하는 것이다.

- **포함 범위**:
  - `@voxelmind/build-engine` 순차 실행 엔진(`write-intent.ts`, `dispatch-gate.ts`, `write-result.ts`, `execution-progress.ts`, `executor.ts`)
  - `@voxelmind/agent-core` 실행기 단일 소유권 부여(`ExecutionOwnershipGrant`), 실행 컨텍스트(`ExecutionRuntimeContext`), 동기 발행 게이트(`createExecutionSyncGate`), 실행 조정기(`ExecutionRunner`), `TaskService.cancel()` 동기 연동
  - `apps/cli` 로컬 서비스 조립부(`LocalTaskServiceHost`)의 `enableSequentialExecution` / `onExecutionReadyForEvaluation` / `onExecutionTrace` / v2 검증기 주입 연결
  - 기준 집 80블록 실제 모의 배치(100셀 대조·층별 ASCII), 사전 일치(1/40/80)·음수/이동 원점·512/513 경계, 17종 쓰기 장애 주입, `AT-10` 22단계 `UNKNOWN`+`DELAYED_APPLY`+재시작 격리+해제, 실제 `FileJournal` `fdatasync` `EIO`·응답 유실·9개 실제 OS 자식 프로세스 `SIGKILL` 크래시 복구, 1/40/80/512 참고 성능 측정
- **제외 범위**: 실제 Minecraft 서버(M3), 실제 LLM API(M4), 병렬 블록 실행, 자동 쓰기 재시도, 전체 취소/예산 종합 엔진(M2 08), 전체 `target` 제품용 최종 평가 및 `COMPLETED` 판정(M2 09), 복구 계획 생성·실행(M2 10), 전체 CLI 사용자 UI(M2 11), MCP(M5).

---

## 2. 실행 엔진 구조

패키지 경계와 단방향 의존성을 엄격히 유지한다.

| 패키지                        | 신규/수정 파일                                                                                                                                                                                                         | 책임 및 의존성                                                                                                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/build-engine`     | `src/write-intent.ts`, `src/dispatch-gate.ts`, `src/write-result.ts`, `src/execution-progress.ts`, `src/executor.ts`, `src/index.ts`                                                                                   | 순차 블록 실행 루프, `SingleUseWritePermit` 발급·검증, 동기 `WriteDispatch` 게이트, 4분류 결과 판정 및 `WRITE_RESULT` 영속 기록, `EvaluationHandoffPayload` 생성. 제품 의존성은 **`@voxelmind/shared` 단독**이며 `WorldPort`·`JournalPort`는 의존성 주입으로만 받는다. |
| `@voxelmind/agent-core`       | `src/execution-context.ts`, `src/execution-gate.ts`, `src/execution-runner.ts`, `src/execution-start.ts`, `src/prepare.ts`, `src/task-view.ts`, `src/service-bootstrap.ts`, `src/service-lifecycle.ts`, `src/index.ts` | 단일 사용 `ExecutionOwnershipGrant` 발급·소비, `REVALIDATING → EXECUTING → EVALUATING` 전이 및 종결(`CANCELLED`/`FAILED`/`PARTIAL`), `TaskService.cancel()` 동기 전달, `ExecutionSyncGate` 구현. `FileJournal`·`MockWorldAdapter` 직접 참조 없음.                      |
| `@voxelmind/cli` (`apps/cli`) | `src/service/bootstrap.ts`                                                                                                                                                                                             | `LocalTaskServiceOptions`에 `enableSequentialExecution` 등 신뢰 조립 옵션 연결. M2 06 기본값(`false`)을 유지해 기존 0-write 경계 테스트의 검증 의미를 회귀 없이 보존한다.                                                                                              |

---

## 3. 기존 실행 시작 조정자와의 연결

`ExecutionStartCoordinator.execute()`는 `JournalPort.startExecution()`의 단일 승자 경로에서만 `ValidatedExecutionHandoff`를 구성하고, `enableSequentialExecution === true`인 경우 내부 `WeakMap` 브랜드가 부여된 단일 사용 `ExecutionOwnershipGrant`를 즉시 발급해 `ExecutionRunner.runFromValidatedHandoff()`로 인계한다.

- **단일 소유권 보장**:
  - `getValidatedExecutionHandoff(taskId)`는 방어적으로 복사된 읽기 전용 데이터만 반환하며 `ExecutionOwnershipGrant`나 `AbortController`를 노출하지 않는다.
  - 일반 객체로 위조한 grant, `getValidatedExecutionHandoff()` 데이터만 이용한 재실행 시도, 이미 소비(`CONSUMED`)되거나 폐기(`DISPOSED`)된 grant 재사용은 모두 `FORBIDDEN`으로 거절되며 쓰기 발행은 **0회**다.
  - 동일 `approvalId` 동시 `execute()` 10회 호출에서도 `startExecution` 승자 1건만 `ExecutionRunner`를 기동하며, 총 `EXECUTION_STARTED` 1건, 총 `executionId` 1개, 총 블록 쓰기 80회(중복 0회)를 유지한다.
- **`EXECUTING` 영속 전이 선행**:
  - `ExecutionRunner`는 `REVALIDATING → EXECUTING` 전이를 `JournalPort.append()`로 영속 저장하고 커밋 성공을 확인하기 전까지 `WorldPort.apply()`를 절대 호출하지 않는다.
  - 해당 전이 저장이 `JOURNAL_ERROR`로 실패하면 실제 세계 쓰기는 **0회**다.

---

## 4. 실행 컨텍스트 및 취소 전달

`ExecutionRuntimeContext`는 `REVALIDATING` 진입 시 생성되어 `EXECUTING`과 `EVALUATING`까지 단일 수명을 공유한다.

- `ExecutionBudgetContext`(120초 전체 실행 예산, 개별 호출 `min(10s, remaining)`)는 `REVALIDATING` 시작 시각을 그대로 유지하며 실행기 진입이나 동일 `execute()` 재요청으로 재초기화되지 않는다.
- 서비스 소유 `AbortController`는 클라이언트 요청 `AbortSignal`과 분리되어 있어, 시작 커밋 이후 클라이언트 연결 종료만으로 작업이 취소되지 않는다.
- 명시적 `TaskService.cancel()`이 호출되면 `CANCELLING` 영속 커밋 직후 `onTaskCancelling(taskId)`가 동기적으로 `runtimeContext.currentPhase = "CANCELLING"` 및 `runtimeContext.markCancelled()`를 호출하여, 진행 중인 `WriteDispatch`가 동일 이벤트 루프 턴 안에서 취소를 즉시 감지한다.
- `EVALUATING` 상태에서 `cancel()`이 호출된 경우 `TaskJournalSummary`의 실제 적용/불명 작업 목록을 기반으로 `confirmedApplied > 0 || unknown > 0`이면 `PARTIAL`, 아니면 `CANCELLED`로 정확히 종결한다.

---

## 5. `WRITE_INTENT` 영속 저장

각 `Operation`은 `WorldPort.apply()` 호출 이전에 `persistWriteIntent()`를 통해 영속 저장된다.

- 저장 필드: `worldId`, `executionId`, `operationId`, `position`, `before`, `after`, `planHash` (`JOURNAL_EVENT_SCHEMA_VERSION = "2"`).
- 사전 검증: `plan.taskId`/`plan.worldId` 일치, `plan.operations[i]`와의 좌표·`before`/`after`·`operationId` 일치, 초기 `BUILD` 규칙(`before === "minecraft:air"` 및 고체 `after`), 이미 처리된 `operationId` 재사용 차단.
- **신규 커밋과 멱등 재조회의 엄격한 분리**: `journal.append()` 결과가 정확히 `revision === expectedRevision + 1`인 신규 영속 커밋일 때만 `SingleUseWritePermit`을 발급한다. 기존 `WRITE_INTENT` 재조회나 동일 `eventId` 멱등 재응답에서는 절대 새 발행 권한을 발급하지 않는다(`WRITE_UNKNOWN`).
- `WRITE_INTENT` 저장 실패(`JOURNAL_ERROR`/`fdatasync` `EIO`) 시 즉시 중단하며 해당 `Operation`의 `WorldPort.apply()` 호출은 **0회**다.

---

## 6. 단일 사용 발행 권한 관리 및 진행 중 쓰기·격리 구분

`FileJournal`과 `InMemoryJournal`은 `WRITE_INTENT` 커밋 직후 `{ taskId, operationId }`를 미확인 격리 원인 후보(`MISSING_RESULT`)에 즉시 등록한다. 이를 우회하거나 전역 격리 검사를 끄지 않고 안전하게 구분하기 위해 다음 3중 경계를 구현했다.

1. **의도 저장 전 격리 0건 확인**: 각 `Operation` 시작 전 `journal.listQuarantined(canonicalWorldId)`가 빈 배열(`length === 0`)임을 확인한다.
2. **비직렬화 단일 사용 허가(`SingleUseWritePermit`)**: 신규 `WRITE_INTENT` `fsync` 성공 직후에만 `WeakMap` 브랜드가 부여된 프로세스 로컬 `SingleUseWritePermit`을 발급하고 `runtimeContext.activePermit`에 단일 슬롯으로 등록한다.
3. **의도 저장 후 단독 원인 대조 및 동기 검증**: `WRITE_INTENT` 직후 `journal.listQuarantined(canonicalWorldId)`가 정확히 `[{ taskId, operationId }]` 1건인지 검증하고, `WriteDispatch` 내부의 `checkQuarantineAllowingSingleActiveIntentSync(operationId)`는 오직 이 `ISSUABLE` 상태의 단일 허가만 허용한다.

이로써 다른 `taskId`/`executionId`/`operationId`의 미확인 쓰기, 기존 `UNKNOWN`, 프로세스 재시작 뒤 남은 `WRITE_INTENT`, 위조/재사용/폐기된 허가는 모두 차단된다.

---

## 7. 동기 `WriteDispatch` 경계

`createOperationWriteDispatch()`는 `WorldPort.apply()`에 전달되는 동기 발행 경계 `WriteDispatch = (send: () => undefined) => Result<{ issued: true }>`를 구현한다.

- **동기 일괄 검사(11개 항목, `await`·Promise·타이머 0회)**:
  1. `disposed` 여부(종료된 `apply()`의 보관된 `dispatch` 재사용 차단)
  2. `dispatchCallCount > 1 || sendCalled`(중복 호출·재진입 차단)
  3. `verifySingleUseWritePermit`(비직렬화 허가 진위 및 `ISSUABLE` 상태)
  4. `isShuttingDown()`
  5. `isExecutorOwner(taskId, executionId)` 및 `getActiveExecutionId(taskId) === executionId`
  6. `isCancelled() || signal.aborted`
  7. `getCurrentPhase() === "EXECUTING"`
  8. `isBudgetExhausted()` (단조 시계 마감)
  9. `isJournalHealthySync()` (`READY`)
  10. `verifyLockHeldSync()` (실제 OS `flock` + path/inode 확인)
  11. `checkQuarantineAllowingSingleActiveIntentSync(opId)`, `checkCurrentPolicySync()`, `checkCapabilitiesSync(op)`
- **선(先) 소비 후(後) 전송**: `send()` 호출 직전에 `consumeSingleUseWritePermitForSend()`로 허가를 `CONSUMED_FOR_SEND`로 전이하여 `send()` 내부의 재진입 호출을 원천 차단한다.
- **`finally` 영구 폐기**: `WorldPort.apply()` 종료 즉시 `dispatchHandle.dispose()`가 허가를 `DISPOSED`로 무효화하여 지연 재호출을 차단한다.
- **`send()` 예외 처리**: `send()` 도중 예외가 발생하면 `SEND_THREW`(`sendCalled: true`)로 기록하여 `NOT_ISSUED`가 아닌 `UNKNOWN`으로 보수적 분류한다.

---

## 8. 쓰기 결과 4분류

`classifyWriteOutcome()`은 `DispatchObservationState`와 `WorldPort.apply()` 결과를 결합해 계약상 4가지 `WriteResultOutcome`으로 엄격하게 분류한다.

| 결과          | 발생 조건                                                                                                                                                           | 격리 상태                          | 후속 처리                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `APPLIED`     | `sendCalled === true` + 유효한 `WriteReceipt(outcome: "APPLIED", operationId 일치)`                                                                                 | 해당 의도 원인 해제                | `WRITE_RESULT` 영속 저장 후 `confirmedApplied` 반영 및 다음 `Operation` 진행                                      |
| `NOT_APPLIED` | `sendCalled === true` + `WORLD_CONFLICT` / `OWNERSHIP_UNPROVEN` 또는 `WriteReceipt(outcome: "NOT_APPLIED")`                                                         | 해당 의도 원인 해제                | 자동 재시도 0회, 즉시 중단 (`FAILED` 또는 `PARTIAL`)                                                              |
| `NOT_ISSUED`  | `sendCalled === false` + `WriteDispatch` 사전 차단 / `preApplyBlockError` / `FAIL_BEFORE_DISPATCH` / 준비 중 타임아웃                                               | 해당 의도 원인 해제                | 실제 전송 0회 확정, 원인 코드(`CANCELLED`, `TIMEOUT`, `POLICY_CHANGED`, `WORLD_UNAVAILABLE` 등) 기록 후 즉시 중단 |
| `UNKNOWN`     | `sendCalled === true` 이후 응답 유실·타임아웃·취소·`SEND_THREW`·잘못된 `WriteReceipt`·`operationId` 불일치, 또는 `dispatch`를 우회한 어댑터 `ok()` 반환·미처리 예외 | **영속 격리 유지 (`QUARANTINED`)** | 자동 재발행 0회, 즉시 중단 (`PARTIAL`), `CLOSURE_VERIFIED` + 후속 재관찰 전까지 격리 유지                         |

> `sendCalled === true`로 확정된 이후에는 취소나 타임아웃이 발생해도 절대 `NOT_ISSUED`로 소급 판정하지 않는다.

---

## 9. `WRITE_RESULT` 영속 저장

- `persistWriteResult()`는 결정론적 `eventId`(`ev-result-${executionId}-${operationIndex}-${operationId.slice(0, 24)}`)로 `WRITE_RESULT`를 `JournalPort.append()`한다.
- 실행 도중 동시 `cancel()`이 `CANCELLING`을 먼저 커밋해 `revision`이 증가한 경우에도 `REVISION_CONFLICT` 시 최신 `revision`을 재조회해 동일 `eventId`로 `WRITE_RESULT`를 안전하게 영속화한다.
- 동일 `operationId`/`eventId`에 충돌하는 결과를 재제출하면 저널이 `JOURNAL_ERROR`로 거절한다.
- `WRITE_RESULT` 저장 자체가 `fdatasync` `EIO` 등으로 실패하면:
  - 해당 블록을 `confirmedApplied`에 집계하지 않는다.
  - 다음 블록을 절대 발행하지 않는다.
  - 선행 `WRITE_INTENT`가 남긴 미확인 격리 원인을 그대로 유지하고 `err(JOURNAL_ERROR)`를 반환한다.

---

## 10. 정상 기준 집 실제 모의 배치 결과

기준 요청 `"지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘."` (5×5×4, 100셀)를 실제 `LinuxFlockWorldLockPort` + `FileJournal` + `UDS IPC` + `MockWorldAdapter` 경로로 실행한 결과는 다음과 같다.

- 승인 전 쓰기 발행: **0회**
- 승인 후 `execute` 전 쓰기 발행: **0회**
- `EXECUTION_STARTED`: **1건** (`executionId` 1개, 승인 소비 1회)
- `WRITE_INTENT`: **80건**, `WRITE_RESULT(APPLIED)`: **80건**
- `MockWorldAdapter` 실제 블록 발행: **80회** (중복 `operationId` 0건, 최대 동시 발행 1개)
- 최종 `TaskPhase`: **`EVALUATING`** (`COMPLETED` 판정 안 함; M2 09 평가기 인계 경계 유지)
- 테스트 조립부 독립 100셀 대조: 돌 바닥 25 + 참나무 외벽 30 + 참나무 지붕 25 + 실내 공기 18 + 출입구 공기 2 = **100/100 일치**, 영역 밖 변경 **0개**, 잔존 격리 원인 **0건**
- 추가 정상 시나리오 검증:
  - 기존 일치 1블록 → 실제 발행 **79회** (100/100 일치)
  - 기존 일치 40블록 → 실제 발행 **40회** (100/100 일치)
  - 이미 완성된 기준 집(80 일치) → 실제 발행 **0회**, `WRITE_INTENT` 0건, `WRITE_RESULT` 0건, 전체 100셀 `EVALUATING` 인계
  - 음수 원점 `(-10, -5, -20)` → 실제 발행 **80회** (100/100 일치)
  - 이동된 원점 `(100, 64, -50)` → 실제 발행 **80회**, 영역 밖 기존 블록 보존
  - 최대 변경 경계 512개 → 순차 발행 **512회** (동시성 1, 중복 0)
  - 초과 변경 513개 → 정책 검증 단계에서 `LIMIT_EXCEEDED` 거절, 실제 발행 **0회**

---

## 11. 기준 집 층별 ASCII 결과

실제 `MockWorldAdapter`에서 80회 블록 배치 완료 후 독립적으로 읽어 검증한 5×5×4 기준 집의 층별 ASCII 맵이다(`S` = `minecraft:stone`, `O` = `minecraft:oak_planks`, `.` = `minecraft:air`, 행 = `z: 0..4`, 열 = `x: 0..4`).

```text
Y = 0 (돌 바닥 25)     Y = 1 (외벽 15 + 출입구 1 + 실내 9)   Y = 2 (외벽 15 + 출입구 1 + 실내 9)   Y = 3 (참나무 지붕 25)
SSSSS                  OO.OO                                 OO.OO                                 OOOOO
SSSSS                  O...O                                 O...O                                 OOOOO
SSSSS                  O...O                                 O...O                                 OOOOO
SSSSS                  O...O                                 O...O                                 OOOOO
SSSSS                  OOOOO                                 OOOOO                                 OOOOO
```

---

## 12. 저널 이벤트 순서 검증

테스트 추적기(`onExecutionTrace`)와 디스크 `world.journal` 재생 검증을 통해 기준 집 80개 `Operation` 전체(`80 × 9 = 720` 추적 이벤트, `160` 쓰기 저널 이벤트)에서 다음 엄격한 인과 순서 위반·중복·누락 **0건**을 확인했다.

```text
WRITE_INTENT_START(i)
  → WRITE_INTENT_DURABLE(i)   [world.journal fdatasync 완료]
  → APPLY_START(i)
  → DISPATCH_CHECK(i)         [동기 11개 검사, await 0]
  → SEND_INVOKED(i)           [단일 허가 선소비 후 send()]
  → RECEIPT_RECEIVED(i)
  → WRITE_RESULT_START(i)
  → WRITE_RESULT_DURABLE(i)   [world.journal fdatasync 완료]
  → OPERATION_COMPLETED(i)
  → WRITE_INTENT_START(i+1)
```

---

## 13. 조건부 쓰기 및 충돌 처리

- 실행 중 `op[9]` 완료 직후 외부 주체가 `op[10]` 좌표를 `minecraft:oak_planks`로 변경한 시나리오에서, `MockWorldAdapter`의 조건부 쓰기가 `before === minecraft:air` 불일치를 감지해 `WORLD_CONFLICT`를 반환했다.
- 결과: `op[10]`은 `NOT_APPLIED(WORLD_CONFLICT)`로 영속 저장되었고, 외부 블록은 덮어쓰이지 않았으며, `op[11..79]`는 **0회 발행**, 최종 상태 `PARTIAL`(`confirmedApplied: 10`, `confirmedNotApplied: 1`, 잔존 격리 0건)로 즉시 중단되었다.

---

## 14. 취소·마감·정책 변경 경쟁

| 경쟁 시나리오                         | 주입 위치                               | 실제 전송(`send`)                    | 기록 결과                                  | 최종 상태    |
| ------------------------------------- | --------------------------------------- | ------------------------------------ | ------------------------------------------ | ------------ |
| `WRITE_INTENT` 저장 대기 중 취소      | `op[0]` `append` 직전 게이트            | **0회**                              | `REVISION_CONFLICT` 후 중단 (의도 0건)     | `CANCELLED`  |
| `WRITE_INTENT` 직후 `apply()` 전 취소 | `op[0]` `WRITE_INTENT_DURABLE` 직후     | **0회**                              | `WRITE_RESULT(NOT_ISSUED, CANCELLED)`      | `CANCELLED`  |
| 어댑터 비동기 준비 중 취소            | `op[5]` `PREPARE_GATE`                  | `op[5]` **0회** (누적 5)             | `WRITE_RESULT(NOT_ISSUED, CANCELLED)`      | `PARTIAL`    |
| 어댑터 비동기 준비 중 정책 변경       | `op[2]` `PREPARE_GATE`                  | `op[2]` **0회** (누적 2)             | `WRITE_RESULT(NOT_ISSUED, POLICY_CHANGED)` | `PARTIAL`    |
| 어댑터 비동기 준비 중 120초 마감      | `op[0]` `PREPARE_GATE` + 가상 시계 120s | **0회**                              | `WRITE_RESULT(NOT_ISSUED, TIMEOUT)`        | `FAILED`     |
| `send()` 완료 이후 취소               | `op[0]` `SEND_INVOKED` 직후             | `op[0]` **1회**, `op[1..79]` **0회** | `APPLIED` 유지 (`NOT_ISSUED` 소급 금지)    | `PARTIAL`    |
| 시작 커밋 후 클라이언트 `signal` 종료 | `op[3]` 완료 시 클라이언트 `abort()`    | 정상 80회 완료                       | 명시적 `cancel()`과 구분                   | `EVALUATING` |
| `EVALUATING` 대기 중 취소 (80적용)    | `EVALUATING` 진입 후 `cancel()`         | 추가 **0회**                         | `SUMMARY(PARTIAL, applied=80)`             | `PARTIAL`    |
| 실행 중 서비스 `shutdown()`           | `op[3]` `PREPARE_GATE`                  | `op[3..79]` **0회** (누적 3)         | 실행기 정상 드레인, 누수 0                 | 안전 종료    |

---

## 15. `UNKNOWN` 및 세계 격리

실제 `FileJournal` + `LinuxFlockWorldLockPort` + `MockWorldAdapter`(`provenanceSecret` 공유) 환경에서 22단계 `AT-10` 통합 시나리오를 검증했다.

1. `op[0..9]` 정상 `APPLIED` 후 `op[10]`에 `DELAYED_APPLY` 주입 → `op[10]` 1회 발행 후 `WRITE_RESULT(UNKNOWN)` 영속 기록 → `op[11..79]` 즉시 중단(`PARTIAL`, 총 발행 11회).
2. 동일 `approvalId`로 `execute()` 재요청 → 기존 `PARTIAL` 요약 반환, `op[10]` 재발행 **0회**.
3. 서비스 1 종료 후 동일 `dataDir`로 서비스 2 재시작 → `recoverWorldOnRestart`가 `op[10]` 격리 원인 복원, 새 건축 요청 `WORLD_QUARANTINED` 차단.
4. 지연 쓰기 미적용 상태(아직 공기)에서 `releaseQuarantine` 호출 → **거절**.
5. 지연 쓰기 실제 적용(`applyDelayedWrite`) → `closeWrite` → `recordClosureVerified` (`CLOSURE_VERIFIED` 영속 저장) → 종결 이후 `readWithEvidence` → `releaseQuarantine` 통과.
6. 격리 해제 후에도 기존 작업은 `PARTIAL` 유지(자동 `COMPLETED` 금지), `op[10]` 총 실제 발행 횟수는 정확히 **1회**.

---

## 16. 프로세스 종료 및 재시작

실제 `FileJournal` + `LinuxFlockWorldLockPort` 환경에서 `fsync`/`fdatasync` `EIO` 장애(의도/결과 각각), 커밋 직후 응답 유실, 그리고 **9개 시점의 실제 OS 자식 프로세스 `SIGKILL`**을 검증했다. 자식 프로세스 메모리 초기화 착시를 배제하기 위해 모든 `send()`와 `APPLIED`를 자식 외부의 독립 파일(`external-world-ledger.ndjson`)에 동기 기록하여 사후 대조했다.

| #   | `SIGKILL` 크래시 시점                  | 외부 관찰 `SEND` | 외부 관찰 `APPLIED` | 재시작 후 작업 상태                   | 재시작 후 격리                | 재시작 후 자동 발행 |
| --- | -------------------------------------- | ---------------: | ------------------: | ------------------------------------- | ----------------------------- | ------------------: |
| 1   | `REVALIDATING → EXECUTING` 커밋 전     |                0 |                   0 | `INTERRUPTED`                         | 해제 (`AVAILABLE`)            |             **0회** |
| 2   | `WRITE_INTENT(0)` 저장 전              |                0 |                   0 | `INTERRUPTED`                         | 해제 (`AVAILABLE`)            |             **0회** |
| 3   | `WRITE_INTENT(0)` 부분 바이트 기록 후  |                0 |                   0 | `INTERRUPTED` (불완전 꼬리 백업·절단) | 해제 (`AVAILABLE`)            |             **0회** |
| 4   | `WRITE_INTENT(0)` 영속 후 `send()` 전  |                0 |                   0 | `INTERRUPTED`                         | **격리 (`QUARANTINED`, 1건)** |             **0회** |
| 5   | `op[2]` `send()` 직후                  |                3 |                   3 | `INTERRUPTED`                         | **격리 (`QUARANTINED`, 1건)** |             **0회** |
| 6   | `op[2]` 세계 적용 후 `WRITE_RESULT` 전 |                3 |                   3 | `INTERRUPTED`                         | **격리 (`QUARANTINED`, 1건)** |             **0회** |
| 7   | `WRITE_RESULT(2)` 부분 바이트 기록 후  |                3 |                   3 | `INTERRUPTED` (불완전 꼬리 백업·절단) | **격리 (`QUARANTINED`, 1건)** |             **0회** |
| 8   | `WRITE_RESULT(4)` 완료 후 `op[5]` 전   |                5 |                   5 | `INTERRUPTED`                         | 해제 (`AVAILABLE`)            |             **0회** |
| 9   | 80개 적용 완료 후 `EVALUATING` 전이 전 |               80 |                  80 | `INTERRUPTED`                         | 해제 (`AVAILABLE`)            |             **0회** |

---

## 17. AT 및 NFR 요구사항 대응표

| 요구사항               | 이번 단계 검증 범위                                                                                                              | 구현 파일                                                                                                        | 검증 테스트                                                                                                                        | 판정                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **AT-01** (실행 구간)  | 승인 전 쓰기 0회, 승인 후 기준 집 80블록 순차 모의 배치, 영역 밖 변경 0, 100셀 외부 비교 (제품 `COMPLETED`는 M2 09)              | `build-engine/src/executor.ts`, `agent-core/src/execution-runner.ts`                                             | `build-engine/test/executor.test.ts`, `agent-core/test/execution-integration.test.ts`, `cli/test/sequential-execution-e2e.test.ts` | 부분 충족 (실행 구간 PASS; 최종 평가 M2 09) |
| **AT-04**              | 연결 실패(`FAIL_BEFORE_DISPATCH`), 응답 유실(`UNKNOWN_LOST_RESPONSE`), 쓰기 후 결과 저장 전 `SIGKILL`, 재시작 시 자동 재발행 0회 | `build-engine/src/write-result.ts`, `build-engine/src/executor.ts`, `agent-core/src/execution-runner.ts`         | `build-engine/test/executor-faults.test.ts`, `cli/test/sequential-execution-e2e.test.ts`                                           | PASS                                        |
| **AT-09**              | 동시 `execute`(10회 및 UDS 다중 클라이언트)에도 실행기 1개, `START_EXECUTION` 1건, 단일 `executionId`, 총 80쓰기                 | `agent-core/src/execution-start.ts`, `agent-core/src/execution-context.ts`, `agent-core/src/execution-runner.ts` | `agent-core/test/execution-runner.test.ts`, `cli/test/sequential-execution-e2e.test.ts`                                            | PASS                                        |
| **AT-10**              | 실제 순차 실행 중 `UNKNOWN` + `DELAYED_APPLY`, 영속 세계 격리, 재시작 격리 보존, `CLOSURE_VERIFIED` 후 재관찰·격리 해제          | `build-engine/src/write-intent.ts`, `build-engine/src/dispatch-gate.ts`, `build-engine/src/write-result.ts`      | `agent-core/test/execution-integration.test.ts`, `cli/test/sequential-execution-e2e.test.ts`                                       | PASS                                        |
| **AT-11**              | `WRITE_INTENT` 저장 대기/직후 취소, 어댑터 `PREPARE_GATE` 중 취소·마감·정책 변경 → `NOT_ISSUED`, 실제 전송 0회                   | `build-engine/src/dispatch-gate.ts`, `agent-core/src/execution-gate.ts`, `agent-core/src/execution-runner.ts`    | `build-engine/test/dispatch-gate.test.ts`, `agent-core/test/execution-cancellation.test.ts`                                        | PASS                                        |
| **NFR-02** (연결 구간) | `REVALIDATING` 시작 시점의 기존 `ExecutionBudgetContext` 공유, `min(10s, remaining)` 호출 제한 및 마감=0 차단                    | `build-engine/src/executor.ts`, `agent-core/src/execution-runner.ts`                                             | `build-engine/test/executor-determinism.test.ts`, `agent-core/test/execution-cancellation.test.ts`                                 | 연결 PASS (종합 예산/대조 M2 08)            |
| **NFR-04**             | 모든 쓰기 실패/충돌/불명/저장 실패에 대해 자동 쓰기 재시도 **0회**                                                               | `build-engine/src/executor.ts`, `build-engine/src/write-intent.ts`                                               | `build-engine/test/executor-faults.test.ts`, `cli/test/sequential-execution-e2e.test.ts`                                           | PASS                                        |
| **NFR-05**             | 순차 단일 루프(최대 동시 발행 1), OS `flock` 검증, 단일 `ExecutionOwnershipGrant`                                                | `build-engine/src/executor.ts`, `agent-core/src/execution-context.ts`                                            | `build-engine/test/executor.test.ts`, `agent-core/test/execution-runner.test.ts`                                                   | PASS                                        |
| **NFR-08**             | 블록별 `WRITE_INTENT` 선행 `fdatasync`, `WRITE_RESULT` `fdatasync`, 재시작 `INTERRUPTED`·격리 복원                               | `build-engine/src/write-intent.ts`, `build-engine/src/write-result.ts`, `journal-store`                          | `build-engine/test/write-result.test.ts`, `cli/test/sequential-execution-e2e.test.ts`                                              | PASS                                        |

---

## 18. 성능 참고 측정

실제 임시 디렉터리의 `FileJournal`(블록당 `WRITE_INTENT` `fdatasync` + `WRITE_RESULT` `fdatasync` 유지, 최적화 우회 없음)과 `MockWorldAdapter`로 측정한 참고 수치다(가상 시계 테스트와 분리된 실제 경과 시간).

|         블록 수 | 전체 실행 시간 (ms) | `WRITE_INTENT` 누적 (ms) | 모의 `apply()` 누적 (ms) | `WRITE_RESULT` 누적 (ms) | 평균 블록당 (ms) | 최종 `world.journal` 크기 (bytes) | 최대 동시성 | 실패/재시도 |
| --------------: | ------------------: | -----------------------: | -----------------------: | -----------------------: | ---------------: | --------------------------------: | ----------: | ----------: |
|               1 |               23.62 |                     3.82 |                     0.15 |                     3.73 |           23.622 |                            18,911 |           1 |       0 / 0 |
|              40 |              349.58 |                   162.67 |                     4.56 |                   160.04 |            8.739 |                            75,922 |           1 |       0 / 0 |
|    80 (기준 집) |              752.25 |                   360.46 |                     9.03 |                   352.85 |            9.403 |                           135,510 |           1 |       0 / 0 |
| 512 (최대 한도) |            4,345.55 |                 2,090.84 |                    58.88 |                 2,082.09 |            8.487 |                           820,132 |           1 |       0 / 0 |

> 위 수치는 로컬 파일시스템 + 메모리 모의 어댑터 기준 참고값이며, 실제 Minecraft 서버 네트워크·틱 지연 환경에서의 512개 120초 완료를 보장하는 근거로 사용하지 않는다(실제 지원 규모는 M3에서 측정).

---

## 19. 테스트 파일 및 건수

- 기존 기준선(M2 06/12): **10개 패키지, 58개 테스트 파일, 302건** (전부 보존, 회귀 0건)
- M2 07/12 신규 테스트 파일(**9개 파일, 32건**):
  - `@voxelmind/build-engine` (+5 파일, +14건):
    - `test/dispatch-gate.test.ts` (4건)
    - `test/write-result.test.ts` (2건)
    - `test/executor.test.ts` (3건)
    - `test/executor-faults.test.ts` (3건)
    - `test/executor-determinism.test.ts` (2건)
  - `@voxelmind/agent-core` (+3 파일, +13건):
    - `test/execution-runner.test.ts` (5건)
    - `test/execution-cancellation.test.ts` (6건)
    - `test/execution-integration.test.ts` (2건)
  - `@voxelmind/cli` (+1 파일, +5건):
    - `test/sequential-execution-e2e.test.ts` (5건; 보조 워커 `test/helpers/execution-crash-worker.mjs`)
- 전체 합계: **10개 패키지, 67개 테스트 파일, 334건** (루트 `TURBO_FORCE=true pnpm test` 2회 연속 통과)

---

## 20. 후속 단계의 미구현 기능

- **M2 08**: 취소·단조 실행 예산·정책 감시·사후 대조 10s/30s 예산 및 로그 추적성 종합 검증(`AT-08`, `NFR-02`, `NFR-07`)
- **M2 09**: 전체 `BuildPlan.target` 재관찰 최종 평가기(`EVALUATING → COMPLETED` / `VERIFICATION_FAILED`), 사후 대조(`Reconciliation`) 오케스트레이션
- **M2 10**: 제한된 복구 계획 생성·검증·실행(`TaskService.prepareRecovery`, `RecoveryGuard`, `AT-05`)
- **M2 11**: 전체 CLI 명령 파서·출력 포매터·경량 시뮬레이션 프로파일
- **M3~M5**: 실제 Minecraft 어댑터, 실제 LLM 공급자, MCP 서버

---

## 21. M2 08단계 인계 조건

M2 08단계(‘취소 및 시간·예산 관리’)는 본 단계가 구축한 다음 공개 경계를 그대로 확장·연결한다.

- `ExecutionRuntimeContext` (단일 서비스 소유 `AbortController`, 공유 `ExecutionBudgetContext`, 동기 `cancelRequested` / `currentPhase`)
- `createExecutionSyncGate()` (`WriteDispatch`·취소·정책 갱신 동기 직렬화 게이트)
- `EvaluationHandoffPayload` 및 `AgentCoreServiceConfig.onExecutionReadyForEvaluation` / `AgentCoreService.getEvaluationHandoff(taskId)` (M2 09 평가기 연결 경계)
- `AgentCoreServiceConfig.enableSequentialExecution` 및 `LocalTaskServiceOptions.enableSequentialExecution`
