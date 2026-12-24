# VoxelMind 개발 로드맵

- 상태: M0·M1·M2·M3 완료 확인 (`PASS`, `ADR-0009~0011` 채택) · M4 10-B3 오프라인 승인·복원 검증 완료 (실제 실증 `NO-GO`, M4 10 미완료) — 일정 미확정 / 버전: 0.1.0 / 작성일: 2026-11-19 / 갱신일: 2026-12-24
- 기준: [요구사항](REQUIREMENTS.md), [아키텍처](ARCHITECTURE.md), [M1 검증 보고서](M1_VERIFICATION.md), [M2 최종 검증 보고서](M2_VERIFICATION.md), [M3 최종 검증 보고서](M3_VERIFICATION.md), [M3 12단계 구현 계획](M3_PLAN.md)

날짜나 진행률 대신 의존성과 완료 증거로 다음 단계 진입을 판단한다.
문서 작성 완료, 설계 채택, 제품 구현 완료를 구분한다.

## 1. Phase 0 상태

### 1.1 초기 기록 (2026-11-19, P0-03 작성 시점)

| ID    | 작업                   | 당시 확인 상태                                              | 종료 조건                                                       |
| ----- | ---------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- |
| P0-01 | 개발 환경 구성         | 이전 대화에서 완료 보고; 당시 작업에서 전체 재검증하지 않음 | 런타임과 도구 실행 증거                                         |
| P0-02 | Git·Monorepo 초기화    | 설정과 디렉터리 존재, 최초 커밋 없음                        | 워크스페이스·패키지 탐색 확인                                   |
| P0-03 | 아키텍처·설계 문서     | 당시 문서 묶음 작성, 제안 상태                              | 문서 정합성 검사와 초기 기준선 검토; 미정 항목에 게이트 지정    |
| P0-04 | AGENTS.md·VS Code 설정 | VS Code 설정 존재, 저장소 전용 AGENTS.md 없음               | 확정된 개발 규칙과 검증 절차 반영                               |
| P0-05 | 공통 개발 도구         | 설정 파일과 의존성 존재                                     | 실제 설정 유효성 확인                                           |
| P0-06 | 빌드·타입·린트·테스트  | 제품 패키지·테스트 없음, 통과 선언 불가                     | 실행 가능한 패키지와 의미 있는 테스트를 대상으로 품질 명령 통과 |
| P0-07 | 최초 커밋              | 대기                                                        | 기존 파일 포함 변경 검토와 검증 후 기준점 생성                  |

당시(2026-11-19) 작업의 범위는 P0-03 문서 묶음이었으며, P0-04~07과 제품 구현은 아래 순서로 이어가도록 두었다.
초기 상태에서 발견된 설정 문제는 문서 작업 중 임의로 수정하거나 검증 완료로 처리하지 않았다.

### 1.2 현재 확인 상태 (2026-12-15, M0 검증 기준)

| 구분             | 확인된 사실                                                                                                                                                                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 최초 커밋·브랜치 | `main` 브랜치에서 최초 커밋 `dc61606`(2026-12-01, `Initialize VoxelMind workspace`, 29개 파일)과 후속 커밋 `9176918`(2026-12-01, `리드미 추가`) 확인                                                                                                                                                                    |
| 채택된 ADR       | [adr/README.md](adr/README.md) 기준 ADR-0001~0005 전부 `채택` 상태(검토일 2026-11-20) 확인                                                                                                                                                                                                                              |
| AGENTS.md·설정   | 루트 `AGENTS.md`에 모듈 경계·공개 API·승인·실행·저널·격리·품질 검증 규칙 반영 확인. 루트 설정과 ignore 파일(`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `eslint.config.mjs`, `prettier.config.mjs`, `.prettierignore`, `.gitignore`, `.editorconfig`, `.vscode/settings.json`, `turbo.json`) 검토 완료 |
| 런타임·패키지    | Node `v24.13.1`, pnpm `12.21.0` 확인(`engines`·`packageManager` 일치). 실제 워크스페이스 패키지는 `@voxelmind/shared@0.1.0`(`packages/shared`) 1개이며, `apps/*` 및 나머지 `packages/*`는 빈 디렉터리                                                                                                                   |
| Turbo 설정 조정  | 기존 `turbo.json` 파싱 오류는 해소되어 있었으나 `tasks.test.outputs`가 `["coverage/**"]`로 지정되어 `vitest run` 실행 시 출력 파일 누락 경고 재현. 산출물이 없는 `test` 작업에만 `"outputs": []` 적용 후 재검증으로 경고 해소 확인                                                                                      |
| 품질 검증 결과   | Turbo 캐시 우회(`TURBO_FORCE=true`) 및 기본 실행에서 루트 `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`(`@voxelmind/shared` `test/vec3.test.mjs` 10건), `pnpm format:check` 모두 통과                                                                                                                        |
| 미확인·남은 항목 | VS Code 에디터 런타임 동작(확장·저장 시 포맷), `pnpm dev`·`pnpm clean` 실행, Q-01~04 결정 항목, M1~M5 제품 구현 및 인수 테스트(AT-01~11)는 미확인·미완료 상태로 유지                                                                                                                                                    |

## 2. P0-03 산출물

| 순서 | 문서                               | 역할                                          |
| ---- | ---------------------------------- | --------------------------------------------- |
| 1    | [VISION.md](VISION.md)             | 제품 목적, 목표·비목표, 기존 사실과 제안 구분 |
| 2    | [REQUIREMENTS.md](REQUIREMENTS.md) | FR·NFR, 기본 한도, 인수 사례, 남은 질문       |
| 3    | [ARCHITECTURE.md](ARCHITECTURE.md) | 모듈 책임·의존성, 생명주기, 실행·저장 경계    |
| 4    | [INTERFACES.md](INTERFACES.md)     | 데이터·포트·승인·저널 계약                    |
| 5    | [SECURITY.md](SECURITY.md)         | 권한·검증·취소·복구·데이터 정책               |
| 6    | [adr/README.md](adr/README.md)     | 근거·대안·결과·재검토 조건                    |
| 7    | 이 문서                            | 구현 순서와 완료 게이트                       |

요구사항의 정식 문서명은 REQUIREMENTS.md로 통일하며 PRD.md를 중복 관리하지 않는다.
세부 설계는 필요할 때 추가하며 기존 내용을 복사하여 다른 기준선을 만들지 않는다.

## 3. 구현 마일스톤

### M0 — 개발 기준선 정리

- 워크스페이스 탐색, Turbo 작업 설정, package.json 메타데이터와 ignore 파일을 검토한다.
- (2026-11-19~20 기록) 인터페이스 검토 실행 보고에서 pnpm test가 기존 turbo.json 파싱 오류로 중단됐다.
  M0에서 설정 유효성을 수정·재검증하고 그 전까지 제품 테스트 통과로 간주하지 않는다.
- 저장소 전용 AGENTS.md에 모듈 경계, 검증·승인·기록 규칙을 반영한다.
- 패키지 골격과 최소 빌드·타입 검사·테스트 설정을 구성한다.
- 완료 증거: 실제 패키지에 대해 품질 명령이 실행되고 유효한 검증 결과가 남음.
- 의존성: P0-03 기준선 검토. 빈 패키지에서 작업 0개 실행을 통과 증거로 삼지 않는다.
- **완료 판정 (2026-12-15): 충족.** 최초 커밋(`dc61606`), 채택 ADR-0001~0005, 루트 `AGENTS.md`,
  `@voxelmind/shared` 워크스페이스 패키지 탐색, `turbo.json`의 `test` 작업 `outputs: []` 정리,
  Turbo 캐시 우회(`TURBO_FORCE=true`) 및 기본 실행에서의 루트 `pnpm build`, `pnpm typecheck`,
  `pnpm lint`, `pnpm test`(`test/vec3.test.mjs` 10건, 출력 파일 경고 없음), `pnpm format:check`
  통과를 확인했다. M1 구현은 다음 단계에서 진행한다.

### M1 — 계약과 순수 계획 엔진

- shared의 런타임 스키마, 오류·정책·포트와 모의 세계·저널을 구현한다.
- 고정 TaskPhase, 등록 직후 ID 반환, revision·원자적 시작 커밋·미완료/격리 열거 계약을 포함한다.
- world-engine 스냅샷, voxel-engine 계획 컴파일, build-engine 검증을 구현한다.
- 80블록·공기 20셀의 집 fixture와 경계·중복·권한·블록·한도 위반 사례를 추가한다.
- 설계의 전체 target을 배치 목록과 분리해 보존하고 지지 없는 비활성 고체 배치 규칙을 검사한다.
- 완료 증거: AT-02, AT-06, AT-07과 NFR-01 경계 검증 통과.
- 의존성: M0. 실제 모델·게임 서버 불필요.
- **완료 판정 (2026-12-15): 충족 (`PASS`).** 상세 증거와 요구사항 추적표는 [M1 검증 보고서](M1_VERIFICATION.md)에 기록한다.
  - **구현 완료 패키지 (5개)**: `@voxelmind/shared`, `@voxelmind/test-support`(테스트 전용), `@voxelmind/world-engine`, `@voxelmind/voxel-engine`, `@voxelmind/build-engine`
  - **필수 증거 통과**: `AT-02`(M1 범위 위반 거절·쓰기 0회; 실제 자연어 분류는 M4), `AT-06`(동일 작업 10회 일치·독립 작업 10회 800개 ID 고유성), `AT-07`(4개 포트 조합 대체·적합성 통과), `NFR-01`(축 16/17, 부피 4,096 및 정책 부피 999/1,000, 실제 변경 512/513)
  - **품질 검증 증거 (Turbo 캐시 우회)**: 루트 `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`(5개 패키지, 26개 파일, 175건 통과, 경고 0), `pnpm format:check` 모두 통과.
  - **남은 제한**: 실제 작업 서비스(`agent-core`), 영속 파일 저널, OS 배타 잠금, 승인·실행·취소·복구 루프, CLI(M2), 실제 Minecraft(M3), 실제 LLM(M4), MCP(M5)는 미구현이며 M2 진입 전 아래 설계 검토 항목의 확정이 필요하다.

### M2 — 서버 없는 전체 흐름과 CLI

- agent-core 생명주기, 세계 잠금, 승인 저장, 취소·시간·토큰 예산을 구현한다.
- 클라이언트와 서비스 진입점을 분리하고 서비스만 어댑터·공급자·저널을 조립한다.
- 승인 소비·시작 등록의 단일 영속 커밋과 sequence의 단일 발급 주체를 구현한다.
- 로컬 단일 작업 서비스에 여러 CLI가 연결되게 하고 중복 서비스 기동을 세계별 OS 잠금으로 막는다.
- 승인 대기 만료·조회·취소와 동일 실행 재요청을 새 작업 BUSY와 구분한다.
- 모의 공급자, 설계 처리, 실행 저널, 평가·복구를 연결한다.
- CLI의 prepare·미리보기·승인·실행·조회·취소·복구 흐름을 제공한다.
- Q-04를 해소하고 파일 저널의 쓰기 전 기록·재시작 처리를 검증한다.
- 쓰기 성공 후 결과 기록 전 종료, INTERRUPTED 조회, 주체 불명 복구 제외를 검증한다.
- AT-09~11의 동시 execute, 커밋 전후 종료, 지연 쓰기 격리, 준비 중 조회·취소·정책 갱신을 검증한다.
- 같은 requestId의 등록 응답 복원과 eventId의 번호 재반환을 검증한다.
- 어댑터 비동기 준비 뒤 실제 전송 경계에서의 취소·마감·정책 검사와 복구 쓰기 시점의 소유 검사를 검증한다.
- 미완료·격리 기록의 보존 제외와 전체 종결 증거·재관찰·격리 해제의 단일 커밋을 검증한다.
- 세계 격리는 읽기 일치·고정 대기·재시작만으로 해제하지 않고 종결 증거 후 재관찰을 요구한다.
- **M2/M3 진입 전 설계 검토 항목 (2026-12-15 기록)**: 현재 `ClosedWrite` 계약에는 `worldId`와 서버 처리 종결 시각(`closedAt`)이 없고, `ReleaseQuarantineInput.observations`에도 어댑터 출처·인과 순서 증명이 포함되지 않는다. 또한 06단계 경계 검증에서 `MockWorldAdapter.read()` → `observeWorld()` → `verifySnapshotIntegrity()` → `InMemoryJournal.releaseQuarantine()` 경로를 통과할 때 방어적 복사로 생성된 새 `Snapshot` 참조가 `WeakMap` 기반 객체 동일성 출처 검증에서 거절됨을 재현했다(테스트 조립부에서는 어댑터 원본 수령본과 검증된 정규화 결과를 분리해 연결하고, 위조 스냅샷 거절과 방어적 복사는 유지함). M2/M3 실제 서비스·영속 저장소와 실제 Minecraft 어댑터 구현 전에 ① 정규화 세계·`operationId`에 결합된 종결 증거의 신뢰 경계 검증 ② 방어적 복사·직렬화 경계를 넘어 유지되는 어댑터 관찰 출처 및 종결 이후 인과 순서 증명 방식(단조 순서·서버 인과 토큰 또는 서비스 조정자 영속 기록 결합)을 ADR 또는 계약 보완으로 확정해야 한다.
- **M2 01/12 · 01-B 설계 기준선 확정 (2026-12-15, 설계 채택 완료 — 제품 구현 전)**: 상세 설계와 12단계 구현 순서는 [M2 상세 계획](M2_PLAN.md)에 확정했다. [ADR-0006](adr/0006-durable-journal-storage.md)(`@voxelmind/journal-store` 파일 저널, 손상 유형 A~H, `fsync` 불명 `STORE_UNCERTAIN`, `drvfs` 거절, `Q-04` 설계 해소), [ADR-0007](adr/0007-world-lock-and-service-ownership.md)(프로세스 수명 1:1 일치 `flock` 커널 잠금 원칙·UDS IPC·시뮬레이션 어댑터 분리; Node.js 프로세스 내 `flock` 바인딩은 M2 04단계 전 PoC 검증), [ADR-0008](adr/0008-observation-and-closure-evidence.md)(옵션 1 필수 증거 계약 확장, 6계층 독립 버전 정책, 선행 시작 읽기 거절)이 모두 **채택**되었다.
- **M2 02~04/12 구현 및 검증 완료 (2026-12-16)**: `@voxelmind/journal-store`(02~03단계: 파일 영속 저널, 증거 계약 v2, 재시작 복원 및 격리 보존), 04-A 프로세스 내 직접 `flock(2)` 커널 잠금 PoC([M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md)), 04-B 제품용 `@voxelmind/world-lock`(Node-API v8 C 바인딩)·`@voxelmind/agent-core`(세계 레지스트리·부트스트랩·생명주기)·`apps/cli`(로컬 서비스 조립부·`service.lock`·UDS NDJSON IPC 서버/클라이언트·세션 인증) 구현 및 다중 프로세스 검증([M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md))을 완료했다.
- **M2 05/12 구현 및 검증 완료 (2026-12-16)**: `@voxelmind/design-engine`(무손실 `ModelWorldState` 압축, NFR-03 호출·토큰 예산 추적, `generateDesign()`), `@voxelmind/agent-core`의 `prepare`/`get`/`cancel` 준비 상태 머신(`CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL`, `requestId` 멱등성, `revision` 취소 경쟁, `NEEDS_INPUT` 보완, 읽기/모델 최대 1회 재시도, 정책 변경·격리 차단), `apps/cli` UDS IPC 준비·조회·64 KiB 분할 계획 미리보기(`task.getPlanPage`) 및 기준 집·`SIGKILL` 재시작 검증([M2_PREPARATION_VERIFICATION.md](M2_PREPARATION_VERIFICATION.md))을 완료했다.
- **M2 06/12 구현 및 검증 완료 (2026-12-20)**: 신뢰된 사용자 확인 경계(`UserConfirmationProof`, Fail-Closed `userConfirmationVerifier`, CSPRNG `approvalId` 및 `APPROVAL` v2 영속 저장), 단조·벽시계 이중 5분 만료(`APPROVAL_TIMEOUT` vs `APPROVAL_EXPIRED`, 벽시계 역행 방어), `TaskService.execute()`의 원자적 `FileJournal.startExecution()` 연결(동시 2/10/50 + IPC 10 요청 단일 `executionId`), 전체 요청 영역 `REVALIDATING` 및 `@voxelmind/build-engine`의 `revalidateStoredBuildPlan()` 독립 정책/권한 재검증, `FileJournal` `EIO`/`fsync` `STORE_UNCERTAIN` 및 자식 프로세스 `SIGKILL` 복구, `AT-03`·`AT-09` 통합 검증([M2_APPROVAL_EXECUTION_VERIFICATION.md](M2_APPROVAL_EXECUTION_VERIFICATION.md))을 완료했다(신규 경로 쓰기 0회).
- **M2 07/12 구현 및 검증 완료 (2026-12-20)**: `@voxelmind/build-engine` 순차 블록 실행 엔진(`executeSequentialBuildPlan`, 비직렬화 `SingleUseWritePermit`, 동기 `WriteDispatch` 11개 일괄 검사, 4분류 `APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`/`UNKNOWN`, `WRITE_INTENT`/`WRITE_RESULT` 블록별 `fdatasync`), `@voxelmind/agent-core` 단일 소유권 `ExecutionOwnershipGrant`·`ExecutionRunner`(`REVALIDATING → EXECUTING → EVALUATING`, `COMPLETED` 미판정), `apps/cli` 모의 기준 집 80블록 실제 배치·100셀 외부 비교·`AT-10` 22단계 재시작 격리 해제·9개 실제 `SIGKILL` 크래시 복구·1/40/80/512 참고 성능 검증([M2_SEQUENTIAL_EXECUTION_VERIFICATION.md](M2_SEQUENTIAL_EXECUTION_VERIFICATION.md))을 완료했다.
- **M2 08/12 구현 및 검증 완료 (2026-12-20)**: 단조 시계 기반 120초/10초 실행 예산 경계(`deadline - 1ms / 0 / +1ms`, 시계 역행 면역, `AbortSignal` 무시 어댑터 보호), 30초/10초 읽기 전용 사후 대조 예산(`createReconciliationBudgetContext`), 제품 런타임 정책 갱신 직렬화(`WorldPolicyCoordinator`·`AgentCoreService.updateWorldPolicy`), 전 구간 취소 및 10중 동시 `cancel()` 멱등성, `NFR-07` 구조화 감사 로그(`TaskAuditLogger`) 및 비밀정보·실시간 UDS 세션 토큰 자동 마스킹(`createSecretRedactor`), `AT-08`·`AT-11`·`NFR-02`·`NFR-07` 통합 검증([M2_CANCELLATION_BUDGET_VERIFICATION.md](M2_CANCELLATION_BUDGET_VERIFICATION.md))을 완료했다.
- **M2 09/12 구현 및 검증 완료 (2026-12-20)**: `@voxelmind/build-engine` 전체 `BuildPlan.target` 사후 평가기(`evaluator.ts`) 및 읽기 전용 사후 대조·ADR-0008 8단계 격리 해제 오케스트레이터(`reconciler.ts`), `@voxelmind/agent-core` `ExecutionRunner` `EVALUATING → COMPLETED` 통합(`enableFinalEvaluation`) 및 `ReconciliationCoordinator`(`reconcileTask`/`reconcileWorldQuarantine`), `apps/cli` 기준 집 80블록/100셀 `COMPLETED` 재시작 복원·10개 실제 OS `SIGKILL` 크래시 복구 및 `AT-01`·`AT-04`·`AT-10` 검증([M2_EVALUATION_RECONCILIATION_VERIFICATION.md](M2_EVALUATION_RECONCILIATION_VERIFICATION.md))을 완료했다.
- **M2 10/12 구현 및 검증 완료 (2026-12-20)**: `@voxelmind/build-engine` 제한된 복구 계획 생성·검증·실행 엔진(`recovery-planner.ts`, `recovery-validator.ts`, `recovery-executor.ts`), `@voxelmind/agent-core` `TaskService.prepareRecovery()` 및 별도 복구 승인·`RecoveryGuard` 원자적 안전 실행·소유권 증거 마스킹, `apps/cli` UDS IPC `task.prepareRecovery`·기준 집 80블록 역순 복구·이중 CLI `BUSY` 경쟁·10개 실제 OS `SIGKILL` 크래시 복구 및 `AT-05` 전체(A~F) 검증([M2_RECOVERY_VERIFICATION.md](M2_RECOVERY_VERIFICATION.md))을 완료했다.
- **M2 11/12 구현 및 검증 완료 (2026-12-20)**: `@voxelmind/shared` IPC `service.stop`/`task.reconcile` 확장, `apps/cli` 실행 진입점(`voxelmind` / `pnpm voxelmind`)·별도 로컬 작업 서비스(`service start|status|stop`)·7개 사용자 명령(`prepare`/`get`/`approve`/`execute`/`cancel`/`recover`/`reconcile`)·경량 시뮬레이션 프로파일(`SimulationWorldAdapter`/`SimulationLlmAdapter`, `@voxelmind/test-support` 제품 의존 0건)·한국어/JSON 포매터·종료 코드·ANSI/비밀정보 마스킹·실제 다중 프로세스 통합 및 수동 터미널 전체 흐름 검증([M2_CLI_VERIFICATION.md](M2_CLI_VERIFICATION.md), [CLI.md](CLI.md))을 완료했다.
- **M2 12/12 최종 통합 검증 및 완료 판정 (2026-12-20): 충족 (`PASS`, M3 준비 `GO`).** 상세 감사 증거·요구사항 추적표·성능 기준선은 [M2 최종 검증 보고서](M2_VERIFICATION.md), 실제 CLI 데모 A~D 실행 로그는 [M2 CLI 데모 기록](M2_CLI_DEMO.md)에 기록했다.
  - **구현 완료 패키지 (10개)**: `@voxelmind/shared`, `@voxelmind/test-support`(테스트 전용), `@voxelmind/world-lock`, `@voxelmind/world-engine`, `@voxelmind/design-engine`, `@voxelmind/voxel-engine`, `@voxelmind/build-engine`, `@voxelmind/journal-store`, `@voxelmind/agent-core`, `@voxelmind/cli`
  - **필수 증거 통과**: 모의 환경 `AT-01~11`, `NFR-01~08`, `FR-01~12`, `ADR-0006~0008`, `Q-04` 영속 저널/보존 분류 검증, 실제 CLI 건축·복구·취소·사후 대조·다중 CLI `BUSY`·`SIGKILL` 재시작 데모 A~D 완주, 제품 `@voxelmind/test-support` 런타임 의존 0건.
  - **품질 검증 증거 (Turbo 캐시 우회)**: 루트 `TURBO_FORCE=true pnpm build`, `TURBO_FORCE=true pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `TURBO_FORCE=true pnpm test` 2회 연속 통과(10개 패키지, 83개 파일, 385건 통과, 실패/skip/경고 0).
  - **남은 제한**: 실제 Minecraft 서버 연동(M3, `Q-01`·`Q-03` ADR 확정 필요), 실제 LLM API 연동(M4, `Q-02`), MCP 서버(M5), 물리적 저널 압축 CLI(`voxelmind journal prune`)는 후속 단계 범위로 남겨 둔다.
- 512/513개, 120초 전·도달·초과, 토큰·로그·비밀정보 경계 사례를 검증한다.
- 완료 증거: 모의 환경에서 AT-01~11 전체 통과와 CLI 데모 기록.
- 의존성: M1. 실제 세계 변경을 지원하기 전에 영속 기록이 검증되어야 한다.

### M3 — 실제 Minecraft 연동

실제 서버 연동부터 [대규모 건축을 위한 M3 설계 기준](M3_PLAN.md#scale)도 적용한다. 기준 집은 첫 검증 사례이며, 대규모 프로젝트의 지원 범위는 [M6~M12](#large-builds)에서 별도로 실증한다.

- Q-01과 Q-03을 해소하고 버전·서버·어댑터·허용 블록·필요 권한을 ADR에 기록한다.
- 어댑터 적합성 테스트와 격리된 Creative 세계의 읽기·조건 검사·쓰기·결과 조회를 구현한다.
- 80블록 집에서 재검증·쓰기·저널·최종 읽기 시간을 각각 측정해 실제 지원 규모를 정한다.
- 모의 기준과 같은 지지 없는 배치 기능을 확인하고 불가능한 어댑터는 거절한다.
- 어댑터의 서버 처리 종결 증거와 소유권 증거 또는 단독 편집 이력 검증 능력을 확인한다.
  증명 불가능한 장애는 세계 격리를 유지하는 제한으로 문서화한다.
- 완료 증거: 고정 계획으로 실제 세계에서 AT-01~05와 AT-10 통과, 불명 쓰기·지연 적용·격리와 복구 제한 확인.
- 의존성: M2, 영속 저널, 원자적 쓰기 또는 단독 편집 보장.
- 실제 LLM 없이 고정 설계로 연동을 먼저 검증할 수 있다.
- **M3 01/12 기술 조사·아키텍처 설계 및 구현 계획 완료 (2026-12-21, 조사·제안 완료 — 채택·실증·구현 전)**:
  - 상세 기술 조사·후보 비교(A~E)·계약 감사·통신/보안·적합성/성능 측정 계획은 [M3 기술 조사 및 설계서](M3_TECHNICAL_REVIEW.md), 12단계 구현 로드맵은 [M3 상세 계획](M3_PLAN.md)에 기록했다.
  - 권장안(`Paper 1.21.x + OpenJDK 21 + 전용 브리지 플러그인 + 로컬 UDS NDJSON + TypeScript @voxelmind/minecraft-adapter`, 메인 스레드 원자적 조건부 쓰기 + 격리 단독 편집 세계 이중 방어)은 [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)(`Q-01`), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md)(`Q-03`), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)에 **`제안` 상태**로 작성했다.
  - **진행 구분**: `Q-01`·`Q-03`은 **조사·제안 완료 / 사용자 채택 대기 / 실제 서버 기술 실증(M3 03단계) 미실행** 상태이며, `ADR-0009~0011`은 03단계 PoC 완료 전까지 `제안` 상태를 유지한다.
- **M3 02/12 격리된 Minecraft 테스트 환경 구축 완료 (2026-12-21, `PASS` — 03단계 `GO`)**:
  - [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_ENVIRONMENT_VERIFICATION.md](M3_ENVIRONMENT_VERIFICATION.md), `integrations/minecraft-paper-plugin/`(독립 Gradle Wrapper `8.14.3` + OpenJDK 21 + 최소 `VoxelMindBridge` v0.1.0, JUnit 5 6/6) 구축을 완료했다.
  - 사용자 승인과 직접 EULA 동의 하에 Minecraft `1.21.11` / Paper Build `133` 공식 JAR 무결성 검증, `.local-mc-test/` 로컬 루프백(`127.0.0.1:25565`) 격리 Creative Superflat 테스트 월드 생성·재기동, `VoxelMindBridge` 실제 Enable/Disable, `stop` 정상 종료, 5종 장애 주입 검증 및 기존 M2 385건 전체 회귀 통과를 확인했다(브리지 IPC·블록 변경은 미구현, 03단계 이후 범위).
- **M3 03/12 서버 통신 및 안전 경계 기술 실증(PoC) 완료 (2026-12-21, `PASS` / `GO` — `ADR-0009~0011` 채택)**:
  - 상세 실증 증거는 [M3_BRIDGE_POC.md](M3_BRIDGE_POC.md)에 기록했다. 실제 Paper `1.21.11` Build `133` + Node.js 24 환경(`scripts/poc/minecraft-bridge/verify.mjs`, 2회 연속 통과)에서 PoC 1~5(Java 21 UDS `0700`/`0600` NDJSON·토큰 회전·`256 KiB` 경계, Paper 메인 스레드 조건부 쓰기·동시 경쟁, 무지지 `stone`/`oak_planks` 배치·`applyPhysics` 비교·재시작 영속 보존, 2단계 정상 종료 체크포인트·오프라인 변조·0변경 포함 `SIGKILL` 무효화)를 실증 통과하고 [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)을 **`채택`** 으로 승격했다. 전체 `bridge-ledger`, 종결 펜싱·소유권 원장, `@voxelmind/minecraft-adapter` 및 CLI 통합은 M3 04~12단계 대상이다.
- **M3 04/12 실제 세계 식별 및 관찰 엔진 완료 (2026-12-21, `PASS` — 05단계 `GO`)**:
  - 상세 검증 증거·규모별 측정·256 KiB 경계·BlockState 확장성은 [M3_WORLD_OBSERVATION_VERIFICATION.md](M3_WORLD_OBSERVATION_VERIFICATION.md)에 기록했다. `integrations/minecraft-paper-plugin/`에 `WorldIdentityService`·`RegionReader`·`EvidenceSigner`와 인증된 제품용 읽기 전용 모드(`mode=read-only`: `bridge.handshake`, `bridge.health`, `world.readRegion`; PoC 및 쓰기 메서드 전면 차단)를 구현하고, JUnit 5(28건) 및 실제 격리 Paper `1.21.11` Build `133` 복제본(블록 쓰기 `0회`) 대상 Node 통합 테스트(`tests/minecraft-world-observation.integration.mjs`, 2회 연속 통과)에서 100/4,096셀 단일 틱 스캔, 음수 `floorDiv`·4청크·인접 4분할 비교(누락·중복 0건), TS 정규 SHA-256 및 `mcobs-v2` HMAC 교차 검증, 영속 단조 `causalSeq`, 1~4,096셀 응답 바이트·지연·틱 점유 측정, 월드 이름 변경 보존·교체 거절 및 256 KiB 초과 잘림 금지를 검증했다. 조건부 쓰기·원장·종결·소유권·`@voxelmind/minecraft-adapter`·CLI 통합은 M3 05~12단계 대상이다.
- **M3 05/12 실제 Minecraft 조건부 블록 변경 및 단독 편집 보호 완료 (2026-12-21, `PASS` — 06단계 `GO`)**:
  - 상세 검증 증거·장애 주입·성능 측정·외부 편집 보호 한계는 [M3_CONDITIONAL_WRITE_VERIFICATION.md](M3_CONDITIONAL_WRITE_VERIFICATION.md)에 기록했다. `integrations/minecraft-paper-plugin/`에 `ConditionalBlockWriter`·`BlockMutationValidator`·`BlockMutationResult`·`ExclusiveEditingGuard`와 opt-in `mode=conditional-write`(`productWriteReady: false` 정직 보고, 기존 `read-only`·`poc-03`·`bootstrap-only` 무회귀 보존)를 구현하고, JUnit 5(39건) 및 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/write-05/`) 통합 테스트(`tests/minecraft-conditional-write.integration.mjs`)에서 Paper 메인 스레드 11단계 원자적 조건부 쓰기, 무지지 `stone`/`oak_planks`, 13개 음수·청크 경계 좌표, `minY`/`maxY-1`, 원점·청크 경계 동시 경쟁, 다중 구역·다중 청크 격리, 콘솔 `/setblock`·오프라인 변조·타 플러그인·`SIGKILL` 오염 잠금(이후 쓰기 `0회`), 응답 유실 `UNKNOWN`(자동 재발행 `0회`), 04단계 관찰 및 M2 385건 무회귀를 검증했다. 영속 `bridge-ledger.log`·`world.resolveWrite` 종결 증거·영속 `OwnershipLedger`/`RecoveryGuard`·`@voxelmind/minecraft-adapter`·CLI 통합은 M3 06~12단계 대상이다.
- **M3 06/12 쓰기 종결(`resolveWrite`) 및 변경 소유권(`verifyOwnership` / `RecoveryGuard`) 완료 (2026-12-21, `PASS` — 07단계 `GO`)**:
  - 상세 검증 증거·15지점 `SIGKILL` 매트릭스·이중 저장소 크래시 구간 분석·합성 원장 확장성 측정은 [M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md](M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md)에 기록했다. `integrations/minecraft-paper-plugin/`에 `BridgeLedger`(`bridge-ledger.log` SHA-256 `fsync` WAL), `SessionFenceStore`(`session-fence.json`), `OwnershipLedger`(`ownership-ledger.log`), `EvidenceSigner`(`mccls-v2`/`mcown-v2`), `DurableWriteCoordinator` 및 `mode=bridge-v1`(`productWriteReady: false` 유지, 02~05단계 모드 무회귀 보존)을 구현하고, JUnit 5(48건) 및 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/ledger-06/`) 통합 테스트(`tests/minecraft-write-resolution-ownership.integration.mjs`, `tests/minecraft-sigkill-crash-matrix.integration.mjs`)에서 Java↔TS `validateClosedWrite`/`mccls-v2` 상호운용, `causalSeq` 인과 순서, 구 세션 강제 종료·영속 펜싱·툼스톤 지연 적용 0회, `world.verifyOwnership`·원자적 `RecoveryGuard` 복구, 동일 `BlockId` 외부 편집 보호(쓰기 0회), 원장 손상 Fail-Closed(거짓 `CLOSED` 0건), 15개 크래시 지점 복원(자동 재발행 0회) 및 04~05단계·M2 385건 무회귀를 검증했다. TypeScript `@voxelmind/minecraft-adapter`·CLI 통합·기준 집 끝단 건축·복구·성능 확정은 M3 07~12단계 대상이다.
- **M3 07/12 TypeScript Minecraft `WorldPort` 어댑터 구현 및 실제 서버 적합성 검증 완료 (2026-12-21, `PASS` — 08단계 `GO`)**:
  - 상세 검증 증거·`WorldPort` 매핑·`WORLD_PORT_CONFORMANCE_CASES` 5/5 양측 결과·`SIGKILL` `FileJournal` 격리 해제·256 KiB 실측치는 [M3_MINECRAFT_ADAPTER_VERIFICATION.md](M3_MINECRAFT_ADAPTER_VERIFICATION.md)에 기록했다. 독립 제품 패키지 `packages/minecraft-adapter/`(`@voxelmind/minecraft-adapter`, 런타임 `dependencies`: `@voxelmind/shared` 단독, `@voxelmind/test-support` 제품 의존 0건)에 `MinecraftWorldAdapter implements WorldPort`와 `mcobs-v2`/`mccls-v2` 검증기 팩토리를 구현하고(`productWriteReady: false` 유지, 기존 M2 계약 무수정), Vitest 4파일 19건 및 실제 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/adapter-07/`) 통합 테스트(`tests/minecraft-adapter.integration.mjs`)에서 `WORLD_PORT_CONFORMANCE_CASES` 5/5, 1/100/4,096셀 관찰(`196,097 B / 262,144 B`), 동기 `WriteDispatch`, `SIGKILL` → `UNKNOWN`(재발행 0회) → 토큰 회전 재접속 → `resolve()` `mccls-v2` → `FileJournal` 원자 격리 해제, 동일 `BlockId` 외부 편집 보호, 타 서버 재접속 `FORBIDDEN`, 비밀정보 노출 0건 및 Java 48건·04~06단계·루트 11개 패키지 전체 회귀 통과를 검증했다. `apps/cli --profile minecraft` 통합·실제 기준 집 건축·복구·성능 확정은 M3 08~12단계 대상이다.
- **M3 08/12 실제 Minecraft 어댑터와 로컬 작업 서비스 및 CLI 통합 완료 (2026-12-21, `PASS` — 09단계 `GO`)**:
  - 상세 검증 증거·잠금-선행-핸드셰이크·동적 `ActiveExecutionScope`/`ActiveRecoveryVerificationScope`·`productWriteReady` 조건·3터미널 실행 가이드는 [M3_CLI_INTEGRATION_VERIFICATION.md](M3_CLI_INTEGRATION_VERIFICATION.md)에 기록했다. `apps/cli/src/minecraft/`(`0600` 설정 파일 로더·`createMinecraftServiceHost`), `packages/shared`(선택 `profile`/`llmMode`/`minecraftBridge` IPC 상태), `packages/agent-core`(동적 실행·복구 문맥 훅), `packages/minecraft-adapter`(`requireDynamicExecutionContext=true`·`cliApprovalIntegrated`)를 구현하고, 신규 Vitest 7건 및 실제 4프로세스 격리 Paper `1.21.11` Build `133` + CLI 통합(`tests/minecraft-cli-integration.integration.mjs`)에서 미기동 `WORLD_UNAVAILABLE`(시뮬레이션 대체 0), 중복 서비스 `BUSY`(브리지 핸드셰이크 0), 80블록 집 미리보기·취소(쓰기 0), 제한 2블록 승인·실행·복구·대조, 서비스/Paper 재시작·토큰 회전 재접속, 독립 `simulation` 회귀, 비밀정보 노출 0건 및 Java 48건·TS 11패키지 89파일 411건 무캐시 2회 연속 통과를 검증했다. 실제 기준 집 80블록 건축(`AT-01~03`)·장애 복구 종합(`AT-04/05/10`)·성능 확정은 M3 09~12단계 대상이다.
- **M3 09/12 실제 Minecraft 기준 집 자동 건축 및 `AT-01~03` 통합 검증 완료 (2026-12-22, `PASS` — 10단계 `GO`)**:
  - 상세 검증 증거·사전/사후 Snapshot·재시작 영속 보존·`AT-01~03` 세부 판정표·단계별 성능 기준선·대규모 건축 확장성 검토는 [M3_REFERENCE_HOUSE_VERIFICATION.md](M3_REFERENCE_HOUSE_VERIFICATION.md), 재현 절차 및 안전 관찰 복제본 가이드는 [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md)에 기록했다.
  - 전용 격리 Paper `1.21.11` Build `133` 서버(`.local-mc-test/build-09/`, `127.0.0.1:25573`, `build09_world`)에서 기존 VoxelMind CLI·로컬 작업 서비스(`--profile minecraft`, `llmMode=simulation`) 제품 경로와 명시적 사용자 승인을 거쳐 5×4×5 기준 집 **80블록(`stone` 25 + `oak_planks` 55, `y=3` 무지지 지붕 포함)·명시 공기 20셀·전체 100셀 `COMPLETED`**(`task-f6a65a55-8`, 실행 `4,236 ms` / CLI `4,348 ms`, `19.32 blocks/sec`, 승인 전 쓰기 `0회`, 인접 548셀 변경 `0건`, 중복/자동 재발행 `0회`) 및 **Paper·로컬 서비스 정상 재시작 후 100/100셀 동일 `snapshotHash` 영속 보존**(`causalSeq` `87→89`)을 실증했다.
  - 신규 Vitest 스위트(`apps/cli/test/minecraft-reference-house-at01-03.test.ts` 8건)와 실서버 통합 스위트(`tests/minecraft-reference-house-readonly.integration.mjs`, `tests/minecraft-reference-house-at01-extra.integration.mjs`)로 `AT-01`(사전 일치 블록·출입구 변조·최종 읽기 실패 7종), `AT-02`(16종 입력·정책 위반, 쓰기 `0회`), `AT-03`(14종 승인·가상 단조 시계 만료·재검증·멱등 재요청), 청크 경계 교차 4청크 기준 집 건축 및 인접 구역 비간섭, 기존 Java 48건·TS 11패키지 무캐시 2회 연속 회귀 통과를 확인했다. 종합 장애·복구(`AT-04/05/10`)와 정식 성능 벤치마크·M3 최종 감사는 M3 10~12단계 대상이다.
- **M3 10/12 실제 Minecraft 장애·취소·재시작·격리 및 제한된 복구 통합 검증 완료 (2026-12-22, `PASS` — 11단계 `GO`)**:
  - 상세 검증 증거·`AT-04/05/10` 세부 판정표·성능 참고 기준선·대규모 건축 확장성 검토는 [M3_FAULT_RECOVERY_VERIFICATION.md](M3_FAULT_RECOVERY_VERIFICATION.md), 전체 크래시 지점별 결과 및 재현 절차는 [M3_CRASH_MATRIX.md](M3_CRASH_MATRIX.md)에 기록했다.
  - 기존 09단계 데모 원본(`.local-mc-test/build-09/`)을 SHA-256 100% 무변경 보존한 상태에서 전용 격리 환경(`.local-mc-test/fault-10/`, 포트 `25576~25586`)을 구축하고, 실 Paper 80블록 건축(`4,316 ms`) → 별도 RECOVERY 승인 → 80블록 엄격 역순 복구(`4,227 ms`, 외곽 548셀 무변경, 소유권 80건 발급·소비, 재시작 영속 보존), 전 구간 취소 및 4청크 교차 부분 건축·분할 복구, 로컬 서비스 `SIGKILL` 8지점, Paper JVM `SIGKILL` 4지점(`bridge-ledger.log` fsync vs 비동기 `.mca` 불일치 실증 포함), 양측 동시 `SIGKILL`(서비스 선기동 `WORLD_UNAVAILABLE` Fail-Closed), 테스트 UDS 프록시 응답 드롭 `UNKNOWN`→재시작 격리→`reconcile` 원자 해제→구 세션 재전송 `FORBIDDEN`, 동일 `BlockId` 외부 편집 보호(실 Paper 전역 보호 + Vitest 개별 좌표 `OWNERSHIP_UNPROVEN`/`WORLD_CONFLICT` 제외) 및 원장 I/O·손상 장애를 검증했다.
  - 신규 Vitest 5건(`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`), 실 Paper 통합 스위트 4종 + 결정적 크래시 워커, Java 48건 및 루트 TS 11패키지 91파일 424건 무캐시 2회 연속 통과를 확인했다. 정식 성능 벤치마크 및 M3 최종 감사는 M3 11~12단계 대상이다.
- **M3 11/12 실제 Minecraft 성능 벤치마크, 병목 분석 및 지원 규모 확정 완료 (2026-12-22, `PASS` — 12단계 `GO`)**:
  - 상세 실측 결과·21단계 분해·TPS/MSPT·메모리/GC·256 KiB 분석·M6~M12 장기 추정·재현 명령은 [M3_PERFORMANCE_BENCHMARK.md](M3_PERFORMANCE_BENCHMARK.md), 계층별 지원 한도 판정은 [M3_SUPPORTED_LIMITS.md](M3_SUPPORTED_LIMITS.md), 시각화 SVG·JSON·CSV는 `docs/assets/m3-performance/`에 기록했다.
  - 기존 `.local-mc-test/build-09/` 및 `.local-mc-test/fault-10/`을 SHA-256 100% 보존한 상태에서 전용 격리 환경(`.local-mc-test/benchmark-11/`, 포트 `25590~25593`)과 명시적 승인 후 실 Paper 벤치마크(`tests/minecraft-performance-benchmark.integration.mjs`)를 단독 실행해 **80블록 기준 집 5/5회(`4.08~4.11 s`, `19.58 blk/s`, 100% 1틱/블록, 예산 `3.43%`) + 80블록 역순 복구 5/5회(`4.08~4.09 s`, `19.59 blk/s`; 단 `prepareRecovery` 80회 `verifyOwnership` `4.06 s`)**, **256블록 5/5회(`12.93~25.75 s`, `15.44 blk/s`, 예산 `21.46%`)**, **512블록 5/5회(`25.72~52.13 s`, `12.07 blk/s`, 예산 `43.44%`, 최대 단일 호출 `119.98 ms`)**, **1~4,096셀 관찰 11종(음수 4,096셀 `251,749 B` = 256 KiB의 `96.03%`)**, **합성 `FileJournal` 냉간 재생(10k `176 ms`, 50k `1.71 s`)**을 실측하고, 신규 Vitest 4건(`apps/cli/test/minecraft-benchmark-metrics.test.ts`, `AT-08` 10초 타임아웃 및 `>256 KiB` 거절 포함) 및 Java 48건·루트 TS 11패키지 92파일 428건 무캐시 2회 연속 통과를 확인했다.
- **M3 12/12 최종 통합 검증 및 완료 판정 (2026-12-22): 충족 (`PASS`, M4 준비 `GO` — `Q-02` 확정 조건부).** 상세 감사 증거·공식 완료 조건 및 인수 테스트 추적표·안전 계약 감사·11단계 성능 독립 재검산·M4 및 M6~M12 확장성 평가는 [M3 최종 검증 보고서](M3_VERIFICATION.md), 재현 가능한 실제 CLI 실행 가이드 및 마스킹 데모 로그는 [M3 실제 CLI 데모](M3_CLI_DEMO.md)에 기록했다.
  - **구현 완료 모듈**: TypeScript 11개 패키지(`@voxelmind/minecraft-adapter` 및 `apps/cli --profile minecraft` 추가, `@voxelmind/test-support` 제품 의존 `0건`, 핵심 엔진 Minecraft 의존 `0건`) + 독립 Java 21 모듈 `integrations/minecraft-paper-plugin/` (`VoxelMindBridge` v0.1.0 `mode=bridge-v1`).
  - **실제 Paper 최종 CLI 데모 (`.local-mc-test/final-12/`)**: 5×4×5 기준 집 80블록 건축(`task-d31ed4de-15`, `4,361.71 ms`, 100/100셀 일치, 외곽 548셀 0변경) → 서비스·Paper 정상 재시작 영속 보존(`snapshotHash` 일치, `causalSeq` `88→92`, 추가 쓰기 `0 B`) → 별도 승인 80블록 역순 복구(`task-d31ed4de-187`, `4,324.81 ms`, 최초 공기 `snapshotHash` 100% 복원, 외곽 548셀 0변경) 완주 및 기존 `.local-mc-test/{build-09,fault-10,benchmark-11}/`·`docs/assets/*` SHA-256 100% 보존 확인.
  - **품질 검증 증거**: Java `./gradlew clean build --offline --no-daemon` (13 스위트 · 48건) 및 루트 `TURBO_FORCE=true pnpm build/typecheck/test` + `pnpm lint` + `pnpm format:check` 2회 연속 무캐시 통과(11개 패키지 · 92개 파일 · 428건 통과, 실패/skip `0건`).
  - **남은 제한**: 실제 LLM API 연동(M4, `Q-02`), MCP 서버(M5), 방향성 `BlockState`·팔레트 관찰 압축·프로젝트 분할 시공·원장 아카이브(M6~M7)는 후속 마일스톤 범위로 유지한다.

### M4 — 실제 LLM 연동

- Q-02를 해소하고 공급자·모델·전송 데이터·금액 한도와 토큰 집계를 기록한다.
- 구조화된 설계 출력, 잘못된 응답 처리, 취소·시간 초과·사용량 불명 사례를 검증한다.
- 최종 모델 요청의 토큰을 측정하고 압축 상태와 8,000토큰 잠정값의 적합성을 검증한다.
- 크기·재료·출입구가 다른 최소 3개 대표 요청에 필수 속성을 사전 정의해 설계의 목표 충족을 검사한다.
- 모호한 요청·범위 밖 요청의 쓰기 0회와 설명을 확인하고 목표 해석 성공률과 비용을 측정한다.
- 완료 증거: 고정 입력의 수용 기준 및 예산 강제 검증, 자연어부터 최종 평가까지 데모.
- 의존성: M3 검증 완료. 모의 CLI → 실제 Minecraft → 실제 LLM → MCP의 인수 순서를 유지한다.
- **M4 01 / 01-B AI 공급자 보완 조사, `Q-02` 준비 및 아키텍처 설계 완료 (2026-12-23 최종 재검증, `PASS`)**:
  - 산출물: [M4 기술 조사 및 아키텍처 설계서](M4_TECHNICAL_REVIEW.md), [AI 공급자 비교](M4_PROVIDER_COMPARISON.md), [API 비용 분석](M4_COST_ANALYSIS.md), [Q-02 최종 의사결정서](M4_Q02_DECISIONS.md), [자연어 평가 계획](M4_EVALUATION_PLAN.md), [M4 12단계 구현 계획](M4_PLAN.md), 채택 ADR [0012](adr/0012-llm-provider-architecture.md)~[0016](adr/0016-model-selection-version-pinning-and-provider-switching.md).
  - **01-B 보완 반영**: 2026-12-23 기준 지원 종료·자동 라우팅·신규 접근 제한 모델(`gpt-5*`, `gpt-4.1*`, `gemini-2.5-*`)을 추천에서 제외하고 최신 활성 모델(`gpt-6-luna`/`6.1-terra`, `gemini-3.5-flash-lite`/`3.1-flash-lite`[2027-05-07 종료 예정], `claude-haiku-5-5`/`sonnet-5-6`) 기준으로 비교·캐시 쓰기 과금·비용·`8,000`토큰 7종 형상 복잡도·`design-wire-v1` 15대 안전 불변 조건·종료/자동 라우팅 Fail-Closed 정책을 갱신했다.
- **M4 02/12 `Q-02` 최종 결정, 설계 검토 및 `ADR-0012~0016` 채택 완료 (2026-12-23, `PASS` — M4 03단계 `GO`, 제품 구현·실제 API 호출 전)**:
  - **사용자 확정 (`Q-02` 19개 항목)**: 기본 공급자 **OpenAI**, 기본 모델 **`gpt-6-luna`**(초기 1공급자·1모델, 고품질 후보 `gpt-6.1-terra`, 향후 예비 Anthropic/Google Paid, 로컬 향후 선택), 모델 자동 전환 금지, 작업당 `8,000`토큰 잠정 유지(M4 04·10 실측 검증) / 최대 2회 호출 / 재시도 1회 / SDK `maxRetries: 0`, 보수형 비용 상한(요청 `$0.01` / 작업 `$0.02` / UTC 일 `$0.50` / UTC 월 `$5.00` / M4 테스트 누적 `$1.00`, 테스트 비용 일·월 포함, 정수 `micro-USD` 올림), 최소 데이터·상대 좌표·`goal` 민감정보 로컬 차단·원격 토큰 카운트 API 동의 선행, 서비스 전용 `0600` 키 파일 우선, 공식 고정 버전 우선·응답 `model` 검증·모델 변경 후 24종 재평가.
  - **ADR 채택**: [ADR-0012](adr/0012-llm-provider-architecture.md)~[ADR-0016](adr/0016-model-selection-version-pinning-and-provider-switching.md) 전원 안전성 감사 보완 후 **`채택`** 승격.
  - **진행 구분**: 본 단계는 설계 정책 확정이며 유료 API 호출·외부 데이터 전송·Minecraft 세계 변경 승인이 아니다. 실제 AI SDK 설치·제품 구현은 M4 03~09단계(오프라인), 실제 API 실증은 별도 동의·키 설정 후 M4 10~11단계에서 진행한다.
- **M4 03/12 공급자 설정·비밀정보 관리 완료 (2026-12-23, `PASS`, M4 04단계 `GO`)**
  - `@voxelmind/llm-provider`를 `shared` 단독 의존으로 활성화했다. 신뢰 설정·키 파일, 동의 재확인, 민감정보 차단과 마스킹, 모델 수명주기·단가·응답 검증을 구현했다.
  - [M4 계획의 패키지별 검증 기록](M4_PLAN.md)에 TS 12패키지 94파일 446건(기존 428 + 신규 18), Java 13스위트 48건 통과를 기록했다. 실제 API 전송·Minecraft 실행 없이 검증했다. 토큰 집계와 비용 예약·원장은 M4 04 범위다.
- **M4 04/12 오프라인 토큰·비용 예산 완료 (2026-12-23, `PASS`, M4 05단계 `GO`)**
  - 합성 입력 측정, 정수 μUSD 계산, 영속 원장, 동시 예약과 장애 복원을 구현했다. [검증 보고서](M4_OFFLINE_BUDGET.md)에 평가 24종·형상 7종·밀집 상태 1종 및 TS 12패키지 96파일 466건 통과를 기록했다. 공식 모델 인코딩과 과금 상한은 미확인 상태로 실호출은 차단한다.
- **M4 05/12 구조화 설계 및 확장기 완료 (2026-12-23, `PASS`, M4 06단계 `GO`)**
  - 상대 좌표 직렬화, `design-wire-v1`의 네 명령, 닫힌 스키마, 로컬 검증과 결정론적 확장을 구현했다. [검증 보고서](M4_WIRE_VERIFICATION.md)에 합성 대표 3종, 32행 토큰 비교, TS 12패키지 98파일 485건 통과를 기록했다. 실제 모델 호출은 차단된 상태다.

- **M4 06/12 OpenAI SDK 모의 통합 완료 (2026-12-23, `PASS`, M4 07단계 `GO`)**
  - 공식 SDK의 메모리 전송, 전송용 스키마, 요청 격리와 보수 정산 경계를 확인했다. [검증 보고서](M4_OPENAI_VERIFICATION.md)에 32행 비교와 TS 12패키지 100파일 506건을 기록했다. 실제 공급자 호출은 계속 차단한다.

- **M4 07/12 응답·오류·취소·재시도 검증 완료 (2026-12-23, `PASS`, M4 08단계 `GO`)**
  - [장애 주입 검증](M4_ERROR_VERIFICATION.md)에서 공식 SDK의 오류 변환, 32종 장애, 사용량 확인에 따른 재시도와 영속 정산, 동시 요청 격리를 확인했다. 실제 AI 전송은 계속 차단하며 서비스 통합은 08단계 범위다.

- **M4 08/12 DesignEngine 및 TaskService 모의 통합 완료 (2026-12-23, `PASS`, M4 09단계 `GO`)**
  - [서비스 통합 검증](M4_SERVICE_INTEGRATION.md)에서 작업별 발행·사용량 집계, 비용 원장 복원과 감사, 동의 및 취소 경쟁을 확인했다. 모의 세계에서 대표 4건을 별도 승인 후 실행해 80·168·76·55개를 변경하고 모든 목표 셀을 검증했다.

- **M4 09/12 CLI 모델 설정·전송 동의·비용 조회 완료 (2026-12-23, `PASS`)**
  - [CLI 검증](M4_CLI_INTEGRATION.md)에서 독립 프로필, 동의 저장·철회, 인증된 원장 조회와 합성 응답 기반 승인·실행을 확인했다. M4 10의 실제 호출은 별도 승인 전까지 차단한다.

- **M4 10-A 오프라인 평가 준비 완료 (2026-12-24, `PASS`)**
  - [공식 24종 모의 평가](M4_EVALUATION_DRY_RUN.md)에서 72개 사례와 별도 결함 주입을 검증했다. [실증 조건](M4_LIVE_API_READINESS.md) 충족 전까지 10-B는 `NO-GO`이며 10단계와 11단계 진입 조건은 유지한다.

- **M4 10-B1 오프라인 정상화 (2026-12-24)**
  - [계약 검토](M4_EVALUATION_CONTRACT_REVIEW.md)와 [평가 기록](M4_EVALUATION_DRY_RUN.md)에서 합성 원장 시계 격리, S04 근거 확인 및 추가 질문의 CLI 전달을 검증했다. 평가 기준 변경은 Proposed이며 후속 오프라인 작업만 가능하다.

- **M4 10-B2 오프라인 검증 (2026-12-24)**
  - [계수·생성 호출 안전 경로](M4_LIVE_CALL_SAFETY.md)를 합성 승인과 메모리 전송으로 검증했다. 실제 실증과 M4 11 진입은 계속 차단한다.

- **M4 10-B3 오프라인 검증 (2026-12-24)**
  - [공식 자료](M4_PROVIDER_EVIDENCE.md)와 [승인원·원장 복원](M4_APPROVAL_AUTHORITY.md)을 확인했다. [실증 계획안](M4_LIVE_EVALUATION_PLAN.md)은 미승인이다. M4 10은 미완료이며 M4 11 진입은 차단한다.

### M5 — MCP 연결과 첫 제품 검증

- 진입 조건: 최소 한 호스트에서 신뢰할 수 있는 사용자 확인을 서비스의 승인 경계로 전달 가능함을 검증한다.
- 호스트의 사용자 확인을 승인 저장 경계에 연결하고 동일 TaskService를 도구로 노출한다.
- 승인 위조·재사용, 권한 없는 실행·조회·취소와 중복 호출을 검증한다.
- 지원 환경과 제한, 설치·실행·복구 방법을 README에 기록한다.
- 완료 증거: CLI와 MCP에서 같은 계약·수용 기준을 통과하고 S-01~05의 결과를 보존.
- 의존성: M2~M4와 신뢰 가능한 호스트 승인 연동. 미지원 호스트에는 읽기·미리보기만 제공.

## 4. 첫 제품 완료 게이트

- FR-01~12, NFR-01~08과 AT-01~11을 구현과 증거에 연결한다.
- 실제 지원 환경과 한도를 문서화하고 모의 테스트·실제 연동 검증을 분리하여 보고한다.
- 부분 변경·취소·결과 불명·복구 충돌을 실제로 재현한다.
- 실행 좌표뿐 아니라 이미 일치한 블록·명시된 공기까지 설계 target 전체를 검사한다.
- 최종 읽기 실패는 완료 금지이며 목표 해석 품질과 실행 정확성을 별도로 평가한다.
- 빌드·타입 검사·린트·테스트가 의미 있는 대상에서 통과한다.
- 미해결 결함과 복구 제한을 공개하고 성공하지 않은 결과를 성공으로 표시하지 않는다.

이후 이동·채집·지속 메모리·다중 에이전트·추가 플랫폼은 별도 요구사항과 ADR에서 다룬다.

<a id="large-builds"></a>

## 5. M6~M12 — 대규모 건축 자동화 (계획)

**최종 사용자 시나리오** — “경복궁을 만들어줘”라는 요청에서 출발해 자료를 조사하고 부지·축척·시대와 복원 범위를 제안한다. 사용자는 미리보기에서 추정 부분과 변경 범위를 검토한다. 승인한 설계에 따라 구역별로 시공하고, 검증 결과와 미완성 구역을 지도에 표시한다.

M5까지의 첫 제품 완료 기준은 유지한다. 아래 항목은 후속 개발 목표다. 전체 건축물은 여러 작업을 묶은 프로젝트로 관리한다. 개별 작업의 한도·승인·시간·격리·복구 규칙을 유지하며, 승인 단위나 데이터 계약을 바꾸려면 먼저 요구사항과 ADR을 갱신하고 회귀 검증한다.

### M6 — 재사용 가능한 건축 부재와 설계 언어

- 기단·기둥·벽·문·지붕을 치수, 재료, 방향, 반복, 대칭으로 기술한다. 버전을 명시한 설계를 검증한 뒤 엔진이 블록 목표와 명시 공기를 결정적으로 계산한다.
- 지역 좌표를 세계 좌표로 변환하고 방향성 블록의 상태, 지지 조건과 배치 순서를 검증한다. 지원하지 않는 재료·상태는 미리보기에서 알리고 임의 치환하지 않는다.
- **완료 증거** — 전통 문루 한 동을 회전·대칭·재배치해도 출입구와 지붕의 연결이 유지된다. 동일 입력 10회 재생성 결과가 일치하고 충돌·미지원 상태는 쓰기 전에 탐지된다.

### M7 — 대규모 프로젝트 분할 시공과 재개

- 전체 배치도를 건물·구역·작업으로 분할하고 기단 → 골조 → 지붕처럼 선행 작업을 기록한다. 청크 경계의 중복 변경·빈틈·상충하는 공기 목표를 실행 전에 검출한다.
- 설계 버전과 구역별 계획 해시, 승인, 진행 상태, 비용, 검증 및 복구 증거를 연결한다. 같은 세계의 쓰기는 직렬화한다. 중단 후 저널과 실제 세계를 대조하고 유효한 승인 범위에서만 남은 작업을 진행한다.
- **완료 증거** — 한 작업 한도를 넘는 전각과 담장을 여러 청크에 걸쳐 시공한다. 구역 경계에서 취소·강제 종료·외부 변경을 주입해 중복 발행 0회, 미확인 쓰기 격리, 전체 목표의 누락·충돌 0건을 확인한다.

### M8 — 사진·평면도·지도 기반 설계

- 사용자가 제공한 자료에서 기준점, 축척, 방위, 외곽선, 높이와 반복 패턴을 추출해 M6 설계로 변환한다. 근거가 부족한 치수는 추정치로 분리하고 사용자가 수정할 수 있게 한다.
- **완료 증거** — 정답 치수가 있는 도면과 다른 시점의 사진으로 같은 건물을 설계한다. 사전에 정한 위치·높이 오차 기준과 비교하고 자료 충돌·누락을 표시한다.

### M9 — 실존 건축물 조사와 복원 범위 관리

- 명칭만으로 조사할 때 자료의 출처·시점·이용 조건과 설계 요소별 근거를 기록한다. 서로 다른 시대의 배치, 확인되지 않은 내부, 창작 보완을 구분한다. 외부 자료는 실행 권한을 갖지 않는다.
- **완료 증거** — 경복궁의 광화문·흥례문·근정전·경회루를 포함한 배치 초안을 만들고, 주요 축선과 건물별 치수의 근거까지 추적한다. 상충하는 자료는 선택 이유 또는 미결정 상태를 남긴다.

### M10 — 3D 미리보기와 부분 편집

- 전체 부지와 개별 부재를 확대·단면·구역별로 검토한다. 기존 지형, 보존할 구조물, 변경·제외 영역, 예상 블록 수와 시공 순서를 보여 준다. 편집 시 영향받는 구역과 의존 작업을 다시 계획한다.
- **완료 증거** — 지붕 높이를 수정해 변경 전후 차이를 확인한다. 미리보기의 승인 대상과 저장 계획이 일치하고 변경된 계획에 이전 승인을 사용할 수 없다.

### M11 — 자동 품질 평가와 수정 계획

- 실제 관찰과 승인 목표의 일치 여부를 먼저 판정한다. 별도로 설계의 비례·대칭·통행성·참고 자료 일치도를 평가한다. 수정 횟수·시간·비용을 제한하고 변경이 필요한 경우 별도 계획을 제시한다.
- **완료 증거** — 끊긴 담장, 막힌 출입구, 비대칭 지붕을 재현해 위치와 수정안을 제시한다. 승인 전 수정 쓰기는 0회이며 예산 소진·외부 변경·확인 불가 상태에서 안전하게 멈춘다.

### M12 — 경복궁 규모 통합 실증

- M6~M11을 연결해 자연어 요청부터 자료 조사, 전체 배치, 미리보기, 승인, 분할 시공, 재관찰, 보완 및 결과 보고까지 실제 Minecraft에서 실행한다.
- **착수 기준** — 기준 시대, 축척, 부지 경계, 전각·담장·문·연못·조경·내부 포함 목록과 제외 목록, 허용 오차, 자원 예산을 사전 확정한다. 일부 전각만 구현한 시범과 전체 범위 실증을 구분한다.
- **완료 증거** — 승인 범위 전체의 명시 공기와 기존 일치 블록까지 재검증한다. 누락·불일치·미확인·범위 밖 변경 0건, 중단 후 안전한 재개 및 제한된 복구를 실증한다. 설계 충실도와 실제 시공 정확성을 따로 보고하고 블록 수·구역 수·소요 시간·비용·최대 메모리·검증 시점을 공개한다.

<a id="multiplayer"></a>

## 6. 멀티플레이 확장 계획 (M4 05-B 제안)

[확장 아키텍처](MULTIPLAYER_ARCHITECTURE.md)와 [의존성 및 운영 검증](MULTIPLAYER_ROADMAP.md)을 함께 본다. 아래 고려사항은 기존 마일스톤의 목표·완료 판정에 영향을 주지 않는다. M13 이후는 개인 모드를 유지하는 미래 계획이다.

| 단계 | 이후 재작업을 줄이기 위한 설계 고려사항                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| M4   | 호출별 취소·응답을 분리하고 서비스가 비용과 동의의 주체를 연결한다. [06단계 조건](M4_PLAN.md#provider-schema) 참조 |
| M5   | 인증된 주체와 검증된 권한을 서비스까지 전달한다. MCP 입력의 사용자 ID를 신뢰하지 않는다.                           |
| M6   | 부재 원본과 개인별 스타일 설정을 분리한다.                                                                         |
| M7   | 분할 작업에 영향 범위와 의존 순서를 남겨 잠금과 대기열에 활용한다.                                                 |
| M8   | 이미지·도면의 원본, 파생물, 캐시를 사용자별로 분리할 수 있게 한다.                                                 |
| M9   | 공유 자료의 출처·이용 조건에 프로젝트 접근 권한을 연결한다.                                                        |
| M10  | 미리보기 세션을 사용자와 계획 버전에 묶는다.                                                                       |
| M11  | 작업별 평가 결과 열람과 수정 계획 승인 권한을 구분한다.                                                            |
| M12  | 궁궐의 전각별 담당자·예산·인계 기록을 나중에 연결할 수 있게 한다.                                                  |

**다중 사용자 유료 호출 선행 조건**은 M13부터 적용한다. 인증과 계정 접근 통제, 주체별 동의, 서버·사용자·해당 프로젝트·작업 상한의 원자적 예약, 빈도 제한, 중복 방지와 재시작 후 불명 비용 유지가 검증되기 전에는 유료 경로를 닫는다. M18 이전에 개방하려면 ADR-0021 검토·채택과 해당 검증을 앞당기고 별도 승인을 받는다.

### M13 — 멀티플레이 인증 및 사용자 관리

- **목표** 접속자가 바뀌어도 작업과 개인 기록의 소유자를 유지한다.
- **선행 조건** M12 실증과 ADR-0017 검토·채택
- **주요 기능** 서버 세션 인증, UUID 연결·해지, 작업별 접근 검사, 탈퇴와 감사
- **예상 영향 패키지** agent-core, shared, journal-store, minecraft-adapter
- **필수 안전 조건** 로컬 UID를 자동 연결하지 않는다. 비용 보호 검증 전에는 모의 호출만 허용한다.
- **인수 테스트** 동명이인, 재접속, ID 대입, 연결 해지 후 과거 세션의 조회·복구를 검사한다.
- **완료 증거** 두 사용자 간 접근 거절 기록과 로컬 CLI 회귀 결과
- **다음 단계 진입 기준** 모든 진입점에서 같은 권한 판정과 세션 폐기를 재현한다.
- **미해결 결정** 신뢰할 인증 서버와 계정 복구 담당자

### M14 — 개인 부지 및 영역 권한 관리

- **목표** 세계 안에서 주체별 건축 경계를 보장한다.
- **선행 조건** M13 신원 연결과 ADR-0018 채택
- **주요 기능** 부지 생성·양도, 역할, 경계 검사, 권한 버전 관리
- **예상 영향 패키지** agent-core, world-engine, journal-store, build-engine
- **필수 안전 조건** 모든 변경·복구 셀을 검사하고 세계 잠금을 유지한다.
- **인수 테스트** 겹친 부지 생성 경쟁, 한 셀 이탈, 승인 후 양도, 실행 중 철회를 시험한다.
- **완료 증거** 경계별 허용·거절표와 중단 후 재관찰 기록
- **다음 단계 진입 기준** 이전 권한으로 새 발행이 없고 기존 증거가 보존된다.
- **미해결 결정** 기본 면적, 높이, 유예 기간

### M15 — Minecraft 게임 내 AI 명령어 및 GUI

- **목표** 게임에서 모의 설계를 검토하고 승인한다.
- **선행 조건** M14 부지 판정과 인증된 명령 채널
- **주요 기능** 명령, 개인 미리보기, 일회용 승인, 진행·취소·사용량 화면
- **예상 영향 패키지** minecraft-adapter, agent-core, cli, 별도 게임 플러그인 후보
- **필수 안전 조건** TaskService를 공통 사용하고 승인과 실행을 구분한다. 원본 서버 접속을 열지 않는다.
- **인수 테스트** 다른 사용자 버튼, 만료된 화면, 이중 클릭, 연결 종료와 재접속을 시험한다.
- **완료 증거** CLI·MCP·게임의 동일 계획 해시와 거절 결과 대조표
- **다음 단계 진입 기준** 확정된 계획만 한 번 시작하며 세션 간 노출이 없다.
- **미해결 결정** 명령과 GUI의 기본 동선, 일시정지 계약

### M16 — 실시간 건축 관람 및 편집 보호

- **목표** 원본 보호를 유지하면서 진행을 관람한다.
- **선행 조건** M15 세션 격리와 ADR-0020 채택
- **주요 기능** 읽기 전용 복제, 순번 확인, 재동기화, 관람 권한 회수
- **예상 영향 패키지** minecraft-adapter, journal-store, Paper 브리지, 관람 플러그인 후보
- **필수 안전 조건** 단방향으로만 전달하고 복제본을 원본 검증에 쓰지 않는다.
- **인수 테스트** 누락·역순·재시작·관람자 편집·권한 철회를 주입한다.
- **완료 증거** 원본 보호 증거, 동기화 지연 분포, 재구축 전후 대조
- **다음 단계 진입 기준** 관람 장애가 원본 쓰기·복구 근거에 영향을 주지 않는다.
- **미해결 결정** 허용 지연, 동일 서버 실험 범위

### M17 — 다중 사용자 동시 건축 엔진

- **목표** 독립성이 입증된 작업만 병행한다.
- **선행 조건** M16 보호 증거, ADR-0019 채택과 세계 단위 직렬 대조군
- **주요 기능** 공정 대기열, 사용자·서버 상한, 영향 영역 잠금과 재시작 복원
- **예상 영향 패키지** world-lock, agent-core, build-engine, journal-store, minecraft-adapter
- **필수 안전 조건** UNKNOWN 재발행 금지, 영향 불명 시 세계 격리, 독립성 미입증 시 직렬 유지
- **인수 테스트** 경계 유체·피스톤, 플러그인 편집, 잠금 획득 중 취소, 발행 직후 장애를 시험한다.
- **완료 증거** 독립 작업의 실제 중첩 시간과 직렬 결과 대조, 충돌·기아·격리 기록
- **다음 단계 진입 기준** 안전한 병행 범위와 직렬 복귀가 재현돼야 완료한다. 직렬 성공만으로 통과시키지 않는다.
- **미해결 결정** 잠금 입도, 허용 물리 종류, 동시 실행 수

### M18 — 사용자별 AI 비용·사용량·관리자 정책

- **목표** 선행 비용 보호를 운영 규모로 확장한다.
- **선행 조건** M17 검증과 ADR-0021 채택, 최소 비용 보호 시험 통과
- **주요 기능** 사용량 화면, 프로젝트 보고, 관리자 한도 변경 이력, 불명 사용량 대사
- **예상 영향 패키지** agent-core, journal-store, llm-provider, cli
- **필수 안전 조건** 다중 계층 예약을 한 번에 확정하고 테스트 계정도 서버 상한에 포함한다.
- **인수 테스트** 잔액 경합, 자정·월말, 중복 응답, 정산 전 장애와 타인 계정 지정을 시험한다.
- **완료 증거** 계정별 원장과 서버 총액 대조, 재시작 전후 잔액과 거절 기록
- **다음 단계 진입 기준** 승인된 비용 귀속과 보수적 정산이 일치한다. 실제 유료 사용은 별도 결정한다.
- **미해결 결정** 키 운영 주체, 한도와 정산 시간대

### M19 — 공동 건축 및 건축물 공유

- **목표** 초대받은 참여자가 허용된 구역과 자료를 함께 쓴다.
- **선행 조건** M18 비용 귀속과 M12 분할 계획
- **주요 기능** 만료 초대, 담당 구역, 상대 설계 공유·가져오기, 공동 작업 이력
- **예상 영향 패키지** agent-core, design-engine, journal-store, minecraft-adapter
- **필수 안전 조건** 초대에 승인권·비용 계정을 묵시적으로 포함하지 않는다.
- **인수 테스트** 초대 재사용, 탈퇴, 비공개 원본 접근, 다른 부지 복사 후 옛 승인 재사용을 거절한다.
- **완료 증거** 참여자별 작업·승인·비용 연결표와 공유본 정보 검사
- **다음 단계 진입 기준** 공동 전각을 분리해 검증하고 담당자 탈퇴 시 안전하게 중단한다.
- **미해결 결정** 공유 라이선스, 공동 비용 부담 방식

### M20 — 멀티플레이 통합 검증 및 운영 환경 구축

- **목표** 여러 참여자의 궁궐 프로젝트와 개인 모드 운영을 함께 검증한다.
- **선행 조건** M13~M19 증거, 운영자와 복구 절차 확정
- **주요 기능** 부하 시험, 경보, 백업·복원, 배포 중단과 직렬 복귀 훈련
- **예상 영향 패키지** 전체 제품 패키지, Paper 브리지, 운영 도구 후보
- **필수 안전 조건** 개인 환경과 시험 세계 분리, 불명 쓰기·비용 보존, 독립적인 운영 승인
- **인수 테스트** 전각 병행 중 서버 장애·탈퇴·예산 고갈을 결합하고 개인 기준 집을 다시 검증한다.
- **완료 증거** 전각별 최종 대조, 격리 해소 근거, 비용 합계, 부하·복구 보고서와 운영 지침
- **운영 진입 기준** 검증된 인원·부하·세계 범위에 한해 운영자가 배포를 승인한다.
- **미해결 결정** 운영 규모, 복구 목표 시간, 보존 기간
