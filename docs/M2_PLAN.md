# VoxelMind M2 상세 설계 및 12단계 개발 계획

- 상태: 설계 기준선 확정 (M2 01-B 완료, ADR-0006~0008 채택 — 제품 구현 전) / 작성일: 2026-12-15 / 확정일: 2026-12-15
- 기준 문서: [ROADMAP.md](ROADMAP.md), [REQUIREMENTS.md](REQUIREMENTS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md), [M1_VERIFICATION.md](M1_VERIFICATION.md)
- 관련 ADR: 채택 [ADR-0001](adr/0001-monorepo-typescript.md)~[0008](adr/0008-observation-and-closure-evidence.md)

> 이 문서는 M2(“서버 없는 전체 흐름과 CLI”)의 **확정된 설계 기준선과 12단계 구현 계획**을 정의한다. 설계 채택과 제품 구현을 구분하며, 실제 제품 코드·신규 패키지·외부 의존성 구현은 M2 02단계부터 진행한다. M1 기준선(5개 패키지, 26개 테스트 파일, 175건, 정식 `Snapshot`/`BuildPlan` SHA-256 및 `operationId` 규약)은 전 단계에서 보존한다.

---

## 1. 단일 저장 조정자 및 멱등성 설계

상세 저장 포맷·저장 위치·`drvfs` 거절·손상 유형 A~H·`fsync` 불명(`STORE_UNCERTAIN`) 처리·보존 정책은 [ADR-0006](adr/0006-durable-journal-storage.md)(채택)을 따른다. 모든 영속 쓰기는 `@voxelmind/journal-store`의 정규화된 세계별 **단일 저장 조정자(Single Storage Coordinator)** 직렬화 큐를 통과하며, 오직 조정자만 `commitSeq`, 작업별 `sequence`, `revision`을 단조 발급한다. `fsync` 실패 등 커밋 결과 불명 시에는 즉시 `STORE_UNCERTAIN`으로 전환해 신규 쓰기·실행 발행·동일 `sequence`/`revision` 재발급을 금지하고 안전 재개방·로그 재생·멱등성 키 대조로 확정한다.

### 1.1 `JournalPort` 메서드별 처리 순서와 커밋 경계

| 메서드              | 검증 및 처리 순서                                                                                                                                                                                                                                                                                                                                                                                    | 영속 커밋 경계                                                                                                                              | 반환·재조회 규칙                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register`          | 1) 입력·`principalId`·`requestId` 검증 → 2) `inputDigest` 계산 → 3) `(principalId, requestId)` 멱등 조회(**`BUSY`·격리보다 우선**: 동일 `kind`+`inputDigest`면 원래 `{ taskId, revision: 1 }` 반환, 다르면 `INVALID_INPUT`) → 4) `RECOVERY` 시 원본 존재·소유자·종결 확인 → 5) 세계 격리(`WORLD_QUARANTINED`)·미완료 작업(`BUSY`) 확인 → 6) 단일 `REGISTER` 레코드 기록 + `fsync`                    | 단일 `REGISTER` 레코드 (`taskId`, `eventId`, `sequence=1`, `revision=1`, `inputDigest`, `CREATED`)                                          | `fsync` 완료 후 메모리 인덱스 반영 및 반환. 응답 유실 시 동일 키 재요청으로 복원                                                                                |
| `append`            | 1) 입력·`expectedRevision`·`JournalAppend` 검증(`EXECUTION_STARTED`, `WORLD_GATE`, `REGISTERED`, `REVALIDATING` 차단) → 2) `(taskId, eventId)` 멱등 조회(동일 내용 다이제스트면 기존 `{ revision, sequence }` 반환, 다르면 `JOURNAL_ERROR`) → 3) `task.revision === expectedRevision` 검사(불일치 시 `REVISION_CONFLICT`) → 4) 도메인·상태 전이 일관성 검사 → 5) 단일 `APPEND` 레코드 기록 + `fsync` | 단일 `APPEND` 레코드 (`sequence+1`, `revision+1`, 이벤트 1건)                                                                               | `fsync` 완료 후 반영. `WRITE_INTENT`는 즉시 미확인 원인 후보에 등재, `WRITE_RESULT`가 `APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`면 해제, `UNKNOWN`이면 영속 격리 유지 |
| `startExecution`    | 1) 입력 검증 → 2) 소유자(`FORBIDDEN`), `expectedRevision`(`REVISION_CONFLICT`), 상태 `AWAITING_APPROVAL`(`INVALID_INPUT`), 세계 격리(`WORLD_QUARANTINED`), 저장 계획 존재, 승인 존재·미소비(`APPROVAL_REQUIRED`), 승인 주체(`FORBIDDEN`), 계획-승인 결합(`STALE_PLAN`), 승인 만료(`APPROVAL_EXPIRED`) 검사 → 3) 단일 `START_EXECUTION` 레코드 기록 + `fsync`                                         | 단일 `START_EXECUTION` 레코드(승인 소비 + `executionId` + `EXECUTION_STARTED` + `REVALIDATING` + `sequence+1` + `revision+1` + `startedAt`) | 영속 커밋 확인 후에만 반환. 부분 커밋 불가. 응답 유실 후 `TaskService.execute` 재요청은 주체·소비 승인 일치 확인 후 기존 `executionId`·상태 반환                |
| `listUnfinished`    | `worldId` 검증 → 해당 세계의 `NON_TERMINAL_TASK_PHASES` 작업 ID 목록 반환                                                                                                                                                                                                                                                                                                                            | 읽기 전용(메모리 인덱스, 로그와 1:1 일치)                                                                                                   | 손상 세계는 `JOURNAL_ERROR`                                                                                                                                     |
| `listQuarantined`   | `worldId` 검증 → 작업 종결 여부와 무관하게 결과 누락 `WRITE_INTENT`와 `UNKNOWN` `WRITE_RESULT` 원인 전체 `{ taskId, operationId }[]` 반환                                                                                                                                                                                                                                                            | 읽기 전용                                                                                                                                   | 작업이 `PARTIAL`/`FAILED`/`INTERRUPTED`여도 원인 유지                                                                                                           |
| `releaseQuarantine` | 1) 입력 검증 → 2) 현재 격리 원인 전체 조회 → 3) 각 원인의 `worldId`·`operationId` 결합 `CLOSED` 증거 검증 및 영속 종결 커밋(`C_i`) 확인 → 4) 모든 영향 좌표에 대한 `startedAfterCommitSeq >= max(C_i)` (+ 지원 시 `obs.causalSeq > closure.causalSeq`) 및 `ObservationReceipt` 출처·SHA-256 검증 → 5) 단일 `RELEASE_QUARANTINE` 레코드 기록 + `fsync`                                                | 단일 `RELEASE_QUARANTINE` 레코드(세계 단위 해제 + 영향 작업별 `WORLD_GATE RELEASED` 이벤트 포함)                                            | 모든 조건 충족 및 `fsync` 성공 시에만 해제. 일부 누락·검증 실패·`fsync` 실패 시 격리 유지                                                                       |
| `read`              | `taskId` 검증 → 해당 작업 이벤트 배열의 방어적 복사본 반환                                                                                                                                                                                                                                                                                                                                           | 읽기 전용                                                                                                                                   | 외부 변경으로부터 내부 인덱스 격리                                                                                                                              |

### 1.2 등록 입력 다이제스트와 민감정보 최소화

- 자연어 목표 원문(`request.goal`)은 중복 등록 확인을 위해 저널에 추가 저장하지 않는다([INTERFACES.md](INTERFACES.md) §6, [SECURITY.md](SECURITY.md) §5).
- 대신 정규화 UTF-8 JSON의 SHA-256 `inputDigest`만 `REGISTER` 레코드에 저장한다.
  - `BUILD`: `{"v":1,"kind":"BUILD","worldId":<canonicalWorldId>,"region":<min/max>,"goal":<goal>(,"sourceTaskId":<id>)}`
  - `RECOVERY`: `{"v":1,"kind":"RECOVERY","sourceTaskId":<id>}`
- 이 규약으로 동일 `principalId + requestId` 재요청은 원문 노출 없이 입력 동일성·충돌을 결정론적으로 판별한다.

---

## 2. 원자적 실행 시작 설계 (시퀀스 다이어그램)

[ADR-0005](adr/0005-durable-start-world-quarantine.md)에 따라 `startExecution`은 하나의 프레이밍 레코드 + `fsync`로 승인 소비, `executionId` 발급, `EXECUTION_STARTED`, `REVALIDATING` 전이, `revision`/`sequence` 증가를 원자적으로 확정한다.

### 2.1 정상 실행 시작

```mermaid
sequenceDiagram
  participant CLI as "CLI 클라이언트"
  participant Svc as "로컬 작업 서비스"
  participant Coord as "단일 저장 조정자"
  participant Disk as "world.journal (fsync)"
  participant World as "WorldPort"

  CLI->>Svc: execute(taskId, approvalId)
  Svc->>Svc: 호출 주체(principalId) 확인 및 저장 계획·승인 조회
  Svc->>Coord: startExecution(taskId, approvalId, principalId, expectedRevision)
  Coord->>Coord: revision·상태·주체·결합·만료·격리 일괄 검증
  Coord->>Disk: 단일 START_EXECUTION 레코드 쓰기 + fsync
  Disk-->>Coord: fsync 완료
  Coord->>Coord: 승인 consumed=true, phase=REVALIDATING, revision+1 반영
  Coord-->>Svc: ok(executionId, revision)
  Svc->>World: REVALIDATING 재관찰(read) 시작
  Svc-->>CLI: ExecutionSummary 또는 TaskView 반환
```

### 2.2 동시 `execute` 요청 경쟁

```mermaid
sequenceDiagram
  participant C1 as "CLI #1"
  participant C2 as "CLI #2"
  participant Svc as "로컬 작업 서비스"
  participant Coord as "단일 저장 조정자"
  participant Disk as "world.journal"

  par 동시 요청
    C1->>Svc: execute(taskId, approvalId)
  and
    C2->>Svc: execute(taskId, approvalId)
  end
  Svc->>Coord: #1 startExecution(expectedRevision=R)
  Svc->>Coord: #2 startExecution(expectedRevision=R)
  Coord->>Disk: #1 단일 START_EXECUTION 레코드 + fsync (성공)
  Disk-->>Coord: fsync 완료 (revision=R+1, executionId=E1)
  Coord-->>Svc: #1 ok(executionId=E1, revision=R+1)
  Coord-->>Svc: #2 err(REVISION_CONFLICT)
  Svc->>Svc: #2 권한 및 실제 소비된 approvalId 일치 확인
  Svc-->>C2: 기존 executionId=E1 및 현재 TaskView 반환 (추가 실행 0회)
  Svc-->>C1: 실행기 소유권으로 E1 실행 진행
```

### 2.3 커밋 직전 프로세스 종료

```mermaid
sequenceDiagram
  participant CLI as "CLI 클라이언트"
  participant Svc as "로컬 작업 서비스"
  participant Coord as "단일 저장 조정자"
  participant Disk as "world.journal"

  CLI->>Svc: execute(taskId, approvalId)
  Svc->>Coord: startExecution(taskId, approvalId, expectedRevision=R)
  Coord->>Disk: 레코드 쓰기 중 프로세스 종료 (fsync 미완료)
  Note over Svc,Disk: 프로세스 사망 -> OS 커널이 WorldLock 자동 해제
  Note over Disk: 파일 끝 불완전 꼬리 바이트만 잔존
  Svc->>Disk: 재시작: 로그 재생 -> 끝부분 불완전 꼬리 배제
  Note over Svc: 승인 미소비, EXECUTION_STARTED 없음, 상태 AWAITING_APPROVAL
  Svc->>Disk: 미완료 작업 INTERRUPTED 영속 기록 (자동 실행 0회)
```

### 2.4 커밋 직후 응답 유실

```mermaid
sequenceDiagram
  participant CLI as "CLI 클라이언트"
  participant Svc as "로컬 작업 서비스"
  participant Coord as "단일 저장 조정자"
  participant Disk as "world.journal"

  CLI->>Svc: execute(taskId, approvalId)
  Svc->>Coord: startExecution(expectedRevision=R)
  Coord->>Disk: 단일 START_EXECUTION 레코드 + fsync 완료
  Disk-->>Coord: fsync 완료 (executionId=E1, revision=R+1)
  Note over CLI,Svc: IPC 연결 끊김 (CLI 응답 유실)
  CLI->>Svc: 재요청 execute(taskId, approvalId)
  Svc->>Svc: 주체 및 소비된 approvalId 일치 확인
  Svc-->>CLI: 기존 executionId=E1 및 현재 상태/결과 반환 (중복 실행 0회)
```

### 2.5 실행 시작 직후 프로세스 종료

```mermaid
sequenceDiagram
  participant Svc as "로컬 작업 서비스"
  participant Disk as "world.journal"
  participant World as "WorldPort"

  Svc->>Disk: START_EXECUTION 레코드 + fsync 완료 (REVALIDATING, E1)
  Note over Svc: 세계 쓰기 전 프로세스 강제 종료 (SIGKILL)
  Note over Svc,Disk: 재시작: WorldLock 획득 -> 로그 재생
  Svc->>Disk: E1은 REVALIDATING 미완료, WRITE_INTENT 0건 확인
  Svc->>Disk: INTERRUPTED 영속 기록 (세계 격리 없음)
  Svc->>World: 별도 읽기 대조(reconciliation) 수행 (쓰기 0회)
  Note over Svc: 자동 재실행 금지. 동일 승인은 이미 소비되어 재사용 불가
```

---

## 3. `WRITE_INTENT` 및 실제 발행 경계 설계

### 3.1 필수 12단계 실행 순서

1. **저장된 승인 계획 확인**: 클라이언트 입력이 아닌 저널에 저장된 불변 `BuildPlan`과 정식 SHA-256, `Approval`을 로드한다.
2. **실행 시작 영속 커밋**: `JournalPort.startExecution()`으로 승인 소비·`executionId`·`EXECUTION_STARTED`·`REVALIDATING`을 단일 `fsync` 커밋한다.
3. **세계 재관찰 (`REVALIDATING`)**: `WorldPort.read()`로 요청 영역 전체를 다시 읽고 `verifySnapshotIntegrity()`를 수행한다.
4. **현재 정책·권한·계획 재검증**: 새 스냅샷의 `hash === plan.snapshotHash`, 현재 정책 버전·내용·`WorldCapabilities`를 `@voxelmind/build-engine`의 `validateBuildPlanForPolicy()`로 독립 검증한다. 불일치 시 `STALE_PLAN` 또는 `POLICY_CHANGED`로 `FAILED` 종결(쓰기 0회). 통과 시 `REVALIDATING → EXECUTING` 영속 기록.
5. **`WRITE_INTENT` 영속 저장**: 각 `Operation`마다 전송 전에 `WRITE_INTENT`(`worldId`, `executionId`, `operationId`, `position`, `before`, `after`, `planHash`, 복구 시 `sourceOperationId`)를 `fsync`로 저장한다. 저장 실패 시 즉시 중단(발행 0회).
6. **어댑터 비동기 발행 준비**: `WorldPort.apply(worldId, op, dispatch, signal, recoveryGuard)` 호출. 어댑터는 연결·직렬화 등 비동기 준비만 수행한다.
7. **실제 발행 직전 동기 경계 검사 (`WriteDispatch`)**: 취소 접수·정책 갱신·`dispatch`가 공유하는 동기 직렬화 게이트 안에서 아래 9개 항목을 확인하고, **검사 통과와 `send()` 호출 사이에 `await`를 두지 않는다**.
   - ① 취소 여부 (`CANCELLING` / `signal.aborted`)
   - ② 단조 시계 기준 실행 마감 (`nowMono >= deadlineMono`)
   - ③ 정책 버전 일치 (`currentPolicy.version === plan.policyVersion`)
   - ④ 작업 상태 (`phase === "EXECUTING"`)
   - ⑤ 실행 ID 일치 (`activeExecutionId === executionId`)
   - ⑥ 세계 격리 부재 (`worldGate !== "QUARANTINED"`)
   - ⑦ `operationId` 발행 이력 중복 없음(같은 `operationId` 재발행 금지)
   - ⑧ 어댑터 기능 조건 유지 (`conditionalWrite || exclusiveEditing`, `placementWithoutSupport`)
   - ⑨ 복구 작업인 경우 `RecoveryGuard` 존재 및 원본 참조·소유 증거 결합 확인
8. **블록 변경 발행**: 동기 `send()`를 최대 1회 호출한다. 7단계에서 중단이 먼저 확정되면 `send()`를 호출하지 않고 `NOT_ISSUED`와 원인 코드(`CANCELLED`, `TIMEOUT`, `POLICY_CHANGED` 등)를 기록한다.
9. **쓰기 결과 수신**: 어댑터로부터 `WriteReceipt`(`APPLIED` | `NOT_APPLIED` | `UNKNOWN`) 또는 오류를 수신한다. 전송 인수 여부가 불명인 오류·타임아웃은 반드시 `UNKNOWN`으로 분류한다.
10. **`WRITE_RESULT` 영속 저장**: `APPLIED`, `NOT_APPLIED`, `NOT_ISSUED`, `UNKNOWN` 중 하나와 원인·증거 참조를 `fsync`로 기록한다. `WRITE_RESULT` 저장 자체가 실패하면 즉시 다음 쓰기를 중단하고, 결과 누락 `WRITE_INTENT`로 세계 격리를 유지한다.
11. **다음 `Operation` 진행 판단**: `APPLIED`이면 다음 항목 진행. `UNKNOWN`·취소·마감·`POLICY_CHANGED`·`WORLD_CONFLICT`(BUILD)·`WORLD_UNAVAILABLE`이면 후속 쓰기를 중단한다(복구 작업의 개별 `WORLD_CONFLICT`/`OWNERSHIP_UNPROVEN`은 제외 기록 후 나머지 승인 좌표 처리 가능).
12. **전체 `target` 최종 확인 (`EVALUATING`)**: 남은 실행 예산 안에서 `WorldPort.read()`로 전체 영역을 새로 읽고 `BuildPlan.target` 전체(기존 일치 블록·명시 공기 포함)를 대조한다. 미확인 쓰기 0건·불일치 0건·미검증 0건·오류 0건일 때만 `COMPLETED`.

### 3.2 결과 4분류 및 재발행 금지 원칙

- `APPLIED`: 서버 적용 확정. 필요 시 `ownershipEvidence` 저장.
- `NOT_APPLIED`: 전송되었으나 서버 미적용·처리 종결 확정(`WORLD_CONFLICT` 등).
- `NOT_ISSUED`: `WriteDispatch` 동기 경계에서 `send()` 호출 전 차단 확정(전송 0회). 격리 원인 아님.
- `UNKNOWN`: 전송되었거나 인수 여부가 불명. **자동 재발행 절대 금지**, 즉시 세계 격리(`QUARANTINED`) 유지.
- **저장된 `WRITE_INTENT`는 감사·대조·격리 복원용이며, 재시작이나 재요청 시 새로운 발행 권한으로 사용할 수 없다.**

---

## 4. 크래시 및 재시작 복구 설계

### 4.1 15개 장애 시점별 대응표

| #   | 장애 발생 지점                                                            | 영속 저장된 상태                                                         | 재시작 시 복원 상태                                                                                      | `INTERRUPTED` 처리                  | 세계 격리                                  | 추가 쓰기 허용                                    | 필요 종결 증거                        | 재관찰 필요                    | 예상 오류 코드                                      | 후속 테스트 방법                                                                                          |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------ | ------------------------------------------------- | ------------------------------------- | ------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 1   | 작업 등록 커밋 전 종료                                                    | 기록 없음 (또는 끝 불완전 꼬리)                                          | 작업 없음                                                                                                | 아니오                              | 아니오                                     | 예                                                | 없음                                  | 아니오                         | `JOURNAL_ERROR`(당시)                               | `register` `fsync` 전 중단 주입                                                                           |
| 2   | 작업 등록 커밋 후 응답 유실                                               | `REGISTERED`(`CREATED`, rev 1)                                           | `CREATED` → 재시작 시 `INTERRUPTED`                                                                      | 예 (재시작 시)                      | 아니오                                     | 재시작 대조 후 예                                 | 없음                                  | 아니오                         | 재요청 시 기존 ID 복원                              | `FAIL_AFTER_COMMIT` + 동일 `requestId` 재요청                                                             |
| 3   | 승인 저장 직전 종료                                                       | `AWAITING_APPROVAL`, 계획 있음, 승인 없음                                | `AWAITING_APPROVAL` → `INTERRUPTED`                                                                      | 예                                  | 아니오                                     | 예 (새 작업)                                      | 없음                                  | 아니오                         | `APPROVAL_REQUIRED`                                 | `APPROVAL` append 전 중단                                                                                 |
| 4   | 승인 저장 직후 종료                                                       | `AWAITING_APPROVAL`, 미소비 승인 있음                                    | `AWAITING_APPROVAL` → `INTERRUPTED`                                                                      | 예                                  | 아니오                                     | 예 (새 작업; 구 승인 사용 불가)                   | 없음                                  | 아니오                         | `INVALID_INPUT`                                     | `APPROVAL` 직후 종료 후 `execute` 거절 확인                                                               |
| 5   | 실행 시작 커밋 전 종료                                                    | `AWAITING_APPROVAL`, 미소비 승인 (꼬리 배제)                             | `AWAITING_APPROVAL` → `INTERRUPTED`                                                                      | 예                                  | 아니오                                     | 예 (새 작업)                                      | 없음                                  | 아니오                         | `JOURNAL_ERROR`(당시)                               | `startExecution` 전 강제 종료(`AT-09`)                                                                    |
| 6   | 실행 시작 커밋 직후 종료                                                  | 소비 승인 + `EXECUTION_STARTED` (`REVALIDATING`), 의도 0건               | `REVALIDATING` → `INTERRUPTED`                                                                           | 예                                  | 아니오                                     | 예 (대조 후 새 작업)                              | 없음                                  | 대조 읽기 권장                 | `INTERRUPTED`                                       | `startExecution` 직후 종료(`AT-09`)                                                                       |
| 7   | `WRITE_INTENT` 저장 전 종료                                               | `EXECUTING`, 이전 op 결과 확정, 현 op 의도 없음                          | `EXECUTING` → `INTERRUPTED`                                                                              | 예                                  | 아니오 (미발행)                            | 대조 후 예                                        | 없음                                  | 대조 읽기                      | `INTERRUPTED`                                       | N번째 의도 직전 중단                                                                                      |
| 8   | `WRITE_INTENT` 저장 후 발행 전 종료                                       | `WRITE_INTENT` 있음, `WRITE_RESULT` 없음                                 | `EXECUTING` → `INTERRUPTED` + 격리 원인 등재                                                             | 예                                  | **예 (`QUARANTINED`)**                     | **금지 (`WORLD_QUARANTINED`)**                    | 해당 `operationId` `CLOSED`           | **필수** (종결 이후)           | `WORLD_QUARANTINED`                                 | 의도 저장 후 `dispatch` 전 종료(`AT-10`)                                                                  |
| 9   | 실제 쓰기 발행 후 응답 전 종료                                            | `WRITE_INTENT` 있음, `WRITE_RESULT` 없음                                 | `EXECUTING` → `INTERRUPTED` + 격리 원인 등재                                                             | 예                                  | **예 (`QUARANTINED`)**                     | **금지 (`WORLD_QUARANTINED`)**                    | 해당 `operationId` `CLOSED`           | **필수** (종결 이후)           | `WORLD_QUARANTINED`                                 | `send()` 직후 프로세스 강제 종료(`AT-04`, `AT-10`)                                                        |
| 10  | 쓰기 성공 후 결과 기록 전 종료                                            | `WRITE_INTENT` 있음, 세계 변경됨, `WRITE_RESULT` 없음                    | `EXECUTING` → `INTERRUPTED` + 격리 원인 등재                                                             | 예                                  | **예 (`QUARANTINED`)**                     | **금지 (`WORLD_QUARANTINED`)**                    | 해당 `operationId` `CLOSED`           | **필수** (종결 이후)           | `WORLD_QUARANTINED` / `OWNERSHIP_UNPROVEN`(복구 시) | 적용 후 `WRITE_RESULT` `fsync` 전 종료(`AT-04`)                                                           |
| 11  | `UNKNOWN` 기록 직후 종료                                                  | `WRITE_RESULT(UNKNOWN)` 영속 저장                                        | 비종결이면 `INTERRUPTED`, 종결이어도 격리 원인 복원                                                      | 비종결 시 예                        | **예 (`QUARANTINED`)**                     | **금지 (`WORLD_QUARANTINED`)**                    | 해당 `operationId` `CLOSED`           | **필수** (종결 이후)           | `WORLD_QUARANTINED`                                 | `UNKNOWN` 저장 직후(및 `PARTIAL` 종결 후) 재시작(`AT-10`)                                                 |
| 12  | 최종 평가 도중 종료                                                       | `EVALUATING`, 모든 의도 결과 확정(또는 미확인 존재)                      | `EVALUATING` → `INTERRUPTED`                                                                             | 예                                  | 미확인 존재 시 예, 없으면 아니오           | 미확인 없으면 대조 후 예                          | 미확인 시 `CLOSED`                    | 대조 읽기 (격리 시 필수)       | `INTERRUPTED`                                       | `EVALUATING` 중 읽기 전/후 중단                                                                           |
| 13  | 격리 해제 커밋 도중 종료                                                  | `RELEASE_QUARANTINE` 미커밋 (꼬리 배제) 또는 커밋 완료                   | 미커밋 시 격리 유지, 커밋 시 해제 유지                                                                   | 아니오                              | 미커밋 시 **예**, 커밋 시 아니오           | 미커밋 시 **금지**                                | 재검증 필요                           | 미커밋 시 재제출 가능          | `WORLD_QUARANTINED` / `JOURNAL_ERROR`               | `releaseQuarantine` `fsync` 전·후 중단                                                                    |
| 14  | 저널 마지막 레코드 부분 기록 (A) / 완전한 마지막 레코드 체크섬 불일치 (B) | A: 유효 접두의 물리적 미완료 꼬리 / B: 전체 길이 도달 후 SHA-256 불일치  | A: 배타 잠금 확인·증거 백업 후 절단 복구 / B: **자동 절단 금지**, `READ_ONLY_CORRUPTED`                  | A: 미완료 존재 시 예 / B: 쓰기 중단 | A: 원인 존재 시 예 / B: **읽기 전용 차단** | A: 원인 없으면 예 / B: **금지 (`JOURNAL_ERROR`)** | A: 원인 시 `CLOSED` / B: 수동 복구    | A: 원인 시 필수 / B: 해당 없음 | A: 복구 감사 로그 / B: `JOURNAL_ERROR`              | A: 1B~`END1` 직전 절단 / B: 마지막 레코드 1비트 변조 ([ADR-0006](adr/0006-durable-journal-storage.md) §4) |
| 15  | 저널 중간 레코드 손상 (C~H) 및 `fsync` 결과 불명                          | C~H: 중간 손상·길이/마커/버전/시퀀스 위반·회귀 / `fsync` 실패: 커밋 불명 | C~H: 즉시 `READ_ONLY_CORRUPTED` / `fsync` 실패: `STORE_UNCERTAIN` → 안전 재개방·로그 재생·멱등성 키 대조 | 자동 쓰기·발행 즉시 중단            | **읽기 전용 또는 불확실 차단**             | **금지 (`JOURNAL_ERROR`)**                        | 손상 시 수동 복구 / 불명 시 재생 확정 | 해당 없음 / 원인 복원 시 필수  | `JOURNAL_ERROR`                                     | 중간 1비트 변조·`highWaterCommitSeq` 회귀·`fsync` 오류 주입                                               |

### 4.2 서비스 재시작 초기화 10단계 순서

1. **서비스 잠금 및 세계별 OS 배타 잠금 획득** (`WorldLockPort`, 프로세스 수명 1:1 커널 FD, [ADR-0007](adr/0007-world-lock-and-service-ownership.md)).
2. **저장소 메타데이터(`store.meta.json`, `world.meta.json`의 `highWaterCommitSeq`) 및 `world.journal` 헤더 무결성 확인** (`drvfs` 경로 거절 포함).
3. **커밋 로그 순차 재생**: 명확히 물리적 미완료 꼬리(유형 A)만 배타 잠금 확인·원본 꼬리 백업(`fsync`+dir `fsync`) 후 절단(`ftruncate`+`fsync`); 완전한 마지막 레코드 체크섬 불일치(유형 B) 및 중간/논리/버전/회귀 손상(유형 C~H)은 **자동 절단·수정 금지** 및 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`) 전환.
4. **멱등성 인덱스 복원**: `(principalId, requestId)` 등록 맵과 `(taskId, eventId)` 이벤트 맵 복원.
5. **`commitSeq`, 작업별 `sequence`·`revision`, 소비된 `approvalId` 복원**.
6. **미완료 작업(`listUnfinished`) 열거**.
7. **작업 종결 여부와 무관하게 격리 원인(`listQuarantined`) 전체 복원**: 결과 누락 `WRITE_INTENT`와 `UNKNOWN` `WRITE_RESULT` 포함.
8. **미완료 작업을 `INTERRUPTED`로 영속 기록**: 기존 `WRITE_INTENT` 자동 재발행 **0회**.
9. **자동 재실행 없이 사후 대조(`reconciliation`) 수행**: 호출별 10초·총 30초 별도 읽기 예산으로 `resolve()` + `read()` 대조 결과 기록(원래 실행 상태·결과 보존).
10. **안전한 조회 및 후속 요청 수락 개시**: 격리된 세계는 조회·대조만 허용, 손상 세계는 `JOURNAL_ERROR` 반환.

> 단순 시간 경과(예: 30초), 서비스 재시작, OS 잠금 해제, 현재 좌표가 공기라는 관찰만으로는 세계 격리를 절대 해제하지 않는다.

---

## 5. 로컬 작업 서비스와 CLI 경계 설계

상세 OS 잠금(프로세스 내 직접 커널 FD 수명 일치 원칙, 외부 헬퍼 배제)과 IPC 규격은 [ADR-0007](adr/0007-world-lock-and-service-ownership.md)(채택)을 따른다.

```mermaid
flowchart TD
  CLI["apps/cli: CLI 클라이언트"] --> IPC["로컬 UDS IPC (0700/0600 + 세션 토큰)"]
  MCP["apps/mcp-server (M5 예정)"] -. 동일 IPC .-> IPC
  IPC --> Svc["apps/cli: 로컬 서비스 진입점 (의존성 조립)"]
  Svc --> Core["packages/agent-core (TaskService 구현)"]
  Svc -. JournalPort 주입 .-> Journal["packages/journal-store (@voxelmind/journal-store)"]
  Svc -. 경량 시뮬레이션 어댑터 주입 .-> Sim["경량 시뮬레이션 어댑터 (test-support 분리)"]
  Core --> Design["packages/design-engine (LlmPort 주입)"]
  Core --> World["packages/world-engine (WorldPort 주입)"]
  Core --> Voxel["packages/voxel-engine"]
  Core --> Build["packages/build-engine (검증·실행·복구)"]
  Core --> Lock["WorldLockPort (프로세스 수명 1:1 OS 커널 잠금)"]
  Core --> JournalPort["JournalPort (@voxelmind/shared)"]
```

- **서비스·클라이언트 진입점 분리**: `apps/cli` 안에 CLI 명령 파서(클라이언트)와 로컬 서비스 진입점을 분리한다. 클라이언트 프로세스는 저널 파일·어댑터·`agent-core`를 직접 인스턴스화하지 않는다.
- **저장소 조립 경계**: `agent-core`는 `@voxelmind/shared`의 `JournalPort`에만 의존하며 `@voxelmind/journal-store`를 직접 참조하지 않는다. 서비스 진입점이 `WorldLock` 획득 후 `FileJournal`을 생성·주입한다.
- **승인 전달 방식**: CLI 클라이언트가 `get(taskId)`로 미리보기(영역, 좌표별 `before`/`after`, 전체 `target`, 블록 수, 한도, 복구 제한)를 출력하고, 사용자의 명시적 확인(`taskId` + `planHash` 대조)을 받은 뒤 신뢰된 로컬 승인 발급 엔드포인트로 `approvalId`를 영속 발급받아 `execute(taskId, approvalId)`를 호출한다.
- **응답 유실 및 다중 CLI 동시 요청**:
  - `prepare`/`prepareRecovery` 응답 유실 시 CLI는 동일 `requestId`로 재요청해 기존 `taskId`를 받는다.
  - `execute` 응답 유실 시 동일 `(taskId, approvalId)` 재요청은 주체·소비 승인 일치 검증 후 기존 `executionId`와 상태를 반환한다.
  - 두 CLI가 동시에 새 작업을 등록하면 하나만 `CREATED`, 다른 하나는 `BUSY`; 진행 중 작업의 `get`/`cancel`은 허용된다.
- **민감정보 노출 방지**: 오류 메시지·로그·`TaskView`·저널에 API 키·세션 토큰·자격정보·공급자 원문을 남기지 않는다.
- **M2 CLI 모의 데모 조립 경계**: `@voxelmind/test-support`는 테스트 전용(`private`)이므로 `apps/cli`·`packages/agent-core`의 제품 `dependencies`에 넣지 않는다. CLI 데모는 테스트 장애 주입 `control` API가 없는 **별도의 경량 시뮬레이션 어댑터**로 분리해 서비스 조립부에서만 주입한다.

---

## 6. 시간 및 예산 설계

[REQUIREMENTS.md](REQUIREMENTS.md) NFR-02~04, [INTERFACES.md](INTERFACES.md) §5, [ARCHITECTURE.md](ARCHITECTURE.md) §3을 기준으로 두 종류의 시계를 엄격히 분리한다.

- **UTC 기록 시각 (`WallClock`, ISO 8601 UTC)**: 감사 로그(`at`), `observedAt`, `startedAt`, `expiresAt`, `checkedAt` 표시용.
- **단조 시계 (`MonotonicClock`, `process.hrtime.bigint()` / `performance.now()`)**: 승인 대기 5분, 실행 120초, 개별 호출 10초, 대조 30초 경과 시간 측정 전용. 테스트에서는 제어 가능한 `TestClock`을 주입한다.

### 6.1 예산 및 마감 규칙

| 항목                    | 기본 한도                                 | 측정 기준                                                      | 마감 직전 / 도달 / 초과 처리                                                                                                                                                                                                                      |
| ----------------------- | ----------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **승인 대기 만료**      | 최대 **5분** (`300,000ms`)                | 계획 생성 완료(`AWAITING_APPROVAL` 진입)부터                   | 미발급 상태 마감 도달 시 `APPROVAL_TIMEOUT`으로 `EXPIRED` 영속 기록(작업 잠금 해제)                                                                                                                                                               |
| **발급 승인 만료**      | `min(발급 + 5분, 대기 마감)`              | 승인 발급 시각                                                 | 발급된 유효 대상 승인이 만료되면 `APPROVAL_EXPIRED`로 `EXPIRED` 기록                                                                                                                                                                              |
| **실행 공통 예산**      | 최대 **120초** (`maxExecutionMs`)         | `startExecution` 확정(`REVALIDATING` 진입) ~ `EVALUATING` 완료 | **직전(`remaining > 0`)**: 허용(호출 타임아웃 `min(10s, remaining)`). **정확히 도달(`remaining === 0`)·초과(`remaining < 0`)**: 새 세계 호출 금지; 발행 전이면 `NOT_ISSUED(TIMEOUT)`, 이미 전송된 쓰기는 `UNKNOWN` 보고 → `FAILED`/`PARTIAL` 종결 |
| **개별 호출 한도**      | `min(10초, 남은 실행 시간)` (`maxCallMs`) | 각 `read`/`apply`/모델 호출 시작 시                            | 초과 시 `AbortSignal` 중단 + `TIMEOUT` 처리(쓰기 전송 후에는 `UNKNOWN`)                                                                                                                                                                           |
| **모델 호출·토큰 예산** | 최대 **2회**, 합계 **8,000토큰**(잠정)    | 작업당 누적(실패·재시도 포함)                                  | 호출 전 입력 + 출력 예약량 사전 검사; 초과 시 호출 전 `LIMIT_EXCEEDED`; 사용량 불명 시 후속 호출 중단                                                                                                                                             |
| **재시도 한도**         | 읽기·모델 각 최대 **1회**, 쓰기 **0회**   | 호출·시간·토큰 예산 내부 포함                                  | 쓰기 응답 유실은 자동 재시도 금지                                                                                                                                                                                                                 |
| **사후 대조 예산**      | 호출별 **10초**, 총 **30초**              | 별도 읽기 전용 `reconciliation`                                | 원래 실행의 `TIMEOUT`/`FAILED`/`PARTIAL`을 `COMPLETED`로 덮어쓰기 금지                                                                                                                                                                            |

- **취소와 만료의 경쟁**: 작업별 직렬화 큐와 `expectedRevision` 비교로 순서를 확정한다. `startExecution` 커밋 전에 취소/만료가 확정되면 실행 불가; 커밋 후 취소는 실행 취소(`CANCELLING → CANCELLED/PARTIAL`) 규칙을 따른다.
- **시스템 시각 변경 및 재시작 악용 방지**: 실행 중 경과 시간은 단조 시계로만 계산하므로 시스템 시계 뒤로 돌리기로 120초 예산을 연장할 수 없다. 프로세스 재시작 시 미완료 작업은 `INTERRUPTED`로 종결되어 자동 재개되지 않으므로 재시작을 통한 예산 초기화도 불가능하다. 승인 만료는 `expiresAt`(UTC)과 조정자 단조 타이머 중 빠른 시점으로 보수적으로 적용한다.

---

## 7. M2 전체 12단계 상세 작업 계획

> **의존성과 안전성 순서 원칙**: ① 영속 저널(02) → 재시작·격리(03) → OS 잠금·로컬 서비스(04) → 준비·승인·원자적 시작(05~06)을 모두 검증한 **이후에만** 실제 블록 쓰기 실행 엔진(07)을 활성화한다. ② 02~03단계는 격리된 임시 디렉터리 저장소로 저널·격리 자체를 검증하고, 04단계부터 프로세스 간 OS 배타 잠금과 실제 재시작 소유권을 결합한다.

### 01단계 (01/12 · 01-B) — 영속성 및 실행 안전 계약 설계 확정 (완료)

- **목적**: `Q-04` 저장소, OS 배타 잠금, 관찰·종결 인과 증명, 6계층 버전 정책, 크래시·`fsync` 불명 복구, 시간·예산, 로컬 서비스·CLI 경계와 M2 12단계 계획을 확정한다.
- **선행 조건**: M1 최종 `PASS`(5개 패키지, 26파일, 175건).
- **구현 범위**: [ADR-0006](adr/0006-durable-journal-storage.md)~[0008](adr/0008-observation-and-closure-evidence.md) 검토·보완·채택, `docs/M2_PLAN.md`, `docs/adr/README.md`, `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`, `docs/INTERFACES.md`, `docs/ARCHITECTURE.md` 정합성 갱신.
- **제외 범위**: 제품 코드 변경, 신규 패키지 생성, 외부 패키지 설치, 실제 데이터 파일 생성.
- **관련 패키지**: 문서 중심 (기존 5개 패키지 기준선 무변경 검증).
- **관련 공개 계약**: `JournalPort`, `WorldPort`, `TaskService`, `ClosedWrite`, `ObservationReceipt`, 6계층 버전 정책 확정.
- **신규/수정 파일**: `docs/adr/0006-*.md`, `0007-*.md`, `0008-*.md`, `docs/M2_PLAN.md`, `docs/adr/README.md`, `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`, `docs/INTERFACES.md`, `docs/ARCHITECTURE.md`.
- **필수 테스트**: M1 기준선 175건 재실행, 문서 상대 링크·ADR 일관성 감사.
- **장애 주입 사례**: 손상 유형 A~H, `fsync` 7개 실패 지점, 잠금 장애 9종, 크래시 15종 대응표 확정.
- **완료 조건**: 5개 품질 명령(캐시 우회) 통과, 제품 코드 변경 0건, ADR-0006~0008 채택 완료.
- **관련 AT/NFR**: `AT-01~11`, `NFR-01~08` 설계 추적성 확보.

### 02단계 — 파일 기반 영속 저널 (`@voxelmind/journal-store`)

- **목적**: [ADR-0006](adr/0006-durable-journal-storage.md)에 따라 신규 제품 패키지 `packages/journal-store`(`@voxelmind/journal-store`)에 `JournalPort`의 append-only 프레이밍 파일 구현체를 구축한다.
- **선행 조건**: 01-B 완료 (`ADR-0006` 채택 완료).
- **구현 범위**: `packages/journal-store` 패키지 구성(`dependencies`: `@voxelmind/shared`, `devDependencies`: `@voxelmind/test-support`), `VMJ1`/`REC1`/`END1` 프레이밍, SHA-256 체크섬, `fsync`/디렉터리 `fsync`, `worldKey` 경로 격리, `drvfs` 경로 거절, 단일 저장 조정자, `register`/`append`/`startExecution`/`read`/`listUnfinished`/`listQuarantined`, 손상 유형 A~H 처리(B는 자동 절단 금지), `fsync` 실패 `STORE_UNCERTAIN` 전환·안전 재개방·재생.
- **제외 범위**: 실제 프로세스 간 OS 배타 잠금(04단계), `ADR-0008` v2 격리 해제 커밋(03단계), 실행 엔진(07단계), 실제 compaction 구현. **단, 02단계의 격리된 임시 디렉터리 테스트는 실제 서비스에서 OS 잠금 없이 실행하는 근거로 사용하지 않는다.**
- **관련 패키지**: `@voxelmind/journal-store`(신규), `@voxelmind/shared`, `@voxelmind/test-support`(devDep).
- **관련 공개 계약**: `JournalPort`, `JournalEvent`, `JournalAppend`, `StartExecutionInput`.
- **신규/수정 예정 파일**: `packages/journal-store/{package.json,tsconfig.json,tsconfig.typecheck.json,src/**,test/**}`.
- **필수 테스트**: 기존 `JOURNAL_PORT_CONFORMANCE_CASES` 전원 통과 + 임시 디렉터리 영속 재오픈·인덱스 재구축 검증.
- **장애 주입 사례**: 손상 유형 A(1B~`END1` 직전 절단 + 백업 보존), B(완전한 마지막 레코드 1비트 변조 → 자동 절단 금지·`READ_ONLY_CORRUPTED`), C~G(중간 손상·비정상 길이·잘못된 마커·시퀀스 불연속·미지 버전), H(`highWaterCommitSeq` 회귀), `write` 부분 실패·`fsync` 실패(`STORE_UNCERTAIN` + 번호 미재발급 + 재개방 재생), `ENOSPC`, `drvfs`/경로 이탈 차단.
- **완료 조건**: 적합성 테스트 + 손상 A~H + `STORE_UNCERTAIN` 테스트 전부 통과, M1 기존 175건 보존.
- **관련 AT/NFR**: `AT-09`, `AT-11`, `NFR-07`, `NFR-08`.

### 03단계 — 재시작 복원, 영속 세계 격리 및 증거 계약 v2

- **목적**: [ADR-0008](adr/0008-observation-and-closure-evidence.md)(옵션 1)에 따라 6계층 독립 버전(`EVIDENCE_CONTRACT_VERSION = "2"`, `JOURNAL_EVENT_SCHEMA_VERSION = "2"` — M1 `Design`/`BuildPlan`/`Snapshot` 해시/`operationId` 버전 `"1"` 불변)을 반영하고, 재시작 대조·미완료 작업 처리·영속 세계 격리·`releaseQuarantine` 단일 커밋을 구현한다.
- **선행 조건**: 02단계 완료 (`ADR-0008` 채택 완료).
- **구현 범위**: `@voxelmind/shared`에 `ClosedWrite` v2(`worldId`, `closedAt`, `evidenceVersion`, `causalSeq?`), `ObservationReceipt`, `VerifiedObservation`, `CLOSURE_VERIFIED` 이벤트 및 검증기 구현; `MockWorldAdapter`/`InMemoryJournal`/`FileJournal`에서 `WeakMap` 제거 및 9대 격리 해제 조건(`startedAfterCommitSeq >= max(C_i)` 및 선행 시작 읽기 거절 포함) 적용; 재시작 시 `INTERRUPTED` 영속 기록·종결 작업 격리 복원·보존 제외 규칙 검증.
- **제외 범위**: 실제 프로세스 간 OS 배타 잠금(04단계), 블록 실행 엔진(07단계).
- **관련 패키지**: `@voxelmind/shared`, `@voxelmind/journal-store`, `@voxelmind/world-engine`, `@voxelmind/test-support`.
- **관련 공개 계약**: `JournalPort.releaseQuarantine`, `WorldPort.resolve`, `ClosedWrite`, `ObservationReceipt`, `VerifiedObservation`, `EVIDENCE_CONTRACT_VERSION`, `JOURNAL_EVENT_SCHEMA_VERSION`.
- **신규/수정 예정 파일**: `packages/shared/src/{primitives,world-port,journal}.ts`, `packages/world-engine/src/observation.ts`, `packages/journal-store/src/{quarantine,restart}.ts`, `packages/test-support/src/{mock-world,in-memory-journal,conformance}.ts` 및 관련 테스트.
- **필수 테스트**: `observeWorld` 방어적 복사 경유 정상 해제, JSON 직렬화·재시작 후 종결 이전 관찰 차단 및 신규 재관찰 해제, **종결 이전 시작→종결 이후 완료 읽기 거절**, 다중 원인 부분 충족 거절, M1 `BuildPlan`/`Snapshot`/`operationId` 고정 벡터 무변경 확인.
- **장애 주입 사례**: 동일 ms 선후 역전, 선행 시작 읽기 중 지연 적용, 위조 `ObservationReceipt`/유효 SHA-256 `Snapshot`, 타 세계 증거, `releaseQuarantine` 커밋 전/후 종료, 종결 작업의 `UNKNOWN` 쓰기 후 재시작, 보존 정리 시 격리·복구 레코드 보호.
- **완료 조건**: `AT-10` 격리·재시작·인과 순서 시나리오 및 회귀 테스트 전부 통과, 추가 쓰기 0회, M1 해시 벡터 불변.
- **관련 AT/NFR**: `AT-04`, `AT-10`, `NFR-05`, `NFR-08`.

### 04단계 — 로컬 작업 서비스 기반과 세계별 OS 배타 잠금 (완료: 04-A PoC + 04-B 구현 검증)

- **목적**: [ADR-0007](adr/0007-world-lock-and-service-ownership.md)에 따라 프로세스 수명 1:1 커널 잠금(`WorldLockPort`), `worldId` 정규화, 로컬 UDS IPC 서버·클라이언트 골격, `WorldLock` 선행 획득 기반 재시작 10단계 초기화를 구축한다.
- **완료 증거 (2026-12-16)**: 04-A PoC([M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md)) 및 04-B 제품 구현 검증([M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md)) `PASS` — `@voxelmind/world-lock`(Node-API v8 직접 `flock(2)`), `@voxelmind/agent-core`(세계 레지스트리·부트스트랩·생명주기), `apps/cli`(로컬 서비스 조립부·`service.lock` 보호·0700/0600 UDS NDJSON IPC 서버/클라이언트·32B 세션 토큰 인증), `FileJournal` 비위조 `OS_WORLD_LOCK` 강제 및 다중 프로세스 ADR-0007 9종 시나리오·재시작 복원·격리 보존 검증 완료.
- **선행 조건**: 02~03단계 완료 + **M2 04단계 진입 전 필수 PoC** (Node.js 24 WSL `ext4` 환경에서 프로세스 내 직접 `flock(2)` 커널 잠금 바인딩 검증; 외부 헬퍼 프로세스 방식 배제).
- **구현 범위**: `WorldLockPort`(프로세스 내 직접 커널 `flock` FD 보유), `FileJournal` 오픈 시 `WorldLockLease` 필수 강제, 세계 레지스트리 정규화, `0700`/`0600` 런타임 디렉터리·권한·`O_NOFOLLOW`·`drvfs` 거절 검증, 세션 토큰·호출 주체(`principalId`) 바인딩, NDJSON UDS 서버/클라이언트, 재시작 10단계 초기화.
- **제외 범위**: 계획 생성·실행 로직(05~07단계), MCP 서버(M5).
- **관련 패키지**: `@voxelmind/agent-core`(신규; `JournalPort`만 의존, `@voxelmind/journal-store` 직접 참조 금지), `apps/cli`(서비스 조립부·IPC 경계 기초).
- **관련 공개 계약**: `TaskService`, `WorldGate`, `JournalPort`.
- **신규/수정 예정 파일**: `packages/agent-core/package.json`, `world-lock.ts`, `world-registry.ts`, `service-bootstrap.ts`, 로컬 IPC 서버/클라이언트 및 다중 프로세스 테스트.
- **필수 테스트**: 동일 `worldKey` 중복 서비스 기동 차단, 타 세계 독립 기동, OS 잠금 획득 전 저널 복원 시도 차단, 다중 클라이언트 동시 연결, 권한/심볼릭 링크/`drvfs` 거부.
- **장애 주입 사례**: 서비스 프로세스 `SIGKILL` 강제 종료 후 stale 삭제 없이 즉시 잠금 재획득 및 재시작 `INTERRUPTED` 복원, 두 서비스 동시 기동 경합, 잠금 획득 직후 프로세스 종료, 기존 서비스 생존 중 신규 기동, `worldId` 별칭 우회 시도.
- **완료 조건**: 프로세스 간 OS 배타 잠금 및 9종 잠금 장애 시나리오 통합 테스트 통과.
- **관련 AT/NFR**: `AT-08`, `AT-09`, `NFR-05`, `NFR-08`.

### 05단계 — 작업 준비 생명주기 (`design-engine` + `prepare`/`get`/`cancel`) (완료)

- **목적**: `prepare`의 즉시 `taskId` 반환, 백그라운드 `CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL` 파이프라인, 준비 중 `get`/`cancel`, `NEEDS_INPUT`/`REJECTED`, 모델 예산 검사를 구현한다.
- **완료 증거 (2026-12-16)**: [M2_PREPARATION_VERIFICATION.md](M2_PREPARATION_VERIFICATION.md) `PASS` — `@voxelmind/design-engine`(무손실 `default-exceptions-v1` 압축, NFR-03 호출·토큰 예산 추적, `generateDesign()`), `@voxelmind/agent-core` 준비 상태 머신(`prepare`/`get`/`cancel`, `requestId` 멱등성, `revision` 취소 경쟁, `NEEDS_INPUT` 보완, 읽기·모델 최대 1회 재시도, 정책 변경·격리 차단), `apps/cli` UDS IPC 준비·조회·64 KiB 분할 계획 미리보기(`task.getPlanPage`), 기준 집 및 `SIGKILL` 재시작 검증 완료(쓰기 0회, 10개 패키지 50파일 268건 2회 반복 통과).
- **선행 조건**: 04단계 완료.
- **구현 범위**: `packages/design-engine`(`LlmPort` 주입, `ModelWorldState` 압축, 호출 전 토큰/횟수 예산 검증, 최대 1회 읽기/모델 재시도), `agent-core` 준비 상태 머신, `requestId` 멱등성, 준비 중 취소(늦은 준비 결과의 상태 복원 차단), 작업 잠금(`BUSY`).
- **제외 범위**: 승인 발급·실행 시작(06단계), 블록 쓰기(07단계).
- **관련 패키지**: `@voxelmind/design-engine`(신규), `@voxelmind/agent-core`, `@voxelmind/world-engine`, `@voxelmind/voxel-engine`, `@voxelmind/build-engine`.
- **관련 공개 계약**: `TaskService.prepare/get/cancel`, `LlmPort`, `ModelWorldState`, `TaskView`.
- **신규/수정 예정 파일**: `packages/design-engine/**`, `packages/agent-core/src/{prepare,lifecycle,budget}.ts` 및 테스트.
- **필수 테스트**: 즉시 `CREATED` 반환, 준비 중 `get`/`cancel`, `requestId` 멱등성·충돌, `NEEDS_INPUT` 보완(`sourceTaskId`), 두 클라이언트 동시 `prepare` → `BUSY`.
- **장애 주입 사례**: 등록 커밋 후 응답 유실, 관찰·모델 대기 중 취소 후 지연 응답 도착, 모델 호출 2회·8,000토큰 초과 및 사용량 불명 시 중단.
- **완료 조건**: 준비 생명주기 전이·예산·취소·`BUSY` 테스트 통과, 쓰기 0회.
- **관련 AT/NFR**: `AT-02`, `AT-08`, `AT-11`, `NFR-03`, `NFR-04`, `NFR-05`.

### 06단계 — 승인 저장, 만료 및 원자적 실행 시작 (완료)

- **목적**: 신뢰된 앱 경계의 승인 영속 저장, 5분 승인 대기·발급 만료 구분(`APPROVAL_TIMEOUT` vs `APPROVAL_EXPIRED`), `execute`의 단일 영속 `startExecution` 커밋과 동시/재요청 직렬화를 구현한다.
- **완료 증거 (2026-12-20)**: [M2_APPROVAL_EXECUTION_VERIFICATION.md](M2_APPROVAL_EXECUTION_VERIFICATION.md) `PASS` — `@voxelmind/shared` 승인 확인·페이지 재조립·IPC `task.approve`/`task.execute`, `@voxelmind/build-engine` `revalidateStoredBuildPlan()`, `@voxelmind/agent-core` 신뢰 승인 경계(Fail-Closed)·5분 단조/벽시계 만료·원자적 `execute()`·동시 2/10/50 멱등성·`NFR-02` 실행 예산 시작·전체 영역 `REVALIDATING`·`ValidatedExecutionHandoff`, `apps/cli` UDS IPC 통합·`FileJournal` `EIO`/`fsync` 장애·자식 프로세스 `SIGKILL` 복구 및 `AT-03`·`AT-09` 검증 완료(쓰기 0회, 10개 패키지 58파일 302건 2회 반복 통과).
- **선행 조건**: 05단계 완료.
- **구현 범위**: 추측 불가능한 `approvalId` 발급(CSPRNG), 주체·계획·세계·영역·스냅샷·정책 버전 결합 검사, 만료 타이머와 취소·`execute` 간 revision 직렬화, `REVALIDATING` 진입 및 스냅샷·정책 재검증.
- **제외 범위**: 실제 블록 쓰기 루프(07단계).
- **관련 패키지**: `@voxelmind/agent-core`, `@voxelmind/build-engine`.
- **관련 공개 계약**: `TaskService.execute`, `Approval`, `JournalPort.startExecution`.
- **신규/수정 예정 파일**: `packages/agent-core/src/{approval,execution-start,revalidation}.ts` 및 테스트.
- **필수 테스트**: 정상 승인→`REVALIDATING`, 미승인·만료·타 주체·재사용·계획/정책/세계 변경 시 쓰기 0회, 동시 `execute` 중 1회만 시작, 소비 승인 재요청 시 동일 `executionId` 반환.
- **장애 주입 사례**: 시작 커밋 전·후 프로세스 종료, 커밋 후 응답 유실, 승인 만료 직전 취소/`execute` 경쟁, 승인 후 외부 블록 변경(`STALE_PLAN`).
- **완료 조건**: `AT-03`, `AT-09` 전체 통과, 쓰기 발행 0회.
- **관련 AT/NFR**: `AT-03`, `AT-08`, `AT-09`, `NFR-05`, `NFR-08`.

### 07단계 — 순차 블록 실행 엔진 (`build-engine` 실행기)

- **목적**: `REVALIDATING` 통과 후 `WRITE_INTENT` 선행 저장 → 비동기 준비 → 동기 `WriteDispatch` 경계 검사 → 순차 `WorldPort.apply` → `WRITE_RESULT` 영속 저장을 구현한다.
- **완료 증거 (2026-12-20)**: [M2_SEQUENTIAL_EXECUTION_VERIFICATION.md](M2_SEQUENTIAL_EXECUTION_VERIFICATION.md) `PASS` — `@voxelmind/build-engine` 순차 실행 엔진(`write-intent`, `dispatch-gate`, `write-result`, `execution-progress`, `executor`), `@voxelmind/agent-core` 단일 소유권 `ExecutionOwnershipGrant`·`ExecutionRuntimeContext`·`ExecutionRunner`(`REVALIDATING → EXECUTING → EVALUATING`, `COMPLETED` 미판정), `apps/cli` `LocalTaskServiceHost` 연동 및 실제 `FileJournal`+`LinuxFlock`+`MockWorldAdapter` 기준 집 80블록 배치·100셀 외부 대조·`AT-10` 22단계 재시작 격리 해제·`fdatasync` `EIO`·9개 실제 `SIGKILL` 크래시 복구·1/40/80/512 참고 성능 검증 완료(10개 패키지 67파일 334건 2회 반복 통과).
- **선행 조건**: 06단계 완료(안전성·잠금·저널·승인 시작 커밋 모두 검증 완료).
- **구현 범위**: `@voxelmind/build-engine` 실행기(주입된 `WorldPort`·`JournalPort`), 동기 직렬화 게이트(`dispatch`/취소/정책 갱신), 결과 4분류(`APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`/`UNKNOWN`), `UNKNOWN` 즉시 중단 및 세계 격리 유지, 자동 쓰기 재시도 0회.
- **제외 범위**: 전체 `target` 최종 평가(09단계), 복구 계획(10단계).
- **관련 패키지**: `@voxelmind/build-engine`, `@voxelmind/agent-core`.
- **관련 공개 계약**: `WorldPort.apply`, `WriteDispatch`, `WriteReceipt`, `WriteIntentJournalPayload`, `WriteResultJournalPayload`.
- **신규/수정 예정 파일**: `packages/build-engine/src/{executor,dispatch-gate}.ts` 및 테스트.
- **필수 테스트**: 80블록 기준 집 순차 배치, 조건부 충돌(`WORLD_CONFLICT`) 중단, `UNKNOWN` 시 재발행 0회 및 격리 유지, `WRITE_RESULT` 저장 실패 시 즉시 중단·격리.
- **장애 주입 사례**: `WRITE_INTENT` 저장 실패, 비동기 준비 중 취소/정책 변경/마감 → `NOT_ISSUED` 및 발행 0회, 응답 유실·지연 적용·쓰기 후 결과 기록 전 종료.
- **완료 조건**: `WriteDispatch` 동기 경계·결과 4분류·재발행 0회 검증 통과.
- **관련 AT/NFR**: `AT-01`(실행 구간), `AT-04`, `AT-10`, `AT-11`, `NFR-04`, `NFR-08`.

### 08단계 — 취소 및 시간·예산 관리

- **목적**: 단조 시계 기반 120초 실행 공통 예산, `min(10s, remaining)` 개별 호출 타임아웃, 실행·준비 중 취소(`CANCELLING → CANCELLED/PARTIAL`), 실행 중 정책 버전 변경(`POLICY_CHANGED`)을 완결한다.
- **완료 증거 (2026-12-20)**: [M2_CANCELLATION_BUDGET_VERIFICATION.md](M2_CANCELLATION_BUDGET_VERIFICATION.md) `PASS` — `@voxelmind/agent-core` `deadline.ts`(30s/10s 읽기 전용 `ReconciliationBudgetContext` 및 `raceWithMonotonicCallTimeout`), `policy-watch.ts`(`WorldPolicyCoordinator`·`AgentCoreService.updateWorldPolicy()` 동기 직렬화), `observability.ts`(`TaskAuditLogger`·`SecretRedactor`), `apps/cli` UDS `session.token` 자동 마스킹·다중 CLI `BUSY`/취소·실제 `FileJournal` 전송 후 `TIMEOUT` `UNKNOWN` 재시작 격리 및 `AT-08`·`AT-11`·`NFR-02`·`NFR-07` 검증 완료(10개 패키지 71파일 349건 무캐시 2회 연속 통과).
- **선행 조건**: 07단계 완료.
- **구현 범위**: `MonotonicClock` 어댑터, 마감 직전/도달/초과 경계 처리, 취소·정책 갱신·`dispatch` 직렬화 통합, 사후 대조 10s/30s 별도 예산, 로그 추적성(`taskId`, `planHash`, `operationId`, 사용량, 비밀정보 제외).
- **제외 범위**: 실제 LLM 요금 계산(M4).
- **관련 패키지**: `@voxelmind/agent-core`, `@voxelmind/build-engine`.
- **관련 공개 계약**: `TaskService.cancel`, `ExecutionSummary`, `TaskError`.
- **신규/수정 예정 파일**: `packages/agent-core/src/{clock,deadline,cancellation,policy-watch}.ts` 및 테스트.
- **필수 테스트**: 가상 단조 시계로 재검증·쓰기·저널·평가 각 단계의 마감 직전/정확히 도달/초과 검사, 변경 0건 취소(`CANCELLED`) vs 변경/미확인 존재 취소(`PARTIAL`), 정책 변경 후 새 쓰기 0회.
- **장애 주입 사례**: 시스템 시계 역행 중 단조 마감 준수, 전송 직전 마감(`NOT_ISSUED`) vs 전송 후 마감(`UNKNOWN`), 반복 `cancel` 멱등성.
- **완료 조건**: `AT-08`, `AT-11`, `NFR-02`, `NFR-07` 전체 통과.
- **관련 AT/NFR**: `AT-04`, `AT-08`, `AT-11`, `NFR-02`, `NFR-03`, `NFR-07`.

### 09단계 — 최종 평가 및 사후 대조 (`EVALUATING` + `Reconciliation`)

- **목적**: 마감 내 전체 `BuildPlan.target` 재읽기 최종 평가와, 실패·취소·시간초과·재시작 이후 별도 읽기 예산(10s/30s)의 `Reconciliation` 기록 및 격리 해제 오케스트레이션을 구현한다.
- **완료 증거 (2026-12-20)**: [M2_EVALUATION_RECONCILIATION_VERIFICATION.md](M2_EVALUATION_RECONCILIATION_VERIFICATION.md) `PASS` — `@voxelmind/build-engine` `evaluator.ts`(전체 `BuildPlan.target` 결정론 평가·`COMPLETED` 엄격 조건·`VERIFICATION_FAILED`) 및 `reconciler.ts`(읽기 전용 30s/10s 사후 대조·ADR-0008 8단계 영속 격리 해제 오케스트레이션), `@voxelmind/agent-core` `ReconciliationCoordinator`·`ExecutionRunner` `enableFinalEvaluation`·`AgentCoreService.reconcileTask()`/`reconcileWorldQuarantine()`·`WorldGate.closureEvidence`·`TaskView.recoveryExcluded`, `apps/cli` 기준 집 80블록/100셀 `COMPLETED` 재시작 복원·`AT-10` 격리 해제·10개 실제 OS `SIGKILL` 크래시 복구 검증 완료(10개 패키지 75파일 360건 무캐시 2회 연속 통과).
- **선행 조건**: 08단계 완료.
- **구현 범위**: 전체 `target`(이미 일치해 배치 제외된 블록·명시 공기 20셀 포함) 대조, `targetMismatches`/`targetUnverified` 분리, 최종 읽기 실패 시 `COMPLETED` 금지, 사후 대조가 원래 실행 결과를 덮어쓰지 않음, `resolve()` → 종결 커밋 → 재관찰 → `releaseQuarantine` 흐름.
- **제외 범위**: 복구 계획 생성·실행(10단계).
- **관련 패키지**: `@voxelmind/build-engine`, `@voxelmind/world-engine`, `@voxelmind/agent-core`.
- **관련 공개 계약**: `ExecutionSummary`, `Reconciliation`, `WorldGate`, `TaskView`.
- **신규/수정 예정 파일**: `packages/build-engine/src/{evaluator,reconciler}.ts` 및 테스트.
- **필수 테스트**: 기준 집 100셀 완료(`COMPLETED`), 기존 일치 블록의 사후 외부 변경 탐지(`VERIFICATION_FAILED`), 최종 읽기 실패 시 완료 금지, 사후 대조 성공 후에도 `TIMEOUT`/`PARTIAL` 유지, 전체 격리 해제 워크플로.
- **장애 주입 사례**: 평가 중 읽기 실패, 평가 중 마감 초과, 지연 적용 후 `resolve`→`read`→`releaseQuarantine`, 재관찰 실패 시 격리 유지.
- **완료 조건**: `AT-01`, `AT-04`, `AT-10` 전체 통과.
- **관련 AT/NFR**: `AT-01`, `AT-04`, `AT-10`, `FR-09`, `FR-12`, `NFR-02`.

### 10단계 — 제한된 복구 엔진 (`RECOVERY`)

- **목적**: 종결 작업의 저널에서 소유 증거가 있는 적용 좌표를 추출해 역순 `RECOVERY` 계획을 생성·검증·승인하고, `RecoveryGuard`로 원자적 소유권·현재 값 검사 후 원본 공기로 복원한다.
- **완료 증거 (2026-12-20)**: [M2_RECOVERY_VERIFICATION.md](M2_RECOVERY_VERIFICATION.md) `PASS` — `@voxelmind/shared` `RecoveryOperationIdInput` 및 UDS IPC `task.prepareRecovery` 계약, `@voxelmind/build-engine` `recovery-planner.ts`(영속 적용 순서 추출·`verifyOwnership` 사전 선별·`recoveryExcluded` 정규화·역순 `RECOVERY` 계획 생성)·`recovery-validator.ts`(독립 참조 무결성·역순·`planHash` 검증)·`recovery-executor.ts`(`RecoveryGuard` 동기 `WriteDispatch` 검사·개별 `WORLD_CONFLICT`/`OWNERSHIP_UNPROVEN` 제외 후 계속·공통 중단·`evaluator.ts` 복구 평가 통합), `@voxelmind/agent-core` `TaskService.prepareRecovery()`·별도 승인·재시작 분기·`ownershipEvidence` 마스킹, `apps/cli` 80블록 기준 집 복구·이중 CLI `BUSY` 경쟁·10개 실제 OS `SIGKILL` 크래시 복구 검증 완료(10개 패키지 79파일 374건 무캐시 2회 연속 통과).
- **선행 조건**: 09단계 완료.
- **구현 범위**: `prepareRecovery`, 원본 접근 권한·종결 검사, `verifyOwnership` 사전 선별 및 `recoveryExcluded` 보고, 후보 0건 시 `REJECTED(RECOVERY_UNAVAILABLE)`, `build-engine`의 `RECOVERY` 계획 검증 경로, 실행 시 `RecoveryGuard` 전달 및 개별 충돌·소유 무효 좌표 건너뛰기 + 나머지 승인 좌표 처리.
- **제외 범위**: 비배치 외부 변경 롤백, 물리 효과·엔티티 복구.
- **관련 패키지**: `@voxelmind/build-engine`, `@voxelmind/agent-core`, `@voxelmind/voxel-engine`(필요 시 역순 `RECOVERY` 계획 빌더).
- **관련 공개 계약**: `TaskService.prepareRecovery`, `RecoveryGuard`, `RecoveryExclusion`, `WorldPort.verifyOwnership`.
- **신규/수정 예정 파일**: `packages/build-engine/src/{recovery-planner,recovery-validator,recovery-executor}.ts` 및 테스트.
- **필수 테스트**: 부분 실행·재시작 후 정상 복구, `verifyOwnership` 통과 후 동일 블록 값 외부 편집 시 쓰기 0회 + `OWNERSHIP_UNPROVEN` 제외 및 나머지 좌표 복구, `UNRESOLVED_WRITE` 좌표 제외, 후보 없음 `RECOVERY_UNAVAILABLE`.
- **장애 주입 사례**: 복구 실행 중 `WORLD_CONFLICT`, `OWNERSHIP_UNPROVEN`, `UNKNOWN` 발생(공통 중단·격리 규칙 적용), 재시작으로 단독 편집 이력 단절 시 소유 불가 판정.
- **완료 조건**: `AT-05` 전체 통과.
- **관련 AT/NFR**: `AT-05`, `FR-10`, `FR-12`.

### 11단계 — CLI 및 로컬 작업 서비스 통합 (`apps/cli`)

- **목적**: `apps/cli`에 CLI 클라이언트(`prepare`, `get`, `approve`, `execute`, `cancel`, `recover`, `reconcile`)와 별도 로컬 서비스 진입점을 구현하고, 모의 세계·모의 모델로 끝단까지 연결한다.
- **완료 증거 (2026-12-20)**: [M2_CLI_VERIFICATION.md](M2_CLI_VERIFICATION.md) · [CLI.md](CLI.md) `PASS` — `@voxelmind/shared` IPC 계약(`service.stop`, `task.reconcile`), `apps/cli` 제품용 경량 시뮬레이션 프로파일(`SimulationWorldAdapter`·`SimulationLlmAdapter`·`createSimulationServiceHost`, `@voxelmind/test-support` 제품 `src`/`dist`/`dependencies` 의존 0건), 실행 진입점(`cli.ts`·`service.ts`, 루트 `pnpm voxelmind`), 7개 사용자 명령 + `service start|status|stop`·한국어/영문 코드 포매터·`--json`·종료 코드 0/2/3/4/5/6/7/8·ANSI/비밀정보 마스킹 구현, 실제 다중 프로세스 CLI 통합·장애 주입·`SIGKILL` 복구 및 수동 터미널 전체 흐름 완주 검증 완료(10개 패키지 81파일 380건 무캐시 2회 연속 통과).
- **선행 조건**: 10단계 완료.
- **구현 범위**: 클라이언트 명령 파서·출력 포매터(미리보기·부분 결과·격리·복구 제외 표시), 서비스 기동/연결 진입점, 로컬 시뮬레이션 프로파일(`@voxelmind/test-support` 비의존 경계 준수), 민감정보 마스킹 로거.
- **제외 범위**: 실제 Minecraft 서버(M3), 실제 LLM API(M4), MCP 서버(M5).
- **관련 패키지**: `apps/cli`(신규), `@voxelmind/agent-core` (+ 필요 시 경량 시뮬레이션 어댑터).
- **관련 공개 계약**: `TaskService`, `TaskView`, `ExecutionSummary`.
- **신규/수정 예정 파일**: `apps/cli/package.json`, `apps/cli/src/{cli,service,ipc-client,ipc-server,formatters}.ts` 및 CLI 통합 테스트.
- **필수 테스트**: CLI 명령별 정상/오류 종료 코드, 미리보기 출력·승인 확인·실행·조회·취소·복구, 두 CLI 프로세스 동시 실행(`BUSY` vs 조회·취소), 서비스 중복 기동 차단.
- **장애 주입 사례**: 클라이언트 강제 종료 후 재연결(`requestId`/소비 `approvalId` 재조회), 서비스 `SIGKILL` 후 CLI 재접속 시 `INTERRUPTED`·대조 결과 조회.
- **완료 조건**: 모의 환경 CLI 전체 사용자 시나리오 통과, 제품 패키지 `@voxelmind/test-support` 의존 0건.
- **관련 AT/NFR**: `AT-01~11`, `FR-01~12`, `NFR-05`, `NFR-07`.

### 12단계 — M2 전체 통합 검증, 품질 감사 및 CLI 데모 기록

- **목적**: 모의 환경에서 `AT-01~11`과 `NFR-01~08` 전체를 통합 검증하고, 실제 CLI 데모 실행 기록과 `docs/M2_VERIFICATION.md`를 남겨 M3 진입 게이트를 판정한다.
- **완료 증거 (2026-12-20)**: [M2_VERIFICATION.md](M2_VERIFICATION.md) · [M2_CLI_DEMO.md](M2_CLI_DEMO.md) `PASS` (M2 전체 완료 / M3 준비 `GO`) — 전체 10개 패키지 아키텍처·보안 18경계 독립 감사, `WorldPort.apply()` 동기 예외 미포착 결함 수정 및 회귀 테스트(`packages/build-engine/test/sync-throw-safety.test.ts`), `AT-06` 10회 독립 전체 시뮬레이션 실행·`Q-04` 보존 경계·비정상 CLI 단절 감사 테스트(`apps/cli/test/m2-final-audit.test.ts`), `apps/cli/vitest.config.ts` 병렬 `fsync` 경합 안정화, 실제 CLI 데모 A~D 완주 및 모의 환경 성능 기준선 실측, 무캐시 전체 검증 2회 연속 통과(10개 패키지 83파일 385건).
- **선행 조건**: 01~11단계 모두 완료.
- **구현 범위**: `AT-01~11` 자동화 스위트 통합, 실제 하위 프로세스 크래시·재시작 검증, CLI 기준 집 데모 실행 로그(민감정보 없음) 기록, `docs/M2_VERIFICATION.md` 작성, `README.md`·`ROADMAP.md`·`REQUIREMENTS.md`(`Q-04` 해소 반영) 갱신.
- **제외 범위**: M3 Minecraft 연동, M4 LLM 연동, M5 MCP.
- **관련 패키지**: 전체 워크스페이스 패키지.
- **관련 공개 계약**: M2 전체 공개 API.
- **신규/수정 예정 파일**: `docs/M2_VERIFICATION.md`, `README.md`, `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`.
- **필수 테스트**: 루트 `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format:check` (Turbo 캐시 우회 + 반복 실행) 및 `AT-01~11` 전 항목 통과.
- **장애 주입 사례**: 실제 프로세스 종료 기반 커밋 전·후 크래시, `WRITE_INTENT` 후 종료, `UNKNOWN` 지연 적용·종결·재관찰·해제, 복구 중 동일 값 외부 편집.
- **완료 조건**: [ROADMAP.md](ROADMAP.md) M2 완료 증거(“모의 환경에서 AT-01~11 전체 통과와 CLI 데모 기록”) 충족 및 M3 진입 판정.
- **관련 AT/NFR**: `AT-01~11`, `NFR-01~08` 전체.

---

## 8. 확정된 설계 기준선 요약 및 후속 검증 항목

### 8.1 M2 01-B에서 채택 확정된 설계 기준선

1. **[ADR-0006](adr/0006-durable-journal-storage.md) (채택, `Q-04` 설계 해소)**: `@voxelmind/journal-store`(`packages/journal-store`)에 append-only 프레이밍·SHA-256·`fsync` 파일 저널 구현, 기본 경로 `~/.local/share/voxelmind`(테스트 임시 디렉터리, `drvfs` 거절), 손상 유형 A~H 분리(B 자동 절단 금지), `fsync` 불명 `STORE_UNCERTAIN`, 정상 종결 30일·명시적 정리·미완료/격리/복구 영구 제외.
2. **[ADR-0007](adr/0007-world-lock-and-service-ownership.md) (채택)**: 정규화 `worldKey`별 OS 배타 잠금(`WorldLockPort`), Linux/WSL `flock` 커널 잠금 + 프로세스 수명 1:1 FD 직접 일치(외부 헬퍼 배제), `0700`/`0600` UDS IPC + 세션 토큰, 다중 CLI·향후 MCP 공용 서비스, `@voxelmind/test-support` 비의존 + CLI 데모용 경량 시뮬레이션 어댑터 분리.
3. **[ADR-0008](adr/0008-observation-and-closure-evidence.md) (채택, 옵션 1)**: `ClosedWrite` v2 + `ObservationReceipt` + `VerifiedObservation` 필수 계약 확장(`WeakMap` 제거), 6계층 독립 버전(`EVIDENCE_CONTRACT_VERSION = "2"`, `JOURNAL_EVENT_SCHEMA_VERSION = "2"`; M1 `Design`/`BuildPlan`/`Snapshot` 해시/`operationId` `"1"` 불변), 9대 격리 해제 조건 및 선행 시작 읽기 거절.

### 8.2 남은 구현·후속 검증 항목 (M2 02단계 차단 아님)

1. **M2 04단계 진입 전 필수 검증**: Node.js 24 WSL `ext4` 환경에서 프로세스 내 직접 `flock(2)` 커널 잠금 바인딩(경량 N-API 애드온 등, 보조 비교: Linux 인-프로세스 Abstract UDS) PoC 검증 및 `SIGKILL`·`drvfs` 테스트.
2. **명시적 Compaction 명령(`voxelmind journal prune`) 구현 시점**: M2 02단계는 보존 제외 정책 및 append-only 저장 검증에 집중하고, 새 파일 작성→`fsync`→원자 `rename`→디렉터리 `fsync` 기반 compaction 명령은 M2 11단계 CLI 또는 운영 유틸리티 단계에서 연결.
3. **M3/M4 미결정 항목**: `Q-01`(실제 Minecraft 서버/어댑터), `Q-02`(실제 LLM 공급자/금액 한도), `Q-03`(실제 세계 조건부 쓰기/단독 편집 충족 방식)은 기존 로드맵대로 M3~M4 진입 시 결정.
