# M3 06/12 쓰기 종결(`resolveWrite`) 및 변경 소유권(`verifyOwnership` / `RecoveryGuard`) 검증 보고서

- 상태: **`PASS` (M3 07/12 진입 `GO`)**
- 작성일: 2026-12-21
- 기준 커밋: `1a964d4` (M3 04~05 커밋 기반)
- 기준 서버: Paper `1.21.11` Build `133` (`1.21.11-133-55000b1`), OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3`, Node.js `v24.13.1`, WSL2 Ubuntu `24.04.5` (`ext4`)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [M3_CONDITIONAL_WRITE_VERIFICATION.md](M3_CONDITIONAL_WRITE_VERIFICATION.md), [ADR-0005](adr/0005-durable-start-world-quarantine.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)

---

## 1. 서버 측 영속 원장 아키텍처

`integrations/minecraft-paper-plugin/` 독립 Java 21 모듈에 서버 측 영속 쓰기 원장·세션 펜싱·소유권 원장·원자적 `RecoveryGuard` 조율기(`mode=bridge-v1`)를 추가하고, 기존 `bootstrap-only`·`poc-03`·`read-only`·`conditional-write` 모드를 무회귀로 보존했다.

| 컴포넌트                                                                                   | 영속 파일 (`0600`, `0700` `dataDir`)           | 핵심 책임                                                                                                   |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `ledger/BridgeLedger.java`                                                                 | `bridge-ledger.log`                            | append-only SHA-256 프레이밍 WAL(`IN_PROGRESS`, `COMMITTED`, `TOMBSTONED`, `CRASH_CLOSED_UNKNOWN`), `fsync` |
| `ledger/SessionFenceStore.java`                                                            | `session-fence.json`                           | 재시작 간 단조 `lastIssuedSessionEpoch` 및 영속 `minAcceptedSessionEpoch` 바닥값 관리                       |
| `ledger/OwnershipLedger.java`                                                              | `ownership-ledger.log`                         | `GRANTED` / `INVALIDATED` / `INVALIDATE_ALL`, `sourceOperationId` 및 `(x,y,z)` $O(1)$ 인덱스                |
| `ledger/EvidenceSigner.java` (확장)                                                        | `bridge.secret`, `causal-seq.json`             | 기존 `mcobs-v2` + 신규 `mccls-v2` 종결 HMAC + `mcown-v2` 소유권 HMAC, 단일 단조 `causalSeq` 공유            |
| `ledger/DurableWriteCoordinator.java`                                                      | —                                              | `world.applyBlock`(BUILD+`RecoveryGuard`), `world.resolveWrite`, `world.verifyOwnership` 종단 조율          |
| `security/TestFaultHook.java`                                                              | 서버 설정 전용 (`bridge-bootstrap.properties`) | 클라이언트 제어 불가, `testFaultHookEnabled=true` opt-in 시 14개 서버 크래시 지점 결정적 `SIGKILL` 실증     |
| `ipc/BridgeUdsServer.java` · `protocol/BridgeProtocol.java` · `VoxelMindBridgePlugin.java` | `bridge.sock`, `bridge.token`                  | `BridgeMode.BRIDGE_V1` (ADR-0011 6종 메서드), 구 세션 소켓 강제 종료, 정직한 `capabilities`                 |

---

## 2. `bridge-ledger.log` 기록 형식

- **프레이밍**: 각 레코드는 단일 UTF-8 NDJSON 행으로 저장되며 `FileChannel.force(true)`(`fsync`)로 플러시된다.
  ```json
  {"v":1,"seq":1,"sha256":"<hex(sha256(canonicalRecordJson))>","record":{...}}
  ```
- **공통 필수 필드**: `schemaVersion(1)`, `kind`(`IN_PROGRESS`|`COMMITTED`|`TOMBSTONED`|`CRASH_CLOSED_UNKNOWN`), `serverInstanceId`, `canonicalWorldId`, `worldUid`, `dimensionKey`, `sessionEpoch`, `operationId`, `recordedAt` 및 연산별 `taskId`, `executionId`, `planKind`(`BUILD`|`RECOVERY`), `authorizedPlanId`, `sourceTaskId?`, `sourceOperationId?`, `x/y/z`, `before`, `after`, `payloadDigest`, `outcome`, `errorCode?`, `observedBefore/After`, `causalSeq`, `closedAt`, `closureEvidence`, `ownershipEvidence?`, `worldTick`, `fencedMinSessionEpoch?`.
- **손상·잘림 복구 규칙**:
  - 개행(`\n`) 없이 파일 맨 끝에서 끊긴 미완성 마지막 행(`!hasNewline && isFinalSegment`)만 안전하게 절단(`FileChannel.truncate` + `force(true)`) 복구한다.
  - 개행으로 종결된 행의 체크섬 불일치, 중간 행 손상, 시퀀스 결손, `serverInstanceId`/`canonicalWorldId`/`worldUid` 불일치, 또는 초기화 마커(`bridge-ledger.initialized`)가 존재하는데 `bridge-ledger.log`가 삭제된 경우 즉시 **`corrupted=true`(Fail-Closed)** 로 전환하여 모든 쓰기를 `JOURNAL_ERROR`로 차단하고 `world.resolveWrite`는 거짓 `CLOSED` 대신 `UNKNOWN`만 반환한다.

---

## 3. 서버 원장과 로컬 `FileJournal`의 책임 구분

| 구분            | 로컬 `FileJournal` (`@voxelmind/journal-store`)                                                                                  | Minecraft 서버 원장 (`bridge-ledger.log` / `ownership-ledger.log`)                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 주체 및 위치    | 로컬 VoxelMind 작업 서비스 프로세스                                                                                              | Paper 서버 JVM 내부 `VoxelMindBridge` 플러그인                                                                                                             |
| 기록 대상       | 작업 수명주기(`TASK`, `PLAN`, `APPROVAL`, `EXECUTION_STARTED`, `WRITE_INTENT`, `WRITE_RESULT`, `CLOSURE_VERIFIED`, `WORLD_GATE`) | 실제 서버 수신 쓰기 의도(`IN_PROGRESS`), 메인 스레드 결과(`COMMITTED`), 펜싱 툼스톤(`TOMBSTONED`), 크래시 종결(`CRASH_CLOSED_UNKNOWN`), 소유권 부여/무효화 |
| 핵심 역할       | 사용자 승인 소비, 실행 단일 소유권, 세계 격리(`QUARANTINED`) 영속 유지 및 해제                                                   | 서버 측 중복 쓰기 차단, 지연 패킷 펜싱·툼스톤 종결 증명(`mccls-v2`), 변경 소유권(`mcown-v2`) 추적                                                          |
| 장애 경계       | 로컬 서비스 크래시 시 미완료 작업 `INTERRUPTED` 및 격리 보존                                                                     | Paper JVM 크래시 시 이전 세션 영구 차단, `IN_PROGRESS` → `CLOSED(UNKNOWN)` 확정 및 소유권 무효화                                                           |
| **핵심 비동치** | `bridge-ledger.log` `fsync` 성공 ≠ Paper 비동기 `.mca` 청크 디스크 플러시 성공 (아래 §15 실증 참조)                              |

---

## 4. 쓰기 의도 및 결과 영속 저장 순서

1. 워커 스레드에서 원장/펜스/소유권 건전성, `sessionEpoch >= minAcceptedSessionEpoch`, 승인 토큰, `BUILD`/`RECOVERY` 정책, 좌표·승인 구역, `BridgeLedger` 기존 상태 검증.
2. 메인 스레드 진입 **이전**에 `bridge-ledger.log`에 **`IN_PROGRESS` WAL `fsync`** 기록 (실패 시 `JOURNAL_ERROR`, 블록 변경 `0회`).
3. `inFlightOperations` 등록 후 Paper `Server thread` 단일 콜백에서 세션·펜스·툼스톤·단독 편집·(`RECOVERY` 시) `OwnershipLedger`·`before` 비교·`Block#setType()`·즉시 재관찰·선형화 `causalSeq` 할당을 원자적으로 수행.
4. 워커 스레드에서 `causal-seq.json` `fsync` → (`BUILD APPLIED`) `ownership-ledger.log` `GRANTED` `fsync` / (`RECOVERY APPLIED`) `INVALIDATED(RECOVERED_CONSUMED)` `fsync` → `mccls-v2` 서명 → `bridge-ledger.log` `COMMITTED` `fsync` → 응답 반환.
5. 메인 스레드 변경 **이전** 단계(세션 펜싱·연결 종료·단독 편집 오염·미생성 청크)에서 중단된 경우 실제 변경 `0회`가 증명되므로 `COMMITTED(NOT_APPLIED)`로 정리하고 오류를 반환한다.

---

## 5. `operationId` 영속 멱등성 검증

| 입력 조건                                                     | 실측 결과                                              | 추가 블록 변경 |
| ------------------------------------------------------------- | ------------------------------------------------------ | -------------- |
| 동일 `operationId` + 동일 페이로드 (동일 세션)                | 기존 `COMMITTED` 결과 반환 (`deduplicatedReplay=true`) | **0회**        |
| 동일 `operationId` + 동일 페이로드 (정상 재시작 후)           | `bridge-ledger.log` 재생 본에서 멱등 반환 (`true`)     | **0회**        |
| 동일 `operationId` + 상이 좌표/`after`/`taskId`/`executionId` | `INVALID_INPUT` 거절                                   | **0회**        |
| 동일 `operationId` + 상이 `worldUid`                          | `FORBIDDEN` 거절                                       | **0회**        |
| 이미 `TOMBSTONED` 처리된 `operationId` 지연 도착              | `FORBIDDEN` 영구 거절 (재시작 이후에도 동일)           | **0회**        |
| `IN_PROGRESS` 또는 `CRASH_CLOSED_UNKNOWN` 재제출              | `WORLD_CONFLICT` 거절 (자동 재발행 금지)               | **0회**        |

---

## 6. 세션 펜싱 및 툼스톤 처리

- `SessionFenceStore` (`session-fence.json`, `0600`)는 `lastIssuedSessionEpoch`와 `minAcceptedSessionEpoch`를 영속 관리한다.
- **서버 재시작 자동 펜싱**: 기동 시마다 `minAcceptedSessionEpoch = max(minAccepted, lastIssued + 1)`을 즉시 `fsync`하므로 이전 기동의 세션은 재사용이 원천 불가능하다.
- **`world.resolveWrite(fencePriorSessions: true)` 실행 절차**:
  1. 호출자 이외 모든 활성 UDS 클라이언트 소켓을 즉시 무효화 및 강제 종료(`closeOtherActiveSessions`).
  2. `sessionFenceStore.raiseMinAcceptedSessionEpoch(callerEpoch)`를 `fsync`.
  3. Paper **메인 스레드 동기 배리어(`callSyncMethod`)** 를 통과시켜, 구 세션에서 이미 큐에 진입한 메인 스레드 콜백이 완료되거나 펜스를 감지해 `0회` 변경으로 중단되도록 선형화.
  4. `inFlightOperations`와 `BridgeLedger` 재검사 후 미실행 확정 시 메인 스레드에서 `causalSeq`를 할당하고 `TOMBSTONED(NOT_APPLIED, causalSeq, closureEvidence)`를 `fsync`.

---

## 7. `world.resolveWrite` 상태 판정표

| 서버 원장·실행 상태                                | `fencePriorSessions` | 반환 `processing` | 반환 `outcome` | `closureEvidence` | `ownershipEvidence` | 블록 변경 |
| -------------------------------------------------- | -------------------- | ----------------- | -------------- | ----------------- | ------------------- | --------- |
| `BridgeLedger` 또는 `SessionFenceStore` 손상/누락  | `true` / `false`     | **`UNKNOWN`**     | `UNKNOWN`      | 없음              | 없음                | **0회**   |
| 현재 JVM에서 `inFlightOperations` 실행 중          | `true` / `false`     | **`PENDING`**     | `UNKNOWN`      | 없음              | 없음                | **0회**   |
| `COMMITTED(APPLIED)` (`BUILD`)                     | `true` / `false`     | **`CLOSED`**      | `APPLIED`      | `mccls-v2-...`    | `mcown-v2-...`      | **0회**   |
| `COMMITTED(APPLIED)` (`RECOVERY`)                  | `true` / `false`     | **`CLOSED`**      | `APPLIED`      | `mccls-v2-...`    | 없음                | **0회**   |
| `COMMITTED(NOT_APPLIED)`                           | `true` / `false`     | **`CLOSED`**      | `NOT_APPLIED`  | `mccls-v2-...`    | 없음 (계약 금지)    | **0회**   |
| `TOMBSTONED`                                       | `true` / `false`     | **`CLOSED`**      | `NOT_APPLIED`  | `mccls-v2-...`    | 없음                | **0회**   |
| `IN_PROGRESS_PRIOR_CRASH` / `CRASH_CLOSED_UNKNOWN` | `true` / `false`     | **`CLOSED`**      | **`UNKNOWN`**  | `mccls-v2-...`    | **없음**            | **0회**   |
| 원장 부재 (미수신/미시작)                          | `false`              | **`UNKNOWN`**     | `UNKNOWN`      | 없음              | 없음                | **0회**   |
| 원장 부재 (미수신/미시작)                          | `true`               | **`CLOSED`**      | `NOT_APPLIED`  | `mccls-v2-...`    | 없음                | **0회**   |

---

## 8. `mccls-v2` 종결 증거

- **정규 서명 페이로드 (ADR-0011 §5)**:
  `["mc-closure-v2", serverInstanceId, canonicalWorldId, operationId, outcome, closedAt, causalSeq, ownershipEvidence ?? null]`
- **형식**: `mccls-v2-<64-char-hex-HMAC-SHA256(bridge.secret)>`.
- **Java ↔ TypeScript 상호운용 실증**:
  - 실제 Paper 서버가 발급한 `ClosedWrite(APPLIED)`, `ClosedWrite(NOT_APPLIED)`(툼스톤), `ClosedWrite(UNKNOWN)`(크래시 종결) 응답이 `@voxelmind/shared`의 `validateClosedWrite()` 및 `validateWriteResolution()`을 직접 통과했다.
  - Node.js `node:crypto` HMAC-SHA256(`bridge.secret`) 상수 시간 검증이 Java 서명과 바이트 단위로 일치하며, `operationId`·`worldId`·`outcome`·`closedAt`·`causalSeq` 중 어느 하나라도 변조 시 검증이 즉시 실패함을 확인했다.

---

## 9. `causalSeq` 인과 순서

- `world.readRegion`(04단계 `mcobs-v2`)과 `world.applyBlock`/`world.resolveWrite`(06단계 `mccls-v2`)는 단일 `EvidenceSigner` 단조 카운터(`causal-seq.json`, `fsync`)를 Paper 메인 스레드 선형화 지점에서 공유한다.
- **실제 Paper 실측**: 사전 관찰 `causalSeq=1` < `op-zA-1` 적용 종결 `causalSeq=2` < 종결 이후 재관찰 `causalSeq=6` < 툼스톤 종결 `causalSeq=7`. 종결 이전 관찰(`1 < 2`)은 인과 순서 규칙(`observation.causalSeq > closure.causalSeq`)에 의해 격리 해제용 재관찰 증거로 사용할 수 없다.

---

## 10. `OwnershipLedger` 구현

- `ownership-ledger.log` (`0600`, append-only SHA-256 프레이밍 + `fsync`)에 `GRANTED`, `INVALIDATED`, `INVALIDATE_ALL`을 영속 기록한다.
- **`BUILD APPLIED` 전용 발급**: `NOT_APPLIED`, `NOT_ISSUED`, `UNKNOWN`/`CRASH_CLOSED_UNKNOWN`, `RECOVERY`는 절대 소유권을 발급하지 않는다.
- **소유권 증거 (`mcown-v2`)**: `["mc-own-v2", serverInstanceId, canonicalWorldId, sourceTaskId, sourceOperationId, {"x":...,"y":...,"z":...}, originalBefore, appliedAfter, generationSeq]`를 `bridge.secret`으로 HMAC-SHA256 서명한다.
- **구역 분리**: 구역 A `(1,3,1)` 복구 소비(`RECOVERED_CONSUMED`)가 구역 B `(50,3,50)`의 소유권에 영향을 주지 않음을 실증했고, 반대로 단독 편집 오염(`ExclusiveEditingGuard.markTainted`) 또는 비정상 재시작 시에는 세계 전체 유효 소유권을 `INVALIDATE_ALL`로 일괄 무효화한다.

---

## 11. `world.verifyOwnership` 동작

- Paper 메인 스레드에서 읽기 전용(블록 변경 `0회`)으로 ① 서버/세계 식별 ② 원장 건전성 ③ `ExclusiveEditingGuard` + `ShutdownCheckpointManager` 연속성 ④ `OwnershipLedger` 유효성·`sourceTaskId`·`sourceOperationId`·좌표·`originalBefore=minecraft:air`·`appliedAfter=block`·활성 좌표 소유자·`mcown-v2` HMAC 일치 ⑤ 실제 월드 현재 블록 일치를 검증한다.
- 현재 월드 블록이 `appliedAfter`와 불일치하면 `owned=false`(`CURRENT_BLOCK_MISMATCH`)를 반환하고 해당 소유권을 `EXTERNAL_MUTATION_DETECTED`로 영구 무효화한다.

---

## 12. `RecoveryGuard` 원자적 복구

- `world.applyBlock`에 `recoveryGuard: { sourceTaskId, sourceOperationId, ownershipEvidence }`가 포함된 경우에만 제한된 `RECOVERY` 경로를 허용한다.
- **엄격 정책**: `before ∈ {minecraft:stone, minecraft:oak_planks}`, `after === minecraft:air`, `sourceOperationId !== operationId`. 일반 BUILD의 공기 쓰기(`UNSUPPORTED`) 및 RECOVERY의 비공기 쓰기(`FORBIDDEN`)는 전면 차단된다.
- **메인 스레드 단일 콜백 원자성**: `OwnershipLedger.verifyOwnershipRecord()` → `actualBefore === before` → `block.setType(Material.AIR, true)` → 즉시 `actualAfter === minecraft:air` 확인 → 메모리 소유권 즉시 소비(`reserveConsumedInMemory`)를 단일 콜백에서 실행하고, 워커 스레드에서 `INVALIDATED(RECOVERED_CONSUMED)` + `COMMITTED(APPLIED)`를 `fsync`한다.
- 소비된 소유권의 재사용 시 `outcome="NOT_APPLIED"`, `errorCode="OWNERSHIP_UNPROVEN"`(변경 `0회`)을 실증했다.

---

## 13. 외부 동일 값 편집 보호

- **실제 Paper 재현 (`AT-05` 시나리오)**:
  1. `op-zA-2`(`(2,3,1)`, `minecraft:oak_planks`)에 대해 `world.verifyOwnership` → `owned: true` 확인.
  2. 직후 콘솔 `setblock 2 3 1 minecraft:oak_planks` 주입 → `ExclusiveEditingGuard`가 취소 + `BLOCKED_MUTATING_COMMAND` 오염 → `OwnershipLedger.invalidateAllValid` 즉시 영속 실행.
  3. `(2,3,1)`에 동일한 `minecraft:oak_planks`가 그대로 존재함에도 `world.verifyOwnership`은 `owned: false`, 후속 `RecoveryGuard` 복구 요청은 `FORBIDDEN`(변경 `0회`, `(2,3,1)` 무변경)으로 차단됨을 실증했다.
- **명시적 한계 (`ADR-0010`)**: 기동 검증을 우회한 타 플러그인의 직접 API 쓰기, 서버 종료 중 체크포인트 영역 바깥의 오프라인 동일 값 재편집, 호스트 root의 `.mca`+원장+비밀키 동시 위조는 탐지 경계 밖이며, 연속성 미증명 시 무조건 소유권을 신뢰하지 않는다.

---

## 14. 재시작 및 체크포인트 연속성

- **정상 종료 → 정상 재시작 (Boot 1 → Boot 2)**: `CLEAN_CONTINUITY_VERIFIED` 확인, `minAcceptedSessionEpoch`가 이전 세션 전체보다 상향, `op-zA-1` 멱등·`op-tomb-1` 툼스톤·`OwnershipLedger` 유효 소유권이 모두 정상 복원되었다.
- **비정상 종료(`SIGKILL`) → 재시작**: 직전 정상 종료 체크포인트가 존재하던 상태(Point 15 포함)에서도 살아남은 `active-session.json`과 `bootSeq` 불일치로 `UNCLEAN_PREVIOUS_SHUTDOWN`이 확정되며, 기동 직후 `STARTUP_OWNERSHIP_INVALIDATED`가 실행되어 모든 기존 소유권이 영구 무효화된다.

---

## 15. 실제 Paper `SIGKILL` 15개 지점 장애 주입 결과 (`.local-mc-test/ledger-06/`)

실제 Paper `1.21.11` Build `133` 하위 프로세스에 OS `SIGKILL`(14개 지점) 및 클라이언트 소켓 즉시 단절(Point 8)을 주입해 전수 실증했다([minecraft-sigkill-crash-matrix.integration.mjs](file:///home/onyxsard/workspace/voxelmind/tests/minecraft-sigkill-crash-matrix.integration.mjs), **`M3_STAGE06_SIGKILL_MATRIX_PASS`**, `15/15`).

| #   | 장애 지점 (`TestFaultHook` / 사건)         | 종료 전 원장 기록                    | 재시작 후 `resolveWrite` | `mccls-v2` 발급 | 재시작 후 실제 블록 | 복구 소유권 유효 | 격리 유지(재관찰 필수) | 중복 변경 / 지연 적용 |
| --- | ------------------------------------------ | ------------------------------------ | ------------------------ | --------------- | ------------------- | ---------------- | ---------------------- | --------------------- |
| 1   | `BEFORE_INTENT_PERSIST` (의도 저장 직전)   | 없음                                 | `CLOSED` / `NOT_APPLIED` | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 2   | `AFTER_INTENT_PERSIST` (의도 저장 직후)    | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 3   | `BEFORE_MAIN_THREAD_MUTATION` (변경 직전)  | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 4   | `AFTER_BLOCK_MUTATION` (블록 변경 직후)    | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:air`\*   | `false`          | 예                     | `0` / 불가            |
| 5   | `BEFORE_RESULT_PERSIST` (결과 저장 직전)   | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:air`\*   | `false`          | 예                     | `0` / 불가            |
| 6   | `AFTER_RESULT_PERSIST` (결과 저장 직후)    | `IN_PROGRESS`, `COMMITTED(APPLIED)`  | `CLOSED` / `APPLIED`     | 예              | `minecraft:air`\*   | `false`          | 예                     | `0` / 불가            |
| 7   | `BEFORE_RESPONSE_SEND` (응답 전송 직전)    | `IN_PROGRESS`, `COMMITTED(APPLIED)`  | `CLOSED` / `APPLIED`     | 예              | `minecraft:air`\*   | `false`          | 예                     | `0` / 불가            |
| 8   | `AFTER_RESPONSE_DROP` (클라이언트 단절)    | `IN_PROGRESS` → `COMMITTED(APPLIED)` | `CLOSED` / `APPLIED`     | 예              | `minecraft:stone`   | `true` (생존)    | 예                     | `0` / 불가            |
| 9   | `DURING_SESSION_FENCE_PERSIST` (펜싱 중)   | 없음                                 | `CLOSED` / `NOT_APPLIED` | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 10  | `DURING_TOMBSTONE_PERSIST` (툼스톤 중)     | 없음                                 | `CLOSED` / `NOT_APPLIED` | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 11  | `AFTER_CLOSED_EVIDENCE_PERSIST` (증거 후)  | `TOMBSTONED(NOT_APPLIED)`            | `CLOSED` / `NOT_APPLIED` | 예              | `minecraft:air`     | `false`          | 예                     | `0` / 불가            |
| 12  | `DURING_OWNERSHIP_PERSIST` (소유권 중)     | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:air`\*   | `false`          | 예                     | `0` / 불가            |
| 13  | `AFTER_RECOVERY_MUTATION` (복구 변경 후)   | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:stone`\* | `false`          | 예                     | `0` / 불가            |
| 14  | `BEFORE_RECOVERY_RESULT_PERSIST` (복구 전) | `IN_PROGRESS`                        | `CLOSED` / `UNKNOWN`     | 예              | `minecraft:stone`\* | `false`          | 예                     | `0` / 불가            |
| 15  | `BEFORE_SHUTDOWN_CHECKPOINT` (종료 전)     | `IN_PROGRESS`, `COMMITTED(APPLIED)`  | `CLOSED` / `APPLIED`     | 예              | `minecraft:stone`   | `false`          | 예                     | `0` / 불가            |

> **\*중요 실증 발견 (이중 저장소 크래시 구간 — `bridge-ledger.log` `fsync` vs Paper 비동기 `.mca` 청크 플러시)**:
> Point 4~7·12~14에서 확인되듯, `Block#setType()`은 Paper 메모리 청크를 즉시 변경하고 `bridge-ledger.log`는 즉시 `fsync`되지만, Paper Moonrise 청크 엔진은 더티 청크를 백그라운드/자동 저장/`world.save()` 시점에 `.mca`로 플러시한다. 따라서 `COMMITTED(APPLIED)` 직후·`.mca` 플러시 직전에 `SIGKILL`이 발생하면(Point 6~7) 원장은 `APPLIED`이나 디스크 청크는 `minecraft:air`로 롤백될 수 있다. 우리 안전 아키텍처는 이 구간을 숨기지 않고 ① `SIGKILL` 재시작 시 `OwnershipLedger` 전면 무효화(`ownershipValid=false`) ② 격리 해제 시 `resolveWrite` 종결 이후 **반드시 `readWithEvidence()` 실제 재관찰을 강제**(`quarantineRequiredUntilReobserve=true`)함으로써 실제 디스크 상태와 기대 목표의 차이를 100% 탐지한다.

---

## 16. 원장 규모별 성능 측정 (실제 Paper vs 합성 원장 분리 기록)

### A. 실제 Paper `1.21.11` Build `133` 라이브 측정 (`.local-mc-test/ledger-06/`)

| 측정 항목                                                 | 실측값           | 비고                                                                              |
| --------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------- |
| 기존 확정 레코드 `world.resolveWrite(fence=false)` 왕복   | **`0.881 ms`**   | 메인 스레드 대기 없음, $O(1)$ 인덱스 조회                                         |
| 미실행 `world.resolveWrite(fencePriorSessions=true)` 왕복 | **`104.704 ms`** | 구 세션 종료 + `session-fence` `fsync` + 메인 스레드 배리어(1틱) + 툼스톤 `fsync` |

### B. 독립 합성 원장 벤치마크 (`LedgerScaleBench`, WSL2 `ext4`, 실제 Minecraft 블록 배치 없음)

| 측정 항목 (합성 데이터)                      | `n = 100`                               | `n = 1,000`            | `n = 10,000`          | 비고                                  |
| -------------------------------------------- | --------------------------------------- | ---------------------- | --------------------- | ------------------------------------- |
| `bridge-ledger.log` 파일 크기 (평균 B/건)    | `99.0 KB` (`989.6 B`)                   | `993.2 KB` (`993.2 B`) | `9.97 MB` (`997.0 B`) | SHA-256 프레이밍 NDJSON               |
| `ownership-ledger.log` 파일 크기 (평균 B/건) | `71.5 KB` (`714.6 B`)                   | `719.1 KB` (`719.1 B`) | `7.24 MB` (`723.9 B`) | `mcown-v2` 포함                       |
| `bridge-ledger` 재시작 재생·인덱스 복원      | `15.806 ms`                             | `33.842 ms`            | `105.862 ms`          | 선형 $O(N)$ 체크섬 검증 포함          |
| `ownership-ledger` 재시작 재생·인덱스 복원   | `8.037 ms`                              | `13.368 ms`            | `69.013 ms`           | `opId` + `(x,y,z)` 양면 인덱스        |
| `operationId` 조회 시간 (평균)               | `0.473 µs`                              | `0.265 µs`             | `0.221 µs`            | $O(1)$ `HashMap`                      |
| 좌표별 소유권 조회 시간 (평균)               | `3.514 µs`                              | `0.728 µs`             | `0.259 µs`            | $O(1)$ `CoordKey`                     |
| 힙 메모리 증가량 (양쪽 원장 합계)            | `~5.00 MiB`                             | `~15.48 MiB`           | `~59.44 MiB`          | GC 후 측정 근사치                     |
| 영속 `fsync` 추가 지연 (`n=100` 실측)        | 중앙값 **`1.426 ms`** / 최대 `5.666 ms` | —                      | —                     | WSL2 `ext4` `FileChannel.force(true)` |
| 세션 펜싱 `fsync` 지연 (`n=20` 실측)         | 중앙값 **`2.997 ms`** / 최대 `3.669 ms` | —                      | —                     | `session-fence.json` 원자 교체        |
| `mccls-v2` 종결 HMAC 서명 (`n=1,000` 실측)   | 중앙값 **`6.103 µs`** / 최대 `3.994 ms` | —                      | —                     | 최대값은 최초 JIT 워밍업              |

---

## 17. 제품 쓰기 활성화 조건 (`productWriteReady=false` 유지)

| 필수 조건                                  | 현재 상태  | 근거 / 남은 단계                                                              |
| ------------------------------------------ | ---------- | ----------------------------------------------------------------------------- |
| 서버 영속 원장 (`bridge-ledger.log`)       | **완료**   | M3 06단계 구현·15지점 `SIGKILL` 실증                                          |
| 발행 전 의도 영속 저장 (`IN_PROGRESS` WAL) | **완료**   | M3 06단계 구현·실증                                                           |
| 영속 세션 펜싱 (`session-fence.json`)      | **완료**   | M3 06단계 구현·실증                                                           |
| 처리 종결 증거 (`mccls-v2`)                | **완료**   | M3 06단계 Java↔TS 상호운용 실증                                               |
| 변경 소유권 검증 (`world.verifyOwnership`) | **완료**   | M3 06단계 구현·실증                                                           |
| 원자적 `RecoveryGuard` 복구                | **완료**   | M3 06단계 구현·동일 값 외부 편집 차단 실증                                    |
| 단독 편집 보호 (`ExclusiveEditingGuard`)   | **완료**   | M3 05~06단계 구현·실증                                                        |
| 관찰 영수증 (`mcobs-v2`, `causalSeq`)      | **완료**   | M3 04~06단계 구현·실증                                                        |
| **TypeScript `WorldPort` 어댑터 적합성**   | **미완료** | **M3 07단계** (`@voxelmind/minecraft-adapter` + 동기 `WriteDispatch` 0바이트) |
| **로컬 작업 서비스 승인·저널 통합**        | **미완료** | **M3 08단계** (`apps/cli --profile minecraft` + `FileJournal` 결합)           |

따라서 `mode=bridge-v1`의 `capabilities`는 `stage06DurableLedgerReady: true`, `stage06ClosureEvidenceReady: true`, `stage06OwnershipLedgerReady: true`, `stage07WorldPortAdapterReady: false`, `stage08CliIntegrationReady: false`, **`productWriteReady: false`** 를 정직하게 유지한다.

---

## 18. 보장 가능한 기능과 미검증 사항

- **실제 서버 실증 완료**: 6종 `mc-bridge-v1` 서버 메서드, `bridge-ledger.log` WAL·재시작 재생·잘림 복구·손상 Fail-Closed, `session-fence.json` 영속 펜싱·소켓 강제 종료·툼스톤 지연 프레임 차단, `mccls-v2`/`mcown-v2` Java↔TS 검증, `causalSeq` 인과 순서, `OwnershipLedger`/`world.verifyOwnership`/`RecoveryGuard` 원자 복구, 동일 `BlockId` 외부 편집 보호, 15지점 실제 `SIGKILL`/단절 복구, 04~05단계 및 M2 385건 무회귀.
- **미검증·후속 단계**: TypeScript `MinecraftWorldAdapter` 및 `WriteDispatch` 동기 0바이트 경계(07단계), `apps/cli` `--profile minecraft` 및 `FileJournal` 결합(08단계), 80블록 기준 집 끝단 건축·복구·성능 확정(09~11단계), 10만 건 이상 초대규모 원장 압축/보관 정책(M7+ 별도 설계 과제 — 미완료·격리·활성 소유권 레코드 임의 삭제 금지).

---

## 19. M6~M12 대규모 건축 확장성 인계

- 구역 A(`(0,0)`)와 구역 B(`(3,3)`)의 독립 `taskId`/`operationId`/소유권 추적 및 개별 복구를 실증했으며, 세계 격리/오염 시에는 세계 전체 소유권 무효화 및 타 구역 신규 쓰기 차단 원칙을 유지한다.
- 10,000건 합성 원장 기준 파일 크기 `~17.2 MB`, 재생 `~175 ms`, 조회 `<1 µs`, 힙 `~59 MiB`로 확인되었으며, M7~M12 경복궁 규모(수십만~수백만 블록)에서는 종결·비격리·비활성 소유권 레코드에 한정한 아카이브/세그먼트 롤오버를 별도 ADR로 설계해야 한다.

---

## 20. M3 07단계 진입 조건 및 공개 계약

- **진입 판정**: **`GO`** (지연 프레임 적용 `0회`, 거짓 `CLOSED` `0건`, 동일 값 외부 편집 복구 쓰기 `0회`, 자동 재발행 `0회` 모두 실증).
- **07단계 `@voxelmind/minecraft-adapter` 인계 프로토콜 (`mode=bridge-v1`)**:
  - `bridge.handshake`, `bridge.health`, `world.readRegion`, `world.applyBlock`(BUILD & `recoveryGuard`), `world.resolveWrite`(`ClosedWrite` / `UnclosedWriteResolution` — `@voxelmind/shared` 직접 호환), `world.verifyOwnership`.
  - HMAC 검증기 팩토리: `createMinecraftObservationProvenanceVerifier(bridgeSecret, serverInstanceId)` (`mcobs-v2`) 및 `createMinecraftClosureProofVerifier(bridgeSecret, serverInstanceId)` (`mccls-v2`).
