# VoxelMind

VoxelMind는 자연어로 받은 건축 요청을 블록 배치 계획으로 바꾸고, 사용자가 승인한 계획을 복셀 세계에서 실행·검증하는 AI 건축 엔진입니다. 첫 연동 대상은 Minecraft이며, 초기 목표는 지정한 영역 안에 작은 집을 짓는 작업을 요청부터 결과 확인까지 완성하는 것입니다.

## 어떻게 작동하나요?

> 지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.

1. **관찰과 설계** — 지정한 구역의 블록 상태를 읽고, 언어 모델이 사용자의 요청과 제약을 바탕으로 설계를 제안합니다.
2. **계획과 승인** — 엔진이 설계를 배치 계획으로 변환하고, 변경 영역·권한·작업량을 검사합니다. 사용자는 저장된 계획을 미리 보고 실행을 승인합니다.
3. **실행과 확인** — 엔진이 실행 시작을 기록한 뒤 세계 상태를 다시 읽습니다. 각 블록을 바꾸기 전에 쓰기 의도를 기록하고 실행 조건을 다시 확인합니다. 작업 후에는 이미 목표와 일치했던 블록과 비워야 할 공간까지 포함해 설계의 전체 목표 상태를 확인합니다.

쓰기 결과를 확인할 수 없으면 재전송을 금지하고, 서버 처리가 끝났다는 증거와 다시 관찰한 세계 상태를 저장할 때까지 해당 세계의 추가 변경을 차단하도록 설계했습니다. [실행 계약](docs/INTERFACES.md) · [보안 정책](docs/SECURITY.md)

## 현재 구현 상태 (M0 · M1 · M2 완료 · M3 11/12 진행 중)

현재 **M0(개발 기준선)**, **M1(공통 계약과 순수 계획·검증 엔진)**, **M2(서버 없는 전체 흐름과 로컬 작업 서비스·영속 파일 저널·OS 배타 잠금·승인·순차 실행·단조 예산/취소·전체 목표 최종 평가·사후 대조·ADR-0008 격리 해제·제한된 역순 복구·실행형 CLI 및 경량 시뮬레이션 프로파일·전체 통합 검증 01~12단계)**까지 최종 **`PASS`**로 완료되었으며, **M3(실제 Minecraft Paper `1.21.11` 연동) 01~11/12단계**(`ADR-0009~0011` 채택, Paper `VoxelMindBridge` `mode=bridge-v1`, TypeScript `@voxelmind/minecraft-adapter`, `apps/cli` `--profile minecraft` 로컬 작업 서비스 통합, 실제 Paper 서버 5×4×5 기준 집 80블록 자동 건축·100셀 최종 검증·재시작 보존 및 `AT-01~03`, 실제 Paper 장애·취소·`SIGKILL`·격리 해제·80블록 역순 복구 `AT-04/05/10`, **80·256·512블록 각 5회 반복 실측 및 80블록 복구 5회·관찰 256 KiB·병목 분석·지원 규모 확정**)까지 **`PASS`**로 완료되었습니다(M3 최종 통합 검증 및 M4 진입 판정은 M3 12단계 예정). 실제 LLM API 연동(M4, `Q-02`), MCP 서버(M5)는 아직 진행 전입니다. 상세 검증 결과와 실제 CLI 가이드는 [M3 성능 벤치마크 보고서](docs/M3_PERFORMANCE_BENCHMARK.md), [M3 지원 한도 판정서](docs/M3_SUPPORTED_LIMITS.md), [M3 장애·복구 검증 보고서](docs/M3_FAULT_RECOVERY_VERIFICATION.md), [M3 기준 집 검증 보고서](docs/M3_REFERENCE_HOUSE_VERIFICATION.md), [M2 최종 검증 보고서](docs/M2_VERIFICATION.md), [CLI 실행 가이드](docs/CLI.md)에서 확인할 수 있습니다.

### 구현된 패키지

| 패키지                         | 경로                         | 역할                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`            | `packages/shared`            | 오류·`Result`, 데이터·포트·상태 전이 계약, 런타임 검증, 정식 `Snapshot`·`BuildPlan` SHA-256 및 `operationId`, `WorldLockPort`·IPC 계약                                                                                                                                                                                              |
| `@voxelmind/test-support`      | `packages/test-support`      | 테스트 전용(`private`) 모의 세계·모델·메모리 저널, 결정론 시계·게이트, 포트 적합성 테스트, 5×5×4 기준 집 fixture                                                                                                                                                                                                                    |
| `@voxelmind/world-engine`      | `packages/world-engine`      | `WorldPort` 주입 기반 읽기 전용 세계 관찰(`observeWorld`), 스냅샷 생성·무결성 검증, 결정론적 차이 계산(`diffSnapshots`)                                                                                                                                                                                                             |
| `@voxelmind/voxel-engine`      | `packages/voxel-engine`      | 순수 결정론적 `BUILD` 계획 컴파일러(`compileBuildPlan`), 비파괴 규칙, `(y, x, z)` 정렬, 전체 `target`과 `operations` 분리                                                                                                                                                                                                           |
| `@voxelmind/build-engine`      | `packages/build-engine`      | 독립 정책 검증(`validateBuildPlanForPolicy`, `revalidateStoredBuildPlan`), 순차 블록 실행 엔진(`executeSequentialBuildPlan`, `SingleUseWritePermit`), 전체 목표 최종 평가(`evaluator.ts`), 읽기 전용 사후 대조·격리 해제(`reconciler.ts`), 제한된 복구 엔진(`recovery-planner.ts`, `recovery-validator.ts`, `recovery-executor.ts`) |
| `@voxelmind/design-engine`     | `packages/design-engine`     | 무손실 `ModelWorldState` 압축(`default-exceptions-v1`), NFR-03 모델 호출·토큰 예산 추적, `LlmPort` 주입 기반 `generateDesign()`                                                                                                                                                                                                     |
| `@voxelmind/journal-store`     | `packages/journal-store`     | append-only 프레이밍 파일 저널(`FileJournal`), 손상 A~H·`STORE_UNCERTAIN` 격리, `recoverWorldOnRestart`, 제품 `OS_WORLD_LOCK` 소유권 검증                                                                                                                                                                                           |
| `@voxelmind/world-lock`        | `packages/world-lock`        | Node-API v8 Linux 직접 `flock(2)` 커널 잠금 어댑터(`LinuxFlockWorldLockPort`, `acquireServiceEndpointLock`), `O_CLOEXEC`/`O_NOFOLLOW`                                                                                                                                                                                               |
| `@voxelmind/agent-core`        | `packages/agent-core`        | 신뢰된 `WorldRegistry`, `AgentCoreService` 부트스트랩·`prepare`/`prepareRecovery`/`get`/`cancel`·신뢰 승인/만료·원자적 `execute`·`REVALIDATING`·`ExecutionRunner`(최종 평가·복구 포함)·`ReconciliationCoordinator`·단조 실행/사후 대조 예산·`WorldPolicyCoordinator`·`TaskAuditLogger`                                              |
| `@voxelmind/minecraft-adapter` | `packages/minecraft-adapter` | 실제 Minecraft Paper `1.21.11` (`VoxelMindBridge` `mc-bridge-v1`) 로컬 UDS NDJSON `WorldPort` 어댑터(`MinecraftWorldAdapter`), 동기 `WriteDispatch` 경계, `mcobs-v2`/`mccls-v2` HMAC 검증기 팩토리 (`dependencies`: `@voxelmind/shared` 단독)                                                                                       |
| `@voxelmind/cli`               | `apps/cli`                   | 실행형 CLI(`pnpm voxelmind`, `prepare`/`get`/`approve`/`execute`/`cancel`/`recover`/`reconcile`), 별도 로컬 작업 서비스(`service start --profile simulation\|minecraft`), `0600` Minecraft 설정 로더 및 잠금-선행-핸드셰이크 조립, 경량 시뮬레이션 프로파일, `0700`/`0600` UDS NDJSON IPC 서버·클라이언트                           |

### 모의 환경 기준 집 검증 결과 (M2 완료 기준)

- 기준 5×5×4 작은 집(`minecraft:stone` 바닥 25, `minecraft:oak_planks` 외벽 30·지붕 25, 실내 공기 18·출입구 공기 2 = 총 **100셀**)을 별도 로컬 작업 서비스 + 실행형 CLI(`pnpm voxelmind`, `--profile simulation`)로 **준비 → 미리보기 → 명시적 사용자 승인 → 80블록 순차 배치 → 100셀 최종 재관찰(`COMPLETED`) → 80블록 역순 복구(`COMPLETED`, 비공기 0개 복원)**까지 끝단 검증을 완료했습니다.
- 모의 환경에서 `AT-01~11`, `NFR-01~08`, `FR-01~12`, `ADR-0006~0008`과 실제 OS `SIGKILL` 크래시 복구를 **10개 패키지, 83개 테스트 파일, 385건(무캐시 2회 연속 통과)**으로 검증했습니다. 제품 런타임 경로의 `@voxelmind/test-support` 의존은 `0건`입니다.

### 개발 순서

| 단계 | 상태                 | 개발 목표                                                                                                                                                                                                                                                                                                                                          |
| ---- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0   | 완료                 | 워크스페이스와 빌드·타입 검사·테스트 기반을 정리합니다.                                                                                                                                                                                                                                                                                            |
| M1   | 완료                 | 공통 계약, 모의 포트, 관찰·계획 컴파일·정책 검증 엔진과 기준 집 통합 검증을 완료합니다. ([검증 보고서](docs/M1_VERIFICATION.md))                                                                                                                                                                                                                   |
| M2   | 완료                 | 모의 환경에서 로컬 작업 서비스(`agent-core`), 영속 파일 저널, OS 잠금, CLI로 미리보기·승인·실행·취소·복구·재시작 격리를 검증했습니다. ([최종 검증](docs/M2_VERIFICATION.md), [CLI 데모](docs/M2_CLI_DEMO.md))                                                                                                                                      |
| M3   | 진행 중 (11/12 완료) | 격리된 Minecraft Creative 세계에서 기준 집 80블록 건축(`AT-01~03`), 장애·취소·`SIGKILL`·격리 해제·역순 복구(`AT-04/05/10`), 80/256/512블록 각 5회 성능 벤치마크 및 지원 규모 확정까지 완료했습니다([M3 계획](docs/M3_PLAN.md), [성능 벤치마크](docs/M3_PERFORMANCE_BENCHMARK.md), [지원 한도](docs/M3_SUPPORTED_LIMITS.md), `ADR-0009~0011` 채택). |
| M4   | 예정                 | 실제 언어 모델을 연결하고 자연어 요청부터 결과 확인까지 검증합니다. 목표 충족 여부와 모델 사용량을 측정합니다.                                                                                                                                                                                                                                     |
| M5   | 예정                 | CLI에서 검증한 로컬 작업 서비스에 MCP(Model Context Protocol)를 연결하고, 사용자 승인과 실행 흐름을 검증합니다.                                                                                                                                                                                                                                    |

각 단계의 검증 결과를 확인한 뒤 다음 단계로 진행합니다. [개발 로드맵](docs/ROADMAP.md)

## 개발 환경 및 검증 방법

Linux 또는 WSL2(`ext4` 등 POSIX `flock(2)` 지원 파일시스템), Node.js 24, pnpm 12가 필요합니다. 저장소 루트에서 의존성을 설치하고 전체 품질 검증 및 로컬 시뮬레이션 CLI를 실행할 수 있습니다. ([CLI 실행 가이드](docs/CLI.md))

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm format:check
```

Turbo 캐시를 우회해 전체 실행을 확인하려면 `TURBO_FORCE=true`를 함께 지정합니다. 현재 M2 검증과 로컬 시뮬레이션 CLI에는 Minecraft 서버나 모델 API 키가 필요하지 않습니다.

## 설계 문서

- 프로젝트의 목표와 첫 제품의 범위 · [비전](docs/VISION.md) · [요구사항](docs/REQUIREMENTS.md)
- 모듈 구성과 설계 결정의 근거 · [아키텍처](docs/ARCHITECTURE.md) · [아키텍처 결정 기록](docs/adr/README.md)
- 단계별 검증 증거와 실행 가이드 · [개발 로드맵](docs/ROADMAP.md) · [M2 최종 검증 보고서](docs/M2_VERIFICATION.md) · [M2 CLI 데모](docs/M2_CLI_DEMO.md) · [CLI 가이드](docs/CLI.md) · [M3 기술 조사](docs/M3_TECHNICAL_REVIEW.md) · [M3 구현 계획](docs/M3_PLAN.md)
