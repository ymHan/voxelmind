# VoxelMind M3 최종 통합 검증 및 안전성 감사 보고서

- **M3 12/12 최종 판정**: **`PASS`**
- **M3 전체 마일스톤(01~12단계) 판정**: **`PASS`**
- **M4(실제 LLM 연동) 진입 판정**: **`GO` (조건부 — M4 구현 착수 전 `Q-02` 공급자·모델·토큰/금액 한도·전송 동의 확정 필수)**
- 작성일: 2026-12-22
- 기준선 커밋(HEAD): `642cb72` (`main`, `M3 10~11 Minecraft 장애·복구 통합 테스트와 성능 벤치마크 추가 및 지원 한도 문서화`)
- 상위 계약: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [ADR-0001~0011](adr/README.md)

> **증거 등급 및 민감정보 비노출 원칙**
>
> - 본 보고서는 **이번 단계 실 Paper 재실행**, **기존 실 Paper 실증 재검증**, **제품 경로 자동 통합 테스트**, **모의 브리지·장애 주입 테스트**, **단위 테스트**, **이론적 외삽/분석**을 엄격히 구분해 표기한다.
> - 모든 실제 인증 토큰(`bridge.token`, `bridge.secret`, `writeApprovalToken`), `approvalId`, `mcown-v2`/`mccls-v2`/`mcobs-v2` 서명 원문은 문서와 산출물에서 제외했다.
> - 기존 09~11단계 실증 세계(`.local-mc-test/build-09/`, `.local-mc-test/fault-10/`, `.local-mc-test/benchmark-11/`)와 `docs/assets/` 원본 파일은 작업 전후 SHA-256 100% 무변경 보존을 확인했다.

---

## 1. M3 전체 목표와 완료 판정

M3 마일스톤의 목표는 [REQUIREMENTS.md](REQUIREMENTS.md) §5.2의 **2단계(실제 Minecraft + 모의 LLM + CLI)** 및 [ROADMAP.md](ROADMAP.md) M3 완료 증거를 충족하는 것이다.

- **핵심 달성 사항**:
  1. `Q-01`·`Q-03` 기술 조사 및 `ADR-0009~0011` 채택(Minecraft Java `1.21.11`, Paper Build `133`, OpenJDK 21, `VoxelMindBridge` v0.1.0 `mode=bridge-v1`, 로컬 UDS NDJSON + `@voxelmind/minecraft-adapter`).
  2. 실제 Paper 서버 메인 스레드 단일 틱 관찰(`mcobs-v2`), 원자적 조건부 쓰기(`BridgeLedger` SHA-256 `fsync`), 세션 펜싱·툼스톤 종결(`mccls-v2`), 영속 변경 소유권(`OwnershipLedger` `mcown-v2`) 및 원자적 `RecoveryGuard` 복구 구현.
  3. `apps/cli`에 `--profile minecraft --config <0600 설정파일>` 로컬 작업 서비스 통합(기존 `--profile simulation` 및 M1/M2 안전 계약 100% 무회귀 보존).
  4. 실제 격리 Paper 서버에서 5×4×5 기준 집 80블록 자동 건축·전체 100셀 최종 재관찰·재시작 영속 보존·별도 승인 80블록 역순 복구(`AT-01~05`, `AT-10`), 취소·`SIGKILL`·응답 유실 `UNKNOWN`·영속 격리 해제, 그리고 80/256/512블록 각 5회 반복 성능 실측 및 지원 규모 확정 완료.
  5. 미해결 `P0`/`P1`/`P2` 결함 **`0건`**, 11단계 성능 문서의 `P3` 단위·환산·표현 불일치 `3건` 수정 완료.

---

## 2. M3 01~12단계별 구현 및 증거 현황

| 단계  | 범위                                                  | 판정 | 주요 구현 / 실증 산출물                                                                                                                                                          |
| ----- | ----------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01/12 | 기술 조사·아키텍처 설계 및 M3 12단계 계획 수립        | PASS | [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md), [M3_PLAN.md](M3_PLAN.md), [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)~[0011](adr/0011-minecraft-bridge-protocol.md) |
| 02/12 | 격리 로컬 Paper 테스트 서버·Gradle 플러그인 골격      | PASS | [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_ENVIRONMENT_VERIFICATION.md](M3_ENVIRONMENT_VERIFICATION.md), `integrations/minecraft-paper-plugin/`                       |
| 03/12 | UDS·메인 스레드 원자성·무지지 배치·체크포인트 PoC     | PASS | [M3_BRIDGE_POC.md](M3_BRIDGE_POC.md) (`ADR-0009~0011` 채택 승격)                                                                                                                 |
| 04/12 | 실제 세계 식별·단일 틱 관찰·HMAC `mcobs-v2` 영수증    | PASS | [M3_WORLD_OBSERVATION_VERIFICATION.md](M3_WORLD_OBSERVATION_VERIFICATION.md), `tests/minecraft-world-observation.integration.mjs`                                                |
| 05/12 | 조건부 블록 변경(`world.applyBlock`)·단독 편집 보호   | PASS | [M3_CONDITIONAL_WRITE_VERIFICATION.md](M3_CONDITIONAL_WRITE_VERIFICATION.md), `tests/minecraft-conditional-write.integration.mjs`                                                |
| 06/12 | 쓰기 종결(`resolveWrite`)·영속 소유권·`RecoveryGuard` | PASS | [M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md](M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md), `tests/minecraft-sigkill-crash-matrix.integration.mjs`                           |
| 07/12 | TypeScript `@voxelmind/minecraft-adapter` 구현        | PASS | [M3_MINECRAFT_ADAPTER_VERIFICATION.md](M3_MINECRAFT_ADAPTER_VERIFICATION.md), `packages/minecraft-adapter/`, `tests/minecraft-adapter.integration.mjs`                           |
| 08/12 | 로컬 작업 서비스 및 CLI `--profile minecraft` 통합    | PASS | [M3_CLI_INTEGRATION_VERIFICATION.md](M3_CLI_INTEGRATION_VERIFICATION.md), `apps/cli/src/minecraft/`, `tests/minecraft-cli-integration.integration.mjs`                           |
| 09/12 | 실제 기준 집 80블록 자동 건축 및 `AT-01~03` 검증      | PASS | [M3_REFERENCE_HOUSE_VERIFICATION.md](M3_REFERENCE_HOUSE_VERIFICATION.md), [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md), `.local-mc-test/build-09/`                   |
| 10/12 | 실제 장애·취소·`SIGKILL`·격리 해제·역순 복구 검증     | PASS | [M3_FAULT_RECOVERY_VERIFICATION.md](M3_FAULT_RECOVERY_VERIFICATION.md), [M3_CRASH_MATRIX.md](M3_CRASH_MATRIX.md), `.local-mc-test/fault-10/`                                     |
| 11/12 | 실제 80/256/512블록 성능 벤치마크·지원 규모 확정      | PASS | [M3_PERFORMANCE_BENCHMARK.md](M3_PERFORMANCE_BENCHMARK.md), [M3_SUPPORTED_LIMITS.md](M3_SUPPORTED_LIMITS.md), `docs/assets/m3-performance/`                                      |
| 12/12 | 최종 통합 감사·실제 CLI 데모·재검산 및 M4 진입 판정   | PASS | 이 문서, [M3_CLI_DEMO.md](M3_CLI_DEMO.md), `tests/minecraft-final12-cli-demo.integration.mjs`, `.local-mc-test/final-12/`                                                        |

---

## 3. 공식 M3 완료 조건 추적표

| 요구사항 / 출처                                                               | 실제 구현 위치                                                                                                      | 자동 테스트 위치                                                                                                                                     | 실제 Paper 실증 증거                                                                                                         | 검증 방식                                            | 판정     | 남은 제약 및 후속 마일스톤                                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------- | ---------------------------------------------------------------------- |
| `Q-01` 플랫폼·버전·어댑터 확정 (`REQUIREMENTS.md` §6, `ADR-0009`)             | `integrations/minecraft-paper-plugin/`, `packages/minecraft-adapter/`                                               | `packages/minecraft-adapter/test/*.test.ts` (20건), JUnit 13 스위트 48건                                                                             | `M3_ENVIRONMENT_VERIFICATION.md`, `M3_BRIDGE_POC.md`, `M3_MINECRAFT_ADAPTER_VERIFICATION.md`                                 | 기존 실 Paper 재검증 + 단위/적합성                   | **PASS** | Paper `1.21.11` 상위 보안 지원 종료 상태 → 로컬 루프백 격리 전용       |
| `Q-03` 원자적 조건부 쓰기·단독 편집·소유권 (`REQUIREMENTS.md` §6, `ADR-0010`) | `ConditionalBlockWriter.java`, `ExclusiveEditingGuard.java`, `OwnershipLedger.java`, `DurableWriteCoordinator.java` | JUnit `ConditionalBlockWriterTest`, `ExclusiveEditingGuardTest`, `BridgeV1ProtocolTest`, `apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts` | `M3_CONDITIONAL_WRITE_VERIFICATION.md`, `M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md`, `M3_FAULT_RECOVERY_VERIFICATION.md` | 기존 실 Paper 재검증 + 장애 주입                     | **PASS** | 오프라인 루트 변조·`SIGKILL` 시 `CLOSED(UNKNOWN)` 소유권 보수적 제외   |
| 무지지 고체 배치(`stone`/`oak_planks`) 및 재시작 영속 보존 (`ROADMAP.md` M3)  | `ConditionalBlockWriter.java` (`applyPhysics=false`), `ShutdownCheckpointManager.java`                              | `apps/cli/test/minecraft-reference-house-at01-03.test.ts`                                                                                            | 이번 12단계 `.local-mc-test/final-12/` (`task-d31ed4de-15`) + 기존 `.local-mc-test/build-09/` (`task-f6a65a55-8`)            | **이번 단계 실 Paper 재실행** + 기존 실 Paper 재검증 | **PASS** | 방향성 `BlockState` 및 물리 민감 블록은 M6 범위                        |
| 실제 CLI 제품 경로 + 명시적 2단계 승인 (`AGENTS.md`, `M3_PLAN.md` 12단계)     | `apps/cli/src/cli-runner.ts`, `apps/cli/src/minecraft/{config,profile}.ts`, `packages/agent-core/`                  | `apps/cli/test/minecraft-profile-config.test.ts`, `minecraft-cli-integration.test.ts`                                                                | 이번 12단계 `.local-mc-test/final-12/` 18단계 실 CLI 데모(`BUILD` + 재시작 + `RECOVERY`)                                     | **이번 단계 실 Paper 재실행**                        | **PASS** | 실제 LLM 자연어 설계(M4) 및 MCP 호스트 승인 연동(M5) 미구현            |
| `WORLD_PORT_CONFORMANCE_CASES` 5/5 통과 (`ADR-0002`, `M3_PLAN.md` 07단계)     | `packages/minecraft-adapter/src/adapter.ts`                                                                         | `packages/minecraft-adapter/test/conformance.test.ts` (5/5)                                                                                          | `tests/minecraft-adapter.integration.mjs` (실 Paper 5/5)                                                                     | 기존 실 Paper 재검증 + 모의 브리지 자동 통합         | **PASS** | —                                                                      |
| 80/256/512블록 실측 및 지원 규모 확정 (`ROADMAP.md` M3, `NFR-01`, `NFR-02`)   | `tests/minecraft-performance-benchmark.integration.mjs`, `tests/helpers/minecraft-benchmark-*.mjs`                  | `apps/cli/test/minecraft-benchmark-metrics.test.ts` (4건, `AT-08`·`>256 KiB`)                                                                        | `M3_PERFORMANCE_BENCHMARK.md`, `M3_SUPPORTED_LIMITS.md`, `docs/assets/m3-performance/`                                       | 기존 실 Paper 재검증 + 12단계 독립 재검산            | **PASS** | 현행 제품 `SimulationLlmAdapter` 최대 80블록; 256/512블록 생성은 M4/M6 |
| 대규모 건축 M3 설계 기준 (`M3_PLAN.md` `#scale`)                              | 절대 좌표·`Math.floorDiv` 음수/청크 경계·구역 독립 ID·세계 단위 격리                                                | `apps/cli/test/minecraft-reference-house-at01-03.test.ts`, `minecraft-fault-recovery-at04-05-10.test.ts`                                             | 04/05/09/10/11단계 실 Paper(음수 4청크 관찰·건축·분할 복구, 1~4청크 성능 비교)                                               | 기존 실 Paper 재검증 + 자동 통합                     | **PASS** | 프로젝트 분할 시공·재개·원장 아카이브·팔레트 압축은 M6~M7              |

---

## 4. 공식 인수 테스트 최종 판정표

| ID                                    | 공식 검증 범위 (`REQUIREMENTS.md` §5.1)                                                                                                                                                | 검증 증거 출처                                                                                                                                                                                                                                                                                                                           | 증거 등급                                                                  | 판정     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------- |
| **AT-01**                             | 기준 집 5×4×5(80블록·명시 공기 20셀·총 100셀) 승인 전 쓰기 0, `COMPLETED`, 외곽 무변경, 사전 일치 블록/공기 변조 탐지, 최종 읽기 실패 완료 금지                                        | 이번 12단계 `.local-mc-test/final-12/` (`task-d31ed4de-15`, 100/100셀, 외곽 548셀 0변경, 재시작 보존), 기존 `.local-mc-test/build-09/` (`task-f6a65a55-8`), `tests/minecraft-reference-house-at01-extra.integration.mjs`, `apps/cli/test/minecraft-reference-house-at01-03.test.ts`                                                      | **이번 단계 실 Paper 재실행** + 기존 실 Paper 재검증 + 모의 장애 주입      | **PASS** |
| **AT-02**                             | 지원 범위 밖 목표·잘못된 좌표/영역·권한·금지 블록·513개 초과·임의 `air` 쓰기·승인/정책 주입 거절(실 서버 쓰기 0회)                                                                     | `tests/minecraft-reference-house-readonly.integration.mjs` (실 Paper 16종, `bridge-ledger.log=0 B`), `apps/cli/test/minecraft-reference-house-at01-03.test.ts`, M1/M2 회귀 스위트                                                                                                                                                        | 기존 실 Paper 재검증 + 제품 경로 자동 통합                                 | **PASS** |
| **AT-03**                             | 승인 누락·빈 입력·만료·타 작업/주체·재사용·`BUILD→RECOVERY` 오용·계획/정책/세계/월드 ID 변조 거절 + 동일 실행 멱등 재요청                                                              | 이번 12단계 실 Paper (`task-d31ed4de-8` 5분 `APPROVAL_TIMEOUT` 만료 `EXPIRED`·쓰기 0, `task-d31ed4de-15` 중복 `execute` 0쓰기 멱등), 기존 `tests/minecraft-reference-house-readonly.integration.mjs`, `apps/cli/test/minecraft-reference-house-at01-03.test.ts`                                                                          | **이번 단계 실 Paper 재실행** + 기존 실 Paper 재검증 + 모의 시계 자동 통합 | **PASS** |
| **AT-04**                             | 전 구간 취소·연결 실패·응답 유실·최종 읽기 실패·서비스/Paper `SIGKILL` 후 `INTERRUPTED`·자동 재발행 0회·사후 대조 원래 결과 보존                                                       | 이번 12단계 실 Paper (`task-d31ed4de-1` 서비스 종료·재시작 `INTERRUPTED` 0쓰기), 기존 `tests/minecraft-fault10-cancel-and-recovery.integration.mjs`, `tests/minecraft-fault10-crash-and-quarantine.integration.mjs`, `tests/minecraft-sigkill-crash-matrix.integration.mjs`, `apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts` | **이번 단계 실 Paper 부분 확인** + 기존 실 Paper 재검증 + 모의 장애 주입   | **PASS** |
| **AT-05**                             | 정상 80블록·부분 실행·재시작 후 역순 복구, `mcown-v2` 소유권·`RecoveryGuard` 원자 검증, 동일 `BlockId` 외부 편집 보호(쓰기 0회), 제외 사유 보존                                        | 이번 12단계 `.local-mc-test/final-12/` (`task-d31ed4de-187` 80블록 역순 복구, 최초 공기 해시 100% 복원, 외곽 548셀 0변경), 기존 `tests/minecraft-fault10-normal-recovery.integration.mjs`, `tests/minecraft-fault10-at05-ownership.integration.mjs`, `apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`                         | **이번 단계 실 Paper 재실행** + 기존 실 Paper 재검증 + 모의 개별 좌표 충돌 | **PASS** |
| **AT-10**                             | `UNKNOWN` 후 공기 관찰·재시작·시간 경과 격리 유지, 지연 패킷·구 세션 펜싱/툼스톤 차단, `mccls-v2` 종결 + 후속 `mcobs-v2` 재관찰 + `releaseQuarantine` 원자 해제, 불충분 증거 격리 유지 | 기존 `tests/minecraft-fault10-crash-and-quarantine.integration.mjs` (실 Paper + UDS 프록시 드롭 + `reconcile` 원자 해제 + 구 세션 `FORBIDDEN`), `tests/minecraft-adapter.integration.mjs`, `apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`, `packages/journal-store/test/at10-quarantine-e2e.test.ts`                        | 기존 실 Paper 재검증 + 제품 경로 자동 통합 + 모의 브리지                   | **PASS** |
| **AT-06 ~ AT-09, AT-11** (M1/M2 회귀) | 결정론 10회, 포트 대체, 규모/예산/동시성/타임아웃, 동시 `execute` 원자 시작, `requestId`/`eventId` 멱등성 및 전송 직전 취소                                                            | 루트 전체 Vitest 스위트(11개 패키지 92개 파일 428건, 무캐시 2회 연속 통과) 및 `apps/cli/test/minecraft-benchmark-metrics.test.ts` (`AT-08` 10초 타임아웃)                                                                                                                                                                                | 제품 경로 자동 통합 + 단위 테스트                                          | **PASS** |

_기존 실 Paper 실증 증거 재사용 근거_: `HEAD 642cb72` 이후 본 12단계에서 제품 TypeScript/Java 런타임 코드는 **단 1줄도 변경되지 않았으며**(`docs/` 문서 2건의 P3 단위·표현 수정 및 신규 문서·데모 스크립트만 추가), 기존 `.local-mc-test/{build-09,fault-10,benchmark-11}/` 원장·월드 증거 파일의 SHA-256 완전 일치와 재현 스크립트 존재를 확인했다.

---

## 5. 이번 단계 실제 CLI 최종 통합 데모 결과 (`.local-mc-test/final-12/`)

전용 신규 격리 환경(`.local-mc-test/final-12/`, `127.0.0.1:25595`, `final12_demo_world`, 별칭 `mc-final12`)에서 무수정 제품 CLI(`apps/cli/dist/cli.js`, `--profile minecraft`, `llmMode=simulation`)로 전체 18단계 흐름을 실행했다. 상세 명령과 마스킹 로그는 [M3_CLI_DEMO.md](M3_CLI_DEMO.md)에 기록했다.

| 항목                                                | 실측 결과                                                                                                                                                                                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 세계 식별 (`canonicalWorldId`)                      | `mc-paper:7b9efaa3-879d-4d4b-9c18-70b2d5bf6f20:f2dc3154-54c3-4122-97a5-869d642b1f61:minecraft:overworld`                                                                                                                                                   |
| 사전 관찰 (`(0,0,0)~(4,3,4)`)                       | `minecraft:air` 100/100셀 (`snapshotHash=5d84984285e7e769...`, `causalSeq=1`), 인접 `(-2,-2,-2)~(6,5,6)` 648셀 확보                                                                                                                                        |
| 부가 안전 실증 1 (`task-d31ed4de-1`)                | `AWAITING_APPROVAL` 상태에서 서비스 종료·재기동 → 자동 `INTERRUPTED`, `bridge-ledger.log = 0 B`                                                                                                                                                            |
| 부가 안전 실증 2 (`task-d31ed4de-8`)                | 5분 승인 대기 한도(`300,000 ms`) 경과 → 자동 `EXPIRED (APPROVAL_TIMEOUT)`, `worldGate=AVAILABLE`, 쓰기 `0 B`                                                                                                                                               |
| **1차 명시적 승인 후 BUILD (`task-d31ed4de-15`)**   | `COMPLETED` (`exec-d31ed4de-22`, CLI 실행 **`4,361.71 ms`**), `confirmedApplied=80/80`, `targetMismatches=0`, `targetUnverified=0`, `unknown=0`, 중복 `execute` 멱등(추가 쓰기 `0회`)                                                                      |
| BUILD 독립 재관찰                                   | `(0,0,0)~(4,3,4)` **100/100셀 일치**(`stone` 25 + `oak_planks` 55 + `air` 20, `snapshotHash=2949444c5a2cf630...`, `causalSeq=88`), 외곽 **548/548셀 무변경(`0건`)**                                                                                        |
| 서비스 + Paper 정상 재시작 검증                     | `service stop`(exit `0`) + Paper `stop`(`CHECKPOINT_SAVED mutations=80`, `CLEAN_SHUTDOWN`, exit `0`) 후 재기동 → `INTACT`/`ledgersHealthy=true`/`productWriteReady=true`, `COMPLETED` 보존, `snapshotHash` 완전 일치, `causalSeq` `88→92`, 추가 쓰기 `0 B` |
| **2차 별도 승인 후 RECOVERY (`task-d31ed4de-187`)** | `recover task-d31ed4de-15` → 승인 전 추가 쓰기 `0 B` → 별도 승인 후 `COMPLETED` (`exec-d31ed4de-194`, CLI 실행 **`4,324.81 ms`**), 80블록 엄격 역순 복구(`(4,3,4)→(0,0,0)`), 제외 `0건`                                                                    |
| RECOVERY 독립 재관찰 및 종료                        | `(0,0,0)~(4,3,4)` 최초 공기 100/100셀 `snapshotHash` **100% 복원**(`5d84984285e7e769...`, `causalSeq=175`), 외곽 **548/548셀 무변경(`0건`)**, 원본 BUILD `COMPLETED` 보존, 양측 정상 종료(exit `0`, 잔존 프로세스/소켓 `0건`)                              |

---

## 6. M3 안전 계약 전수 감사 결과

| 안전 영역               | 세부 검증 항목                                                                                                                                                                                                                                                                  | 감사 결과 및 코드 근거                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **5-1. 세계 식별·관찰** | `canonicalWorldId` 강제, 타 세계/세션 거절, `mcobs-v2` HMAC, 단일 틱 일관성, 누락·중복·범위 초과 거절, `>256 KiB` 거절, 음수 `floorDiv`·청크 경계                                                                                                                               | **PASS** — `WorldIdentityService.java`, `RegionReader.java`, `EvidenceSigner.java`, `packages/minecraft-adapter/src/{adapter,protocol,evidence}.ts`                               |
| **5-2. 계획·승인**      | 저장 `BuildPlan` 필수, `planHash`·`revision` 일치, 신뢰된 `UserConfirmationProof`, `APPROVAL_TIMEOUT` vs `APPROVAL_EXPIRED` 구분, 재사용/변조 차단, `BUILD`/`RECOVERY` 독립 승인, `productWriteReady`와 개별 승인 분리, 승인 전 쓰기 0회                                        | **PASS** — `packages/agent-core/src/{approval,approval-expiration,execution-start}.ts`, `apps/cli/src/cli-runner.ts` (`FORBIDDEN_PRIVILEGED_FLAGS`)                               |
| **5-3. 실행·영속성**    | `startExecution` 단일 영속 커밋, `WRITE_INTENT` 선행 `fdatasync`, 발행 직전 취소/시간/세계/정책 재검증(`SingleUseWritePermit` + 동기 `WriteDispatch`), 순차 실행, `operationId` 멱등, `WRITE_RESULT` `fdatasync`, 전체 `target` 재관찰·최종 평가(읽기 실패 시 `COMPLETED` 금지) | **PASS** — `packages/build-engine/src/{executor,dispatch-gate,evaluator}.ts`, `packages/journal-store/src/file-journal.ts`, `ConditionalBlockWriter.java`                         |
| **5-4. 장애·격리**      | `UNKNOWN` 재발행 `0회`, 단절 vs 응답 유실 구분, 지연 적용 차단, 재시작 후 영속 격리 유지, 세션 펜싱(`SessionFenceStore`)·툼스톤, `mccls-v2` 종결 후 `mcobs-v2` 재관찰·`releaseQuarantine` 원자 커밋, 불충분 증거 시 격리 유지, `BROKEN`/`TAINTED` 차단                          | **PASS** — `DurableWriteCoordinator.java`, `BridgeLedger.java`, `SessionFenceStore.java`, `packages/build-engine/src/reconciler.ts`, `packages/journal-store/src/file-journal.ts` |
| **5-5. 복구 제한**      | `sourceTaskId`·`sourceOperationId` 참조, 실제 적용 증명 좌표만 역순 복구, 원래 공기 위치만 허용, `mcown-v2` 소유권 + `RecoveryGuard` 메인 스레드 원자 검증, 외부 동일 `BlockId` 재편집 보호(`OWNERSHIP_UNPROVEN` 쓰기 0회), 불가 시 명확한 제외/오류                            | **PASS** — `OwnershipLedger.java`, `packages/build-engine/src/recovery-{planner,validator,executor}.ts`, `apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`              |

### Paper 비동기 `.mca` 저장과 서버 원장 사이의 내구성 한계 (별도 감사)

- `VoxelMindBridge`의 `bridge-ledger.log`는 Paper 메인 스레드 `setBlockData()` 직후 즉시 `FileChannel.force(true)`(`fsync`)로 기록되지만, Paper 자체의 월드 청크 파일(`.mca`)은 비동기 청크 I/O 풀을 통해 지연 플러시된다.
- 따라서 Paper JVM `SIGKILL` 시 `bridge-ledger.log`에 `COMMITTED`가 존재하더라도 `.mca`에 아직 반영되지 않은 구간이 실존할 수 있으며(M3 06단계 및 10단계 실 Paper `SIGKILL`에서 실증), VoxelMind는 **원장의 `COMMITTED` 기록만으로 실제 세계 영구 보존을 단정하지 않고** ① 비정상 종료 시 단독 편집 연속성을 `BROKEN`으로 강등하고 ② `IN_PROGRESS` WAL을 `CLOSED(UNKNOWN)`(소유권 미증명)으로 보수 처리하며 ③ 격리 해제 시 반드시 재기동 후 실제 세계 `readWithEvidence()` 재관찰을 강제함으로써 안전 계약을 유지한다.

---

## 7. 아키텍처·의존성 및 보안 감사 결과

- **아키텍처·패키지 경계 (11개 워크스페이스 패키지, 128개 `src/` 파일 전수 검사)**:
  - 순환 의존성: **`0건`**
  - 패키지 간 `/src/`·`/dist/` 내부 경로 직접 참조: **`0건`** (공개 API만 사용)
  - 8개 핵심 엔진 패키지(`shared`, `world-engine`, `voxel-engine`, `build-engine`, `design-engine`, `journal-store`, `world-lock`, `agent-core`) 내 Minecraft 전용 의존성/임포트: **`0건`**
  - 제품 `dependencies` 및 `src/` 내 `@voxelmind/test-support` 참조: **`0건`** (단 1건 매치는 `packages/minecraft-adapter/src/adapter.ts:74`의 JSDoc 주석)
  - 제품 `src/` 내 `BenchmarkFixedDesignLlmPort` 참조: **`0건`** (`tests/helpers/` 전용 격리)
  - `--profile minecraft` 미기동 시 모의 세계 자동 대체: **`0건`** (`WORLD_UNAVAILABLE` Fail-Closed)
  - 제품 코드 `WorldPort.apply()` 호출 지점: `packages/build-engine/src/executor.ts` 및 `recovery-executor.ts`의 동기 `WriteDispatch` 내부로만 격리
- **보안·권한·비밀정보 감사**:
  - 권한 및 경로 보호: UDS 소켓·디렉터리 `0700`/`0600`·`0o077` 마스크 검사, `lstat`/`realpath`/심볼릭 링크 거절, `drvfs`/9p 거절, Paper `server-ip=127.0.0.1` 루프백 전용, RCON/Query/명령블록 비활성, `max-players=0`+`online-mode=true`+`white-list=true` 확인.
  - 비밀정보 마스킹: `createSecretRedactor` 및 `apps/cli`/`packages/minecraft-adapter`/`packages/agent-core` 오류·로그 마스킹 확인; `docs/` 전체 및 `README.md` 스캔 결과 원문 토큰/`approvalId`/`mcown-v2`/`mccls-v2`/`mcobs-v2` 유출 **`0건`**.
  - Git 인덱스·`.gitignore` 위생: `.local-mc-test/`, `eula.txt`, `server.properties`, `*.mca`, `bridge.token`, `bridge.secret`, `write-approval.token`, `minecraft-config.local.json` 모두 차단. Git 추적 JAR는 공식 `gradle-wrapper.jar` 1개뿐.
  - 작업 종료 후 잔존 Paper/CLI 프로세스, 리스닝 테스트 포트(`25565~25599`), UDS 소켓 **`0건`**.

---

## 8. 11단계 성능 결과 독립 재검산 및 결함 분류

11단계 산출물(`benchmark-results.json`, `benchmark-summary.csv`, SVG 4종, `M3_PERFORMANCE_BENCHMARK.md`, `M3_SUPPORTED_LIMITS.md`)을 Python으로 전수 독립 재검산했다.

- **원시 데이터 및 그래프 무결성**: `benchmark-results.json`, `benchmark-summary.csv`, SVG 4종은 평균·중앙값·최소·최대·표준편차·R-7 백분위·처리량·예산 점유율·관찰 11종 프레임 사용률 모두 **오차 `0건`**으로 일치(원본 파일 100% 무변경 보존).
- **발견된 결함 및 심각도 분류**:
  - **`P0` (심각 안전성)**: `0건`
  - **`P1` (필수 기능·계약 위반)**: `0건`
  - **`P2` (일반 기능·운영 결함)**: `0건`
  - **`P3` (문서 통계·단위·표현 3건 — 본 단계에서 수정 완료)**:
    1. **P3-1 (IEC/SI 단위 혼용 정정)**: 512블록 실측 저장량 `4,730.3 B/blk`가 문서 본문에 `4.73 KiB/blk`로 표기되어 있었음(`4,730.3 / 1024 = 4.62 KiB/blk` IEC, `4,730.3 / 1000 = 4.73 kB/blk` SI). 80/256/512블록 모두 IEC(`4.72` / `4.63` / `4.62 KiB/blk`)와 바이트 값을 병기하도록 [M3_PERFORMANCE_BENCHMARK.md](M3_PERFORMANCE_BENCHMARK.md) 정정.
    2. **P3-2 (1k~1M 저장량 이론 외삽표 정정)**: `4,730.3 B/blk` 기준으로 `1k` `4.51 MiB`(`4.73 MB`), `10k` `45.11 MiB`(`47.30 MB`), `50k` `225.56 MiB`(`236.52 MB`), `100k` `451.12 MiB`(`473.03 MB`), `500k` `2.20 GiB`(`2.37 GB`), `1M` `4.41 GiB`(`4.73 GB`)로 정정(기존 `4.6 MiB`~`4.51 GiB` 대비 2.4% 과대 표기 해소).
    3. **P3-3 (실측 사실 vs 미계측 원인 추론 구분)**: 256/512블록 후반 회차의 `fsync`/`fdatasync` 지연 상승(`~18 ms → ~54 ms`)과 2틱 양자화는 **직접 계측된 사실**로, WSL2 호스트 디스크 쓰기 캐시 포화·플러시 스로틀링은 **별도 블록 I/O 계측이 없는 유력 추정 원인**으로 [M3_PERFORMANCE_BENCHMARK.md](M3_PERFORMANCE_BENCHMARK.md) 및 [M3_SUPPORTED_LIMITS.md](M3_SUPPORTED_LIMITS.md) 문구를 엄격히 분리.

---

## 9. 실제 보장 범위와 알려진 제한

### 현재 VoxelMind가 실제로 보장·수행할 수 있는 기능

- 격리된 로컬 Paper `1.21.11` Build `133` 서버에서 `--profile minecraft` CLI를 통한 단일 틱 관찰(`mcobs-v2`), 5×4×5 기준 집 80블록 자동 건축(무지지 지붕 포함, 100셀 전체 검증, 약 `4.1~4.4 s`), 정상 재시작 영속 보존, 별도 승인 기반 80블록 역순 복구.
- 실행 엔진 기준 최대 256블록 권장 안정 실행(`12.9~25.7 s`) 및 정책 상한 512블록 조건부 실행(`25.7~52.1 s`, 120초 예산 내).
- 승인 전 쓰기 `0회`, `UNKNOWN` 자동 재발행 `0회` 및 영속 세계 격리, `reconcile`의 `mccls-v2` 종결+후속 재관찰 원자 해제, 동일 `BlockId` 외부 편집 보호.

### 미검증 범위 및 알려진 제한

- **설계 생성 제한**: 현행 `SimulationLlmAdapter`는 기준 집(80블록) 및 소형 표식(1~4블록)만 생성(실제 자연어 자유 건축은 M4 `Q-02` 이후).
- **블록·상태 제한**: 허용 목록은 `minecraft:stone`, `minecraft:oak_planks`(무지지 비활성 고체)로 제한되며 방향성 `BlockState`(계단·문·기와 등)는 미지원(M6 범위).
- **관찰 256 KiB 근접**: 원점 인접 4,096셀은 `91.3~96.0%`로 안전하나, 5~6자리 큰 좌표·긴 블록 ID 4,096셀은 256 KiB를 초과해 명시 거절되므로 `≤ 2,048`셀 분할 권장(M6/M7 팔레트 압축 ADR 권고).
- **운영 격리 제한**: 외부 공개 서버·멀티플레이어 환경·Paper 상위 보안 패치 종료 버전의 원격 공개는 비지원. 오프라인 루트 권한 `.mca` 변조나 `SIGKILL` 시 `IN_PROGRESS` WAL은 보수적 격리·소유권 제외 대상.
- **복구 준비 지연**: `prepareRecovery`가 단건 `verifyOwnership` RPC를 순차 호출해 80블록 약 `4.06 s`(512블록 추정 `~25.6 s`) 소요(M7 `verifyOwnershipBatch` 권고).

---

## 10. M4 진입 판정 및 M6~M12 확장성 평가

### M4(실제 LLM 연동) 진입 판정: **`GO` (선행 조건부)**

- **준비 완료 영역**: `packages/shared/src/llm-port.ts`의 `LlmPort`(`estimateReservation`, `generateDesign`, `generateDesignDetailed`, `ModelWorldState` `default-exceptions-v1`, `TokenUsage`, `AbortSignal`)와 `@voxelmind/design-engine`의 호출·토큰 예산 추적(최대 2회·8,000토큰 잠정값·사용량 불명 시 후속 호출 중단)이 공급자 SDK와 완전 분리되어 있어, 실제 공급자 어댑터를 `packages/llm-provider/`에 격리 조립할 수 있다. LLM은 오직 구조화된 `Design`만 반환하며 계획 승인이나 `WorldPort.apply` 권한을 갖지 못한다.
- **M4 구현 착수 전 필수 선행 조건 (`Q-02` 결정)**:
  1. 실제 LLM 공급자·모델 선정 및 SDK 격리 패키지(`packages/llm-provider`) ADR 확정
  2. 실제 토크나이저 기반 `8,000`토큰 잠정 예산 적합성 검증 및 금액(비용) 상한 정책 확정
  3. 외부 모델 API로의 요청 데이터 전송 동의, API 키 비밀정보 보관·마스킹 정책 확정
  4. 크기·재료·출입구가 다른 최소 3개 대표 자연어 요청 및 모호/범위 밖 요청 평가 세트 사전 정의

### M6~M12 대규모 건축(경복궁급) 확장성 및 성능 개선 선행 조건

기존 [ROADMAP.md](ROADMAP.md#large-builds)의 M6~M12 순서와 안전 계약을 유지하면서, 11단계 실측에 근거해 다음 선행 조건을 M6~M7에 인계한다:

1. **관찰 데이터 무손실 팔레트 압축 (M6/M7 ADR)**: 4,096셀 UTF-8 크기 `251 KiB → ~16 KiB`(약 93% 절감), 256 KiB 상한 유지.
2. **읽기 전용 `world.verifyOwnershipBatch` (M7)**: 단일 틱 일괄 검증으로 복구 준비 80× 단축(`4.06 s → <50 ms`).
3. **서버 단일 그룹 WAL 커밋 (M7 ADR)**: `BridgeLedger`+`OwnershipLedger` 단일 원자 `fsync`로 안전 계약 무손상 디스크 지연 ~25% 절감.
4. **원자적 소배치 실행 및 서버 상태(MSPT/디스크) 적응형 속도 조절 (M7 ADR)**: `WriteDispatch`·영속 의도·소유권·격리 불변을 증명하는 별도 ADR 채택 전까지 임의 도입 금지.
5. **완료 작업 원장 오프라인 아카이브 (M7)**: 100만 블록 규모(`4.41 GiB` 저장량·냉간 재생 `~34 s` 추정)에서 미완료·격리·활성 소유권을 영구 보존하며 기동 지연 제어.
6. **프로젝트 단위 승인 및 구역별 재개 계약 (M7 ADR)**: 100만 블록 시 1,954~3,907회 수동 승인 병목 해소를 위한 별도 프로젝트 승인·구역 해시 결합 설계.

---

## 11. 최종 품질 검증 및 실행 환경

| 검증 항목                    | 명령 / 범위                                                                                                                      | 결과                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Java 플러그인 클린 빌드      | `cd integrations/minecraft-paper-plugin && ./gradlew clean build --offline --no-daemon`                                          | **PASS** (JUnit 5 13개 스위트 · **48건** 통과)                                      |
| TypeScript 무캐시 회귀 1회차 | `TURBO_FORCE=true pnpm build && TURBO_FORCE=true pnpm typecheck && pnpm lint && TURBO_FORCE=true pnpm test && pnpm format:check` | **PASS** (11개 패키지 · 92개 파일 · **428건** 통과, `apps/cli --maxWorkers=4` 유지) |
| TypeScript 무캐시 회귀 2회차 | 동일 명령 연속 무캐시 재실행                                                                                                     | **PASS** (11개 패키지 · 92개 파일 · **428건** 통과, 실패·skip `0건`)                |
| 실제 Paper 12단계 CLI 데모   | `.local-mc-test/final-12/` (`127.0.0.1:25595`, `final12_demo_world`, 18단계 BUILD+재시작+RECOVERY)                               | **PASS** (80/80 적용 · 100/100 일치 · 재시작 보존 · 80/80 역순 복구)                |
| 기존 증거 보존 SHA-256       | `.local-mc-test/{build-09,fault-10,benchmark-11}/` 및 `docs/assets/*` 18개 핵심 파일 전후 비교                                   | **PASS** (`18/18` 100% 일치)                                                        |
| 작업 트리·보안 위생          | `git diff --check`, 잔존 프로세스/포트/소켓, 문서 비밀정보 스캔                                                                  | **PASS** (오류·누출·잔존 `0건`)                                                     |
