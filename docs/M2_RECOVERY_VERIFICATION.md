# M2 10/12 검증 보고서 — 제한된 복구 엔진 (`RECOVERY`)

- **검증 일자**: 2026-12-20
- **대상 단계**: M2 10/12 — 제한된 복구 계획 생성·검증·승인 및 안전 실행 (`RECOVERY`)
- **최종 판정**: **PASS**
- **기준 커밋(HEAD)**: `cca5931` (`M2 09 전체 목표 상태 최종 평가와 읽기 전용 사후 대조 및 세계 격리 해제 구현`)
- **완료 조건**: `AT-05` 전체(시나리오 A~F), `FR-10`, `FR-12` 충족 및 기존 360개 테스트 100% 보존

---

## 1. 원본 작업 접근 및 참조 검증

`TaskService.prepareRecovery(sourceTaskId, requestId, signal)` (`packages/agent-core/src/prepare.ts`, `packages/agent-core/src/service-lifecycle.ts`)는 영속 등록 이전에 다음 경계를 검증한다.

| 검증 항목            | 구현 위치                                                    | 위반 시 결과                                                                                |
| -------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 신뢰된 호출 주체     | `TaskPreparationCoordinator` + UDS IPC                       | `principalId` 누락/주입 시 `FORBIDDEN`                                                      |
| 원본 작업 존재       | `locateTaskAcrossWorlds(sourceTaskId)`                       | 존재하지 않으면 `INVALID_INPUT`                                                             |
| 원본 접근 권한       | `sourceSummary.principalId === caller`                       | 타 주체 요청 시 `FORBIDDEN`                                                                 |
| 원본 작업 종류       | `sourceSummary.kind === "BUILD"`                             | `RECOVERY`-of-`RECOVERY` 등 비허용 대상 `UNSUPPORTED`                                       |
| 원본 종결 여부       | `isTerminalTaskPhase(source.phase)`                          | 진행 중(`AWAITING_APPROVAL`, `EXECUTING` 등) `INVALID_INPUT`                                |
| 정규화 세계 일치     | `source.worldId === canonicalWorldId`                        | 세계 불일치 시 `FORBIDDEN`                                                                  |
| 원본 계획 무결성     | `verifyBuildPlanIntegrity(source.plan)`                      | 변조 시 `STALE_PLAN`                                                                        |
| 세계 잠금·격리       | `FileJournal.register({ kind: "RECOVERY", sourceTaskId })`   | 활성 작업 경쟁 `BUSY`, 격리 중 `WORLD_QUARANTINED`                                          |
| `requestId` 멱등성   | `(principalId, canonicalWorldId, requestId)` + `inputDigest` | 동일 재요청은 기존 `taskId` 반환, 상이 입력은 `INVALID_INPUT`                               |
| 클라이언트 위조 차단 | `packages/shared/src/ipc.ts` `task.prepareRecovery`          | `coordinates`, `ownershipEvidence`, `recoveryGuard`, `plan`, `approval` 주입 시 `FORBIDDEN` |

---

## 2. 복구 후보 추출 알고리즘

`extractRecoverySourceRecords()` 및 `planRecoveryFromSourceTask()` (`packages/build-engine/src/recovery-planner.ts`)는 오직 원본 작업의 영속 `JournalEvent[]`와 실행 후 재관찰된 `Snapshot` 및 `WorldPort.verifyOwnership()`만을 근거로 복구 후보를 선별한다.

1. **영속 적용 순서 추출**: 원본 `plan.operations` 배열 순서에 의존하지 않고, 실제 영속 기록된 `WRITE_RESULT(APPLIED)`(또는 크래시/불명 종결 후 `CLOSURE_VERIFIED(outcome: "APPLIED")`)의 커밋 순서(`appliedOrderIndex`)를 추출한다.
2. **엄격한 후보 자격 필터**:
   - 원본 작업의 실제 `WRITE_INTENT`이며 `sourcePlan.operations`와 `(operationId, position, before, after)`가 일치할 것
   - 원본 상태가 `before === "minecraft:air"`이고 배치 블록이 `after !== "minecraft:air"`일 것
   - 신뢰 가능한 적용 증거(`WRITE_RESULT(APPLIED)` 또는 `CLOSURE_VERIFIED(outcome: "APPLIED")`)와 비어 있지 않은 `ownershipEvidence`가 존재할 것
   - `NOT_APPLIED`·`NOT_ISSUED`·`CLOSURE_VERIFIED(NOT_APPLIED)`는 미적용이므로 후보와 제외 목록 모두에서 생략
   - 사후 대조(`Reconciliation`) 기록이 미종결 또는 미적용으로 충돌하면 안전하게 제외
3. **역순 현재 상태 및 소유권 사전 선별**:
   - 영속 적용 순서의 **역순**(`reversedApplied`)으로 각 후보를 검사
   - 최신 영역 스냅샷에서 `currentBlock === candidate.after` 확인 (다르면 `WORLD_CONFLICT`)
   - `WorldPort.verifyOwnership(canonicalWorldId, sourceOperation, ownershipEvidence, callSignal)` 호출 (단조 호출 타임아웃 적용; 현재 블록 값만으로 소유권을 추론하지 않음)
4. **후보 0건 처리**: 선별된 후보가 0건이면 `PLANNING → VALIDATING`을 거쳐 제외 사유를 영속 기록(`RECONCILIATION`)한 뒤 `VALIDATING → REJECTED` (`RECOVERY_UNAVAILABLE`)로 종결한다(승인 0건, 쓰기 0회).

---

## 3. 복구 제외 사유 판정표

`RecoveryExclusion` (`{ sourceOperationId, position, reason }`)은 `normalizeRecoveryExclusions()`로 결정론적 중복 제거 및 정규 정렬된다.

| 상황                                                                        | 제외 사유 (`reason`) | 비고                                 |
| --------------------------------------------------------------------------- | -------------------- | ------------------------------------ |
| `WRITE_INTENT`만 존재하고 `WRITE_RESULT`·`CLOSURE_VERIFIED` 없음            | `UNRESOLVED_WRITE`   | 미종결 쓰기                          |
| `WRITE_RESULT(UNKNOWN)` 후 종결 증거 없음 / 대조가 `CLOSED` 아님            | `UNRESOLVED_WRITE`   | 미종결 쓰기                          |
| `CLOSURE_VERIFIED(outcome: "UNKNOWN")` (종결이나 적용 여부 불명)            | `OWNERSHIP_UNPROVEN` | `CLOSED`만으로 적용/소유권 추론 금지 |
| `APPLIED`이나 `ownershipEvidence` 누락 또는 대조 기록과 충돌                | `OWNERSHIP_UNPROVEN` | 증거 불충분                          |
| `verifyOwnership()` `owned: false` (동일 `BlockId` 외부 재배치 포함)        | `OWNERSHIP_UNPROVEN` | 외부 편집 보호                       |
| 재시작으로 단독 편집 이력 단절 (어댑터 소유 상태 소실)                      | `OWNERSHIP_UNPROVEN` | 이력 연속성 가정 금지                |
| 현재 블록이 원본 배치 블록과 다름 (타 블록 변경 / 이미 공기 / 기복구)       | `WORLD_CONFLICT`     | 현재 상태 불일치                     |
| 스냅샷 좌표 누락, 정책 영역 외, 읽기 불가 블록, `verifyOwnership` 통신 장애 | `WORLD_UNAVAILABLE`  | 관찰·검증 불가                       |

---

## 4. 역순 `RECOVERY` 계획 생성 및 독립 검증

- **계획 생성 (`planRecoveryFromSourceTask`)**:
  - `kind: "RECOVERY"`, 신규 `taskId`, 필수 `sourceTaskId` (`!== taskId`), 신규 결정론적 `operationId`(`computeOperationId({ kind: "RECOVERY", worldId, taskId, sourceOperationId, position, before, after })`), 각 배치에 고유 `sourceOperationId`
  - `operations`는 실제 영속 적용 순서의 **엄격한 역순**, `before`는 원본 설치 블록, `after`는 `"minecraft:air"`
  - `target`은 복구 대상 좌표만 명시적으로 포함(`block: "minecraft:air"`, 정식 `(y, x, z)` 정렬); 외부 변경 좌표는 절대 포함하지 않음
  - 정식 SHA-256 `planHash`에 `kind`, `sourceTaskId`, `sourceOperationId`를 포함(`packages/shared/src/plan-hash.ts`)
  - 일반 `BUILD` 경로에서는 `after === "minecraft:air"` 및 `sourceTaskId`/`sourceOperationId`를 계속 금지
- **독립 검증 (`validateRecoveryPlan`, `packages/build-engine/src/recovery-validator.ts`)**:
  - `sourceTaskId`/`sourceOperationId` 누락·자기 참조·중복·타 작업/타 세계 `operationId` 혼입·좌표/블록 불일치·원본 비공기 블록·비공기 `after`·임의 추가 `target`·영역 이탈·정책 한도(`maxChanges`/축/부피)·`policyVersion` 변경·잘못된 순서(정순)·`operationId`/`planHash` 위변조를 모두 거절한다.

---

## 5. 별도 사용자 승인 절차

- 복구 계획은 별도 작업으로 영속 저장(`PLAN`) 후 `AWAITING_APPROVAL`에 진입하며, 준비 단계의 `recoveryExcluded`도 영속 기록되어 `TaskView.recoveryExcluded` 및 `VerifiedPlanPreview.recoveryExcluded`로 조회 가능하다.
- `issueApproval()`은 복구 계획의 `taskId`, `planHash`, `expectedRevision`, `previewDigest`, 신뢰된 `UserConfirmationProof`에 결합하며, 원본 `BUILD` 작업의 `approvalId` 재사용이나 복구 작업 간 승인 재사용을 `APPROVAL_REQUIRED`로 차단한다.
- 기존 5분 단조·벽시계 승인 만료(`APPROVAL_TIMEOUT` / `APPROVAL_EXPIRED`), 원자적 `FileJournal.startExecution()` 단일 소비, 명시적 복구 승인 전 쓰기 0회를 동일하게 보장한다.

---

## 6. `RecoveryGuard` 원자적 안전 경계 및 동일 값 외부 편집 방어

- `ExecutionRunner.buildDurableRecoveryGuards()`는 클라이언트 입력이 아닌 **원본 작업의 영속 저널**에서만 `RecoveryGuard { sourceTaskId, sourceOperationId, ownershipEvidence }`를 재구성한다.
- `createOperationWriteDispatch()` (`packages/build-engine/src/dispatch-gate.ts`)는 동기 `WriteDispatch` 경계 내부에서 `RecoveryGuard` 존재·형식·`(sourceTaskId, sourceOperationId)` 일치를 동기 검사한다(위반 시 `send()` 0회).
- `executeSequentialRecoveryPlan()` (`packages/build-engine/src/recovery-executor.ts`)은 `WorldPort.apply(..., recoveryGuard)`로 `RecoveryGuard`를 전달하여 어댑터가 **소유권 증거 유효성 + 현재 `before` 블록 일치 + `minecraft:air` 복원**을 하나의 원자적 경계에서 수행하도록 강제한다.
- 사전 `verifyOwnership()` 통과 이후·승인 이후·재검증 이후·실제 `apply()` 직전에 외부 편집(다른 블록 변경, **동일 `BlockId` 외부 재배치**, 블록 제거)이 발생하더라도 해당 좌표의 실제 변경은 **0회**이며 `OWNERSHIP_UNPROVEN` 또는 `WORLD_CONFLICT`로 기록된다.

---

## 7. 부분 복구, 공통 중단 조건 및 최종 상태 판정표

- **개별 좌표 제외 후 계속 진행**: 복구 실행 중 `WorldPort.apply()`가 확정 `NOT_APPLIED`와 `WORLD_CONFLICT` 또는 `OWNERSHIP_UNPROVEN`을 반환하면, `WRITE_RESULT(NOT_APPLIED)`를 영속 저장하고 `recoveryExcluded`에 기록한 뒤 나머지 승인 좌표를 순차 처리한다.
- **공통 즉시 중단 조건**: `UNKNOWN`, 사용자 `CANCELLED`, `TIMEOUT`(120s 공통/10s 호출 단조 예산), `POLICY_CHANGED`, `JOURNAL_ERROR`, `WORLD_QUARANTINED`, `WORLD_UNAVAILABLE`, 실행 소유권/OS 잠금 상실 시 즉시 다음 발행을 중단한다(자동 재발행 0회, `UNKNOWN` 발생 시 영속 세계 격리 유지).
- **최종 평가 (`evaluateBuildPlanAfterExecution`)**:
  - 승인된 복구 계획의 영역을 공통 120초 예산 내에서 재관찰하고, 적용된 모든 좌표가 `minecraft:air`인지 확인한다.
  - 제외된 좌표(`recoveryExcluded`)는 성공 처리하지 않으며 예상 외 불일치(`targetMismatches`)·미확인(`targetUnverified`)과 명확히 구분한다.

| 조건                                                                                                                          | 최종 상태     | 비고                                         |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------- | -------------------------------------------- |
| 모든 승인 복구 배치 `APPLIED`, `recoveryExcluded` 0건, 전체 복구 `target` 공기 일치, 0오류, 마감 준수, 최종 커밋 성공         | `COMPLETED`   | 유일한 완료 허용 경로                        |
| `confirmedApplied > 0` 또는 `unknown > 0`이면서 `recoveryExcluded > 0` / 불일치 / 취소 / 시간초과 / 정책변경 / `UNKNOWN` 발생 | `PARTIAL`     | 제외·불일치·오류 기록 보존, `COMPLETED` 금지 |
| `confirmedApplied === 0` 및 `unknown === 0`이면서 모든 좌표 제외 / 정책변경 / 시간초과 / 검증 실패                            | `FAILED`      | 세계 변경 0회                                |
| `confirmedApplied === 0` 및 `unknown === 0`이면서 사용자 취소                                                                 | `CANCELLED`   | 세계 변경 0회                                |
| 준비 단계 복구 후보 0건                                                                                                       | `REJECTED`    | `RECOVERY_UNAVAILABLE`, 승인 0건, 쓰기 0회   |
| 서비스 비정상 종료 후 재시작 시 미완료 복구 작업                                                                              | `INTERRUPTED` | 자동 재실행 0회, 미결 의도/불명 시 격리 복원 |

---

## 8. 재시작 및 실제 OS `SIGKILL` 크래시 복구 검증

`apps/cli/test/recovery-e2e.test.ts` 및 `apps/cli/test/helpers/recovery-crash-worker.mjs`에서 실제 `FileJournal` + `LinuxFlockWorldLockPort` + 별도 OS 자식 프로세스 `SIGKILL`로 다음 10개 시점을 검증했다.

| #   | `SIGKILL` 장애 시점                           | 재시작 후 상태 | 세계 격리 (`worldGate`) | 자동 재발행 | 추가 확인                                                                    |
| --- | --------------------------------------------- | -------------- | ----------------------- | ----------- | ---------------------------------------------------------------------------- |
| 1   | 원본 `BUILD` 3블록 적용 후 종료               | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 단독 편집 이력 단절 어댑터에서 `OWNERSHIP_UNPROVEN` → `RECOVERY_UNAVAILABLE` |
| 2   | 복구 후보 추출(`verifyOwnership`) 중 종료     | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 세계 쓰기 0회                                                                |
| 3   | `RECOVERY` `PLAN` 영속 저장 직후 종료         | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 저장된 `RECOVERY` 계획·`sourceTaskId` 보존                                   |
| 4   | 복구 `AWAITING_APPROVAL` 대기 중 종료         | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 세계 쓰기 0회                                                                |
| 5   | 복구 `START_EXECUTION` 승인 소비 직후 종료    | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 세계 쓰기 0회                                                                |
| 6   | 복구 `WRITE_INTENT` fsync 직후 종료           | `INTERRUPTED`  | `QUARANTINED`           | 0회         | 미결 복구 `operationId` 격리 복원 및 신규 차단                               |
| 7   | 복구 실제 변경 후 `WRITE_RESULT` 저장 전 종료 | `INTERRUPTED`  | `QUARANTINED`           | 0회         | 미결 복구 `operationId` 격리 복원 및 신규 차단                               |
| 8   | 복구 `WRITE_RESULT(APPLIED)` fsync 직후 종료  | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 결과 영속 보존, 자동 계속 금지                                               |
| 9   | 복구 `EVALUATING` 최종 읽기 중 종료           | `INTERRUPTED`  | `AVAILABLE`             | 0회         | 거짓 `COMPLETED` 금지                                                        |
| 10  | 복구 `WRITE_RESULT(UNKNOWN)` 저장 후 종료     | `INTERRUPTED`  | `QUARANTINED`           | 0회         | 재시작 후 신규 `BUILD`/`RECOVERY` 모두 `WORLD_QUARANTINED` 차단              |

추가로 `packages/agent-core/test/recovery-lifecycle.test.ts`(`AT-05 B`)에서 영속 소유 증거가 유지되는 재시작 환경(정상 3블록 복구 완료)과 단독 편집 이력이 단절된 재시작 환경(`OWNERSHIP_UNPROVEN` → `RECOVERY_UNAVAILABLE`)을 분리 검증했다.

---

## 9. AT-05 요구사항별 테스트 대응표

| 영역    | 요구사항 시나리오                                                                                                 | 검증 테스트 파일 및 테스트명                                                                                                                                                   |
| ------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AT-05 A | 기준 집 정상 실행 후 별도 복구 계획·승인·역순 복구·공기 복원·외부/기존 블록 0변경·원본 불변                       | `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 A: ...`), `apps/cli/test/recovery-e2e.test.ts` (`AT-05 A & E: ...`)                                              |
| AT-05 B | 부분 `BUILD` 취소 후 확인 적용 좌표만 추출·미적용/미발행 제외·재시작 후 정상/단절 분기                            | `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 B: ...`), `packages/build-engine/test/recovery-planner-validator.test.ts`                                        |
| AT-05 C | 타 블록·동일 `BlockId`·`verifyOwnership` 이후·승인 이후·실제 적용 직전 외부 편집 방어                             | `packages/build-engine/test/recovery-executor.test.ts`, `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 C: ...`)                                                 |
| AT-05 D | 증거 없음·잘못된 참조·타 작업/세계·`CLOSED(UNKNOWN)`·`UNRESOLVED_WRITE`·이력 단절·후보 0건                        | `packages/build-engine/test/recovery-planner-validator.test.ts`, `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 D & E: ...`)                                    |
| AT-05 E | 중복 `prepareRecovery`/`execute`·원본 승인 재사용·만료·취소·정책변경·시간초과·`UNKNOWN`·저널 실패·이중 CLI `BUSY` | `packages/build-engine/test/recovery-executor.test.ts`, `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 D & E`, `AT-05 E`), `apps/cli/test/recovery-e2e.test.ts` |
| AT-05 F | 기복구 좌표 재복구·사용자 동일 블록 재설치 보호·원본/복구 독립 조회·감사 로그 마스킹·기존 회귀                    | `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 A`, `AT-05 D & E`), 전체 10개 패키지 360건 기존 테스트 보존                                                      |

---

## 10. 실제 전체 검증 결과

Linux/WSL 저장소 루트에서 캐시 우회(`TURBO_FORCE=true`)로 전체 검증을 수행했다.

| 검증 명령                         | 결과 | 캐시 여부           | 상세                               |
| --------------------------------- | ---- | ------------------- | ---------------------------------- |
| `TURBO_FORCE=true pnpm build`     | PASS | 0 cached / 10 total | 10개 패키지 전체 빌드 성공         |
| `TURBO_FORCE=true pnpm typecheck` | PASS | 0 cached / 19 total | 10개 패키지 타입 검사 통과         |
| `pnpm lint`                       | PASS | N/A                 | ESLint 오류 0건, 경고 0건          |
| `pnpm format:check`               | PASS | N/A                 | Prettier 위반 0건                  |
| `TURBO_FORCE=true pnpm test` #1   | PASS | 0 cached / 20 total | 10개 패키지 79파일 374건 통과      |
| `TURBO_FORCE=true pnpm test` #2   | PASS | 0 cached / 20 total | 10개 패키지 79파일 374건 연속 통과 |
| `git diff --check`                | PASS | N/A                 | 공백/충돌 오류 0건                 |

- **기존 테스트 보존**: 360건 전체 유지 (삭제·skip·약화 0건) + 신규 14건 (4개 테스트 파일) = 총 **374건**
- **안전 위생**: 미처리 Promise rejection 0건, 잔존 임시 디렉터리 0건, 잔존 OS `flock` 0건(`getActiveOsLockCount() === 0`), 제품 패키지 `@voxelmind/test-support` 직접 의존 0건(`devDependencies` 전용)

---

## 11. 잔여 제약 및 미검증 사항

- 모의 세계(`MockWorldAdapter`)와 모의 모델(`MockLlmProvider`) 기반 검증이며, 실제 Minecraft 서버(M3) 및 실제 LLM 공급자(M4) 연동은 미포함이다.
- CLI 사용자 명령 파서·출력 포매터·로컬 시뮬레이션 프로파일(M2 11단계) 및 M2 종합 통합 검증·데모 로그(M2 12단계)는 아직 진행 전이다.
- 계약 범위대로 비배치 외부 편집 롤백, 원래 존재하던 블록 파괴, 물리 효과·엔티티·인벤토리 복구, 자동 롤백은 구현하지 않는다.

---

## 12. M2 11단계 인계 API 및 진입 조건

M2 11단계(CLI 명령 및 로컬 작업 서비스 통합)에서 바로 연결할 수 있는 제품 API가 준비되었다.

- `@voxelmind/shared`: `computeOperationId` (`RecoveryOperationIdInput`), `IPC_METHODS` (`"task.prepareRecovery"`), `IpcTaskPrepareRecoveryPayload`
- `@voxelmind/build-engine`: `extractRecoverySourceRecords`, `normalizeRecoveryExclusions`, `planRecoveryFromSourceTask`, `validateRecoveryPlan`, `executeSequentialRecoveryPlan`, `revalidateStoredBuildPlan` (`RECOVERY` 지원), `evaluateBuildPlanAfterExecution` (`recoveryExcluded` 지원)
- `@voxelmind/agent-core`: `AgentCoreService.prepareRecovery()`, `AgentCoreService.prepareRecoveryForPrincipal()`, `VerifiedPlanPreview` (`kind`, `sourceTaskId`, `recoveryExcluded`), `TaskAuditEvent` (`sourceTaskId`, `planKind`, `recoveryExcludedCount`) 및 `ownershipEvidence` 자동 마스킹
- `@voxelmind/cli`: `UdsIpcServer` `task.prepareRecovery`, `LocalServiceIpcClient.prepareRecovery()`
