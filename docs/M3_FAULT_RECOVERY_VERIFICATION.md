# VoxelMind M3 10/12 검증 보고서 — 실제 Minecraft 장애·취소·재시작·격리 및 제한된 복구 통합 검증

- 상태: **M3 10/12 완료 (`PASS` — 11단계 성능 벤치마크 진입 가능 `GO`)**
- 작성일: 2026-12-22
- 기준 커밋(HEAD): `060e1cc` (`M3 09 Minecraft 기준 집 건축 AT-01~03 통합 테스트와 데모·검증 문서 추가`)
- 상위 계약: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [ADR-0006~0011](adr/README.md)
- 세부 크래시 매트릭스 및 재현 절차: [M3_CRASH_MATRIX.md](M3_CRASH_MATRIX.md)

> **민감정보 비노출 준수**
> 본 문서에는 `bridge.token`, `bridge.secret`, `writeApprovalToken`, 세션 토큰, `approvalId`, `mcown-v2` / `mccls-v2` / `mcobs-v2` 원문 서명 값을 일절 기록하지 않는다.

---

## 1. 장애 및 복구 실증 환경

| 항목                | 실증 기준                                                                                                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minecraft / Paper   | Minecraft Java Edition `1.21.11`, Paper Build `133` (`paper-1.21.11-133.jar`)                                                                                                                                                                                                                 |
| 브리지 플러그인     | `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`, OpenJDK `21`, Gradle Wrapper `8.14.3`)                                                                                                                                                                                                            |
| Node.js / pnpm / OS | Node.js `24.13.1`, pnpm `12.21.0`, Linux WSL2 Ubuntu `24.04.5` (`ext4` POSIX `flock(2)`)                                                                                                                                                                                                      |
| 전용 격리 루트      | `.local-mc-test/fault-10/` (사용자 Minecraft 월드 및 `.local-mc-test/build-09/`와 완전 분리)                                                                                                                                                                                                  |
| 네트워크·인증       | `127.0.0.1` 루프백 전용, 포트 `25576~25586`, `online-mode=true`, `white-list=true`, `max-players=0`, `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`                                                                                                                  |
| 제품 실행 경로      | `CLI` → `LocalServiceIpcClient` → UDS `LocalTaskServiceHost` → `AgentCoreService` → `BuildEngine` → `MinecraftWorldAdapter` → `VoxelMindBridge` → Paper 메인 스레드 → 영속 원장(`bridge-ledger.log`, `ownership-ledger.log`)                                                                  |
| 장애 주입 격리 원칙 | 제품 CLI 플래그나 공개 API에 장애 주입 명령을 노출하지 않음. Paper 측 `TestFaultHook`은 서버 전용 설정(`bridge-bootstrap.properties`, `0600`)으로만 활성화되며, 로컬 서비스 크래시는 테스트 전용 워커(`tests/helpers/minecraft-service-crash-worker.mjs`)와 로컬 테스트 UDS 프록시로만 주입함 |

### 전용 격리 테스트 월드 구성 (`.local-mc-test/fault-10/`)

| 하위 디렉터리         | 포트    | 월드명                   | 검증 대상                                                                                                           |
| --------------------- | ------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `normal-recovery/`    | `25576` | `fault10_normal_world`   | 정상 5×4×5 기준 집 80블록 건축 → 별도 RECOVERY 승인 → 80블록 엄격 역순 복구 → 정상 재시작 영속 보존                 |
| `partial-cancel/`     | `25577` | `fault10_cancel_world`   | AT-04 전 구간 취소(준비/승인대기/초·중·후반/복구 중), 부분 복구, 4청크 교차 부분 건축·복구                          |
| `ownership-conflict/` | `25578` | `fault10_own_world`      | 인접 구역 A/B 독립 복구 및 실 Paper 동일 `BlockId` 외부 편집 보호                                                   |
| `ownership-crash/`    | `25583` | `fault10_owncrash_world` | Paper 비정상 `SIGKILL` 이후 단독 편집 단절(`BROKEN`) 및 복구 거절(`UNSUPPORTED`)                                    |
| `service-crash/`      | `25579` | `fault10_svccrash_world` | 로컬 작업 서비스 결정적 8개 지점 OS `SIGKILL` 및 재시작 복원·격리 대조                                              |
| `paper-crash-intent/` | `25580` | `fault10_pcr_intent`     | Paper JVM `SIGKILL` (`AFTER_INTENT_PERSIST`)                                                                        |
| `paper-crash-mutate/` | `25584` | `fault10_pcr_mutate`     | Paper JVM `SIGKILL` (`AFTER_BLOCK_MUTATION`)                                                                        |
| `paper-crash-resp/`   | `25585` | `fault10_pcr_resp`       | Paper JVM `SIGKILL` (`BEFORE_RESPONSE_SEND`, `bridge-ledger.log` fsync vs `.mca` 불일치 실증)                       |
| `paper-crash-rec/`    | `25586` | `fault10_pcr_rec`        | Paper JVM `SIGKILL` (`AFTER_RECOVERY_MUTATION`, 복구 중 서버 크래시)                                                |
| `dual-crash/`         | `25581` | `fault10_dual_world`     | Paper + 로컬 서비스 동시 `SIGKILL` 및 재시작 순서(서비스 선기동 Fail-Closed vs Paper 선기동)                        |
| `quarantine/`         | `25582` | `fault10_quar_world`     | AT-10 테스트 UDS 프록시 응답 드롭 `UNKNOWN` → 재시작 영속 격리 → `reconcile` 원자 해제 → 구 세션 재전송 `FORBIDDEN` |

---

## 2. 기존 09단계 데모 원본 보존 확인

M3 09단계에서 완성한 최초 기준 집 데모 월드(`.local-mc-test/build-09/`)와 시각화·문서 산출물은 10단계 전체 작업 전·후에 SHA-256 해시 대조로 **100% 무변경(bit-identical)** 보존을 확인했다(`.local-mc-test/build-09-view/`는 미존재 상태 유지).

| 보존 대상 파일                                                                          | 작업 전·후 SHA-256 (일치)                                          |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `.local-mc-test/build-09/server/build09_world/region/r.-1.-1.mca`                       | `b00a29a1905d445fdb44447385e13c232f6dc610d0fe6596cd5ea4d0dec0b859` |
| `.local-mc-test/build-09/server/build09_world/region/r.-1.0.mca`                        | `c50d1f6b140988e219a436a7e75cd100a42866c8a41f8e69159a03e7b6c643dc` |
| `.local-mc-test/build-09/server/build09_world/region/r.0.-1.mca`                        | `6647127f954afee1af44ba6321d1b5dafe1543a3662a0c9bb6da3dceee09a1c`  |
| `.local-mc-test/build-09/server/build09_world/region/r.0.0.mca`                         | `105d01c428e18bf6d5c008d2932af342c0effa38ca7204d4fb9c582c68771a6b` |
| `.local-mc-test/build-09/bdata/bridge-ledger.log`                                       | `f3857134f773cd2e53e2d76db1babdf621f7776e3a050db044d9228231967652` |
| `.local-mc-test/build-09/bdata/ownership-ledger.log`                                    | `b743401e11409caab7794455f4d18510234e8246faf8c590b1064e74335135ae` |
| `.local-mc-test/build-09/sdata/worlds/w-f6a65a557f40eb784f35b124b02f7d21/world.journal` | `53ca5c6a48b96299dda87af6647048584d8ca17a0d6065a813d2abd842ec78b5` |
| `docs/assets/m3-reference-house-isometric.svg`                                          | `19cdbc76efcd41419ae50ee672667f51eb97028f3940a1608915ca64f83090c3` |
| `docs/M3_REFERENCE_HOUSE_DEMO.md`                                                       | `98e24ad05baa7bc36f7ced6ab2157cfd34e2426b03631035934756750d6a2d32` |

---

## 3. 정상 80블록 역순 복구 (실 Paper 실증)

- 검증 스크립트: `tests/minecraft-fault10-normal-recovery.integration.mjs`
- 대상 세계: `fault10_normal_world` (`127.0.0.1:25576`, `canonicalWorldId: mc-paper:60b1c597-8bc4-425c-acb1-dcab66dd5168:6a7fdea9-873c-447d-8b2a-2cd901373e55:minecraft:overworld`)
- 건축 영역: `(0,0,0) ~ (4,3,4)` (100셀), 인접 비교 영역: `(-2,-2,-2) ~ (6,5,6)` (648셀, 외곽 548셀)
- 명시적 사용자 승인 경계: `setup-and-prepare` 단계에서 `AWAITING_APPROVAL` 계획 미리보기 확보(승인 전 `bridge-ledger.log = 0 B`) 후 사용자 명시 승인(`yes`)을 받아 실행함. 이전 `build-09` 승인은 재사용하지 않았으며, BUILD와 RECOVERY 승인을 엄격히 분리함.

| 검증 항목                        | 실측 결과                                                                                                                                                                          | 판정 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 건축 전 기준 Snapshot            | 100셀 전원 `minecraft:air` (`hash: 322544b7...`), 비교 영역 648셀 전원 `minecraft:air` (`hash: 36f55eb2...`)                                                                       | PASS |
| 정상 80블록 BUILD 실행           | `task-5cb71b98-9` (`exec-5cb71b98-16`), `stone` 25 + `oak_planks` 55 = 80블록 적용, 100/100셀 `COMPLETED` (`4,316 ms`, `18.54 blocks/sec`)                                         | PASS |
| 소유권 원장 발급                 | `ownership-ledger.log`에 `GRANTED` 80건 영속 기록                                                                                                                                  | PASS |
| 별도 `RECOVERY` 작업 생성        | `task-5cb71b98-181`, `sourceTaskId === task-5cb71b98-9`, 예정 복구 80건 / 제외 0건, **원본 적용 순서의 엄격 역순** 일치                                                            | PASS |
| BUILD 승인의 RECOVERY 사용 차단  | 원본 BUILD `approvalId`로 RECOVERY `execute` 시도 시 거절, 쓰기 `0회`                                                                                                              | PASS |
| 별도 RECOVERY 승인 및 실행       | `exec-5cb71b98-188`, 80블록 엄격 역순 복구 `COMPLETED` (`4,227 ms`, `18.93 blocks/sec`)                                                                                            | PASS |
| 복구 완료 후 상태 및 외곽 무변경 | 건축 영역 100셀 Snapshot이 건축 전 `preBuildSnapshotHash`(`322544b7...`)와 일치, 비교 영역 648셀이 `preCompareSnapshotHash`(`36f55eb2...`)와 일치(외곽 548셀 변경 `0건`)           | PASS |
| 소유권 소비 및 중복 복구 차단    | `ownership-ledger.log`에 `INVALIDATED` 80건 기록, 동일 복구 재실행 쓰기 `0회`, 2차 `recover` 요청 `REJECTED(RECOVERY_UNAVAILABLE)`                                                 | PASS |
| 정상 재시작 이후 영속 보존       | 서비스 정상 중지 + Paper `stop` → Paper 재기동(`5,796 ms`) + 서비스 재기동(`158 ms`) 후 원본 BUILD(`COMPLETED`)·RECOVERY(`COMPLETED`) 독립 보존 및 100셀 전원 `minecraft:air` 유지 | PASS |

---

## 4. 실제 부분 건축 및 취소 (AT-04 실 Paper 실증)

- 검증 스크립트: `tests/minecraft-fault10-cancel-and-recovery.integration.mjs` (`127.0.0.1:25577`, `fault10_cancel_world`)
- 실시간 CLI `cancel`이 Paper 메인 스레드에서 처리 중인 RPC(`SEND_INVOKED` 이후)와 겹칠 때의 실제 안전 전이(`unknown=1` → `WORLD_QUARANTINED` → `reconcile`로 서버 원장 `CLOSED(APPLIED)` 확정·원본 `PARTIAL` 유지·격리 해제)까지 실 Paper에서 그대로 실증했다.

| 취소 시점                                            | 작업 ID             | 최종 상태   | `confirmedApplied` | `confirmedNotApplied` | `notIssued` | 미진입(`unprocessed`) | `unknown` | 취소 후 신규 발행 | 실서버 결과 및 대조                                                                               |
| ---------------------------------------------------- | ------------------- | ----------- | -----------------: | --------------------: | ----------: | --------------------: | --------: | ----------------: | ------------------------------------------------------------------------------------------------- |
| 1. `PREPARING`/`AWAITING`                            | `task-d72a84fe-1`   | `CANCELLED` |                  0 |                     0 |           0 |                    80 |         0 |                 0 | 실세계 비공기 0개, 반복 취소 멱등(`accepted=false`)                                               |
| 2. `AWAITING_APPROVAL`                               | `task-d72a84fe-9`   | `CANCELLED` |                  0 |                     0 |           0 |                    80 |         0 |                 0 | 실세계 비공기 0개                                                                                 |
| 3. `EARLY_EXECUTING` (`(6,0,0)~(10,3,4)`)            | `task-d72a84fe-137` | `PARTIAL`   |                  9 |                     0 |           0 |                    70 |         1 |                 0 | 전송 중 1건 `UNKNOWN` → `QUARANTINED` → `reconcile` `CLOSED(APPLIED)` + 격리 해제(`PARTIAL` 보존) |
| 4. `MID_EXECUTING` (`(6,0,6)~(10,3,10)`)             | `task-d72a84fe-17`  | `PARTIAL`   |                 22 |                     0 |           0 |                    57 |         1 |                 0 | 실세계 23블록(22+대조확정1), 500ms 대기 후 신규 배치 `0건`, 반복 취소 멱등(`accepted=false`)      |
| 5. `LATE_EXECUTING` 4청크 교차 (`(-2,0,-2)~(2,3,2)`) | `task-d72a84fe-205` | `PARTIAL`   |                 55 |                     0 |           0 |                    24 |         1 |                 0 | 실세계 56블록(55+대조확정1), `reconcile` 후 격리 해제(`PARTIAL` 보존)                             |
| 6. `DURING_RECOVERY` (4청크 교차 복구 중)            | `task-d72a84fe-333` | `PARTIAL`   |                 20 |                     0 |           0 |                    35 |         1 |                 0 | 21블록 복구 후 중단(잔여 35블록), `reconcile` 후 격리 해제                                        |

- 참고(모의/결정론 보완 검증): 전송 직전 취소(`NOT_ISSUED`, 전송 바이트 0)는 [minecraft-fault-recovery-at04-05-10.test.ts](file:///home/onyxsard/workspace/voxelmind/apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts) Test 3에서, `REVALIDATING`·`EVALUATING` 경계 중단은 기존 M2 스위트 및 10단계 로컬 서비스 `SIGKILL`(`AT_EVALUATION_START`, `BEFORE_SUMMARY_COMMIT`)에서 추가 검증했다.

---

## 5. 부분 실행 이후 제한적 복구 (실 Paper 실증)

- **중반 부분 건축 복구 (`task-d72a84fe-17` → `task-d72a84fe-79`)**:
  - 80블록 예정 중 실제 적용된 **23블록**(`confirmedApplied` 22 + `reconcile`에서 유효 `mcown-v2` 소유권 증거가 확정된 `CLOSED(APPLIED)` 1)만 복구 후보에 엄격 역순으로 포함되었고, 미적용 **57개 좌표**에는 쓰기가 `0회` 발생했다.
  - 별도 복구 승인 및 실행(`1,375 ms`) 후 해당 영역의 비공기 블록은 **`0개`** 로 완전히 복원되었다.
- **4청크 교차 부분 건축 + 복구 중 취소 + 잔여 2차 복구 (`task-d72a84fe-205`)**:
  - 56블록 부분 건축 후 1차 복구(`task-d72a84fe-333`)가 21블록 시점에서 취소되어 35블록이 남았고, 동일 원본 작업에 대해 2차 `recover`를 생성하자 **이미 복구된 21개 좌표는 자동 제외**되고 **정확히 남은 35개 소유 블록만** 복구 계획에 포함되어 실행 후 비공기 **`0개`** 로 정리되었다.
- **미확정/소유권 미증명 좌표 제외**: 소유권 증거가 없거나 외부 편집된 좌표의 복구 제외(`OWNERSHIP_UNPROVEN` / `WORLD_CONFLICT`)는 실 Paper 및 Vitest 스위트 양측에서 검증했다(§12~§13 참조).

---

## 6. 로컬 서비스 장애 (`SIGKILL`, 실 Paper 실증)

- 검증 스크립트: `tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part 1` + `tests/helpers/minecraft-service-crash-worker.mjs` (`127.0.0.1:25579`, Paper 연속 가동 중)
- 고정 `sleep`이 아니라 `onExecutionScopeChanged` / `onExecutionTrace` / `onEvaluationTrace`의 결정적 동기 장벽(`BARRIER_REACHED` + `Atomics.wait`) 도달을 로그로 확인한 뒤 테스트 워커 프로세스에만 실제 OS `SIGKILL`을 전달했다.
- **8개 크래시 지점 전체 PASS**:
  - `AFTER_START_EXECUTION` → 재시작 `INTERRUPTED` / `AVAILABLE` (`143 ms`), 자동 재발행 `0회`
  - `AFTER_WRITE_INTENT_PERSIST` → 재시작 `INTERRUPTED` / `QUARANTINED` (`183 ms`) → `reconcile` 격리 해제 (`351 ms`), 자동 재발행 `0회`
  - `BEFORE_DISPATCH_SEND` → 재시작 `INTERRUPTED` / `QUARANTINED` (`192 ms`) → `reconcile` 격리 해제 (`387 ms`), 자동 재발행 `0회`
  - `AFTER_SEND_BEFORE_REPLY` → 재시작 `INTERRUPTED` / `QUARANTINED` (`232 ms`) → `reconcile` 격리 해제 (`347 ms`), 자동 재발행 `0회`
  - `AFTER_APPLY_BEFORE_RESULT` → 재시작 `INTERRUPTED` / `QUARANTINED` (`228 ms`) → `reconcile` 격리 해제 (`375 ms`), 자동 재발행 `0회`
  - `AFTER_WRITE_RESULT_PERSIST` → 재시작 `INTERRUPTED` / `AVAILABLE` (`188 ms`), 자동 재발행 `0회`
  - `AT_EVALUATION_START` → 재시작 `INTERRUPTED` / `AVAILABLE` (`186 ms`), 자동 재발행 `0회`
  - `BEFORE_SUMMARY_COMMIT` → 재시작 `INTERRUPTED` / `AVAILABLE` (`200 ms`), 자동 재발행 `0회`
- 모든 8개 사례에서 OS `flock` 재획득 성공, `FileJournal` 복원 `INTERRUPTED` 유지, `reconcile` 이후에도 원본 `INTERRUPTED` 상태가 `COMPLETED`로 변조되지 않았으며, 새 승인 없는 자동 재개는 `0회`였다.

---

## 7. Paper 서버 장애 (`SIGKILL`, 실 Paper 실증)

- 검증 스크립트: `tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part 2` (`127.0.0.1:25580, 25584~25586`, 로컬 서비스 연속 가동 중)
- 서버 설정 전용 `TestFaultHook`의 `TEST_FAULT_HOOK_REACHED` 로그 확인 직후 전용 Paper JVM에만 실제 OS `SIGKILL`을 전달했다.

| 크래시 지점               | 작업 유형  | `unknown` | `bridge.token` 회전 | `resolveWrite` 결과   | 재시작 후 `.mca` 실블록 수 | 격리 해제 후 `exclusiveEditingStatus` | 격리 해제 후 `productWriteReady` | 자동 재발행 |
| ------------------------- | ---------- | --------: | ------------------- | --------------------- | -------------------------: | ------------------------------------- | -------------------------------- | ----------: |
| `AFTER_INTENT_PERSIST`    | `BUILD`    |         1 | 예                  | `CLOSED(UNKNOWN)`     |                          0 | `BROKEN`                              | `false`                          |           0 |
| `AFTER_BLOCK_MUTATION`    | `BUILD`    |         1 | 예                  | `CLOSED(UNKNOWN)`     |                          0 | `BROKEN`                              | `false`                          |           0 |
| `BEFORE_RESPONSE_SEND`    | `BUILD`    |         1 | 예                  | **`CLOSED(APPLIED)`** |                      **0** | `BROKEN`                              | `false`                          |           0 |
| `AFTER_RECOVERY_MUTATION` | `RECOVERY` |         1 | 예                  | `CLOSED(UNKNOWN)`     |              2 (원본 보존) | `BROKEN`                              | `false`                          |           0 |

### 핵심 실증: `bridge-ledger.log` `fsync` vs Paper 비동기 `.mca` 저장 간극

- `BEFORE_RESPONSE_SEND` 사례에서 서버 `bridge-ledger.log`는 `COMMITTED` 레코드를 이미 `fsync`했기 때문에 재시작 후 `world.resolveWrite`는 `CLOSED(APPLIED)`를 반환했다.
- 그러나 Paper의 청크 `.mca` 리전 파일 저장은 메인 스레드 `setBlockData`마다 동기 플러시되지 않고 비동기로 수행되므로, `SIGKILL` 직후 재기동한 실세계에는 해당 블록이 디스크에 남지 않아 **`solidsAfterRestartMca = 0`** 상태가 실제로 관찰되었다.
- VoxelMind는 **처리 종결(`CLOSED`)**, **원장 과거 결과(`APPLIED`)**, **종결 이후 실제 관찰(`minecraft:air`)**, **단독 편집 연속성(`BROKEN`)**을 독립 관리하므로, 이 불일치 상황에서도 원본 작업을 거짓 `COMPLETED`로 승격하지 않으며 격리 해제 이후에도 `productWriteReady=false`를 엄격히 유지한다.

---

## 8. 양측 동시 장애 (`SIGKILL`, 실 Paper 실증)

- 검증 스크립트: `tests/minecraft-fault10-crash-and-quarantine.integration.mjs --part 3` (`127.0.0.1:25581`, `fault10_dual_world`)
- 실제 제품 CLI 로컬 작업 서비스와 Paper JVM을 연결해 `BEFORE_RESPONSE_SEND`(서버 `COMMITTED` 영속 완료 ~ 로컬 `WRITE_RESULT` 직전 경계)에 도달했을 때 **`Promise.all([paper.killHard(), svc.killHard()])`** 로 양측 프로세스에 동시에 OS `SIGKILL`을 주입했다.
- **재시작 순서 검증 1 (서비스 선기동)**: Paper 미기동 상태에서 `service start --profile minecraft` 실행 → 시뮬레이션 대체 없이 즉시 종료 코드 `3`(`WORLD_UNAVAILABLE`)으로 Fail-Closed 거절.
- **재시작 순서 검증 2 (Paper 선기동 → 서비스 기동)**: Paper 재기동 후 서비스 기동 시 원본 작업 `task-26387185-1`이 `INTERRUPTED` + `QUARANTINED`로 정확히 복원되었고, `reconcile`이 서버 원장 `CLOSED(APPLIED)`와 종결 이후 재관찰을 검증해 로컬 격리를 해제하면서도 원본 `INTERRUPTED` 상태를 유지했다.

---

## 9. 지연 프레임 및 `UNKNOWN` (실 Paper 프록시 + Vitest 검증)

- **실 Paper 테스트 UDS 프록시 (`--part 4`, `127.0.0.1:25582`)**:
  - 2블록 배치 중 2번째 `world.applyBlock` 요청 프레임을 캡처하고, Paper가 실제 커밋 후 응답을 반환하는 순간 테스트 프록시가 소켓을 절단해 응답 유실 `UNKNOWN`을 주입했다.
  - 로컬 서비스는 즉시 종료 코드 `8`(`WORLD_QUARANTINED`)로 중단하고 자동 재발행을 `0회`로 차단했다.
  - 이후 `reconcile`이 구 세션 펜싱(`fencePriorSessions=true`)으로 종결을 확정한 뒤, 캡처해 둔 구 `sessionEpoch`의 `world.applyBlock` 프레임을 새 미사용 좌표 `(5,0,5)` 대상으로 실 Paper 브리지에 재전송했으나 Paper가 **`FORBIDDEN`** 으로 즉시 거절했고 `(5,0,5)`의 실제 블록 변경은 **`0건`** 이었다.
- **모의/직접 어댑터 보완 검증 (`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts` Test 3)**:
  - 전송 전 취소(`NOT_ISSUED`, 0 bytes 전송)와 `UNKNOWN` 구분, 미도착 연산의 `world.resolveWrite` 툼스톤 생성(`CLOSED/NOT_APPLIED`), 툼스톤 이후 지연 프레임 도착 시 `FORBIDDEN` 거절 및 실제 블록 변경 `0건`을 검증했다.

---

## 10. 종결 증거 및 세션 펜싱

- 실 Paper `reconcile` 실행 시 `MinecraftWorldAdapter.resolve()`가 `world.resolveWrite(fencePriorSessions=true)`를 호출해 Paper `SessionFenceStore`(`session-fence.json`)의 최소 허용 `sessionEpoch`를 단조 증가시키고, `EvidenceSigner`가 서명한 `mccls-v2` 종결 증명과 `causalSeq`를 반환한다.
- 로컬 `AgentCoreService`의 `ReconciliationCoordinator`는 `mccls-v2` 검증기(`adapter.getClosureProofVerifier()`)와 `mcobs-v2` 관찰 출처 검증기(`adapter.getObservationProvenanceVerifier()`)를 통해 종결 이후 `causalSeq`의 재관찰임을 교차 검증한 뒤에만 `FileJournal.releaseQuarantine()` 단일 커밋을 수행한다.

---

## 11. 세계 격리 및 원자적 해제

### 실 Paper 검증 (`--part 4`)

1. 응답 유실 `UNKNOWN` 발생 → 로컬 `FileJournal`에 영속 격리 기록, `service status`에서 `gate.status === "QUARANTINED"`, `productWriteReady === false`.
2. 격리 중 인접 구역 B(`(10,0,10)~(11,0,10)`) 신규 `prepare` 차단(종료 코드 `8`), `recover` 차단(종료 코드 `8`).
3. 로컬 서비스 정상 중지 후 재기동 시에도 `QUARANTINED` 및 `productWriteReady === false` 영속 유지.
4. `voxelmind reconcile` (`322 ms`) → `CLOSED` + 종결 이후 `mcobs-v2` 재관찰 → 원자적 격리 해제(`quarantineReleased: true`, `worldGate.status: "AVAILABLE"`), 원본 `PARTIAL` 보존.
5. Paper 자체가 정상이었던(네트워크 단절만 발생한) 경우에만 `productWriteReady === true` 복귀; Paper가 `SIGKILL`로 비정상 종료했던 사례(§7)에서는 격리가 해제되어도 `exclusiveEditingStatus === "BROKEN"`이므로 `productWriteReady === false`를 유지.

### 격리 유지 음성 사례 검증 (`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts` Test 1 & Test 4)

다음 8가지 실패 조건에서 모두 **격리가 유지**됨을 검증했다:

- `PENDING` 상태 잔존, `UNKNOWN` 미종결, 타 세계 `canonicalWorldId` 종결 증거(`WRONG_WORLD_PROOF`), 종결 증거 누락(`MISSING_PROOF`), 종결 이전 `causalSeq` 관찰(`PRE_CLOSURE_OBSERVATION`), 재관찰 연속 실패(NFR-04 1회 재시도 초과), 30초 대조 예산 초과(`TIMEOUT`), 로컬 저널 `WRITE_RESULT` `ENOSPC` / 손상 레코드 Fail-Closed.

---

## 12. 동일 `BlockId` 외부 편집 보호 (AT-05 실 Paper + Fixture 이중 검증)

### 실 Paper 검증 (`tests/minecraft-fault10-at05-ownership.integration.mjs`)

- 구역 B(`(10,0,10)~(11,0,10)`)에 `minecraft:stone`을 제품 경로로 설치하고 `recover` 계획 생성 시 `verifyOwnership` 사전 검사가 통과함을 확인했다.
- 이후 Paper 서버 콘솔에서 동일 블록 값(`setblock 10 0 10 minecraft:stone`)의 외부 편집을 주입했다.
- Paper의 `ExclusiveEditingGuard`가 외부 명령을 즉시 탐지해 단독 편집 연속성을 `BROKEN`으로 전환하고 `OwnershipLedger`를 무효화했으며, 이후 승인된 `RECOVERY` 실행은 종료 코드 `8`로 중단되어 **실제 제거 블록 `0건`**, `(10,0,10)`은 **`minecraft:stone` 그대로 보존**, `productWriteReady === false`, 원본 BUILD는 `COMPLETED`로 보존되었다.
- Paper `SIGKILL` 비정상 종료 후 재기동 사례(`fault10_owncrash_world`)에서도 `exclusiveEditingStatus === "BROKEN"`이 적용되어 `recover` 호출이 진입 단계에서 `UNSUPPORTED`(종료 코드 `4`)로 거절되고 기존 2블록이 그대로 보존되었다.

### Fixture 수준 개별 좌표 제외 검증 (`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts` Test 2)

- 세계 전체 `TAINTED/BROKEN` 잠금을 우회하지 않으면서 개별 좌표 수준 `RecoveryGuard` 동작을 독립 검증하기 위해, 테스트 fixture에서 `verifyOwnership` 통과 이후 `(0,0,0)`에는 동일 값 `minecraft:stone` 외부 편집(`OWNERSHIP_UNPROVEN`), `(1,0,0)`에는 다른 블록 `minecraft:oak_planks` 외부 변경(`WORLD_CONFLICT`)을 주입했다.
- 실제 `RECOVERY` 실행 시 `(0,0,0)`과 `(1,0,0)`은 **제거 `0회`** 및 각각 `OWNERSHIP_UNPROVEN` / `WORLD_CONFLICT` 제외 사유로 기록되었고, 소유권이 유효한 나머지 구역 A 좌표만 안전하게 `minecraft:air`로 복구되었으며, 인접 구역 B의 블록과 소유권은 100% 보존되었다.

---

## 13. 소유권 무효화 및 복구 제외

| 검증 사례                                | 검증 계층                       | 기대 및 실측 결과                                                                     |
| ---------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| 정상 80블록 복구 후 소유권 소비          | 실 Paper (`normal-recovery`)    | `ownership-ledger.log` `GRANTED` 80 → `INVALIDATED` 80, 재복구 `RECOVERY_UNAVAILABLE` |
| 동일 `BlockId` 외부 편집(세계 전체 보호) | 실 Paper (`ownership-conflict`) | `ExclusiveEditingGuard` `BROKEN` → 제거 `0건`, `productWriteReady=false`              |
| 동일 `BlockId` 외부 편집(개별 좌표 제외) | Vitest Fixture (Test 2)         | 해당 좌표 `OWNERSHIP_UNPROVEN` 제외, 제거 `0건`, 잔여 좌표만 복구                     |
| 다른 블록으로 외부 변경                  | Vitest Fixture (Test 2)         | 해당 좌표 `WORLD_CONFLICT` 제외, 제거 `0건`                                           |
| 비정상 Paper `SIGKILL` 후 연속성 단절    | 실 Paper (`ownership-crash`)    | `exclusiveEditingStatus=BROKEN`, `recover` `UNSUPPORTED` 거절, 제거 `0건`             |
| 미적용 좌표(부분 건축 57/80 미적용)      | 실 Paper (`partial-cancel`)     | 복구 후보 제외, 미적용 좌표 쓰기 `0회`                                                |
| 부분 복구 완료된 좌표 재복구             | 실 Paper (`partial-cancel`)     | 1차 복구된 21개 좌표 자동 제외, 잔여 35개만 2차 복구                                  |

---

## 14. AT-04 세부 검증표

| 세부 항목                                                  | 검증 방법                      | 실측 결과                                                                    | 판정 |
| ---------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------- | ---- |
| 준비·승인 대기 중 취소 → `CANCELLED`, 쓰기 0회             | 실 Paper (`partial-cancel`)    | 2건 모두 `CANCELLED`, 비공기 `0개`, 반복 취소 멱등                           | PASS |
| 실행 초·중·후반 취소 → `PARTIAL`, 취소 후 신규 발행 0회    | 실 Paper (`partial-cancel`)    | 9/22/55블록 시점 `PARTIAL`, 500ms 대기 후 신규 배치 `0건`                    | PASS |
| 전송 중 RPC 취소 시 `UNKNOWN` 격리 및 `reconcile` 해소     | 실 Paper (`partial-cancel`)    | `unknown=1` → `QUARANTINED` → `reconcile` `CLOSED(APPLIED)` → `PARTIAL` 유지 | PASS |
| 전송 직전 취소 → `NOT_ISSUED` (0 bytes 전송)               | Vitest (`at04-05-10` Test 3)   | `NOT_ISSUED`, 툼스톤 `CLOSED(NOT_APPLIED)`, 쓰기 `0회`                       | PASS |
| 복구(`RECOVERY`) 실행 중 취소                              | 실 Paper (`partial-cancel`)    | 20+1블록 복구 후 `PARTIAL`, 잔여 35블록 2차 복구로 0개 복원                  | PASS |
| 로컬 서비스 `SIGKILL` 8개 시점 → 재시작 `INTERRUPTED`      | 실 Paper (`service-crash`)     | 8/8 `INTERRUPTED`, 자동 재발행 `0회`, `reconcile` 후 상태 보존               | PASS |
| Paper JVM `SIGKILL` 4개 시점 → `UNKNOWN`·토큰 회전·대조    | 실 Paper (`paper-crash-*`)     | 4/4 `UNKNOWN` 격리, `bridge.token` 회전, 자동 재발행 `0회`                   | PASS |
| 양측 동시 `SIGKILL` 및 서비스 선기동 Fail-Closed           | 실 Paper (`dual-crash`)        | 서비스 선기동 `WORLD_UNAVAILABLE`, 재시작 `INTERRUPTED`+`QUARANTINED`        | PASS |
| 영속 원장 I/O 장애(`ENOSPC`, `JOURNAL_ERROR`, 손상 레코드) | Vitest (`at04-05-10` Test 4~5) | `JOURNAL_ERROR` 0변경, `ENOSPC` 중단→재시작 `INTERRUPTED`, 손상 Fail-Closed  | PASS |

---

## 15. AT-05 세부 검증표

| 세부 항목                                             | 검증 방법                       | 실측 결과                                                                   | 판정 |
| ----------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------- | ---- |
| 정상 80블록 기준 집 엄격 역순 복구                    | 실 Paper (`normal-recovery`)    | 80/80 역순 복구(`4,227 ms`), 건축 전 `snapshotHash` 일치, 외곽 548셀 무변경 | PASS |
| BUILD 승인·RECOVERY 승인 엄격 분리                    | 실 Paper (`normal-recovery`)    | BUILD 승인의 RECOVERY 실행 거절, 별도 승인 소비                             | PASS |
| 부분 건축 이후 실제 적용 좌표만 복구                  | 실 Paper (`partial-cancel`)     | 23블록만 역순 복구(`1,375 ms`), 미적용 57좌표 쓰기 `0회`                    | PASS |
| 4청크 교차 부분 건축·분할 복구                        | 실 Paper (`partial-cancel`)     | 56 → 1차 21(취소) → 2차 35(완료), 최종 비공기 `0개`                         | PASS |
| 동일 `BlockId` 외부 편집 보호(실 Paper 전역 보호)     | 실 Paper (`ownership-conflict`) | `ExclusiveEditingGuard` `BROKEN`, 제거 `0건`, `(10,0,10)` 보존              | PASS |
| 동일 `BlockId`/타 블록 외부 편집 보호(개별 좌표 제외) | Vitest (`at04-05-10` Test 2)    | `OWNERSHIP_UNPROVEN`/`WORLD_CONFLICT` 제외, 제거 `0건`, 잔여 복구           | PASS |
| 비정상 Paper `SIGKILL` 후 소유권 무효화               | 실 Paper (`ownership-crash`)    | `BROKEN` → `recover` `UNSUPPORTED` 거절, 2블록 보존                         | PASS |
| 복구 완료 후 정상 재시작 영속성 및 재복구 거절        | 실 Paper (`normal-recovery`)    | 재시작 후 전원 `air` 유지, 2차 `recover` `RECOVERY_UNAVAILABLE`             | PASS |

---

## 16. AT-10 세부 검증표

| 세부 항목                                                            | 검증 방법                                                               | 실측 결과                                                                                 | 판정 |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---- |
| 응답 유실 `UNKNOWN` → 영속 세계 격리                                 | 실 Paper 프록시 (`quarantine`)                                          | 종료 코드 `8`(`WORLD_QUARANTINED`), 자동 재발행 `0회`                                     | PASS |
| 격리 중 타 구역 BUILD·RECOVERY 차단                                  | 실 Paper (`quarantine`) & Vitest (Test 1)                               | Zone B `prepare`·`recover` 모두 `WORLD_QUARANTINED` 차단                                  | PASS |
| 서비스 재시작 이후에도 격리 영속 유지                                | 실 Paper (`quarantine`) & Vitest (Test 1)                               | 재시작 후 `gate.status=QUARANTINED`, `productWriteReady=false`                            | PASS |
| `PENDING`/미종결/타세계/누락/사전관찰/읽기실패/30초초과 시 격리 유지 | Vitest (`at04-05-10` Test 1, 4)                                         | 8종 음성 조건 전부 `quarantineReleased=false`, 격리 유지                                  | PASS |
| `CLOSED` 종결 증거 + 종결 이후 `mcobs-v2` 재관찰 원자 해제           | 실 Paper (`quarantine`, `service-crash`, `paper-crash-*`, `dual-crash`) | 전 정상 대조 사례 원자 해제(`quarantineReleased=true`), 원본 `PARTIAL`/`INTERRUPTED` 보존 | PASS |
| 세션 펜싱 이후 구 `sessionEpoch` 지연 프레임 재전송 차단             | 실 Paper (`quarantine`)                                                 | `FORBIDDEN` 거절, `(5,0,5)` 실제 블록 변경 `0건`                                          | PASS |
| 툼스톤 생성 이후 지연 프레임 차단                                    | Vitest (`at04-05-10` Test 3)                                            | `FORBIDDEN` 거절, 실제 블록 변경 `0건`                                                    | PASS |
| 격리 해제와 `productWriteReady` 분리                                 | 실 Paper (`paper-crash-*`) & Vitest (Test 1)                            | Paper `BROKEN` 시 격리 해제 후에도 `productWriteReady=false` 유지                         | PASS |

---

## 17. 장애 및 복구 성능 기준선 (09단계 대비 참고 실측)

> 정식 5회 반복 벤치마크 및 256/512블록 실측은 M3 11단계 범위이며, 아래는 10단계 실증 과정에서 측정한 단일 참고 기준값이다.

| 측정 항목                                                               |                                    10단계 실측값 | 09단계 기준선 비교                            |
| ----------------------------------------------------------------------- | -----------------------------------------------: | --------------------------------------------- |
| 정상 80블록 기준 집 건축 (`normal-recovery`)                            |                  `4,316 ms` (`18.54 blocks/sec`) | 09단계 `4,236 ms` (`19.32 blocks/sec`)와 일관 |
| 정상 80블록 기준 집 역순 복구 (`normal-recovery`)                       |                  `4,227 ms` (`18.93 blocks/sec`) | 건축과 동등(~53 ms/block, 1틱 50ms 주도)      |
| 부분 복구 (23블록, `partial-cancel`)                                    |                  `1,375 ms` (`16.73 blocks/sec`) | 선형 비례                                     |
| Paper 서버 초기 기동 (`normal-recovery`)                                |                                       `8,092 ms` | 정상 범위                                     |
| Paper 서버 정상 재시작 (`normal-recovery`)                              |                                       `5,796 ms` | 기존 월드 재로드                              |
| Paper 서버 비정상 크래시 후 재시작 (`paper-crash-*`)                    |                               `5,949 ~ 9,680 ms` | 원장 재생·세션 검사 포함                      |
| 로컬 VoxelMind 서비스 기동/재시작 (`normal-recovery` / `service-crash`) |                                   `143 ~ 232 ms` | 저널 복원·OS 잠금·브리지 재접속 포함          |
| `UNKNOWN` 종결·재관찰·원자 격리 해제 (`reconcile`)                      | `322 ~ 474 ms` (무격리 조회 대조 `142 ~ 168 ms`) | 30초 대조 예산 대비 <2%                       |

---

## 18. 대규모 건축 확장성 검토 (M7 인계 관점)

- **인접 구역 A/B 독립성 검증 (`ownership-conflict`)**: 구역 A(`(0,0,0)~(1,0,0)`)와 구역 B(`(10,0,10)~(11,0,10)`)가 별도 `taskId`/`executionId`와 소유권으로 관리되며, 구역 A의 복구 완료가 구역 B의 블록·소유권을 1건도 변경하지 않음을 실 Paper에서 확인했다.
- **4청크 경계 교차 부분 실행·복구 (`partial-cancel`)**: `(-2,0,-2)~(2,3,2)` 4청크 교차 작업에서 56블록 부분 건축 → 21블록 1차 복구 중단 → 정확히 남은 35블록 2차 복구로 0블록 완전 정리를 실증했다.
- **세계 단위 격리 우선 원칙 (`quarantine`)**: 구역 A에서 `UNKNOWN` 발생 시 동일 세계의 인접 구역 B 신규 쓰기와 복구까지 전부 차단되고, 적법한 격리 해제 이후에만 구역 B 작업이 재개됨을 확인했다.
- **향후 M7 이어짓기(Resume) 인계 사항**:
  - `ExecutionSummary`의 `confirmedApplied`·`unknown` 및 `FileJournal` 기록으로 중단 작업의 완료 좌표와 미실행 좌표를 정확히 구분할 수 있다.
  - 단, 현재 단계에서는 미승인 자동 이어짓기나 자동 롤백을 구현하지 않았으며, M7에서는 중단 시점의 잔여 영역을 **새 `BuildPlan` + 새 명시적 사용자 승인**으로 분할 재계획하는 구조를 유지해야 한다.

---

## 19. 실제 보장 범위 및 미검증 사항

### 실제 Paper 서버에서 보장·실증된 범위

- 5×4×5 기준 집 80블록 건축 및 별도 승인 기반 80블록 엄격 역순 복구, 외곽 548셀 무변경, 정상 재시작 영속 보존.
- 전 구간 취소(준비/승인대기/초·중·후반/복구 중), 전송 중 RPC 취소의 `UNKNOWN`→`QUARANTINED`→`reconcile` 안전 해소, 부분 복구 및 4청크 교차 분할 복구.
- 로컬 서비스 `SIGKILL` 8지점, Paper JVM `SIGKILL` 4지점(`bridge-ledger.log` vs `.mca` 불일치 포함), 양측 동시 `SIGKILL`, 테스트 UDS 프록시 응답 유실 및 구 세션 지연 프레임 `FORBIDDEN` 차단.
- 실 Paper `ExclusiveEditingGuard` 기반 동일 `BlockId` 외부 편집 보호 및 비정상 `SIGKILL` 후 `productWriteReady=false` 유지.

### 모의(Fixture/Vitest) 검증 및 남은 기술적 제한

- **모의 검증 영역**: 전송 직전 0바이트 취소(`NOT_ISSUED`)+툼스톤 지연 도착, 세계 전체 `BROKEN`을 제외한 개별 좌표 `OWNERSHIP_UNPROVEN`/`WORLD_CONFLICT` 제외, 로컬 저널 `ENOSPC`·불완전/손상 `REC1` 프레임·30초 대조 타임아웃·서버 `BridgeLedger` `JOURNAL_ERROR`는 통제된 테스트 fixture(`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`)로 검증했다(실제 디스크 고갈 유발 금지 원칙).
- **남은 기술적 제한**:
  1. Paper JVM `SIGKILL` 직전 커밋된 블록은 Paper의 비동기 `.mca` 청크 플러시 특성상 디스크에 미반영될 수 있으며(`BEFORE_RESPONSE_SEND`에서 실증), 이 경우 `bridge-ledger`의 `APPLIED`와 재관찰된 `minecraft:air`의 차이를 사용자가 확인해야 한다.
  2. Paper 비정상 종료(`BROKEN`) 또는 외부 편집 오염(`TAINTED`) 이후에는 안전 계약상 자동 복구·자동 `productWriteReady=true` 복귀를 제공하지 않는다(명시적 새 격리 환경/수동 감사 필요).
  3. 5회 반복 정식 성능 벤치마크와 256/512블록 실측은 M3 11단계 범위이며, 실제 LLM(M4)·MCP(M5)·M6~M12 대규모 분할 시공은 아직 미구현이다.

---

## 20. M3 11단계 인계 조건

M3 10/12의 모든 필수 안전 기준(`AT-04`, `AT-05`, `AT-10`, 자동 재발행 `0회`, 부당 격리 해제 `0건`, 소유권 없는 제거 `0건`, `build-09` 원본 무변경, Java 48건 + TS 424건 무캐시 2회 연속 회귀)이 통과하여 **M3 11단계(실제 성능 측정 및 지원 범위 확정) 진입 `GO`** 로 판정한다.

- **11단계 인계 사항**:
  - 10단계 참고 기준선(`80블록 건축 4,316 ms`, `80블록 복구 4,227 ms`, `reconcile 322~474 ms`)을 출발점으로 10개 세부 구간 5회 반복 실측 및 256/512블록 측정 수행.
  - 측정 중에도 `.local-mc-test/build-09/` 원본 데모 월드를 절대 수정하지 않고 별도 `.local-mc-test/bench-11/` 격리 환경 사용.
  - `fdatasync`/`fsync`, 순차 실행, `WriteDispatch` 등 안전 계약을 완화하는 성능 편법 금지.
