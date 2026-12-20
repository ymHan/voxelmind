# VoxelMind M2 최종 통합 검증 및 품질 감사 보고서

- 최종 판정: **M2 12/12 `PASS` / M2 전체 마일스톤 `PASS`**
- M3 준비 진입 판정: **`GO` (조건부 — M3 진입 전 `Q-01`·`Q-03` ADR 확정 필수)**
- 작성일: 2026-12-20
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M2_PLAN.md](M2_PLAN.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [CLI.md](CLI.md), [ADR-0001~0008](adr/README.md)

---

## 1. M2 최종 판정

- **M2 12/12 단계 판정**: **PASS**
- **M2 전체 마일스톤(01~12단계) 판정**: **PASS**
- **M3 준비 단계 진입 판정**: **GO** (단, M3 구현 착수 전 `Q-01` 및 `Q-03`에 대한 설계 결정을 별도 ADR로 확정해야 함)

모의 환경(`SimulationWorldAdapter` + `SimulationLlmAdapter` 및 포트 적합성·장애 주입 테스트)에서 `AT-01~11`, `NFR-01~08`, `FR-01~12`, `ADR-0006~0008`, `Q-04` 영속 저널 계약을 실제 코드·프로세스·CLI 실행으로 검증했고, M2 완료를 차단하는 미해결 결함이 없음을 확인했다.

---

## 2. 검증 일시 및 환경

| 항목            | 확인 값                                                      |
| --------------- | ------------------------------------------------------------ |
| 검증 일시       | 2026-12-20 (KST)                                             |
| 운영체제 / 커널 | Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`)      |
| Node.js         | `v24.13.1` (`engines`: `>=24 <25`)                           |
| pnpm            | `12.21.0` (`packageManager`: `pnpm@12.21.0`)                 |
| Turborepo       | `2.11.12` (원격 캐시 비활성, `TURBO_FORCE=true` 무캐시 검증) |
| 파일시스템      | Linux `ext4` (POSIX `flock(2)` 지원; `drvfs`/9p 거절 확인)   |
| 외부 연동 여부  | 실제 Minecraft 서버 0건, 실제 LLM API 호출 0건               |

---

## 3. 검증 기준선과 Git 상태

- 작업 시작 기준선: `HEAD = c592ee4` (`M2 11 CLI 작업 명령과 로컬 서비스 관리 및 시뮬레이션 환경 구현`), 깨끗한 작업 트리(`git status --short` 비어 있음), 10개 패키지 · 81개 테스트 파일 · 380건 테스트 통과.
- M2 12/12 감사·보완 이후 최종 상태: 10개 패키지 · **83개 테스트 파일 · 385건 테스트 통과** (기존 380건 100% 보존 + 신규 감사·회귀 테스트 5건 추가, 삭제·skip·약화 0건).
- 커밋/푸시/태그는 수행하지 않았으며 기존 이력과 미커밋 변경 사항을 보존했다.

---

## 4. M2 01~12단계 구현 현황

| 단계  | 범위                                            | 상태 | 검증 문서                                                                                                                      |
| ----- | ----------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| 01/12 | M2 상세 계획 및 ADR-0006~0008 기준선 확정       | PASS | [M2_PLAN.md](M2_PLAN.md), [ADR-0006](adr/0006-durable-journal-storage.md)~[0008](adr/0008-observation-and-closure-evidence.md) |
| 02/12 | `@voxelmind/journal-store` 파일 영속 저널       | PASS | [M2_PLAN.md](M2_PLAN.md) §7(2단계), `packages/journal-store/test/`                                                             |
| 03/12 | ADR-0008 증거 계약 v2 · 재시작 · 격리 복원      | PASS | `packages/journal-store/test/at10-quarantine-e2e.test.ts`, `restart-recovery.test.ts`                                          |
| 04/12 | `flock(2)` OS 잠금 · Agent Core · UDS 서비스    | PASS | [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md), [M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md)     |
| 05/12 | `@voxelmind/design-engine` 및 준비 생명주기     | PASS | [M2_PREPARATION_VERIFICATION.md](M2_PREPARATION_VERIFICATION.md)                                                               |
| 06/12 | 신뢰된 승인 · 만료 · 원자적 시작 · 재검증       | PASS | [M2_APPROVAL_EXECUTION_VERIFICATION.md](M2_APPROVAL_EXECUTION_VERIFICATION.md)                                                 |
| 07/12 | 순차 실행 엔진 · 동기 `WriteDispatch` · 80블록  | PASS | [M2_SEQUENTIAL_EXECUTION_VERIFICATION.md](M2_SEQUENTIAL_EXECUTION_VERIFICATION.md)                                             |
| 08/12 | 단조 실행/대조 예산 · 취소 · 정책 직렬화 · 로그 | PASS | [M2_CANCELLATION_BUDGET_VERIFICATION.md](M2_CANCELLATION_BUDGET_VERIFICATION.md)                                               |
| 09/12 | 전체 목표 최종 평가 · 사후 대조 · 격리 해제     | PASS | [M2_EVALUATION_RECONCILIATION_VERIFICATION.md](M2_EVALUATION_RECONCILIATION_VERIFICATION.md)                                   |
| 10/12 | 제한된 복구 계획 · 검증 · 별도 승인 · 안전 실행 | PASS | [M2_RECOVERY_VERIFICATION.md](M2_RECOVERY_VERIFICATION.md)                                                                     |
| 11/12 | 실행형 CLI · 로컬 서비스 · 경량 시뮬레이션      | PASS | [M2_CLI_VERIFICATION.md](M2_CLI_VERIFICATION.md), [CLI.md](CLI.md)                                                             |
| 12/12 | 전체 통합 검증 · 안전성 감사 · CLI 데모 기록    | PASS | 이 문서 및 [M2_CLI_DEMO.md](M2_CLI_DEMO.md)                                                                                    |

---

## 5. 패키지별 책임과 의존성 감사

실제 활성 워크스페이스 패키지는 **10개**이며, 순환 의존성 `0건`, 내부 `src`/`dist` 직접 참조 `0건`, 제품 코드·`dependencies`의 `@voxelmind/test-support` 참조 `0건`, 미구현 M2 스텁/TODO `0건`을 확인했다. (`apps/mcp-server`, `apps/web`, `packages/llm-provider`, `packages/minecraft-adapter`는 M3~M5용 빈 디렉터리로 `package.json` 없음.)

| 패키지                     | 경로                     | 워크스페이스 런타임 의존성                                                | 핵심 책임                                                                                                                                    |
| -------------------------- | ------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`        | `packages/shared`        | 없음                                                                      | 공통 계약, `ErrorCode`/`Result`, 상태 머신, 정식 SHA-256 해시/`operationId`, `WorldPort`/`LlmPort`/`JournalPort`/`WorldLockPort`/IPC 계약    |
| `@voxelmind/test-support`  | `packages/test-support`  | `@voxelmind/shared` (전 패키지 `devDependencies` 전용)                    | 테스트 전용 모의 어댑터·메모리 저널·결정론 시계·적합성 스위트·5×5×4 기준 집 fixture                                                          |
| `@voxelmind/world-lock`    | `packages/world-lock`    | `@voxelmind/shared`                                                       | Node-API v8 Linux `flock(2)` 커널 잠금, `O_CLOEXEC`/`O_NOFOLLOW`, `drvfs`/9p 거절, `service.lock` 배타 잠금                                  |
| `@voxelmind/world-engine`  | `packages/world-engine`  | `@voxelmind/shared`                                                       | `WorldPort` 기반 읽기 전용 관찰(`observeWorld`, `observeWorldWithEvidence`), 스냅샷 무결성 검증, diff 계산                                   |
| `@voxelmind/design-engine` | `packages/design-engine` | `@voxelmind/shared`                                                       | 무손실 `ModelWorldState` 압축(`default-exceptions-v1`), NFR-03 모델 호출/토큰 예산, `generateDesign()`                                       |
| `@voxelmind/voxel-engine`  | `packages/voxel-engine`  | `@voxelmind/shared`                                                       | 결정론적 `BUILD` 계획 컴파일러(`compileBuildPlan`), 비파괴 규칙, `(y,x,z)` 정렬, `target`/`operations` 분리                                  |
| `@voxelmind/build-engine`  | `packages/build-engine`  | `@voxelmind/shared`                                                       | 정책·재검증, 순차 `BUILD`/`RECOVERY` 실행기(`SingleUseWritePermit`·동기 `WriteDispatch`), 최종 평가기, 사후 대조·격리 해제, 복구 계획·검증기 |
| `@voxelmind/journal-store` | `packages/journal-store` | `@voxelmind/shared`                                                       | append-only 프레이밍/SHA-256/`fsync` `FileJournal`, 손상 A~H/`STORE_UNCERTAIN`, `recoverWorldOnRestart`, Q-04 보존 분류                      |
| `@voxelmind/agent-core`    | `packages/agent-core`    | `shared`, `world-engine`, `design-engine`, `voxel-engine`, `build-engine` | `AgentCoreService`, `WorldRegistry`, 준비/승인/만료/원자적 실행/취소/정책 직렬화/사후 대조/복구/단조 예산/감사 로그                          |
| `@voxelmind/cli`           | `apps/cli`               | `shared`, `world-lock`, `journal-store`, `agent-core`                     | 실행형 CLI(`voxelmind`), 별도 로컬 서비스(`service start\|status\|stop`), 경량 시뮬레이션 프로파일, UDS IPC                                  |

- **외부 공급자/Minecraft 프로토콜 유입 검사**: 핵심 엔진(`shared`, `world-engine`, `design-engine`, `voxel-engine`, `build-engine`, `journal-store`, `agent-core`)에 Minecraft 프로토콜 라이브러리나 LLM SDK 의존성 `0건`.
- **`WorldPort.apply()` 호출 지점 감사**: 제품 코드 전체에서 오직 `packages/build-engine/src/executor.ts`와 `packages/build-engine/src/recovery-executor.ts` 두 곳의 동기 `WriteDispatch` 내부에서만 호출됨(CLI 직접 쓰기 `0건`).

---

## 6. FR-01~12 구현 대응표

| 요구사항 | 핵심 내용                                       | 주요 제품 구현 위치                                                                                                                    | 검증 상태   |
| -------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| FR-01    | 자연어 목표·세계·영역 입력 및 부족 입력 검증    | `apps/cli/src/cli-runner.ts`, `packages/agent-core/src/prepare.ts`, `packages/design-engine/src/design.ts`                             | PASS (모의) |
| FR-02    | 읽기 전용 세계 관찰 및 정규 스냅샷 생성         | `packages/world-engine/src/observation.ts`, `snapshot.ts`, `apps/cli/src/simulation/sim-world.ts`                                      | PASS (모의) |
| FR-03    | 구조화된 설계 생성 및 압축 상태 전달            | `packages/design-engine/src/model-world-state.ts`, `design.ts`, `apps/cli/src/simulation/sim-llm.ts`                                   | PASS (모의) |
| FR-04    | 결정론적 배치 계획 컴파일 및 target 분리        | `packages/voxel-engine/src/compiler.ts`, `operation.ts`, `packages/shared/src/plan-hash.ts`                                            | PASS        |
| FR-05    | 정책·영역·블록·비파괴·한도 독립 검증            | `packages/build-engine/src/validation.ts`, `policy.ts`, `limits.ts`, `capabilities.ts`                                                 | PASS        |
| FR-06    | 검증된 미리보기 및 명시적 사용자 승인·만료      | `packages/agent-core/src/approval.ts`, `approval-expiration.ts`, `apps/cli/src/cli-runner.ts` (`approve`)                              | PASS        |
| FR-07    | 승인 소비·실행 시작 원자 커밋 및 재검증         | `packages/journal-store/src/file-journal.ts` (`startExecution`), `packages/agent-core/src/execution-start.ts`, `revalidation.ts`       | PASS        |
| FR-08    | 순차 실행, 쓰기 전 기록, 결과 4분류·격리        | `packages/build-engine/src/executor.ts`, `dispatch-gate.ts`, `write-intent.ts`, `write-result.ts`                                      | PASS        |
| FR-09    | 전체 `BuildPlan.target` 사후 재관찰·최종 평가   | `packages/build-engine/src/evaluator.ts`, `packages/agent-core/src/execution-runner.ts`                                                | PASS        |
| FR-10    | 제한된 역순 복구(소유 검증·별도 승인·원자 적용) | `packages/build-engine/src/recovery-planner.ts`, `recovery-validator.ts`, `recovery-executor.ts`, `packages/agent-core/src/prepare.ts` | PASS        |
| FR-11    | 전 구간 취소, 타임아웃, 정책 변경 중단          | `packages/agent-core/src/cancellation.ts`, `deadline.ts`, `policy-watch.ts`, `packages/build-engine/src/dispatch-gate.ts`              | PASS        |
| FR-12    | 상태·진행·결과·사후 대조·복구 제외 조회         | `packages/agent-core/src/task-view.ts`, `reconciliation-coordinator.ts`, `apps/cli/src/formatters/text.ts`                             | PASS        |

---

## 7. AT-01~11 세부 검증 대응표

| ID    | 핵심 검증 항목                                                                                                                                                                                                   | 대표 검증 테스트 파일 및 테스트명                                                                                                                                                                                                                                                               | 실행 결과   | 판정 | 모의 단계 미검증 범위                               |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---- | --------------------------------------------------- |
| AT-01 | 기준 집 80블록 배치·100셀(명시 공기 20셀 포함) 전체 검증·`COMPLETED`·재시작 복원·외부 변경 탐지·최종 읽기 실패 완료 금지                                                                                         | `apps/cli/test/evaluation-reconciliation-e2e.test.ts` (`AT-01: completes 80-block small house (100/100 cells) to durable COMPLETED over UDS IPC...`), `packages/build-engine/test/evaluator.test.ts`, `apps/cli/test/cli-integration-e2e.test.ts` (`Section 12 A & B`), `M2_CLI_DEMO.md` 데모 A | 전항목 통과 | PASS | 실제 Minecraft 서버 블록 배치 및 물리 동작 (M3)     |
| AT-02 | 범위 밖 목표·잘못된 영역/좌표·권한·금지 블록·513개 초과·미지 필드·승인/정책 주입 거절(쓰기 0회)                                                                                                                  | `packages/build-engine/test/m1-e2e-integration.test.ts`, `policy.test.ts`, `limits.test.ts`, `validation.test.ts`, `tampering.test.ts`, `packages/shared/test/contracts.test.mjs`, `apps/cli/test/cli-integration-e2e.test.ts` (`Section 12 C, D & E`)                                          | 전항목 통과 | PASS | 실제 LLM의 비정형 자연어 범위 분류 품질 (M4)        |
| AT-03 | 승인 누락/만료/타 주체/타 작업/타 계획/재사용/BUILD→RECOVERY 오용/사후 세계·정책·계획 변조 거절 + 원자 시작 커밋                                                                                                 | `packages/agent-core/test/execution-start.test.ts` (`AT-03 #1`~`#12`), `packages/agent-core/test/approval.test.ts`, `packages/agent-core/test/approval-expiration.test.ts`, `apps/cli/test/approval-execution-e2e.test.ts`                                                                      | 전항목 통과 | PASS | MCP 호스트 신뢰 확인 UI 경계 연동 (M5)              |
| AT-04 | 실행 전/중 취소·연결 실패·응답 유실·최종 읽기 실패·결과 저장 전 `SIGKILL`·재시작 `INTERRUPTED`·자동 재발행 0회·사후 대조 원래 결과 보존                                                                          | `packages/build-engine/test/reconciler.test.ts` (`AT-04: reconcileTaskState separates...`), `packages/agent-core/test/evaluation-and-reconciliation.test.ts`, `apps/cli/test/evaluation-reconciliation-e2e.test.ts` (`Section 11`), `apps/cli/test/budget-cancellation-e2e.test.ts`             | 전항목 통과 | PASS | 실제 네트워크 TCP 단절·서버 크래시 패킷 손실 (M3)   |
| AT-05 | 정상/부분/재시작 후 역순 복구·소유권 증거·별도 승인·`RecoveryGuard` 원자 검사·동일 블록 값 외부 재편집 보호·제외 사유 보존·후보 0건 `RECOVERY_UNAVAILABLE`·`UNKNOWN` 격리                                        | `packages/agent-core/test/recovery-lifecycle.test.ts` (`AT-05 A`~`F`), `packages/build-engine/test/recovery-planner-validator.test.ts`, `recovery-executor.test.ts`, `sync-throw-safety.test.ts`, `apps/cli/test/recovery-e2e.test.ts`, `M2_CLI_DEMO.md` 데모 B                                 | 전항목 통과 | PASS | 실제 Minecraft 서버의 외부 플레이어 편집 탐지 (M3)  |
| AT-06 | 동일 `taskId` 10회 재컴파일 해시/ID 일치 + 독립 10회 전체 실행 좌표·블록·배치 순서·100셀 target·최종 세계 상태 동일(800개 ID 중복 0건)                                                                           | `packages/voxel-engine/test/determinism.test.ts` (10회 재컴파일 + 10회 독립 컴파일), `packages/build-engine/test/executor-determinism.test.ts`, `apps/cli/test/m2-final-audit.test.ts` (`AT-06 / NFR-06: 10x independent full production simulation executions...`)                             | 전항목 통과 | PASS | 실제 확률적 LLM 샘플링 변동성 평가 (M4)             |
| AT-07 | 실제 서버·LLM API 없이 핵심 테스트 통과, `WorldPort`/`LlmPort`/`JournalPort` 대체, 제품 시뮬레이션과 `test-support` 경계 분리                                                                                    | `packages/build-engine/test/m1-e2e-integration.test.ts` (4개 포트 조합), `packages/test-support/test/mock-world.test.ts`, `mock-llm.test.ts`, `apps/cli/test/simulation-profile-and-boundary.test.ts`                                                                                           | 전항목 통과 | PASS | 실제 Minecraft/LLM 어댑터 적합성 실행 (M3/M4)       |
| AT-08 | 축 16/17·부피 4,096·변경 512/513·모델 2회/8,000토큰·실행 120초/호출 10초/대조 30초·시계 역행·이중 CLI `BUSY`/조회·취소·승인 만료 잠금 해제·로그/마스킹                                                           | `packages/agent-core/test/cancellation-and-policy-watch.test.ts` (`AT-08/NFR-01/NFR-03`), `deadline-and-budget.test.ts`, `observability-and-redaction.test.ts`, `apps/cli/test/budget-cancellation-e2e.test.ts`                                                                                 | 전항목 통과 | PASS | 실제 LLM 토크나이저/과금 측정 (M4)                  |
| AT-09 | 동시 `execute` 경쟁·다중 `approvalId` 경쟁·커밋 전후 `SIGKILL`·소비 승인 재요청 동일 `executionId`·`eventId` 멱등성·`revision` 충돌·중복 쓰기 0회                                                                | `packages/agent-core/test/execution-start-concurrency.test.ts`, `packages/journal-store/test/durability-and-concurrency.test.ts`, `apps/cli/test/approval-execution-e2e.test.ts`, `apps/cli/test/sequential-execution-e2e.test.ts`                                                              | 전항목 통과 | PASS | 실제 서버와의 동시 재접속 경합 (M3)                 |
| AT-10 | `UNKNOWN` 후 공기 관찰·지연 적용·일부 종결·선행 관찰 거절·타 세계/위조 증거 거절·재시작 격리 유지·단순 경과 해제 불가·완전 종결+재관찰+`releaseQuarantine` 원자 해제·격리 중 쓰기 0회                            | `packages/journal-store/test/at10-quarantine-e2e.test.ts` (Scenarios A~D), `packages/build-engine/test/reconciler.test.ts` (`AT-10`), `apps/cli/test/evaluation-reconciliation-e2e.test.ts` (`AT-10`), `apps/cli/test/cli-integration-e2e.test.ts` (`Section 12 F`)                             | 전항목 통과 | PASS | 실제 Minecraft 서버의 지연 처리 종결 증거 구현 (M3) |
| AT-11 | 등록 응답 유실·`requestId` 멱등성·동일 키 상이 입력 거절·준비 중 조회/취소·늦은 응답 방어·만료 사유 구분·`WRITE_INTENT`/발행 직전 취소·마감·정책 변경·`NOT_ISSUED`/`UNKNOWN` 분류·타임아웃 후 늦은 dispatch 차단 | `packages/agent-core/test/prepare.test.ts`, `cancellation-and-policy-watch.test.ts`, `deadline-and-budget.test.ts`, `packages/build-engine/test/dispatch-gate.test.ts`, `executor-faults.test.ts`, `apps/cli/test/budget-cancellation-e2e.test.ts`                                              | 전항목 통과 | PASS | 실제 서버 전송 소켓 직전 취소 레이스 (M3)           |

---

## 8. NFR-01~08 검증 대응표

| ID     | 요구사항 요약                                                    | 구현 근거                                                                                                                                                      | 대표 검증 테스트                                                                                                                                                                  | 판정 |
| ------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| NFR-01 | 축 최대 16, 부피 최대 4,096, 실제 변경 최대 512                  | `packages/world-engine/src/observation.ts`, `packages/voxel-engine/src/compiler.ts`, `packages/build-engine/src/limits.ts`                                     | `packages/build-engine/test/limits.test.ts`, `packages/voxel-engine/test/compiler.test.ts`, `packages/agent-core/test/cancellation-and-policy-watch.test.ts`                      | PASS |
| NFR-02 | 실행 공통 120초, 개별 호출 10초, 사후 대조 30초(단조 시계)       | `packages/agent-core/src/clock.ts`, `deadline.ts`, `execution-context.ts`, `packages/build-engine/src/executor.ts`, `evaluator.ts`, `reconciler.ts`            | `packages/agent-core/test/deadline-and-budget.test.ts`, `packages/build-engine/test/executor-determinism.test.ts`, `apps/cli/test/budget-cancellation-e2e.test.ts`                | PASS |
| NFR-03 | 모델 호출 최대 2회, 입출력 합계 최대 8,000토큰, 사용량 불명 중단 | `packages/design-engine/src/budget.ts`, `packages/agent-core/src/budget.ts`, `prepare.ts`                                                                      | `packages/design-engine/test/budget.test.ts`, `packages/agent-core/test/cancellation-and-policy-watch.test.ts`                                                                    | PASS |
| NFR-04 | 읽기·모델 재시도 최대 1회, 쓰기 자동 재시도 0회                  | `packages/agent-core/src/budget.ts` (`NFR04_MAX_READ_RETRIES=1`, `NFR04_MAX_MODEL_RETRIES=1`), `packages/build-engine/src/executor.ts`, `recovery-executor.ts` | `packages/agent-core/test/prepare.test.ts`, `packages/build-engine/test/executor-faults.test.ts`, `packages/journal-store/test/at10-quarantine-e2e.test.ts`                       | PASS |
| NFR-05 | 세계별 단일 활성 작업, OS `flock(2)` 배타 잠금                   | `packages/world-lock/src/linux-flock.ts`, `native/world_lock.c`, `apps/cli/src/service/bootstrap.ts`                                                           | `packages/world-lock/test/world-lock.test.ts`, `apps/cli/test/multiprocess-adr0007.test.ts`, `local-service-and-client.test.ts`                                                   | PASS |
| NFR-06 | 동일 입력 결정론적 컴파일 및 실행 재현성                         | `packages/shared/src/plan-hash.ts`, `operation-id.ts`, `snapshot-hash.ts`, `packages/voxel-engine/src/compiler.ts`                                             | `packages/voxel-engine/test/determinism.test.ts`, `packages/build-engine/test/executor-determinism.test.ts`, `apps/cli/test/m2-final-audit.test.ts`                               | PASS |
| NFR-07 | 구조화 감사 로그(식별자·단계·예산·오류) 및 비밀정보 마스킹       | `packages/agent-core/src/observability.ts`, `apps/cli/src/formatters/exit-codes.ts`, `apps/cli/src/service/server.ts`                                          | `packages/agent-core/test/observability-and-redaction.test.ts`, `apps/cli/test/budget-cancellation-e2e.test.ts`, `cli-integration-e2e.test.ts`                                    | PASS |
| NFR-08 | append-only 영속 저널, 쓰기 전 기록, 재시작 복원                 | `packages/journal-store/src/file-journal.ts`, `framing.ts`, `replay.ts`, `restart.ts`, `retention.ts`                                                          | `packages/journal-store/test/journal-and-replay.test.ts`, `corruption.test.ts`, `child-process-crash.test.ts`, `restart-recovery.test.ts`, `apps/cli/test/m2-final-audit.test.ts` | PASS |

---

## 9. ADR-0006~0008 준수 근거

- **ADR-0006 (영속 저널 저장소 및 `Q-04`)**:
  - 기본 경로 `~/.local/share/voxelmind` (`VOXELMIND_DATA_DIR` / `XDG_DATA_HOME` 우선, 테스트 임시 경로 격리), `drvfs`/9p 파일시스템 거절 확인 (`packages/journal-store/test/paths.test.ts`, `packages/world-lock/test/world-lock.test.ts`).
  - 길이 프레이밍 + SHA-256 체크섬 + `fdatasync` 내구성, 손상 유형 A~H 분류(불완전 말미 레코드 처리 vs 중간 손상 차단), `fsync` 실패 시 `STORE_UNCERTAIN` 전이 및 추가 쓰기 차단 확인 (`corruption.test.ts`, `durability-and-concurrency.test.ts`).
  - 30일 정상 종결 보존 기준과 미완료·격리·복구·소유권 증거 영구 제외를 `evaluateTaskRetention()` 순수 읽기 전용 판별기로 검증(`restart-recovery.test.ts`, `m2-final-audit.test.ts`). 자동 파일 삭제는 0건이며, 물리적 파일 압축(compaction) 전용 CLI(`voxelmind journal prune`)는 후속 운영 유틸리티 범위로 남겨 두었다.
- **ADR-0007 (세계별 OS 배타 잠금과 로컬 서비스 소유권)**:
  - Node-API v8 Linux 직접 `flock(2)` C 애드온(`O_CLOEXEC`·`O_NOFOLLOW`, 외부 헬퍼 0개, 프로세스 `SIGKILL` 시 커널 즉시 해제, `service.lock` inode 보존), `0700`/`0600` UDS NDJSON IPC + 재시작 시 회전하는 세션 토큰, 20라운드 동시 기동 경합 단일 승자 확인 (`multiprocess-adr0007.test.ts`, `local-service-and-client.test.ts`).
  - `@voxelmind/test-support`는 `devDependencies` 전용이며 제품 시뮬레이션은 `apps/cli/src/simulation/`에 독립 구현(`simulation-profile-and-boundary.test.ts`).
- **ADR-0008 (관찰 출처, 종결 인과 순서 및 계약 버전 정책)**:
  - `ClosedWrite` v2 (`evidenceVersion`, `worldId`, `operationId`, `closedAt`, `causalSeq`, `closureEvidence`) 및 `VerifiedObservation` (`ObservationReceipt`, `startedAfterCommitSeq`, `adapterProvenance`, 방어적 복사/JSON 직렬화 경계 보존, `WeakMap` 미사용) 확인 (`packages/world-engine/test/quarantine-boundary.test.ts`, `packages/journal-store/test/at10-quarantine-e2e.test.ts`).
  - 선행 시작 읽기(동일 ms 포함) 거절, 다중 격리 원인 중 일부만 종결 시 격리 유지, 모든 원인 종결 + 종결 이후 전체 영향 좌표 재관찰 + 단일 `releaseQuarantine()` 원자 커밋 확인 (`packages/build-engine/test/reconciler.test.ts`, `apps/cli/test/evaluation-reconciliation-e2e.test.ts`).

---

## 10~12. 실제 CLI 데모 실행 요약 (건축 · 복구 · 취소/사후 대조)

실제 빌드된 `node apps/cli/dist/cli.js` 프로세스로 수행한 데모 A~D의 전체 명령·종료 코드·마스킹된 원문 출력은 [M2_CLI_DEMO.md](M2_CLI_DEMO.md)에 기록했다.

| 데모   | 검증 시나리오                                                                                | 주요 종료 코드                             | 핵심 실측 결과                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| 데모 A | 서비스 기동 → 상태 → 기준 집 `prepare` → `get` → `approve`(`yes`) → `execute` → `get`        | 전 명령 `0`                                | 승인 전 쓰기 `0회`, 80블록 적용, 100/100셀 일치(불일치 0·미확인 0), `COMPLETED`                                 |
| 데모 B | `recover` → 복구 `get` → 별도 `approve`(`yes`) → 복구 `execute` → `get`                      | 전 명령 `0`                                | 80블록 역순 복원 완료, 잔존 비공기 블록 `0개`, 원본 BUILD `COMPLETED`(80건) 보존                                |
| 데모 C | 승인 대기 중 `cancel` → 반복 `cancel` → `reconcile` → `get`                                  | 전 명령 `0`                                | `CANCELLED` 전이, 반복 취소 `accepted=false`, 대조 후 원래 `CANCELLED` 불변 보존                                |
| 데모 D | 이중 CLI `BUSY`/조회/취소 → 서비스 `SIGKILL` → 재기동 → `get` → `reconcile` → `service stop` | `BUSY` `5`, 조회/취소/재기동/대조/종료 `0` | 재시작 후 `INTERRUPTED` 복원·자동 재실행 0회, 종료 후 `service.sock`/`session.token`/`confirm.secret` 삭제 완료 |

---

## 13. 다중 프로세스 및 실제 `SIGKILL` 재시작 검증

실제 별도 Node.js 하위 프로세스 + `FileJournal` + Linux `flock(2)` 환경에서 다음 장애 경계를 모두 검증했다.

| 검증 스위트                                           | 검증된 실제 `SIGKILL` / 다중 프로세스 경계                                                                                                         | 보장 결과                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `apps/cli/test/multiprocess-adr0007.test.ts`          | `SIGKILL` 후 `flock(2)` 재획득, 20라운드 동시 서비스 기동 경합, 외부 헬퍼 없음(`/proc`), IPC 단절 격리, 잠금 상실 `STORE_UNCERTAIN`                | 단일 서비스 소유권, 중복 기동 차단, 잠금 누수 0건                     |
| `apps/cli/test/preparation-e2e-and-ipc.test.ts`       | `PLANNING` 도중 자식 프로세스 `SIGKILL`                                                                                                            | 재시작 후 `INTERRUPTED`, 자동 LLM 재호출 0회                          |
| `apps/cli/test/approval-execution-e2e.test.ts`        | `APPROVAL` 직후, `START_EXECUTION` 부분 기록 도중, `REVALIDATING` 도중 `SIGKILL`                                                                   | 승인 소비·실행 시작 All-or-Nothing 원자성, 자동 재실행 0회            |
| `apps/cli/test/sequential-execution-e2e.test.ts`      | 9개 실행 경계(`WRITE_INTENT` 직후, 적용 후 `WRITE_RESULT` 전, `WRITE_RESULT` 직후 등) `SIGKILL`                                                    | `INTERRUPTED`, 결과 없는 `WRITE_INTENT` 격리 복원, 동일 ID 재발행 0회 |
| `apps/cli/test/evaluation-reconciliation-e2e.test.ts` | 10개 평가/격리 해제 경계(`WRITE_RESULT` 전후, `EVALUATING`, `COMPLETED` 커밋 전후, `CLOSURE_VERIFIED`, 재관찰, `releaseQuarantine` 전후) `SIGKILL` | 이미 확정된 `COMPLETED` 보존, 미완료 `INTERRUPTED`, 격리 안전성 유지  |
| `apps/cli/test/recovery-e2e.test.ts`                  | 10개 복구 경계(부분 BUILD 후, 복구 계획/승인/실행/`WRITE_RESULT`/평가/`UNKNOWN` 각 전후) `SIGKILL`                                                 | 원본 저널 불변, 자동 재실행 0회, 격리 및 복구 제외 기록 정확 복원     |
| `apps/cli/test/m2-final-audit.test.ts`                | 클라이언트 소켓 비정상 단절(절단 프레임) 및 대화형 `approve` CLI 프로세스 `SIGKILL`                                                                | 서비스 `READY` 유지, 커밋 작업 `AWAITING_APPROVAL` 손상 0건           |

---

## 14. 영속 저널 내구성과 `Q-04` 검증

- **저장 위치 및 환경**: 기본 `~/.local/share/voxelmind` (`VOXELMIND_DATA_DIR`, `XDG_DATA_HOME` 지원), 테스트는 격리 임시 디렉터리 사용, `drvfs`/9p 마운트 경로 거절.
- **내구성 및 손상 처리**: `WRITE_INTENT`·`WRITE_RESULT`·`START_EXECUTION`·`releaseQuarantine` 모두 길이 프레이밍 + SHA-256 + `fdatasync`로 영속 기록. 불완전한 마지막 레코드는 안전하게 복구하고, 중간 손상·해시 불일치·`fsync` 실패는 `STORE_UNCERTAIN`으로 격리.
- **`Q-04` 해소 상태**:
  - **설계 채택**: 완료 (`ADR-0006`, 2026-12-15).
  - **구현 및 검증**: `FileJournal` 영속 저장·재시작 인덱스 복원·로컬 서비스 조회·민감정보 제외·`evaluateTaskRetention()` 30일 보존 경계(`29일 23시간 59분` 보호 vs `30일` 대상 판정) 및 미완료/미확인 `WRITE_INTENT`/`UNKNOWN`/활성 격리/`CLOSURE_VERIFIED`/`WORLD_GATE`/`RECONCILIATION`/`ownershipEvidence` 영구 제외 판별까지 격리 임시 데이터와 제어 시계로 검증 완료(`packages/journal-store/test/restart-recovery.test.ts`, `apps/cli/test/m2-final-audit.test.ts`).
  - **명시적 잔여 항목**: 물리적 파일 압축 실행 명령(`voxelmind journal prune`)은 아직 구현하지 않았으며(자동 삭제 0건), 이는 M2 안전 계약을 위반하지 않는 운영 편의 부채로 명시한다.

---

## 15. `UNKNOWN` 격리 및 해제 검증

- `UNKNOWN` 또는 결과 없는 `WRITE_INTENT` 발생 시 즉시 후속 쓰기를 중단하고 영속 세계 격리를 활성화한다.
- 공기 상태 관찰, 지연 적용, 다중 원인 중 일부만 종결, 잘못된 `worldId`/`operationId`/위조 서명, 종결 이전 시작된 관찰(동일 ms 포함), 재관찰 실패, 대조 예산 초과, 커밋 실패, 서비스 재시작, 단순 시간 경과 어느 경우에도 격리가 해제되지 않음을 검증했다.
- 격리 중 신규 `BUILD` 및 `RECOVERY` 세계 쓰기는 항상 `0회`이며, 모든 격리 원인의 `CLOSED` 증거 영속 기록 + 종결 이후 전체 영향 좌표 재관찰 + 단일 `releaseQuarantine()` 원자 커밋이 모두 성공한 경우에만 해제됨을 확인했다.

---

## 16. 동일 값 외부 편집 복구 보호 검증

- `prepareRecovery()`는 원본 저널의 확인된 `APPLIED` + 원본 `minecraft:air` + 유효 `ownershipEvidence` + `WorldPort.verifyOwnership()` 통과 좌표만 후보로 추출하고 역순 `RECOVERY` 계획을 생성한다.
- 실행 시 `WorldPort.apply(..., recoveryGuard)`의 동기 `WriteDispatch` 원자 경계에서 ① 소유권 증거 유효성 ② 현재 블록 `before` 일치 ③ `minecraft:air` 복원을 일괄 검증한다.
- `verifyOwnership()` 통과 이후 다른 블록으로 편집, **동일 `BlockId`로 외부 재배치**, 블록 제거, 승인 이후/직전 외부 편집, 재시작으로 단독 편집 이력 단절 시 해당 좌표의 실제 변경은 `0회`이며 `OWNERSHIP_UNPROVEN` 또는 `WORLD_CONFLICT`로 `recoveryExcluded`에 기록되고 나머지 승인 좌표만 안전하게 복구됨을 검증했다(`packages/agent-core/test/recovery-lifecycle.test.ts`, `packages/build-engine/test/recovery-executor.test.ts`).

---

## 17. 보안 및 민감정보 보호 감사

Section 6의 18개 안전성 경계를 제품 코드 기준으로 독립 감사했다.

- **승인·권한·실행 경계**: 승인 없는 `WorldPort.apply()` 경로 `0건`, CLI 금지 플래그(`--principal-id`, `--auto-approve`, `--skip-approval`, `--force-release`, `--ownership-evidence`, `--max-changes`, `--allowed-blocks` 등) 차단, IPC 주체 주입 차단, `UserConfirmationProof` 서명 검증 Fail-Closed, `SingleUseWritePermit` 및 `ExecutionOwnershipGrant` 비직렬화 단일 사용 확인.
- **발행 직렬화**: `WRITE_INTENT` 영속 저장 선행, 동기 `WriteDispatch` 11개 검사, 취소·마감·런타임 정책 갱신 직후 신규 쓰기 `0회`, `UNKNOWN` 자동 재발행 `0회`.
- **민감정보 마스킹**: `TaskAuditLogger`, `sanitizeIpcError`, `sanitizeCliError`, `sanitizeTerminalText`를 통해 실시간 UDS `session.token`, `confirm.secret`, 가짜 API 키(`sk-...`), Bearer/JWT 토큰, URL 자격정보, JSON 비밀 필드, 소유권 증거 원문, ANSI 터미널 제어문자가 로그·stderr·stdout·저널에 노출되지 않음을 검증했다(`observability-and-redaction.test.ts`, `budget-cancellation-e2e.test.ts`, `cli-integration-e2e.test.ts`).
- **자원 누수**: `setTimeout`/`AbortSignal` 리스너 전부 `finally` 해제, 테스트 종료 후 잔존 워커 `0개`, 활성 OS 잠금 핸들 `0개`, UDS 소켓/임시 파일 정리 확인.

---

## 18. 성능 및 실행 특성 측정 결과 (모의 환경 기준선)

> **주의**: 아래 수치는 Linux WSL2 `ext4` 로컬 시뮬레이션 프로파일(`SimulationWorldAdapter` + `FileJournal` `fdatasync`) 실측값이다. **실제 Minecraft 서버 성능으로 일반화할 수 없으며**, 승인 대기 중 사람의 입력 시간은 실행 예산 측정에서 분리했다.

### 18.1 CLI 엔드투엔드 측정 (별도 프로세스 3회 반복, Node.js 프로세스 기동 포함)

| 측정 항목 (CLI subprocess 기준)                        | Run 1 (ms) | Run 2 (ms) | Run 3 (ms) | 중앙값 (ms) |
| ------------------------------------------------------ | ---------: | ---------: | ---------: | ----------: |
| 서비스 기동 (`service start --profile simulation`)     |     106.77 |     104.38 |      99.81 |      104.38 |
| 계획 준비 (`prepare` → `AWAITING_APPROVAL`)            |     232.63 |     216.14 |     222.68 |      222.68 |
| 승인 처리 (`approve` 비대화형 서명·영속 저장)          |     104.29 |     105.05 |      98.64 |      104.29 |
| 기준 집 실행 (`execute`: 재검증 + 80블록 + 100셀 평가) |    1012.06 |  3072.43\* |     925.64 |     1012.06 |
| 복구 준비 (`recover` → `AWAITING_APPROVAL`)            |     232.11 |     233.83 |     214.02 |      232.11 |
| 복구 실행 (`execute`: 80블록 역순 복원 + 평가)         |     976.79 |     970.07 |     997.96 |      976.79 |
| 사후 대조 (`reconcile`, 읽기 전용)                     |     106.17 |     111.03 |      97.66 |      106.17 |

\* Run 2의 3,072ms 스파이크는 WSL2 호스트 디스크 `fdatasync` 일시 지연에 기인한다.

### 18.2 인프로세스 단계별·저널 `fdatasync` 분해 측정 (단조 시계 `performance.now()`, 3회 / 40샘플)

| 측정 항목 (인프로세스, CLI 기동 제외)                  | 실측값 (3회 또는 40샘플)                                        | 비고                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 단일 `FileJournal` `fdatasync` append                  | min `3.69ms`, 중앙 `4.17ms`, 평균 `4.24ms`, p95 `4.92ms`        | 40샘플 실측 (80블록 = 160 `WRITE_INTENT`/`RESULT` ≈ 678ms)                  |
| 서비스 기동 (`host.start()`)                           | `20.60ms`, `19.02ms`, `18.21ms`                                 | OS `flock` 획득 + 저널 열기 + UDS 서버 바인딩                               |
| 계획 준비 (`prepare` → `AWAITING_APPROVAL`)            | `42.02ms`, `31.97ms`, `32.00ms`                                 | 관찰 + 시뮬레이션 설계 + 컴파일 + 검증 + 저널 저장                          |
| 승인 영속 저장 (`approveTask`)                         | `8.05ms`, `6.01ms`, `6.22ms`                                    | 사람 입력 대기 시간 제외                                                    |
| 실행 총합 (`executeTask`: 80블록 + 100셀 평가)         | `871.43ms`, `856.34ms`, `875.29ms`                              | 120,000ms 공통 예산 대비 약 `0.73%` 사용                                    |
| ↳ 시작 커밋 + `REVALIDATING`                           | 약 `14~18ms`                                                    | `871 - 838 - 15 ≈ 18ms`, `856 - 831 - 11 ≈ 14ms`                            |
| ↳ 순차 80블록 실행 + 블록별 저널 저장                  | `838ms`, `831ms` (Run 3 벽시계 역행 감지, 단조 총합 `875.29ms`) | 실행 중 실제 WSL2 벽시계 `-10.6s` 보정 발생 시에도 단조 예산 정상 동작 실증 |
| ↳ 최종 100셀 목표 재관찰·평가 (`EVALUATING`)           | `15ms`, `11ms`, `11ms`                                          | 전체 100셀 재관찰 + 결정론 비교 + `COMPLETED` 영속 저장                     |
| 복구 준비 (`prepareRecovery`)                          | `41.12ms`, `35.67ms`, `37.81ms`                                 | 80개 후보 추출 + `verifyOwnership` + 역순 계획 저장                         |
| 복구 실행 (`executeTask`, 80블록 역순)                 | `882.27ms`, `863.77ms`, `873.24ms`                              | `RecoveryGuard` 원자 검증 + 80블록 복원 + 최종 평가                         |
| 사후 대조 (`reconcileTask`, 읽기 전용)                 | `9.89ms`, `9.08ms`, `8.83ms`                                    | 30,000ms 사후 대조 예산 대비 `0.03%`                                        |
| 전체 테스트 스위트 실행 (`TURBO_FORCE=true pnpm test`) | `26.016s` (Run 1), `27.707s` (Run 2)                            | 10개 패키지, 83개 테스트 파일, 385건 무캐시 전체 실행                       |

---

## 19. 발견된 결함 및 수정 사항

| 번호 | 심각도 | 위치                                                                                                                                      | 발견 원인 및 영향                                                                                                                                                                                                                                               | 수정 내용 및 회귀 테스트                                                                                                                                                                                                                                                     |
| ---- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 높음   | `packages/build-engine/src/executor.ts`, `recovery-executor.ts`                                                                           | `WorldPort.apply()`가 비동기 rejection이 아니라 **동기 예외(`throw`)**를 발생시키면 `try ... finally`에 `catch`가 없어 예외가 실행기 바깥으로 탈출하고 `classifyWriteOutcome`·`persistWriteResult`를 건너뛰어 결과 없는 `WRITE_INTENT`가 고아로 남을 수 있었음. | `worldPort.apply()` 호출부를 내부 `try { ... } catch { applyThrew = true; }`로 감싸 비동기 예외와 동일하게 보수적 `UNKNOWN` 분류·`WRITE_RESULT(UNKNOWN)` 영속 저장·세계 격리 경로로 수렴시킴. 회귀 테스트 `packages/build-engine/test/sync-throw-safety.test.ts` (2건) 추가. |
| 2    | 보통   | `apps/cli/vitest.config.ts`, `apps/cli/test/{recovery-e2e,evaluation-reconciliation-e2e,sequential-execution-e2e,m2-final-audit}.test.ts` | `@voxelmind/cli`의 13개 다중 프로세스/다량 `fsync` E2E 파일이 무제한 병렬 워커로 WSL2 디스크 `fsync`를 동시에 경합할 때 기본 5,000ms Vitest/IPC 타임아웃을 간헐적으로 초과함(무캐시 반복 실행에서 재현).                                                        | `apps/cli/vitest.config.ts` (`testTimeout: 30_000`, `hookTimeout: 15_000`, `maxWorkers: 4`) 추가 및 80블록 IPC E2E 클라이언트에 `requestTimeoutMs: 30_000` 명시(단언 기준 변경 0건). 수정 후 전체 스위트 실행 시간이 36s → 26~27s로 단축되고 무캐시 2회 연속 100% 통과.      |
| 3    | 낮음   | `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`, `docs/CLI.md`, `README.md`                                                                     | `ROADMAP.md` 상단에 "M2 착수 전", `REQUIREMENTS.md`에 "인수 시나리오 미실행", `README.md` 표에 M2가 "다음 단계"로 남아 구현 현황과 불일치.                                                                                                                      | 과거 기록(Phase 0/M0/M1/설계 기준선)을 보존하면서 현재 상태를 M2 완료(Stage 1 통과, M3~M5 미진행)로 정확히 동기화함.                                                                                                                                                         |

---

## 20. 전체 품질 명령별 실행 결과 (최종 수정 후 무캐시 검증)

| 명령                                 | 캐시 여부      | 실행 패키지 / 작업     | 실행 시간 | 종료 코드 | 경고 / 미처리 Rejection |
| ------------------------------------ | -------------- | ---------------------- | --------: | --------: | ----------------------- |
| `TURBO_FORCE=true pnpm build`        | 무캐시 (0/10)  | 10개 패키지 (10 tasks) |      6.0s |       `0` | 0건                     |
| `TURBO_FORCE=true pnpm typecheck`    | 무캐시 (0/19)  | 10개 패키지 (19 tasks) |      7.0s |       `0` | 0건                     |
| `pnpm lint`                          | 전체 실행      | 전체 워크스페이스      |       ~3s |       `0` | 0건                     |
| `pnpm format:check`                  | 전체 실행      | 전체 파일              |       ~2s |       `0` | 0건                     |
| `TURBO_FORCE=true pnpm test` (1회차) | 무캐시 (0/20)  | 10개 패키지 (20 tasks) | `26.016s` |       `0` | 0건                     |
| `TURBO_FORCE=true pnpm test` (2회차) | 무캐시 (0/20)  | 10개 패키지 (20 tasks) | `27.707s` |       `0` | 0건                     |
| `git diff --check`                   | 전체 작업 트리 | 전체 변경 파일         |       <1s |       `0` | 공백/충돌 마커 0건      |

- 테스트 종료 후 잔존 테스트 워커/서비스 프로세스: `0개`, 활성 OS 잠금 핸들: `0개`.

---

## 21. 최종 테스트 파일 및 건수 (10개 패키지)

| 패키지                     | 테스트 파일 수 | 테스트 건수 | 실패 / Skip | 비고 (M2 12/12 변경)                        |
| -------------------------- | -------------: | ----------: | ----------: | ------------------------------------------- |
| `@voxelmind/shared`        |              6 |          94 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/world-lock`    |              1 |           5 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/test-support`  |              6 |          31 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/world-engine`  |              4 |          13 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/design-engine` |              4 |          13 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/voxel-engine`  |              5 |          14 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/build-engine`  |             18 |          61 |       0 / 0 | +1 파일, +2건 (`sync-throw-safety.test.ts`) |
| `@voxelmind/agent-core`    |             16 |          72 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/journal-store` |             10 |          43 |       0 / 0 | 기존 보존                                   |
| `@voxelmind/cli`           |             13 |          39 |       0 / 0 | +1 파일, +3건 (`m2-final-audit.test.ts`)    |
| **합계**                   |         **83** |     **385** |   **0 / 0** | 기존 380건 100% 보존 + 신규 5건             |

---

## 22. 실제 보장 범위와 미검증 사항

### 실제 보장 범위 (M2 검증 완료)

1. Linux/WSL2 `ext4` 환경에서 단일 로컬 작업 서비스 + OS `flock(2)` 배타 잠금 + `0700`/`0600` UDS NDJSON IPC + 다중 CLI 연동.
2. 명시적 사용자 승인(검증된 미리보기 + 신뢰 서명 확인 + 5분 만료 + `planHash` 결합) 없는 세계 쓰기 원천 차단.
3. 승인 소비·실행 시작 단일 영속 커밋, 순차 블록 실행, 동기 `WriteDispatch` 11개 검사, `WRITE_INTENT`/`WRITE_RESULT` `fdatasync` 내구성, 결과 불명 쓰기 자동 재발행 0회 및 영속 세계 격리.
4. 전체 `BuildPlan.target`(기존 일치 블록 및 명시 공기 포함) 사후 재관찰 기반 최종 평가, 읽기 전용 사후 대조(30초/10초), ADR-0008 종결 증거+재관찰 원자적 격리 해제.
5. 소유권 증거 검증·별도 승인·`RecoveryGuard` 원자적 외부 편집 방어를 갖춘 제한된 역순 복구.

### 미검증 사항 (M3~M5 범위 — 완료로 간주하지 않음)

1. 실제 Minecraft 서버 연동(버전, 프로토콜, 청크 로딩, 블록 상태/엔티티, 실제 네트워크 지연·재접속, 실제 80블록 실행 시간) — **M3**.
2. 실제 LLM 공급자 API 연동(자연어 해석 품질, 대표 3개 요청 목표 충족 평가, 실제 토크나이저 및 금액 한도) — **M4**.
3. MCP 서버 및 호스트 신뢰 사용자 확인 경계 연동 — **M5**.
4. 물리적 저널 압축 CLI 명령(`voxelmind journal prune`) — 운영 편의 부채(자동 삭제 없음, 보존 분류 판별기 검증 완료).
5. macOS/Windows 네이티브 환경(현재 지원 검증 범위는 Linux/WSL2 POSIX `ext4`).

---

## 23. M3 진입 조건 및 남은 결정 사항

- **M3 준비 단계 진입 판정**: **`GO`**
- **기존 `WorldPort` 준비 상태**: `capabilities()`, `read()`, `readWithEvidence()`, `apply(worldId, op, dispatch, signal, recovery?)`, `resolve()`, `verifyOwnership()` 및 `ClosureProofVerifier`/`ObservationProvenanceVerifier` 계약이 M2에서 완전히 검증되어 실제 Minecraft 어댑터(`packages/minecraft-adapter`)가 바로 구현·적합성 테스트(`@voxelmind/test-support` conformance suite)를 통과할 수 있는 상태다.
- **M3 착수 첫 단계(설계 ADR)에서 확정해야 할 미결정 사항** (이번 단계에서 임의 확정하지 않음):
  1. **`Q-01` 확정**: 실제 Minecraft Java Edition 버전, 서버 배포판(예: Vanilla / Paper / Fabric 등), 어댑터 방식(예: Mineflayer, RCON, 서버 플러그인/모드 브리지), 허용 블록 매핑, 지지 없는 비활성 고체 배치 가능 여부 및 필요 권한(OP/Creative).
  2. **`Q-03` 확정**: 실제 서버에서 `before === 현재 블록` 조건부 쓰기 원자성 또는 검증된 단독 편집(isolated Creative world + 단일 운영자/봇) 보장 방식, 그리고 `RecoveryGuard`의 소유권 증거 및 외부 편집 탐지 구현 방식.
  3. **지연 적용 및 쓰기 종결(`resolve()`) 증거**: 전송 후 응답 유실(`UNKNOWN`) 시 실제 서버가 해당 `operationId`의 처리 종결(`CLOSED`)과 `causalSeq`/인과 순서를 어떻게 증명할지(증명 불가 장애 유형은 격리 유지 제한으로 명시).
  4. **실제 서버 세계 식별·잠금·재접속**: 정규화된 `canonicalWorldId`(서버 식별자 + 차원/월드 UUID) 매핑, 서버 재시작/재접속 시 단독 편집 이력 단절 처리.
  5. **격리된 Creative 테스트 세계 준비 및 실측 계획**: 실제 서버에서 80블록 기준 집 실행 시 재검증·개별 쓰기·저널·최종 100셀 읽기 시간을 각각 실측해 120초/10초 예산과 실제 지원 규모를 재검증.

---

## 24. 최종 PASS 판정 근거

[ROADMAP.md](ROADMAP.md)의 M2 완료 증거(“모의 환경에서 AT-01~11 전체 통과와 CLI 데모 기록”)와 M2 12/12 PASS 조건 15개 항목이 모두 실제 코드, 무캐시 반복 검증(`10개 패키지 · 83개 테스트 파일 · 385건 2회 연속 0실패`), 실제 `SIGKILL` 크래시 복구, 실제 CLI 데모 A~D 실행, 안전성 감사 및 결함 수정 증거로 충족되었으므로 **M2를 최종 `PASS`**로 판정한다.
