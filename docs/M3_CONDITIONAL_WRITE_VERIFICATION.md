# M3 05/12 실제 Minecraft 조건부 블록 변경 및 단독 편집 보호 검증 보고서

- 상태: **`PASS` (M3 06/12 진입 `GO`)**
- 작성일: 2026-12-21
- 기준 서버: Paper `1.21.11` Build `133` (`1.21.11-133-55000b1`), OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3`, Node.js `v24.13.1`, WSL2 Ubuntu `24.04.5` (`ext4`)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [M3_WORLD_OBSERVATION_VERIFICATION.md](M3_WORLD_OBSERVATION_VERIFICATION.md), [ADR-0005](adr/0005-durable-start-world-quarantine.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)

---

## 1. 실제 구현 범위

`integrations/minecraft-paper-plugin/` 독립 Java 21 모듈에 서버 측 제품용 조건부 블록 변경(`world.applyBlock`)과 단독 편집 세계 보호(`ExclusiveEditingGuard`)를 구현하고, 기존 `mode=bootstrap-only`, `mode=poc-03`, `mode=read-only` 경로를 무회귀로 보존했다.

| 구분        | 신규 / 수정 파일                                                                                                                                        | 핵심 책임                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 조건부 쓰기 | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/ConditionalBlockWriter.java`                                              | Paper 단일 메인 스레드 11단계 원자적 조건부 쓰기, 세션 활성·취소 재검사, 세션 내 `operationId` 멱등/충돌 차단 |
| 입력·정책   | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/BlockMutationValidator.java`                                              | 서버·세계 식별, 승인 토큰 결합, M3 허용 블록 정책, 절대 좌표·높이·승인 영역 검증, M6 `blockState` 확장 경계   |
| 결과 모델   | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/BlockMutationResult.java`                                                 | 4분류(`APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`/`UNKNOWN`), `causalSeq`, 단계별 나노초 타이밍 메트릭               |
| 단독 편집   | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/security/ExclusiveEditingGuard.java`                                            | 격리 서버 설정·단독 플러그인 검증, 체크포인트 연속성 연동, `LOWEST` 이벤트·명령·동적 플러그인 차단 및 오염    |
| 프로토콜    | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/protocol/BridgeProtocol.java`                                                   | `CONDITIONAL_WRITE_METHODS` 추가 (`READ_ONLY_METHODS`·`POC_03_METHODS` 무변경 보존)                           |
| IPC 서버    | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/ipc/BridgeUdsServer.java`                                                       | `BridgeMode.CONDITIONAL_WRITE`, 세션별 활성 추적·즉시 무효화, 정직한 `capabilities`, 닫힌 스키마 검증         |
| 플러그인    | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/VoxelMindBridgePlugin.java`                                                     | opt-in `mode=conditional-write` 조립·체크포인트 연동·종료 시 UDS 선중단→리스너 해제→체크포인트 저장           |
| 단위 테스트 | `integrations/minecraft-paper-plugin/src/test/java/dev/voxelmind/bridge/{BlockMutationValidator,ExclusiveEditingGuard,ConditionalBlockWriter}Test.java` | 11건 추가 (기존 28건 보존 → 총 39건 JUnit 5)                                                                  |
| 통합 테스트 | `tests/minecraft-conditional-write.integration.mjs`                                                                                                     | 격리 Paper 복제본(`.local-mc-test/write-05/`, `127.0.0.1:25568`) 시나리오 A~E, 장애 주입, 성능 측정           |

---

## 2. 서버 측 조건부 쓰기 구조

1. **UDS 워커 스레드 사전 검증(메인 스레드 비차단)**:
   - `BridgeUdsServer`가 `protocolVersion="mc-bridge-v1"`, 인증 여부, `sessionEpoch` 일치, 닫힌 스키마(`world.applyBlock` 허용 키 14종만 수용)를 검증한다.
   - `ConditionalBlockWriter.applyBlockFromWorker()`가 메인 스레드 큐 진입 전에 세션 활성 여부, 서버 측 사전 승인 결합(`authorizedPlanId` + `writeApprovalToken`), M3 허용 블록 정책, 수평 세계 경계(`±30,000,000`)·승인 구역 및 바인딩된 세계 식별자를 검사한다.
2. **Paper 단일 메인 스레드 원자 콜백 (`BukkitScheduler#callSyncMethod`)**:
   - `Server thread` 단일 콜백 안에서 11단계를 비동기 공백 없이 순차 실행한다.
   - 메인 스레드에서는 디스크 `fsync`나 소켓 I/O를 절대 수행하지 않는다.
3. **워커 스레드 영속 완료 및 응답 반환**:
   - 메인 스레드에서 할당된 선형화 `causalSeq`를 워커 스레드에서 `EvidenceSigner.ensureCausalSeqDurable()`로 `causal-seq.json`에 `fsync`한 뒤 응답을 반환한다.

---

## 3. 제품 모드와 테스트 모드 구분

| 모드 (`mode=...`)   | 기본 여부  | 허용 메서드                                                                 | 블록 쓰기  | `capabilities` 보고                                                                                               | 용도                                         |
| ------------------- | ---------- | --------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `bootstrap-only`    | **기본값** | 없음 (IPC 비활성)                                                           | 불가 (`0`) | 해당 없음                                                                                                         | 안전한 기본 기동·부트스트랩                  |
| `read-only`         | opt-in     | `bridge.handshake`, `bridge.health`, `world.readRegion`                     | 불가 (`0`) | `conditionalWrite: false`, `writableBlocks: []`                                                                   | 제품용 읽기 전용 세계 식별·관찰 (M3 04)      |
| `poc-03`            | opt-in     | `bridge.handshake`, `bridge.health`, `poc.*`                                | 제한 PoC   | 보수적 `false` / `[]`                                                                                             | M3 03단계 PoC 검증 보존                      |
| `conditional-write` | opt-in     | `bridge.handshake`, `bridge.health`, `world.readRegion`, `world.applyBlock` | 조건부     | `conditionalWrite: <intact>`, `writableBlocks: [...]`, **`productWriteReady: false`**, **`stage06*Ready: false`** | M3 05단계 서버 측 조건부 쓰기·단독 편집 검증 |

- `mode=read-only`에서 쓰기 설정 키(`authorizedPlanId`, `writeApprovalToken`, `allowedWriteBounds`, `checkpointRegion`, `poc*`)가 포함되면 기동 시 Fail-Closed(`INVALID_CONFIG`)로 거절한다.
- `mode=conditional-write`에서도 06단계 영속 원장(`bridge-ledger.log`)·종결 펜싱(`world.resolveWrite`)·소유권 원장(`world.verifyOwnership`)이 아직 미완성이므로 `productWriteReady: false`, `stage06DurableLedgerReady: false`, `stage06ClosureEvidenceReady: false`, `stage06OwnershipLedgerReady: false`를 정직하게 보고한다.

---

## 4. 승인 및 실행 권한 경계

- **금지 경로 전수 차단**:
  - 관찰 전용(`mode=read-only`)에서의 `world.applyBlock` → `UNSUPPORTED` (`0` 쓰기).
  - 미인증 요청 → `FORBIDDEN` (`0` 쓰기).
  - 잘못된·만료된 `sessionEpoch` → `FORBIDDEN` (`0` 쓰기).
  - 다른 `serverInstanceId`·`canonicalWorldId`·`worldUid`·`dimensionKey` → `FORBIDDEN` (`0` 쓰기).
  - 클라이언트가 임의로 주입한 `"approved": true` 플래그 → 닫힌 스키마 `INVALID_INPUT` (`0` 쓰기).
  - 서버 측 사전 승인 결합(`authorizedPlanId`, `writeApprovalToken`) 불일치 → `APPROVAL_REQUIRED` (`0` 쓰기, 상수 시간 비교, 로그 미노출).
  - 승인 구역(`allowedWriteBounds`) 외부 좌표 → `OUT_OF_BOUNDS` (`0` 쓰기).
  - 일반 콘솔 명령 실행 메서드(`server.execCommand`) 및 PoC 메서드(`poc.*`) → `UNSUPPORTED` (`0` 쓰기).

---

## 5. 실제 메인 스레드 원자적 변경

`ConditionalBlockWriter.executeAtomicOnPrimaryThread()`는 Paper `Server thread` 단일 콜백에서 다음 11단계를 비동기 간극 없이 실행한다.

1. 서버·세계 라이브 식별자 및 사전 승인 결합 재확인
2. 세션 활성 상태 및 `sessionEpoch` 재확인 (대기 중 연결 종료/세션 무효화 시 `CANCELLED`, 쓰기 `0회`)
3. 수평 세계 경계(`±30,000,000`), 수직 월드 높이(`[minHeight, maxHeight - 1]`), 승인 구역(`allowedWriteBounds`) 검증
4. 대상 청크 로드 확인 (`Math.floorDiv(coord, 16)`, `loadChunk(cx, cz, false)` — 미생성 청크 생성 금지 `WORLD_UNAVAILABLE`)
5. `ExclusiveEditingGuard.assertExclusiveIntactOnMainThread(liveLoadedPlugins)` 검증 + 세션 내 `operationId` 멱등/페이로드 충돌 검사
6. 현재 블록 관찰 (`world.getBlockAt(x,y,z).getType().getKey().toString()`)
7. 기대 `before` 값 비교 (불일치 시 `NOT_APPLIED` + `WORLD_CONFLICT`, 쓰기 `0회`)
8. M3 허용 블록 정책 재확인
9. `exclusiveGuard.runScopedBridgeWrite(...)` 내부에서 `block.setType(targetMaterial, true)` 실행 (`ADR-0009` 비활성 고체 블록 기본값)
10. 변경 직후 동일 좌표 블록 재관찰 및 `after` 일치 검증 (불일치 시 `VERIFICATION_FAILED`)
11. 선형화 단조 `causalSeq` 할당, 세션 결과 기록 및 `BlockMutationResult` 반환

> **원자성 경계 구분**: 위 11단계는 단일 JVM 실행 중 메인 스레드 TOCTOU 경쟁을 제거하는 **메모리·틱 경계 원자성**을 보장한다. `setType()` 직후 JVM `SIGKILL` 시 디스크 `.mca` 플러시 및 원장 반영 원자성은 06단계 영속 `bridge-ledger.log` WAL(`IN_PROGRESS` → `CLOSED(UNKNOWN)`)로 보완한다.

---

## 6. `before` 및 `after` 검증

- **M3 BUILD 허용 정책**:
  - `before`는 반드시 `minecraft:air`여야 한다(기존 블록 파괴·임의 교체 금지 → `UNSUPPORTED`).
  - `after`는 `minecraft:stone` 또는 `minecraft:oak_planks`만 허용한다.
  - `before === after`는 `INVALID_INPUT`으로 거절한다.
  - `after === minecraft:air`는 BUILD 모드에서 `UNSUPPORTED`로 거절한다(`minecraft:air`는 읽기·목표 확인·06단계 제한적 복구 전용).
  - `minecraft:cave_air`, `minecraft:void_air`는 `minecraft:air`로 치환하지 않으므로 `before=minecraft:air`와 불일치 시 안전하게 `WORLD_CONFLICT`로 거절된다.
- **실제 변경 직후 재관찰**: `setType()` 직후 즉시 `getBlockAt(x,y,z)`로 실제 `BlockId`를 읽어 요청 `after`와 일치하는지 확인한다.

---

## 7. 단독 편집 세계 보호 (`ExclusiveEditingGuard`)

- **기동 시 격리 검증**:
  - `server-ip`가 루프백(`127.0.0.1`/`::1`), `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`, `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`인지 검증한다. 위반 시 즉시 `UNSAFE_SERVER_CONFIG`로 오염(`exclusiveEditingIntact=false`).
  - 로드된 플러그인이 `VoxelMindBridge` 단독(1개)인지 검증한다. 타 플러그인 발견 시 `unexpectedPluginPolicy=fail`(기본값)이면 기동 자체를 중단(`INIT_FAILED`)하고, `warn` 테스트 모드에서도 즉시 `UNEXPECTED_PLUGINS`로 오염해 쓰기를 전면 차단한다.
  - `ShutdownCheckpointManager` 기동 연속성(`exclusiveContinuityIntact`)과 연동하여, 직전 `SIGKILL`(`UNCLEAN_PREVIOUS_SHUTDOWN`)·오프라인 변조(`OFFLINE_WORLD_TAMPER_DETECTED`)·체크포인트 누락/손상 시 즉시 오염(`exclusiveEditingIntact=false`) 상태로 기동한다.
- **런타임 이벤트·명령·플러그인 감시 (`EventPriority.LOWEST`)**:
  - 플레이어/환경 변경 이벤트 15종(`BlockPlace`, `BlockBreak`, `PlayerInteract`, `PlayerBucketEmpty/Fill`, `EntityExplode`, `BlockExplode`, `BlockPistonExtend/Retract`, `BlockFromTo`, `BlockBurn`, `BlockIgnite`, `BlockFade`, `EntityChangeBlock`, `StructureGrow`) 취소 및 즉시 오염.
  - 외부 `BlockPhysicsEvent`는 브리지 자체 스코프 쓰기(`runScopedBridgeWrite`) 밖에서 발생할 때 취소 및 카운트.
  - `ServerCommandEvent`/`PlayerCommandPreprocessEvent`: `setblock`, `fill`, `clone`, `execute`, `summon`, `data`, `gamerule`, `forceload`, `reload`, `op` 등 세계/정책 변경 명령(네임스페이스 접두사 포함)을 취소하고 즉시 `BLOCKED_MUTATING_COMMAND`로 오염.
  - `PluginEnableEvent`: 런타임 타 플러그인 활성화 시 즉시 `UNEXPECTED_PLUGIN_ENABLED`로 오염.
- **오염 후 잠금(Fail-Closed)**: 한 번 `exclusiveEditingIntact=false`가 되면 해당 서버 세션의 모든 후속 `world.applyBlock`은 메인 스레드 진입 시 즉시 `FORBIDDEN`으로 거절된다(추가 쓰기 `0회`).

---

## 8. 블록 허용 목록

| 분류                    | 대상 예시                                                           | BUILD 허용 여부 | 처리 코드       |
| ----------------------- | ------------------------------------------------------------------- | --------------- | --------------- |
| 허용 비활성 고체 블록   | `minecraft:stone`, `minecraft:oak_planks`                           | 허용            | `APPLIED`       |
| 공기                    | `minecraft:air` (`after` 지정 시)                                   | 금지            | `UNSUPPORTED`   |
| 기존 블록 교체·파괴     | `before != minecraft:air`                                           | 금지            | `UNSUPPORTED`   |
| 중력·액체·폭발·레드스톤 | `minecraft:sand`, `gravel`, `water`, `lava`, `tnt`, `redstone_wire` | 금지            | `UNSUPPORTED`   |
| 컨테이너·명령 블록      | `minecraft:chest`, `minecraft:command_block`                        | 금지            | `UNSUPPORTED`   |
| BlockData 문자열·NBT    | `minecraft:oak_stairs[facing=north]`, `minecraft:chest{Items:[]}`   | 금지            | `UNSUPPORTED`   |
| M6 `blockState` 속성    | `blockState: { "facing": "north" }`                                 | 금지 (M6 예약)  | `UNSUPPORTED`   |
| 비정규 BlockId          | `"stone"` (네임스페이스 누락)                                       | 금지            | `INVALID_INPUT` |

---

## 9. 좌표 및 청크 경계 처리

- **음수·청크 경계 13개 좌표 전수 실증**: `{-33, -32, -17, -16, -15, -1, 0, 1, 15, 16, 17, 31, 32}`에 대해 `(c, 4, c)` 실제 배치 및 `world.readRegion` 재관찰 통과, 인접 미대상 셀 `(c, 4, c+1)`이 `minecraft:air`로 무영향임을 확인했다.
- **수직·수평 경계 및 정수 오버플로 방어**:
  - `y = -64` (`minHeight`, Superflat 기반암): `NOT_APPLIED` (`WORLD_CONFLICT`, `observedBefore="minecraft:bedrock"`, 쓰기 `0회`).
  - `y = 319` (`maxHeight - 1`): `APPLIED` 및 재시작 후 영속 보존 확인.
  - `y = -65`, `y = 320`, `Integer.MIN_VALUE`, `Integer.MAX_VALUE`, `±30,000,001`: 모두 `OUT_OF_BOUNDS` (쓰기 `0회`).
- **미생성 청크 생성 금지**: 승인 영역 내부에 포함된 원거리 미생성 청크 `(31, 31)`의 `(505, 3, 505)` 쓰기 요청이 `loadChunk(31, 31, false)`에 의해 `WORLD_UNAVAILABLE`로 거절됨을 확인했다.

---

## 10. 쓰기 결과 분류표

| M2 결과 분류  | 발생 조건                                                                  | 서버 블록 변경  | 자동 재발행  | Stage 05 처리 및 Stage 06 연계                                        |
| ------------- | -------------------------------------------------------------------------- | --------------- | ------------ | --------------------------------------------------------------------- |
| `APPLIED`     | 11단계 통과, `setType()` 성공 및 즉시 재관찰 `after` 일치                  | 1회             | 금지         | 세션 멱등 캐시 기록 (`causalSeq` 영속); 06단계에서 원장+소유권 영속화 |
| `NOT_APPLIED` | `before` 불일치(`WORLD_CONFLICT`), 또는 검증·권한·정책·경계·오염 거절      | **0회**         | 금지         | 오류 코드 반환, 블록 무변경                                           |
| `NOT_ISSUED`  | 클라이언트 전송 전 취소, 또는 메인 스레드 실행 전 세션 무효화(`CANCELLED`) | **0회**         | 금지         | 0바이트 전송 또는 메인 스레드 진입 직후 중단                          |
| `UNKNOWN`     | 전송 직후 소켓 단절·응답 유실·타임아웃·Paper `SIGKILL`                     | 불명 (0 또는 1) | **0회 금지** | 자동 재발행 금지; 06단계 `world.resolveWrite` 펜싱·종결 증거로 확정   |

---

## 11. 실제 블록 변경 전후 결과 (격리 Paper `1.21.11` Build `133`, `.local-mc-test/write-05/`)

| 시나리오                                 | 대상 좌표 / 구역                                                      | 변경 전 (`observedBefore`) | 요청 (`after`)                | 결과                                             | 변경 직후 / 다중 틱 / 재시작 후 관찰                               |
| ---------------------------------------- | --------------------------------------------------------------------- | -------------------------- | ----------------------------- | ------------------------------------------------ | ------------------------------------------------------------------ |
| A. 무지지 `stone` 배치 (`y=2` 공기)      | `(1, 3, 1)`                                                           | `minecraft:air`            | `minecraft:stone`             | `APPLIED` (`Server thread`)                      | 즉시·~7틱·재시작 후 모두 `minecraft:stone`                         |
| A. 무지지 `oak_planks` 배치 (`y=2` 공기) | `(2, 3, 1)`                                                           | `minecraft:air`            | `minecraft:oak_planks`        | `APPLIED` (`Server thread`)                      | 즉시·~7틱·재시작 후 모두 `minecraft:oak_planks`                    |
| A. 13개 경계 좌표 (음수·청크 경계)       | `(c, 4, c)` (`c ∈ {-33..32}`)                                         | `minecraft:air`            | `stone` / `oak_planks` 교대   | 13/13 `APPLIED`                                  | 13/13 일치, 인접 `(c,4,c+1)` 전원 `air`, `(-33,4,-33)` 재시작 보존 |
| A. 최소 높이 기반암 충돌                 | `(0, -64, 0)`                                                         | `minecraft:bedrock`        | `minecraft:stone`             | `NOT_APPLIED` (`WORLD_CONFLICT`)                 | 변경 0회 (`minecraft:bedrock` 유지)                                |
| A. 최대 높이 직전 (`maxHeight - 1`)      | `(0, 319, 0)`                                                         | `minecraft:air`            | `minecraft:stone`             | `APPLIED`                                        | 즉시·재시작 후 모두 `minecraft:stone`                              |
| B. 기존 블록 충돌                        | `(1, 3, 1)`                                                           | `minecraft:stone`          | `minecraft:oak_planks`        | `NOT_APPLIED` (`WORLD_CONFLICT`)                 | 변경 0회 (`minecraft:stone` 유지)                                  |
| B. 동일 `operationId` 재전송             | `(1, 3, 1)` (`op-a-stone`)                                            | —                          | 동일 페이로드 / 상이 페이로드 | 멱등 `deduplicatedReplay=true` / `INVALID_INPUT` | 추가 변경 0회                                                      |
| E. 다중 구역·다중 청크 격리              | 구역 A `(10..11,3,10)` 청크 `(0,0)` / 구역 B `(50,3,50)` 청크 `(3,3)` | `air` / 구역 A 충돌 주입   | `stone` / `oak_planks`        | 구역 A 충돌에도 구역 B `APPLIED`, 인접 셀 무영향 | 재시작 후 `(50,3,50)` `oak_planks` 보존                            |

- Boot 1 총 실제 적용: **51건** (+ 연결 단절 `UNKNOWN` 시나리오 서버 선실행 1건 = 52건), `WORLD_CONFLICT` 거절 **5건**, 중복 변경 **0건**, 보호 무효화 이후 추가 쓰기 **0건**.

---

## 12. 경쟁 및 장애 주입 결과

| 항목                                 | 주입 내용                                                                   | 실측 결과                                                                                                    | 판정 |
| ------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---- |
| 동일 좌표 동시 경쟁 (원점)           | 2개 독립 UDS 클라이언트가 `(3,3,3)`에 `stone`/`oak_planks` 동시 요청        | 정확히 1건 `APPLIED` + 1건 `NOT_APPLIED` (`WORLD_CONFLICT`), 관찰 일치                                       | PASS |
| 동일 좌표 동시 경쟁 (음수 청크 경계) | 2개 독립 UDS 클라이언트가 `(-16,5,-16)` 동시 요청                           | 정확히 1건 `APPLIED` + 1건 `NOT_APPLIED` (`WORLD_CONFLICT`), 관찰 일치                                       | PASS |
| 전송 직전 취소                       | 클라이언트 전송 전 취소                                                     | `NOT_ISSUED`, 0바이트 전송, 대상 좌표 `minecraft:air` 유지                                                   | PASS |
| 메인 스레드 대기 중 세션 무효화      | JUnit `sessionActive=false` 주입                                            | `CANCELLED`, `setBlockCalls=0`                                                                               | PASS |
| 전송 직후 소켓 강제 단절 (응답 유실) | `world.applyBlock` 전송 직후 `socket.destroy()`                             | 클라이언트 `UNKNOWN` 분류, 자동 재발행 **0회**, 서버 안정 유지                                               | PASS |
| 실시간 콘솔 `/setblock` 주입         | `setblock 4 3 4 minecraft:stone` 실행                                       | `ServerCommandEvent` 취소(블록 `air` 유지) + `BLOCKED_MUTATING_COMMAND` 오염 → 후속 쓰기 `FORBIDDEN` (`0회`) | PASS |
| 재시작 후 구 세션 토큰 재사용        | Boot 1 `bridge.token`으로 Boot 2 핸드셰이크 시도                            | 토큰 회전 확인, `FORBIDDEN` 거절                                                                             | PASS |
| 오프라인 세계 변조 후 재기동         | 종료 상태에서 `(4,3,4)` 변경 후 `conditional-write` 재기동                  | `OFFLINE_WORLD_TAMPER_DETECTED` → `exclusiveEditing=false`, 후속 쓰기 `FORBIDDEN` (`0회`)                    | PASS |
| 비인가 타 플러그인 배치              | `DummyTestFixture.jar` 배치 후 `conditional-write` 기동                     | `UNEXPECTED_PLUGINS` 오염 → `exclusiveEditing=false`, 후속 쓰기 `FORBIDDEN` (`0회`)                          | PASS |
| 읽기 전용 모드 회귀                  | `mode=read-only`에서 `world.applyBlock` 호출                                | `UNSUPPORTED` (`0회`), `world.readRegion` 정상 동작                                                          | PASS |
| Paper JVM `SIGKILL` 비정상 종료      | 실행 중 `SIGKILL` 후 `conditional-write` 재기동                             | `UNCLEAN_PREVIOUS_SHUTDOWN` → `exclusiveEditing=false`, 후속 쓰기 `FORBIDDEN` (`0회`)                        | PASS |
| 로그 민감정보 감사                   | 8개 비밀값(`bridge.token`, `bridge.secret`, `writeApprovalToken`) 전수 검색 | 전체 Paper 로그 노출 **0건**                                                                                 | PASS |

---

## 13. 외부 편집 보호 범위와 한계

- **차단·탐지 가능 범위**:
  - 격리 서버 설정(`127.0.0.1`, `online-mode=true`, `white-list` 강제, `max-players=0`, RCON·Query·CommandBlock 비활성) 위반.
  - 비인가 타 플러그인의 기동 시 적재 및 런타임 동적 활성화(`PluginEnableEvent`).
  - 플레이어 설치·파괴·상호작용·양동이, 폭발, 피스톤, 액체 흐름, 화재, 자연 소멸, 엔티티 블록 변경, 구조물 성장, 외부 물리 업데이트, 콘솔/플레이어 변경 명령.
  - 서버 종료 중 체크포인트 영역의 논리 상태 오프라인 변조 및 `SIGKILL` 비정상 종료.
- **검증 불가·명시적 제한 (ADR-0010 준수)**:
  - 다른 플러그인이 기동·동적 로딩 검증을 우회해 Bukkit/Paper 내부 API(`Block#setType`)를 직접 호출하는 행위는 Bukkit 이벤트가 발생하지 않으므로 이벤트 리스너만으로 포착할 수 없다(따라서 단독 플러그인 정책을 필수 전제로 강제한다).
  - 서버 종료 상태에서 체크포인트 영역 바깥을 편집하거나, 블록을 바꿨다가 정확히 같은 `BlockId`로 되돌리는 오프라인 동일 값 재편집은 논리 상태 해시만으로 구분할 수 없다.
  - 로컬 호스트 root 권한자가 `.mca`와 체크포인트·비밀키를 동시에 위조하는 위협은 단일 호스트 신뢰 경계 밖이다.
  - 보호 조건이 보장되지 않는 환경에서는 쓰기 기능을 `FORBIDDEN`으로 비활성화한다.

---

## 14. 실제 성능 측정표 (격리 Paper `1.21.11` Build `133`, WSL2 `ext4`)

| 측정 지표                                     | 단일 청크 (`n=20`, 청크 `(1,1)`) 중앙값 / 최대값 | 청크 경계 (`n=10`, `-17..32` 경계) 중앙값 / 최대값 | 비고                                           |
| --------------------------------------------- | ------------------------------------------------ | -------------------------------------------------- | ---------------------------------------------- |
| 전체 응답 왕복 시간 (Client RTT)              | **`50.428 ms`** / `88.708 ms`                    | **`50.495 ms`** / `50.941 ms`                      | 1서버 틱 대기 + `causal-seq.json` `fsync` 포함 |
| 서버 메인 스레드 대기 시간 (`queueWait`)      | **`45.351 ms`** / `45.810 ms`                    | **`45.152 ms`** / `45.656 ms`                      | 20 TPS(50ms/틱) 다음 틱 스케줄링 대기          |
| 현재 블록 읽기 (`read`)                       | **`0.015 ms`** (`15.1 µs`) / `0.046 ms`          | **`0.014 ms`** (`14.0 µs`) / `0.018 ms`            | `getBlockAt().getType().getKey()`              |
| `before` 및 정책 검사 (`validate`)            | **`0.006 ms`** (`6.4 µs`) / `0.022 ms`           | **`0.008 ms`** (`7.9 µs`) / `0.020 ms`             | 순수 메모리 검증                               |
| 실제 블록 변경 (`setType(mat, true)`)         | **`0.331 ms`** (`330.6 µs`) / `0.582 ms`         | **`0.300 ms`** (`300.2 µs`) / `0.405 ms`           | 비활성 고체 블록 `applyPhysics=true`           |
| 변경 직후 재관찰 (`verify`)                   | **`0.007 ms`** (`7.0 µs`) / `0.011 ms`           | **`0.007 ms`** (`6.7 µs`) / `0.008 ms`             | 동일 메인 스레드 콜백 내 즉시 확인             |
| 서버 틱 점유 시간 (`totalMainThread`)         | **`0.483 ms`** / `0.720 ms`                      | **`0.519 ms`** / `0.590 ms`                        | 50ms 틱 예산 대비 **~1.0% 미만**               |
| 변경 후 별도 `world.readRegion` 재관찰        | **`49.392 ms`** / `50.424 ms`                    | **`49.761 ms`** / `59.991 ms`                      | 1셀 UDS 왕복 (1서버 틱 포함)                   |
| Paper JVM 메모리 (`VmRSS`, `-Xms512M -Xmx1G`) | **`1043.9 MiB`**                                 | 동일 프로세스                                      | 테스트 종료 후 프로세스·포트 잔존 0            |

- **해석 및 제한**: 로드된 청크 기준 단일 청크와 청크 경계 간 유의미한 지연 차이는 관찰되지 않았으며, 틱 점유 시간은 ~0.5ms로 매우 낮다. 단, 이 단일 블록 실측으로 대규모 건축 처리량이나 80/512블록 지원 규모를 확정하지 않으며, 정식 기준 집 80블록 건축과 로컬 `FileJournal` `fdatasync` 포함 성능 검증은 M3 09~11단계에서 별도로 실측한다.

---

## 15. 기존 04단계 관찰 기능 회귀 결과

- `node tests/minecraft-world-observation.integration.mjs` 전체 재실행: **`PASS` (`blockWrites: 0`)**.
- `256 KiB` (`262,144B`) 응답 상한 및 잘림 금지(`LIMIT_EXCEEDED`), 1~4,096셀 단일 틱 스캔, 4분할 인접 비교 누락·중복 `0건`, `canonicalWorldId` 이름 변경 보존 및 세계 교체 거절, 영속 단조 `causalSeq`(51→52→53), `mcobs-v2` HMAC 교차 검증, `RegionReader` 정수 `MAX_VALUE` 반복문 오버플로 방어(JUnit 7/7) 모두 무회귀 통과.

---

## 16. M6~M12 대규모 건축 확장성 대응

- **특정 건축물 크기·좌표 비종속**: 기준 집 `(0,0,0)..(4,4,4)` 하드코딩을 제거하고 임의의 세계 절대 좌표 및 다중 구역(`allowedWriteBounds`, 세미콜론 구분 다중 박스)을 지원한다.
- **구역 간 충돌 격리(M7)**: 서로 다른 청크의 구역 A와 구역 B가 독립 `taskId`/`executionId`/`operationId`로 추적되며, 구역 A 충돌이 구역 B에 0건의 부작용을 일으킴을 실증했다.
- **BlockState 확장 경계(M6)**: `BlockMutationValidator.BlockTargetSpec`과 `world.applyBlock` 선택적 `blockState` 필드를 구조적으로 예약하되, M3에서는 비어 있지 않은 `blockState`를 묵살하지 않고 `UNSUPPORTED`로 명시 거절한다.
- **안전 계약 비완화**: 대규모 건축 확장성을 이유로 승인, 영속 기록, 단일 쓰기 실행, 세계 격리, `UNKNOWN` 자동 재발행 금지 정책을 완화하지 않는다.

---

## 17. 미구현 및 미검증 사항 (후속 단계 범위)

1. **M3 06단계 범위**: 서버 측 영속 `bridge-ledger.log`(`fsync` WAL `IN_PROGRESS`/`COMMITTED`/`TOMBSTONED`), `world.resolveWrite` 구 세션 `minAcceptedSessionEpoch` 영속 펜싱 및 `mccls-v2` HMAC 종결 증거, 영속 `OwnershipLedger`·`world.verifyOwnership`·`world.applyBlock(recoveryGuard)` 동일 값 외부 편집 방어.
2. **M3 07~08단계 범위**: TypeScript `@voxelmind/minecraft-adapter` (`WorldPort` 구현 및 동기 `WriteDispatch` 0바이트 검증), `apps/cli` `--profile minecraft` 통합.
3. **M3 09~11단계 범위**: 실제 Paper 서버 기준 집 80블록/100셀 끝단 건축(`AT-01~03`), 전체 장애·격리 해제·역순 복구(`AT-04`, `AT-05`, `AT-10`), `FileJournal` `fdatasync` 포함 80블록/확장 규모 실측 성능 확정.
4. **팔레트 압축**: 4,096셀 밀집 블록(`>256 KiB`) 대응 프로토콜 확장은 별도 ADR 검토 사항으로 유지.

---

## 18. M3 06단계 인계 조건

1. `ConditionalBlockWriter`의 인메모리 `sessionOperations` 맵을 06단계 영속 `bridge-ledger.log`(`fsync` WAL)로 교체해 서버 재시작 이후에도 `operationId` 멱등·충돌·`IN_PROGRESS` 크래시 복구가 유지되도록 연결한다.
2. `BridgeUdsServer`의 `minAcceptedSessionEpoch`를 영속화하고 `world.resolveWrite(fencePriorSessions: true)` 호출 시 메인 스레드 동기 펜싱 + 구 세션 소켓 강제 종료 + `TOMBSTONED` 영속 기록 + `mccls-v2` HMAC 서명을 구현한다.
3. `ExclusiveEditingGuard`의 오염 신호(`markTainted`)와 `ShutdownCheckpointManager` 연속성 결과를 06단계 영속 `OwnershipLedger` 무효화(`valid=false`)에 직접 연결하고, `world.verifyOwnership` 및 `RecoveryGuard` 원자적 복구를 구현한다.
4. 06단계 완료 전까지 `productWriteReady: false` 및 기본 `mode=bootstrap-only` / `mode=read-only` 안전 경계를 유지한다.
