# VoxelMind M2 06/12 검증 보고서: 사용자 승인 영속 저장, 승인 만료 및 원자적 실행 시작

- 상태: 검증 완료 (`PASS` — M2 07/12 진입 가능)
- 작성일: 2026-12-20
- 검증 단계: M2 06/12 (신뢰된 사용자 승인 경계 + 승인 만료 + 원자적 `startExecution` + `TaskService.execute()` + 전체 영역 `REVALIDATING` + UDS IPC 통합)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M2_PLAN.md](M2_PLAN.md), [M1_VERIFICATION.md](M1_VERIFICATION.md), [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md), [M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md), [M2_PREPARATION_VERIFICATION.md](M2_PREPARATION_VERIFICATION.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [REQUIREMENTS.md](REQUIREMENTS.md), [SECURITY.md](SECURITY.md), 채택 [ADR-0001](adr/0001-monorepo-typescript.md)~[0008](adr/0008-observation-and-closure-evidence.md)

> 이 문서는 M2 06/12 단계의 구현과 통합 검증 결과를 기록한다. 기존 10개 패키지 50파일 268건 기준선, 과거 검증 보고서, 채택된 ADR-0001~0008, M1 해시·`operationId` 규약 v1, 증거·저널 이벤트 v2, 파일 저널 바이너리 포맷 v1을 모두 보존했으며, 본 단계의 신규 승인·실행 시작 통합 경로에서 실제 블록 쓰기 발행은 **0회**다.

---

## 1. 검증 목적과 범위

- **구현 범위**:
  - `@voxelmind/shared`: 승인 확인 증거(`UserConfirmationProof`), `IssueApprovalInput`/`IssuedApprovalResult`, `APPROVAL_WAIT_TIMEOUT_MS = 300_000`, `computePlanPreviewDigest()`, 엄격한 페이지 분할 계획 재조립기(`reassembleBuildPlanFromPages()`), UDS IPC v1 `task.approve`·`task.execute` 메서드 및 폐쇄형 런타임 검증기 추가.
  - `@voxelmind/build-engine`: 저장된 불변 계획과 승인 결합을 현재 정책·현재 어댑터 기능·재관찰 전체 스냅샷에 대해 독립 검증하는 `revalidateStoredBuildPlan()` / `revalidateStoredBuildPlanBoundary()` 추가(자기참조 검증 배제, `authorized: false`).
  - `@voxelmind/agent-core`: 단조·벽시계 분리(`MonotonicWallClock`, `TimerScheduler`), 5분 승인 대기 및 발급 승인 만료(`ApprovalExpirationManager`), 신뢰된 사용자 확인 경계(`ApprovalCoordinator`, `buildVerifiedPlanPreview`, `createSignedConfirmationBoundary` — 기본 자동 승인 없음), `TaskService.execute()`와 `JournalPort.startExecution()` 원자적 연결(`ExecutionStartCoordinator`), 전체 영역 재관찰 및 `NFR-02` 120초 실행 예산 시작점(`runExecutionRevalidation`, `ExecutionBudgetContext`, `ValidatedExecutionHandoff`).
  - `@voxelmind/cli` (`apps/cli`): `LocalTaskServiceHost`에 `userConfirmationVerifier`/`clock`/`timerScheduler`/`onRevalidationSucceeded` 조립 연결, `UdsIpcServer`의 `task.approve`·`task.execute`(64 KiB 프레임 상한 유지) 및 `sanitizeIpcError`의 `appr_*` 자동 마스킹, `LocalServiceIpcClient`의 `approveTask`/`executeTask` 추가.
- **제외 범위 (M2 07~12단계 유지)**: 실제 블록 배치 실행(`WorldPort.apply` 제품 호출), `WRITE_INTENT`/`WRITE_RESULT` 발행, 순차 실행 루프, `EXECUTING`/`EVALUATING`/`COMPLETED` 전이, 복구 계획 실행(`prepareRecovery`), 전체 CLI 명령 UI, 실제 Minecraft/LLM/MCP 연동.

---

## 2. 구현 패키지 및 공개 API

| 패키지                    | 신규/수정 핵심 파일                                                                                                                    | 주요 공개 API                                                                                                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`       | `src/approval.ts`, `src/ipc.ts`, `src/index.ts`                                                                                        | `APPROVAL_WAIT_TIMEOUT_MS`, `computePlanPreviewDigest`, `reassembleBuildPlanFromPages`, `validateIssueApprovalInput`, `validateIpcTaskApproveResult`, `validateIpcTaskExecuteResult`                                                                 |
| `@voxelmind/build-engine` | `src/revalidation.ts`, `src/index.ts`                                                                                                  | `revalidateStoredBuildPlan`, `revalidateStoredBuildPlanBoundary`, `RevalidationReport`                                                                                                                                                               |
| `@voxelmind/agent-core`   | `src/{clock,approval-expiration,approval,revalidation,execution-start,task-view,prepare,service-bootstrap,service-lifecycle,index}.ts` | `AgentCoreService.issueApproval`/`execute`, `ApprovalCoordinator`, `ApprovalExpirationManager`, `ExecutionStartCoordinator`, `buildVerifiedPlanPreview`, `createSignedConfirmationBoundary`, `runExecutionRevalidation`, `ValidatedExecutionHandoff` |
| `@voxelmind/cli`          | `src/ipc/protocol.ts`, `src/service/{server,bootstrap}.ts`, `src/client/client.ts`                                                     | `LocalTaskServiceHost` 승인·실행 조립, `UdsIpcServer` `task.approve`/`task.execute`, `LocalServiceIpcClient.approveTask`/`executeTask`                                                                                                               |

- **경계 유지 확인**: `agent-core`는 `FileJournal`·`@voxelmind/journal-store`·`@voxelmind/world-lock`을 직접 참조하지 않으며, 모든 제품 패키지의 `@voxelmind/test-support` 런타임 의존은 **0건**이다.

---

## 3. 승인 발급 및 신뢰 경계

- **승인 발급과 실행 분리**: `TaskService.execute()`는 승인 발급을 수행하지 않으며, 별도의 신뢰 경계 `AgentCoreService.issueApproval()` (`task.approve`)에서만 영속 승인을 발급한다.
- **Fail-Closed 기본값**: `AgentCoreServiceConfig.userConfirmationVerifier`는 기본 자동 승인 구현을 갖지 않는다. 미주입 시 모든 승인 요청은 `FORBIDDEN`으로 거절된다.
- **클라이언트 위조 차단**:
  - `confirmed: true`, `approved: true`, `autoApprove`, `principalId`, `approvalId`, `approval`, `expiresAt`, `plan` 필드가 포함된 요청은 계약 경계에서 즉시 `FORBIDDEN`으로 거절된다.
  - `Approval`의 모든 결합 필드(`taskId`, `planHash`, `worldId`, `region`, `snapshotHash`, `policyVersion`, `principalId`, `expiresAt`)는 서비스가 저장된 불변 계획·신뢰된 정책·인증된 주체·만료 계산기에서 직접 구성한다.
  - `approvalId`는 `node:crypto`의 `randomBytes(24).toString("base64url")`(192-bit CSPRNG, `appr_` 접두)로 발급해 시간·`taskId`·카운터 기반 예측을 원천 차단한다.
- **영속 저장 순서**: 최신 저널 조회 → 소유권·만료·격리·OS 잠금·정책/어댑터 기능 검증 → 계획 SHA-256 및 `previewDigest` 대조 → 신뢰 확인 검증기 통과 → 만료 시각 계산 → CSPRNG `approvalId` 발급 → `expectedRevision` 기반 `APPROVAL` v2 이벤트 `append` + `fsync` 확인 후 반환.
- **중복·응답 유실 규칙**: 동일 `(taskId, planHash, principalId, confirmationId)`에서 결정론적 `eventId`를 유도해 응답 유실 재요청 시 동일 `approvalId`를 멱등 반환하며, 서로 다른 확인으로 동일 작업에 모순되는 복수 활성 승인이 생성되는 것은 `REVISION_CONFLICT`로 차단한다.

---

## 4. 계획 미리보기 및 승인 결합 방식

- `buildVerifiedPlanPreview(view)`는 `AWAITING_APPROVAL` 상태와 `verifyBuildPlanIntegrity(plan)`를 확인한 뒤 `taskId`, `planHash`, `worldId`, `region`, 전체 `target`, 전체 `operations`, 변경 좌표별 `before`/`after`, 변경량, `previewDigest`(SHA-256)를 생성한다.
- 64 KiB 초과 대형 계획의 IPC 분할 조회(`task.getPlanPage`)는 `reassembleBuildPlanFromPages()`로 `(taskId, planHash, revision, totalCount, 연속 offset, nextOffset)`을 엄격히 검증해 페이지 누락·중복·순서 불일치·타 계획/타 revision 혼합을 차단한 뒤 전체 SHA-256을 검증한다.
- 미리보기 조회 완료만으로 승인이 성립하지 않으며, 반드시 `previewDigest`와 `(taskId, planHash, expectedRevision)`에 결합된 신뢰 확인 증거(`UserConfirmationProof`)가 검증되어야 한다.

---

## 5. 승인 및 승인 대기 만료 정책

- **대기 마감**: `AWAITING_APPROVAL` 진입 시 단조 시계와 UTC 벽시계를 함께 기록해 최대 `300,000ms`로 제한한다.
- **발급 승인 만료**: `expiresAt = min(issuedWallMs + 300_000, waitingDeadlineWallMs, issuedWallMs + remainingMonoMs)`로 계산해 늦은 승인(예: `10:00:10`, `10:04:30`)이나 시스템 벽시계 역행(-10분)으로 마감(`10:05:00`)이 절대 연장되지 않는다.
- **정확한 경계 및 오류 코드**:
  - `0ms`, `1ms`, `299,998ms`, `299,999ms`: 유효(미만료)
  - `300,000ms`, `300,001ms`: 만료 (`EXPIRED`)
  - 미승인 만료: `TaskPhase = EXPIRED`, `ErrorCode = APPROVAL_TIMEOUT`
  - 유효 대상 승인 발급 후 만료: `TaskPhase = EXPIRED`, `ErrorCode = APPROVAL_EXPIRED`
- **경계 검증 및 타이머 생명주기**: 타이머 콜백에만 의존하지 않고 `get`/`issueApproval`/`execute`/`cancel` 처리 경계마다 만료를 직접 검사한다. 중복 타이머 등록을 막고, `startExecution` 커밋·취소·만료·`shutdown()` 시 즉시 타이머를 정리한다(`getActiveApprovalTimerCount() === 0`). 만료 시 작업 잠금(`BUSY`)만 해제하고 OS 배타 잠금과 세계 격리는 유지한다.

---

## 6. 원자적 시작 커밋 구조

- `TaskService.execute()`는 기존 `FileJournal.startExecution()`을 직접 재사용해 **단일 `START_EXECUTION` 레코드 + `fsync`**로 다음을 원자 확정한다:
  - 승인 소비(`consumed = true`)
  - `executionId` 발급
  - `EXECUTION_STARTED` 이벤트 기록
  - `REVALIDATING` 상태 전이
  - `startedAt` 기록, `sequence + 1`, `revision + 1`
- `FileJournal` 직렬화 조정자 내부에서 실제 현재 `revision`, `AWAITING_APPROVAL`, 호출 주체, 저장된 `approvalId`·미소비 여부·소유자·계획 해시 일치·만료·세계 격리·OS 잠금 상태를 최종 재검증한다.
- `fsync` 실패(`STORE_UNCERTAIN`) 또는 응답 유실 시 새로운 `executionId`를 임의 발급해 재시도하지 않으며, 안전 재개방·재생 및 동일 `(taskId, approvalId)` 재요청으로 기존 확정 결과를 대조한다.

---

## 7. 동시 `execute` 멱등성 검증

`packages/agent-core/test/execution-concurrency.test.ts` 및 `apps/cli/test/approval-execution-e2e.test.ts`에서 동시성 **2개 / 10개 / 50개** (및 UDS IPC 10개 동시 클라이언트)를 검증했다.

| 동시성 수준 | 성공 시작 커밋 | 고유 `executionId` | 승인 소비 횟수 | `EXECUTION_STARTED` | `REVALIDATING` 읽기 | 실제 세계 쓰기 |
| ----------- | -------------: | -----------------: | -------------: | ------------------: | ------------------: | -------------: |
| 2개 요청    |              1 |                  1 |              1 |                   1 |                   1 |              0 |
| 10개 요청   |              1 |                  1 |              1 |                   1 |                   1 |              0 |
| 50개 요청   |              1 |                  1 |              1 |                   1 |                   1 |              0 |
| IPC 10개    |              1 |                  1 |              1 |                   1 |                   1 |              0 |

- 후속 요청은 `REVISION_CONFLICT` 시 저널을 재조회해 `executionPrincipalId === principalId && consumedApprovalId === approvalId`를 확인한 뒤 기존 `executionId`와 `TaskView`/`ExecutionSummary`를 반환한다(원래 승인 `expiresAt` 경과 후 및 재시작 `INTERRUPTED` 이후에도 동일).
- 다른 `approvalId`나 다른 호출 주체는 `APPROVAL_REQUIRED`/`FORBIDDEN`으로 차단된다.

---

## 8. 승인·취소·만료 경쟁 결과

제어 가능한 `SignalGate`와 가상 단조 시계·타이머로 5대 경쟁 시나리오를 검증했다:

1. **승인 저장 vs 취소**: 취소 선행 커밋 시 승인 0건(`CANCELLED`); 승인 선행 커밋 후 취소 가능하며 취소된 작업의 승인은 `execute` 불가(`CANCELLED`).
2. **실행 시작 vs 취소**: 취소 선행 시 시작 0회·승인 미소비(`CANCELLED`); 시작 커밋 선행 시 소비 승인은 복원되지 않으며 실행 중 취소가 `REVALIDATING → CANCELLING → CANCELLED` + `SUMMARY(CANCELLED)`로 종결.
3. **실행 시작 vs 만료**: 만료 선행 시 시작 0회(`APPROVAL_EXPIRED`); 마감 1ms 전 시작 커밋 성공 시 승인 만료 타이머가 즉시 해제되어 이후 시간 경과가 `REVALIDATING`을 되돌리지 않음.
4. **승인 저장 vs 만료**: 만료 작업 승인 금지(`APPROVAL_TIMEOUT`); 마감 1ms 전 요청이 저장 대기 중 마감에 도달하면 `APPROVAL_EXPIRED`로 차단.
5. **신호 취소 vs 클라이언트 연결 종료**: 시작 커밋 이전 `signal.aborted`는 `CANCELLED`(시작 0회·승인 미소비); 시작 커밋 이후 요청 `signal` 종료는 승인 복원이나 암묵 취소를 유발하지 않으며 명시적 `cancel()`만 실행을 중단.

---

## 9. 실행 직전 세계 재관찰

- `startExecution` 커밋 확정 후에만 `REVALIDATING`에서 `WorldPort.read()`(`observeWorld`)로 계획에 결합된 **전체 요청 영역**을 재관찰한다.
- 배치 대상 좌표뿐 아니라 기존 공기 좌표·기존 일치 고체 블록·출입구·실내 공기·기존 블록 파괴·서버 `worldId` 변경을 모두 `STALE_PLAN` 등으로 감지하고 자동 계획 수정 없이 `FAILED` + `SUMMARY(FAILED)`로 영속 종결한다(쓰기 0회).

---

## 10. 정책 및 권한 재검증

`@voxelmind/build-engine`의 `revalidateStoredBuildPlan()`은 `plan.policyVersion`이나 `plan.hash`만 신뢰하는 자기참조 검증을 배제하고, 현재 신뢰 정책과 `WorldCapabilities`를 독립 재검증한다(실행 전 및 `REVALIDATING` 비동기 읽기 도중 변경 모두 검증):

- 동일 `policyVersion`에서 영역 축소(`OUT_OF_BOUNDS`), 허용 블록 제거(`FORBIDDEN`), `maxChanges` 축소(`LIMIT_EXCEEDED`)
- `policyVersion` 변경(`POLICY_CHANGED`), `worldId` 변경(`FORBIDDEN`)
- `conditionalWrite`+`exclusiveEditing` 모두 제거, `placementWithoutSupport` 제거, `readableBlocks`에서 공기 제거, `writableBlocks` 변경(`UNSUPPORTED`)

---

## 11. 영속 저널 및 프로세스 종료 검증

`apps/cli/test/approval-execution-e2e.test.ts` 및 `apps/cli/test/helpers/approval-crash-worker.mjs`에서 실제 `FileJournal`과 `LinuxFlockWorldLockPort`로 격리된 임시 디렉터리에서 검증했다:

- `APPROVAL` 쓰기 전 `EIO` 실패 → `STORE_UNCERTAIN` → 안전 재개방 시 디스크 승인 0건
- `APPROVAL` 커밋 후 응답 유실 → 동일 `confirmationId` 재시도로 기존 `approvalId` 멱등 복원
- `APPROVAL` 직후 자식 프로세스 `SIGKILL` → 재시작 시 `INTERRUPTED`, 기존 승인 사용 불가(쓰기 0회)
- `START_EXECUTION` 부분 기록(24바이트 절단) 직후 자가 `SIGKILL` → 재시작 시 유형 A 불완전 꼬리 백업·복구, 승인 소비·`EXECUTION_STARTED` **둘 다 없음**(원자적 all-or-nothing) → `INTERRUPTED`
- `START_EXECUTION` 전체 기록 후 `fsync` `EIO` 실패 → `STORE_UNCERTAIN`(`JOURNAL_ERROR`, 신규 `executionId` 미발급) → 안전 재개방 시 승인 소비·`EXECUTION_STARTED` **둘 다 존재** → 동일 `(taskId, approvalId)` 재요청으로 원래 `executionId` 반환
- `START_EXECUTION` 커밋 후 `REVALIDATING` 읽기 중 자식 프로세스 `SIGKILL` → 재시작 시 `flock(2)` 재획득, `REVALIDATING → INTERRUPTED`(격리 없음, 자동 재실행 0회, 읽기/쓰기 0회), 소비 승인 재조회 시 원래 `executionId`와 `INTERRUPTED` 반환

---

## 12. 기준 집 통합 시나리오

기준 입력 `"지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘."` 전체 흐름(`prepare → CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL → 미리보기 → 신뢰된 사용자 확인 → APPROVAL 저장 → execute → START_EXECUTION → REVALIDATING → 전체 영역 재관찰 → 정책·계획 재검증 성공`)을 UDS IPC + `FileJournal` + `flock(2)` 및 단위 변형 시나리오로 검증했다:

- 원본 `taskId` 유지, `target` 100개(고체 80 + 공기 20), `operations` 80개, 계획 해시 일치, 승인 주체 일치
- `approvalId` 1건, 승인 소비 1건, `executionId` 1개, `EXECUTION_STARTED` 1건
- `WRITE_INTENT` 0건, `WRITE_RESULT` 0건, 모의 세계 쓰기 0회, 원래 세계 변경 0개
- 변형 사례(기존 일치 1→79 ops, 40→40 ops, 완성→0 ops `REVALIDATING` 유지·`COMPLETED` 미가장, 음수 원점 `(-8,-3,-6)`, 출입구/일치 블록/정책/기능 변경, 만료, 실행 전 취소) 전원 통과

---

## 13. AT-03 대응표

| #   | 사례                       | 입력 상태                               | 기대 코드           | 실제 코드           | 작업 상태           | 승인 소비 | `EXECUTION_STARTED` | 쓰기 |
| --- | -------------------------- | --------------------------------------- | ------------------- | ------------------- | ------------------- | :-------: | ------------------: | ---: |
| 1   | 승인 누락                  | 빈 `approvalId` / 미승인 작업           | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 2   | 승인 ID 불일치             | 위조된 `approvalId`                     | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 3   | 승인 만료                  | 300,000ms 경과                          | `APPROVAL_EXPIRED`  | `APPROVAL_EXPIRED`  | `EXPIRED`           |  아니오   |                   0 |    0 |
| 4   | 다른 호출 주체             | 타 `principalId`                        | `FORBIDDEN`         | `FORBIDDEN`         | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 5   | 다른 작업 승인 재사용      | 이전 작업 `approvalId`                  | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 6   | 다른 계획 승인 재사용      | 계획 해시 불일치                        | `STALE_PLAN`        | `STALE_PLAN`        | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 7   | 승인된 계획 내용 변조      | 승인 후 `PLAN` 교체/재해시              | `STALE_PLAN`        | `STALE_PLAN`        | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 8   | 승인 후 세계 상태 변경     | 출입구/공기/일치 블록 변경              | `STALE_PLAN`        | `STALE_PLAN`        | `FAILED`            |    예     |                   1 |    0 |
| 9   | 승인 후 정책 변경          | `policyVersion` 변경                    | `POLICY_CHANGED`    | `POLICY_CHANGED`    | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 10  | 승인 후 권한/기능 제거     | `writableBlocks` 제거                   | `UNSUPPORTED`       | `UNSUPPORTED`       | `AWAITING_APPROVAL` |  아니오   |                   0 |    0 |
| 11  | 동일 실행 재요청           | 소비 승인 재호출(원 만료 경과 포함)     | 정상(기존 ID 반환)  | 정상(기존 ID 반환)  | `REVALIDATING`/종결 |  1회유지  |                   1 |    0 |
| 12  | 새 계획에 대한 재승인 필요 | 새 작업에 구 승인 거절 → 신규 승인 성공 | 거절 후 재승인 성공 | 거절 후 재승인 성공 | `REVALIDATING`      |  신규1회  |                   1 |    0 |

---

## 14. AT-09 대응표

| 항목                               | 검증 경로                                                                                                          | 결과 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---- |
| 동시 `execute` (2/10/50 + IPC 10)  | `agent-core/test/execution-concurrency.test.ts`, `apps/cli/test/approval-execution-e2e.test.ts`                    | PASS |
| 승인 소비 원자성 (all-or-nothing)  | 부분 `START_EXECUTION` + `SIGKILL`, `fsync` 실패 + `reopen`                                                        | PASS |
| 시작 커밋 전후 프로세스 종료       | `approval-crash-worker.mjs` (`crash-after-approval`, `crash-partial-start-execution`, `crash-during-revalidating`) | PASS |
| 커밋 후 응답 유실                  | `FAIL_AFTER_COMMIT_LOST_RESPONSE`, `FileJournal.onAfterCommit`                                                     | PASS |
| `executionId` 단일성               | 동시·재요청·재개방 전 사례에서 정확히 1개                                                                          | PASS |
| 동일 `eventId` 재제출 및 변조 거절 | 실제 `FileJournal` 동일 내용 기존 `(rev, seq)` 반환, 다른 내용 `JOURNAL_ERROR`                                     | PASS |
| 소비 승인과 주체 재검증            | 타 주체 `FORBIDDEN`, 타 승인 `APPROVAL_REQUIRED`                                                                   | PASS |
| 재시작 이후 자동 실행 방지         | `REVALIDATING → INTERRUPTED`, 재시작 시 읽기 0회·쓰기 0회                                                          | PASS |

---

## 15. AT-11 관련 부분 검증 (승인·취소·만료 범위)

- `APPROVAL_TIMEOUT`(미승인 대기 만료) vs `APPROVAL_EXPIRED`(승인 발급 후 만료) 구분 및 작업 잠금 해제 vs OS 잠금·격리 유지 검증 완료.
- 승인 저장·실행 시작·취소·만료 간 `revision` 직렬화 경쟁 및 시작 커밋 전/후 `signal` 처리 구분 검증 완료.
- 전송 직전 `WriteDispatch` 동기 경계(`NOT_ISSUED`)는 M2 07~08단계에서 검증한다.

---

## 16. 기존 및 신규 테스트 통계

Turbo 캐시 우회(`TURBO_FORCE=true pnpm test`) **2회 연속 실행 100% 통과**:

| 패키지                     | 테스트 파일 (기존 → 현재) | 테스트 수 (기존 → 현재) | 신규 테스트 요약                                                    |
| -------------------------- | ------------------------: | ----------------------: | ------------------------------------------------------------------- |
| `@voxelmind/shared`        |                     5 → 6 |                 92 → 94 | 승인 확인·IPC `task.approve`/`task.execute` 계약 검증 (+2)          |
| `@voxelmind/test-support`  |                     6 → 6 |                 31 → 31 | 기존 31건 보존                                                      |
| `@voxelmind/world-engine`  |                     4 → 4 |                 13 → 13 | 기존 13건 보존                                                      |
| `@voxelmind/voxel-engine`  |                     5 → 5 |                 14 → 14 | 기존 14건 보존                                                      |
| `@voxelmind/build-engine`  |                     7 → 8 |                 31 → 33 | `revalidateStoredBuildPlan` 독립 재검증·변조·정책/기능 검증 (+2)    |
| `@voxelmind/journal-store` |                   10 → 10 |                 43 → 43 | 기존 43건 보존                                                      |
| `@voxelmind/world-lock`    |                     1 → 1 |                   5 → 5 | 기존 5건 보존                                                       |
| `@voxelmind/design-engine` |                     4 → 4 |                 13 → 13 | 기존 13건 보존                                                      |
| `@voxelmind/agent-core`    |                     3 → 8 |                 11 → 38 | 승인·만료 경계·재검증·AT-03·동시성(2/10/50)·5대 경쟁 (+27)          |
| `@voxelmind/cli`           |                     5 → 6 |                 15 → 18 | UDS 다중 클라이언트·공격 차단·`FileJournal` 장애·`SIGKILL` E2E (+3) |
| **합계 (10개 패키지)**     |          **50 → 58 파일** |         **268 → 302건** | **기존 268건 100% 보존 + 신규 34건 (2회 반복 PASS)**                |

---

## 17. 보안 검토 결과

- **승인 ID 예측 불가·노출 차단**: 192-bit CSPRNG `appr_*` 생성; 오류 메시지에 `approvalId` 미삽입 및 `sanitizeIpcError` 자동 마스킹.
- **불변성·방어적 복사**: 반환 `Approval`·`TaskView`·`ValidatedExecutionHandoff`는 모두 `structuredClone`되어 외부 변조가 내부/저널 상태에 영향을 주지 않음.
- **Fail-Closed 확인 경계**: `userConfirmationVerifier` 미구성 시 자동 승인 금지(`FORBIDDEN`), UDS 세션 토큰만으로 승인 불가, `confirmed: true`/`principalId`/`expiresAt`/`plan` 주입 모두 `FORBIDDEN`.
- **리소스 누수 0건**: 테스트 종료 후 `getActiveApprovalTimerCount() === 0`, `getActiveExecutionCount() === 0`, `getActiveOsLockCount() === 0`, `getActiveConnectionCount() === 0`, 미처리 Promise rejection 0건 확인.

---

## 18. 미구현 기능 및 제한

- 실제 블록 배치 실행(`WorldPort.apply`), `WRITE_INTENT`/`WRITE_RESULT` 발행, 동기 `WriteDispatch` 게이트(M2 07)
- 전체 실행 루프용 120초 예산 관리·실행 중 정책 감시(M2 08)
- `EVALUATING` 최종 목표 상태 평가 및 `COMPLETED` 처리·사후 대조(M2 09)
- 제한된 복구 엔진 `prepareRecovery`(M2 10)
- 전체 대화형 CLI 명령 UI 및 시뮬레이션 데모(M2 11)
- 실제 Minecraft/LLM/MCP 연동(M3~M5)

---

## 19. M2 07/12 인계 조건

- **인계 계약**: `AgentCoreServiceConfig.onRevalidationSucceeded?: ExecutionHandoffHook` 및 `ValidatedExecutionHandoff` (`taskId`, `executionId`, `principalId`, `canonicalWorldId`, `revision`, `plan`, `approval`, `reobservedSnapshot`, `policy`, `capabilities`, `report`, `budget: ExecutionBudgetContext`, `revalidatedAt`).
- **선행 보장**: M2 07 순차 블록 실행기는 `START_EXECUTION` 영속 커밋, 승인 소비 확정, 전체 요청 영역 재관찰, 현재 정책·어댑터 기능 독립 검증, `NFR-02` 단조 시계 실행 예산 시작이 모두 완료된 `ValidatedExecutionHandoff`만 전달받는다.
- **판정**: **M2 07/12 진입 가능 (`GO`)**.
