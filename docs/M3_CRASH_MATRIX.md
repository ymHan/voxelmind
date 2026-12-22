# VoxelMind M3 10/12 장애·크래시 검증 매트릭스 (`M3_CRASH_MATRIX`)

- 작성일: 2026-12-22
- 관련 검증 보고서: [M3_FAULT_RECOVERY_VERIFICATION.md](M3_FAULT_RECOVERY_VERIFICATION.md)
- 검증 대상: Minecraft Java Edition `1.21.11` / Paper Build `133` / `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`) / `@voxelmind/minecraft-adapter` / `apps/cli` (`--profile minecraft`)

> 모든 실 Paper 프로세스 크래시는 고정 `sleep` 추정이 아닌 결정적 동기화 장벽(`onExecutionTrace` / `onEvaluationTrace` + `BARRIER_REACHED` 로그, 또는 서버 전용 설정 `TestFaultHook` + `TEST_FAULT_HOOK_REACHED` 로그) 도달을 확인한 직후 테스트 전용 프로세스에만 실제 OS `SIGKILL`을 전달해 수행했다.

---

## 1. 전체 장애·취소·크래시 검증 매트릭스

| 시나리오 ID         | 검증 계층                | 대상 프로세스                  | 장애 주입 시점                                        | 장애 전 상태                    | 장애 전 예상 발행       | 로컬 저널 상태                               | 서버 원장 상태        | 실제 MC 블록 상태                    | 재시작 후 작업 상태                                  |   `UNKNOWN` 수 | 세계 격리 상태                   | 소유권 상태               | 신규 발행 | 중복 변경 | 기존 변경 보존 | 사후 대조 결과                                                                         | 판정 |
| ------------------- | ------------------------ | ------------------------------ | ----------------------------------------------------- | ------------------------------- | ----------------------- | -------------------------------------------- | --------------------- | ------------------------------------ | ---------------------------------------------------- | -------------: | -------------------------------- | ------------------------- | --------: | --------: | -------------- | -------------------------------------------------------------------------------------- | ---- |
| `SVC-KILL-01`       | 실 Paper                 | 로컬 서비스                    | `AFTER_START_EXECUTION`                               | `EXECUTING`                     | 0                       | `EXEC_STARTED` 커밋                          | 변경 0                | 변경 0                               | `INTERRUPTED`                                        |              0 | `AVAILABLE`                      | 변동 없음                 |         0 |         0 | 예             | 정상 조회(`150 ms`), `INTERRUPTED` 보존                                                | PASS |
| `SVC-KILL-02`       | 실 Paper                 | 로컬 서비스                    | `AFTER_WRITE_INTENT_PERSIST`                          | `EXECUTING`                     | 0 (의도만 저장)         | 미완료 `WRITE_INTENT`                        | op #1 미수신          | 변경 0                               | `INTERRUPTED`                                        | 1(미완료 의도) | `QUARANTINED` → 해제             | 변동 없음                 |         0 |         0 | 예             | `CLOSED(NOT_APPLIED)` + 재관찰, 원자 해제(`351 ms`)                                    | PASS |
| `SVC-KILL-03`       | 실 Paper                 | 로컬 서비스                    | `BEFORE_DISPATCH_SEND`                                | `EXECUTING`                     | 0 (전송 직전)           | 미완료 `WRITE_INTENT`                        | op #1 미수신          | 변경 0                               | `INTERRUPTED`                                        | 1(미완료 의도) | `QUARANTINED` → 해제             | 변동 없음                 |         0 |         0 | 예             | `CLOSED(NOT_APPLIED)` + 재관찰, 원자 해제(`387 ms`)                                    | PASS |
| `SVC-KILL-04`       | 실 Paper                 | 로컬 서비스                    | `AFTER_SEND_BEFORE_REPLY`                             | `EXECUTING`                     | 1 (전송 경계)           | 미완료 `WRITE_INTENT`                        | op #1 경계            | 0 또는 1                             | `INTERRUPTED`                                        | 1(미완료 의도) | `QUARANTINED` → 해제             | 정상                      |         0 |         0 | 예             | `CLOSED` + 재관찰, 원자 해제(`347 ms`), `INTERRUPTED` 보존                             | PASS |
| `SVC-KILL-05`       | 실 Paper                 | 로컬 서비스                    | `AFTER_APPLY_BEFORE_RESULT`                           | `EXECUTING`                     | 1 (수신 후 결과저장 전) | 미완료 `WRITE_INTENT`                        | op #1 `COMMITTED`     | 1블록 적용                           | `INTERRUPTED`                                        | 1(미완료 의도) | `QUARANTINED` → 해제             | op #1 `GRANTED`           |         0 |         0 | 예             | `CLOSED(APPLIED)` + 재관찰, 원자 해제(`375 ms`)                                        | PASS |
| `SVC-KILL-06`       | 실 Paper                 | 로컬 서비스                    | `AFTER_WRITE_RESULT_PERSIST`                          | `EXECUTING`                     | 1 (op #1 완료)          | op #1 `WRITE_RESULT` 완료                    | op #1 `COMMITTED`     | 1블록 적용                           | `INTERRUPTED`                                        |              0 | `AVAILABLE`                      | op #1 `GRANTED`           |         0 |         0 | 예             | 정상 조회(`168 ms`), `INTERRUPTED` 보존                                                | PASS |
| `SVC-KILL-07`       | 실 Paper                 | 로컬 서비스                    | `AT_EVALUATION_START`                                 | `EVALUATING`                    | 2 (전 블록 완료)        | op #1~2 `WRITE_RESULT` 완료                  | op #1~2 `COMMITTED`   | 2블록 적용                           | `INTERRUPTED`                                        |              0 | `AVAILABLE`                      | op #1~2 `GRANTED`         |         0 |         0 | 예             | 정상 조회(`142 ms`), 거짓 `COMPLETED` 없음                                             | PASS |
| `SVC-KILL-08`       | 실 Paper                 | 로컬 서비스                    | `BEFORE_SUMMARY_COMMIT`                               | `EVALUATING`                    | 2 (평가 계산 완료)      | 최종 요약 미커밋                             | op #1~2 `COMMITTED`   | 2블록 적용                           | `INTERRUPTED`                                        |              0 | `AVAILABLE`                      | op #1~2 `GRANTED`         |         0 |         0 | 예             | 정상 조회(`148 ms`), 거짓 `COMPLETED` 없음                                             | PASS |
| `PAPER-KILL-01`     | 실 Paper                 | Paper JVM                      | `AFTER_INTENT_PERSIST` (BUILD)                        | `EXECUTING`                     | 1                       | `WRITE_RESULT(UNKNOWN)`                      | `IN_PROGRESS`         | 0블록 (`.mca`)                       | `PARTIAL`                                            |              1 | `QUARANTINED` → 해제             | `BROKEN` 무효화           |         0 |         0 | 예             | `CLOSED(UNKNOWN)` + 재관찰(`474 ms`), `productWriteReady=false`                        | PASS |
| `PAPER-KILL-02`     | 실 Paper                 | Paper JVM                      | `AFTER_BLOCK_MUTATION` (BUILD)                        | `EXECUTING`                     | 1                       | `WRITE_RESULT(UNKNOWN)`                      | `IN_PROGRESS`         | 0블록 (미플러시 `.mca`)              | `PARTIAL`                                            |              1 | `QUARANTINED` → 해제             | `BROKEN` 무효화           |         0 |         0 | 예             | `CLOSED(UNKNOWN)` + 재관찰(`427 ms`), `productWriteReady=false`                        | PASS |
| `PAPER-KILL-03`     | 실 Paper                 | Paper JVM                      | `BEFORE_RESPONSE_SEND` (BUILD)                        | `EXECUTING`                     | 1                       | `WRITE_RESULT(UNKNOWN)`                      | `COMMITTED` (`fsync`) | **0블록 (비동기 `.mca` 간극)**       | `PARTIAL`                                            |              1 | `QUARANTINED` → 해제             | `BROKEN` 무효화           |         0 |         0 | 예             | `CLOSED(APPLIED)` + 재관찰(`376 ms`), `productWriteReady=false`                        | PASS |
| `PAPER-KILL-04`     | 실 Paper                 | Paper JVM                      | `AFTER_RECOVERY_MUTATION` (RECOVERY)                  | `EXECUTING`                     | 1 (복구 1번)            | `WRITE_RESULT(UNKNOWN)`                      | `IN_PROGRESS`         | 2블록 (원본 `.mca` 보존)             | `PARTIAL`                                            |              1 | `QUARANTINED` → 해제             | `BROKEN` 무효화           |         0 |         0 | 예             | `CLOSED(UNKNOWN)` + 재관찰(`424 ms`), `productWriteReady=false`                        | PASS |
| `DUAL-KILL-01`      | 실 Paper                 | Paper + 로컬 서비스 동시       | `BEFORE_RESPONSE_SEND` + 응답 대기 중 동시 `SIGKILL`  | `EXECUTING`                     | 1                       | 미완료 `WRITE_INTENT`                        | `COMMITTED` (`fsync`) | 재시작 후 `.mca` 관찰                | `INTERRUPTED` (서비스 선기동 시 `WORLD_UNAVAILABLE`) |              1 | `QUARANTINED` → 해제             | `BROKEN` 무효화           |         0 |         0 | 예             | `CLOSED(APPLIED)` + 재관찰, 원자 해제, `INTERRUPTED` 보존                              | PASS |
| `PROXY-DROP-01`     | 실 Paper (테스트 프록시) | UDS 통신 경계                  | op #2 커밋 후 응답 드롭 + 구 세션 재전송              | `EXECUTING`                     | 2                       | op #1 `APPLIED`, op #2 `UNKNOWN`             | op #1~2 `COMMITTED`   | 2블록 적용, 지연 `(5,0,5)` 0변경     | `PARTIAL`                                            |              1 | 재시작 유지 → 원자 해제          | `INTACT` 유지             |         0 |         0 | 예             | `CLOSED(APPLIED)`(`322 ms`), 구 세션 재전송 `FORBIDDEN`, `productWriteReady=true` 복귀 | PASS |
| `CANCEL-01~02`      | 실 Paper                 | CLI 사용자 취소                | `PREPARING`/`AWAITING_APPROVAL`                       | `PREPARING`/`AWAITING_APPROVAL` | 0                       | `CANCELLED`                                  | 0건                   | 0블록                                | `CANCELLED`                                          |              0 | `AVAILABLE`                      | 변동 없음                 |         0 |         0 | 예             | 해당 없음 (반복 취소 멱등)                                                             | PASS |
| `CANCEL-03~05`      | 실 Paper                 | CLI 사용자 취소                | `EXECUTING` 초(9)·중(22)·후반(55, 4청크)              | `EXECUTING`                     | 10/23/56                | `PARTIAL` (전송 중 1건 `UNKNOWN`)            | 10/23/56 `COMMITTED`  | 10/23/56블록                         | `PARTIAL`                                            |     1(전송 중) | `QUARANTINED` → 해제             | 10/23/56 `GRANTED`        |         0 |         0 | 예             | `CLOSED(APPLIED)` + 원자 해제, 부분 역순 복구 0블록 완결                               | PASS |
| `CANCEL-06`         | 실 Paper                 | CLI 사용자 취소                | `RECOVERY` 실행 중 (20/56)                            | `EXECUTING` (복구)              | 21                      | `PARTIAL` (전송 중 1건 `UNKNOWN`)            | 21 복구 `COMMITTED`   | 잔여 35블록                          | `PARTIAL`                                            |     1(전송 중) | `QUARANTINED` → 해제             | 21 `INVALIDATED`, 35 유지 |         0 |         0 | 예             | 2차 `recover`가 정확히 잔여 35블록만 복구                                              | PASS |
| `EXT-EDIT-01`       | 실 Paper                 | Paper 콘솔 외부 명령           | `verifyOwnership` 후 동일 `minecraft:stone` 외부 편집 | `AWAITING_APPROVAL`→`EXECUTING` | 0 (차단)                | 복구 실패 기록                               | `TAINTED/BROKEN`      | `(10,0,10)` `stone` 보존 (제거 0)    | 복구 종료코드 8, 원본 `COMPLETED`                    |              0 | 차단(`BROKEN`)                   | 전역 무효화               |         0 |         0 | 예             | `productWriteReady=false`, 제거 `0건`                                                  | PASS |
| `EXT-EDIT-02`       | Vitest Fixture           | 개별 좌표 `RecoveryGuard`      | 동일 `BlockId` / 타 블록 외부 편집                    | `EXECUTING` (복구)              | 구역 A 잔여만           | `OWNERSHIP_UNPROVEN` / `WORLD_CONFLICT` 제외 | 테스트 어댑터         | 변조 2좌표 보존(제거 0), 구역 B 보존 | `COMPLETED`(잔여) / 제외 기록                        |              0 | `AVAILABLE`                      | 구역 B 소유권 보존        |         0 |         0 | 예             | 변조 좌표 제거 `0건`                                                                   | PASS |
| `TOMBSTONE-01`      | Vitest Fixture           | 직접 어댑터 통신               | 전송 전 취소(`NOT_ISSUED`) → 툼스톤 → 지연 프레임     | `EXECUTING`                     | 0 (전송 전 중단)        | `NOT_ISSUED`                                 | 툼스톤 생성           | 변경 0                               | `CANCELLED`                                          |              0 | `AVAILABLE`                      | 변동 없음                 |         0 |         0 | 예             | 지연 프레임 `FORBIDDEN`, 변경 `0건`                                                    | PASS |
| `LEDGER-IO-01`      | Vitest Fixture           | 서버 원장 / 로컬 `FileJournal` | 서버 `JOURNAL_ERROR`, 로컬 `ENOSPC`, 30초 대조 초과   | `EXECUTING`                     | 1 (2번 전 중단)         | 미완료/실패 기록                             | `JOURNAL_ERROR` 0변경 | 0 또는 1                             | `INTERRUPTED`                                        |              1 | 30초 초과 시 유지 → 정상 시 해제 | 변동 없음                 |         0 |         0 | 예             | `INTERRUPTED` 보존                                                                     | PASS |
| `LEDGER-CORRUPT-01` | Vitest Fixture           | 로컬 `FileJournal`             | 불완전 끝 `REC1` 절단 / 중간 바이트 변조              | 재시작 복원                     | 0                       | 절단 복원 / 변조 `STORE_UNCERTAIN`           | 변동 없음             | 변경 0                               | 격리 유지 / Fail-Closed                              |              1 | `QUARANTINED` / Fail-Closed      | 변동 없음                 |         0 |         0 | 예             | 손상 시 신규 쓰기 차단                                                                 | PASS |

---

## 2. 재현 절차

모든 테스트는 기존 `.local-mc-test/build-09/` 원본과 사용자 월드를 건드리지 않고 `.local-mc-test/fault-10/` 전용 격리 디렉터리에서만 실행된다.

### 2.1 자동화 Vitest 스위트 (AT-04/05/10 음성 사례·개별 좌표 제외·원장 I/O 장애)

```bash
pnpm --filter @voxelmind/cli exec vitest run test/minecraft-fault-recovery-at04-05-10.test.ts
```

### 2.2 실 Paper 정상 80블록 건축 및 별도 80블록 역순 복구 (`25576`)

```bash
# 1단계: 격리 서버 부트스트랩 + 건축 전 Snapshot 확보 + 승인 전 미리보기(쓰기 0회)
node tests/minecraft-fault10-normal-recovery.integration.mjs --mode setup-and-prepare

# 2단계: 사용자 명시적 승인 후 실제 80블록 건축 + 별도 80블록 역순 복구 + 정상 재시작 검증
node tests/minecraft-fault10-normal-recovery.integration.mjs --mode run-build-and-recovery
```

### 2.3 실 Paper AT-04 전 구간 취소·부분 복구·4청크 교차 복구 (`25577`)

```bash
node tests/minecraft-fault10-cancel-and-recovery.integration.mjs
```

### 2.4 실 Paper AT-05 인접 구역 A/B 독립 복구·동일 `BlockId` 외부 편집 보호·비정상 크래시 소유권 무효화 (`25578`, `25583`)

```bash
node tests/minecraft-fault10-at05-ownership.integration.mjs
```

### 2.5 실 Paper 로컬 서비스 `SIGKILL`(8지점)·Paper JVM `SIGKILL`(4지점)·양측 동시 `SIGKILL`·AT-10 지연 프레임 및 격리 해제 (`25579~25586`)

```bash
# 전체 순차 실행
node tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part all

# 또는 포트/디렉터리가 분리된 파트별 병렬 실행
node tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part 1,3,4
node tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part 2
```
