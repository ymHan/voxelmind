# ADR-0010: 실제 Minecraft 조건부 쓰기 안전성, 단독 편집 격리 및 변경 소유권 (`Q-03`)

- 상태: **채택** (M3 03단계 실제 Paper `1.21.11` Build `133` 메인 스레드 원자성·체크포인트·오프라인 변조·`SIGKILL` 기술 실증 통과 — 채택일: 2026-12-21; 전체 영속 원장·종결 펜싱·소유권 원장은 M3 05~06단계 구현·실증 대상)
- 작성일: 2026-12-21 / 채택일: 2026-12-21
- 적용 범위: M3 실제 Minecraft 서버에서의 조건부 블록 변경(`FR-07`), 검증 가능한 단독 편집 세계(`Q-03`), `UNKNOWN` 처리 종결 및 격리 유지(`AT-10`, `ADR-0005`, `ADR-0008`), 영속 변경 소유권 및 동일 값 외부 편집 방어(`FR-10`, `AT-05`), 세계 식별 및 재접속 안전성
- 연결: [ROADMAP.md](../ROADMAP.md), [REQUIREMENTS.md](../REQUIREMENTS.md), [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md), [M3_TECHNICAL_REVIEW.md](../M3_TECHNICAL_REVIEW.md), [ADR-0003](0003-single-process-execution.md), [ADR-0005](0005-durable-start-world-quarantine.md), [ADR-0008](0008-observation-and-closure-evidence.md), [ADR-0009](0009-minecraft-platform-and-adapter.md), [ADR-0011](0011-minecraft-bridge-protocol.md)

## 맥락

[REQUIREMENTS.md](../REQUIREMENTS.md) `Q-03`과 [SECURITY.md](../SECURITY.md) §2·§4는 단순한 클라이언트 측 읽기 후 쓰기를 금지하고, 실제 Minecraft 연동에 대해 **원자적 조건부 쓰기 또는 검증 가능한 단독 편집 세계**를 필수 실행 조건으로 요구한다. 또한 [ADR-0005](0005-durable-start-world-quarantine.md)와 [ADR-0008](0008-observation-and-closure-evidence.md)은 다음 세 가지 사실을 엄격히 분리할 것을 요구한다.

1. 현재 블록의 상태 (관찰)
2. `UNKNOWN` 쓰기의 서버 처리 종결 및 지연 적용 불가 여부 (`CLOSED` + 인과 순서)
3. 특정 작업이 배치한 블록이라는 소유권의 현재 유효성 (`RecoveryGuard`, 동일 `BlockId` 외부 재배치 탐지)

실제 Paper 서버 조사 결과, 서버 메인 스레드 동기 콜백은 **단일 쓰기 내부의 TOCTOU 경쟁(읽기→비교→쓰기)** 을 완전히 제거할 수 있지만, **두 쓰기 사이 또는 `BUILD`와 `RECOVERY` 사이에 외부 주체(콘솔 `/setblock`, 타 플러그인 `Block#setType`, 오프라인 `.mca` 편집기)가 같은 `BlockId`로 블록을 교체하는 행위**는 Bukkit/Paper 이벤트만으로 100% 포착할 수 없다. 따라서 조건부 쓰기와 단독 편집 세계를 **상호 보완하는 이중 방어**로 결합해야 한다.

## 제안하는 선택

### 1. 이중 보장 모델: 메인 스레드 원자적 조건부 쓰기 + 검증 가능한 단독 편집 세계

1. **계층 1 — 서버 메인 스레드 원자적 조건부 쓰기 (`conditionalWrite: true`)**:
   - 모든 블록 읽기(`readRegion`)와 쓰기(`applyBlock`)는 Paper 단일 메인 스레드에서 `BukkitScheduler#callSyncMethod()`로 직렬 실행된다.
   - 단일 콜백 내부에서 **① 세계/단독편집 검증 → ② `operationId` 멱등/충돌 검사 → ③ 청크 로드 확인(`generate=false`) 및 현재 블록 읽기 → ④ `before` 비교 및 (`RECOVERY` 시) `RecoveryGuard` 소유권 원자 검증 → ⑤ `Block#setType()` 적용 및 즉시 재확인 → ⑥ 서버 단조 `causalSeq` 갱신 및 `bridge-ledger.log` `fsync`** 를 선점 없이 원자적으로 수행한다.
   - `before` 불일치 시 블록을 변경하지 않고 `NOT_APPLIED` (`WORLD_CONFLICT`)를 기록·반환한다.
2. **계층 2 — 검증 가능한 격리 단독 편집 세계 (`exclusiveEditing: true`)**:
   - 테스트 전용 로컬 Paper 서버와 전용 평지 Creative 세계(`voxelmind_test`)를 사용한다.
   - **플레이어 및 환경 변경 차단**: `max-players=0`(예외적 관찰 허용 시 `spectator` 화이트리스트 전용) + `BlockBreakEvent`, `BlockPlaceEvent`, `PlayerInteractEvent`, `PlayerBucket*Event`, `EntityExplodeEvent`, `BlockExplodeEvent`, `BlockPiston*Event`, `BlockBurnEvent`, `BlockFadeEvent`, `BlockFromToEvent`, `StructureGrowEvent`, `EntityChangeBlockEvent`를 `EventPriority.LOWEST`에서 취소하고 발생 시 오염 로그를 남긴다.
   - **타 플러그인 금지**: `onEnable()` 및 매 쓰기 직전에 `Bukkit.getPluginManager().getPlugins()`가 `VoxelMindBridge` 단독(1개)인지 검증한다. 타 플러그인이 1개라도 감지되면 즉시 `exclusiveEditing = false`로 강등하고 모든 쓰기를 거절한다.
   - **콘솔·명령 통제**: `ServerCommandEvent` 및 `PlayerCommandPreprocessEvent`에서 세계 변경 가능 명령(`/setblock`, `/fill`, `/clone`, `/execute`, `/summon`, `/data`, `/gamerule`, `/forceload`, `/reload` 등)을 차단한다. 우회 실행이 감지되거나 차단이 비활성화된 테스트 주입 시 즉시 해당 세계의 **`exclusiveEpochBroken = true`** 를 영속 기록해 기존 모든 소유권 증거를 무효화한다.
   - **재시작 간 연속성 검증 (2단계 체크포인트 + 오프라인 편집 탐지 — 2026-12-21 실증 반영)**:
     - 기동 시 `active-session.json` 존재 여부를 먼저 확인해 이전 실행의 비정상 종료(`SIGKILL`/크래시)를 탐지하고, `boot-history.json`의 `latestStartedBootSeq`와 `shutdown-checkpoint.json`의 `bootSeq`·SHA-256 무결성·세계 식별자·테스트 영역 논리 블록 상태 SHA-256(`regionStateHash`)을 검증한 뒤, 작업 수락 전 즉시 신규 `active-session.json`과 증가된 `bootSeq`를 `fsync` 기록한다(정상 종료 후 0변경 `SIGKILL` 시에도 이전 체크포인트 재사용 원천 차단).
     - **실증 발견 반영 ([M3_BRIDGE_POC.md](../M3_BRIDGE_POC.md))**: 실제 Paper `1.21.11`에서 `onDisable()` 종료 이후 서버 코어가 Moonrise 청크 I/O를 비동기 최종 플러시하므로 `onDisable()` 시점의 원시 `r.*.mca` 파일 해시는 정상 재시작에서도 변동될 수 있음을 확인했다. 따라서 연속성 판정의 권위 기준은 **2단계 세션 마커(`active-session.json` + `bootSeq`) + 결정론적 논리 블록 상태 해시(`regionStateHash`)** 로 확정하고, `.mca` 해시는 진단 메타데이터로만 활용한다.
     - 체크포인트 누락·손상·타 세계 혼입·논리 상태 불일치(오프라인 편집/백업 복원)·비정상 종료·타 플러그인 감지 시 즉시 `exclusiveContinuityIntact = false` 및 `priorOwnershipTrusted = false`로 전환해 기존 소유권 증거를 전면 무효화한다.

### 2. 서버 측 영속 원장, `UNKNOWN` 처리 종결 및 지연 적용 제거

- **서버 측 `bridge-ledger.log` (`fsync`)**:
  - 각 쓰기 처리 전 `IN_PROGRESS` WAL 레코드를 기록할 수 있으며(또는 크래시 복구 정책에 따라 단계화 — M3 03/06단계에서 실증), 쓰기 결과 확정 시 `(worldUid, operationId, executionId, payloadDigest, outcome, causalSeq, closedAt, ownershipEvidence?)`를 `FileChannel.force(true)`로 영속 저장한다.
  - 동일 `operationId` + 동일 페이로드 재수신은 블록을 다시 바꾸지 않고 기존 결과를 반환하며, 동일 `operationId` + 상이 페이로드는 즉시 `INVALID_INPUT`으로 거절한다.
  - **로컬 정책 비완화**: 서버 측 중복 방지가 존재해도 로컬 `build-engine`의 **`UNKNOWN` 자동 재발행 0회 및 영속 세계 격리 정책은 그대로 유지**한다.
- **`WorldPort.resolve()` 종결 증거 및 펜싱 (`ADR-0008` 준수)**:
  - `COMMITTED` 레코드 존재 → `ClosedWrite(CLOSED, APPLIED|NOT_APPLIED, causalSeq, closedAt, closureEvidence)` 반환.
  - `inFlightOperations` 존재 → `{ processing: "PENDING", outcome: "UNKNOWN" }` 반환 (격리 유지).
  - 미수신/미실행 상태 → 메인 스레드 동기 펜스에서 **구 클라이언트 세션 epoch를 영구 차단**하고 `bridge-ledger`에 **`TOMBSTONED(NOT_APPLIED, causalSeq=++seq)`를 `fsync`** 한 뒤 `ClosedWrite(CLOSED, NOT_APPLIED, ...)` 발급. 이후 뒤늦게 도착한 동일 `operationId`는 원장에서 영구 거절되므로 지연 적용이 불가능하다.
  - 서버 비정상 크래시(`SIGKILL`) 직후 미완료 WAL `IN_PROGRESS` 발견 → 이전 JVM이 종료되어 지연 적용은 불가능하므로 `ClosedWrite(CLOSED, outcome="UNKNOWN", ownershipEvidence=없음)`으로 확정. 격리는 재관찰 후 해제 가능하나 해당 좌표의 소유권은 영구 무효(`OWNERSHIP_UNPROVEN`).
  - **증명 불가 장애 시 영속 격리 유지**: 서버 미응답, `serverInstanceId`/`worldUid` 불일치, `bridge-ledger` 손상/소실, `bridgeSecret` 불일치, 구 세션 차단 실패 시 반드시 `{ processing: "UNKNOWN", outcome: "UNKNOWN" }`을 반환하며 **세계 격리를 영구 유지**한다. 현재 블록이 공기이거나 기대값과 일치한다는 사실, TCP/UDS 단절, 일정 시간 경과, 재접속·서비스 재시작만으로 절대 격리를 해제하지 않는다.

### 3. 실제 세계 식별 및 관찰 인과 순서

- **정규 세계 식별 (`canonicalWorldId`)**: `mc-paper:<serverInstanceId>:<worldUid>:<dimensionKey>`를 `WorldRegistry`에 사전 등록하고, 핸드셰이크 및 매 요청마다 서버 보고 값과 대조한다. 이름 변경·포트 변경은 동일 ID로 유지하되, 동일 이름의 다른 세계(`worldUid` 상이)·타 서버 복사본(`serverInstanceId` 상이)·잘못된 서버 오접속은 즉시 `FORBIDDEN`으로 거절해 기존 승인이 다른 세계에 적용되는 사고를 원천 차단한다.
- **관찰 인과 순서 (`ADR-0008`)**: 모든 `readWithEvidence()`는 메인 스레드 단일 콜백에서 영역 전체 셀을 일괄 스캔하고 단조 `causalSeq`와 HMAC `adapterProvenance`를 발급한다. 로컬 `FileJournal.releaseQuarantine()`은 `startedAfterCommitSeq >= closureCommitSeq` AND `observation.causalSeq > closure.causalSeq` AND `ClosureProofVerifier`/`ObservationProvenanceVerifier`를 모두 충족할 때만 단일 원자 커밋으로 격리를 해제한다.

### 4. 영속 변경 소유권 및 제한된 복구 안전성 (`AT-05`)

- **소유권 증거와 현재 값의 분리**:
  - `BUILD` `APPLIED` 시 서버 소유권 원장에 `(worldUid, position, sourceTaskId, sourceOperationId, blockId, ownershipEvidence, generationSeq, valid=true)`를 영속 저장한다.
  - 외부 편집 이벤트, 비인가 명령/타 플러그인 감지(`exclusiveEpochBroken`), 비정상 재시작/오프라인 해시 불일치, 또는 이미 복구 완료(`RECOVERY APPLIED`) 시 해당 소유권 레코드는 즉시 `valid = false`로 무효화된다.
  - **동일 값 외부 편집 방어**: 현재 좌표에 같은 `minecraft:stone`이 존재하더라도 소유권 레코드가 `valid !== true`이면 `verifyOwnership()`은 `{ owned: false }`, `apply(..., recoveryGuard)`는 블록 변경 없이 `OWNERSHIP_UNPROVEN`을 반환한다.
  - 복구 쓰기 자체는 메인 스레드 단일 콜백 안에서 `RecoveryGuard`(소유권 유효 + 증거 일치)와 `currentBlock === before` 및 `after === "minecraft:air"`를 함께 검증한 뒤에만 실행한다.

## 검토한 대안

1. **클라이언트 측 읽기 후 쓰기 (`read()` → `write()`)**: 서버 메인 스레드 외부의 TOCTOU 경쟁을 막을 수 없고 `AT-05`·`FR-07` 위반 → **기각**.
2. **메인 스레드 조건부 쓰기만 사용 (단독 편집 세계 미적용)**: 단일 쓰기 TOCTOU는 막으나, 쓰기 간 타 플러그인·`/setblock`의 동일 `BlockId` 재배치를 탐지할 수 없어 `AT-05` 소유권 보장이 깨짐 → **기각**.
3. **고정 대기 시간(예: 30초) 또는 공기 관찰 기반 격리 해제**: 지연 패킷 적용 위험을 제거하지 못하며 [ADR-0005](0005-durable-start-world-quarantine.md)·[ADR-0008](0008-observation-and-closure-evidence.md) 위반 → **기각**.

## 실패 시 제한 및 안전 경계

1. **Paper `setType()`과 비동기 `.mca` 청크 저장 사이 크래시**: JVM `SIGKILL`이 `setType()` 직후·`bridge-ledger` `fsync` 전에 발생하면 서버는 실제 블록 반영 여부를 증명할 수 없으므로 `CLOSED(UNKNOWN)` + 소유권 무효(`OWNERSHIP_UNPROVEN`)로 제한한다.
2. **단독 편집 깨짐 감지 시**: `exclusiveEditing`을 즉시 `false`로 강등하고 기존 소유권을 전부 무효화한다(자동 복구 금지, 수동 확인 대상으로 전환).
3. **로컬 호스트 root 변조 한계**: 로컬 호스트의 root 권한자가 서버 `.mca` 파일과 플러그인 비밀키·원장·체크포인트를 동시에 위조하는 위협은 단일 호스트 로컬 저장소([ADR-0006](0006-durable-journal-storage.md))의 신뢰 경계 밖이며, 이를 숨기지 않고 제한으로 명시한다.
4. **기술 실증 실패 시**: 아래 필수 실증 항목 중 하나라도 충족하지 못하면 **안전 계약을 완화해 진행하지 않고 M3 해당 단계를 중단(NO-GO)** 한다.

## 기술 실증 현황 및 후속 검증 대상 (2026-12-21 업데이트)

1. **M3 03단계 실증 완료 ([M3_BRIDGE_POC.md](../M3_BRIDGE_POC.md))**: Paper 메인 스레드(`Server thread`) `callSyncMethod()` 단일 콜백 조건부 쓰기·동시 경쟁(`1 APPLIED + 1 WORLD_CONFLICT`), 2회 연속 정상 종료 체크포인트 일치, 실제 오프라인 콘솔 `setblock` 변조 탐지(`OFFLINE_WORLD_TAMPER_DETECTED`), 체크포인트 손상/누락/타 세계/비인가 플러그인 탐지, 0변경 및 쓰기 직후 `SIGKILL` 연속성 무효화(`UNCLEAN_PREVIOUS_SHUTDOWN`).
2. **M3 05~10단계 후속 구현·실증 필수 (아직 미검증)**: 서버 `bridge-ledger.log`(`fsync`) 멱등·충돌·`IN_PROGRESS` WAL 크래시 복원, `resolveWrite` 구 세션 epoch 펜싱·툼스톤 지연 프레임 차단, 전체 `OwnershipLedger` 및 `RecoveryGuard` 동일 값 외부 편집 방어, 콘솔·이벤트 실시간 차단 리스너.

## 재검토 조건

1. 다중 플레이어 공용 서버에서 VoxelMind를 운영해야 하는 요구가 생길 때(단독 편집 세계 전제 해제 시 별도 서버 코어 블록 변경 감사 훅 필요).
2. Folia 등 멀티스레드 리전 서버를 지원해야 할 때(단일 메인 스레드 직렬화 대신 리전 스케줄러 직렬화 재설계).
