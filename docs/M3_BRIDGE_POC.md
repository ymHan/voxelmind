# VoxelMind M3 03/12 서버 통신 및 안전 경계 기술 실증(PoC) 보고서

- 최종 판정: **M3 03/12 `PASS` / 기술 실증 `GO` (M3 04단계 진입 가능)**
- 작성일 / 실증일: 2026-12-21
- 기준선 커밋(HEAD): `528d3d3` (`M3 02 격리 Paper 서버 기동·재시작·장애 검증 결과와 03단계 진입 판정 기록`)
- 관련 문서: [M3_PLAN.md](M3_PLAN.md), [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md), [M3_ENVIRONMENT_VERIFICATION.md](M3_ENVIRONMENT_VERIFICATION.md), [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md)
- 관련 ADR (본 실증 결과로 **채택** 승격): [ADR-0009](adr/0009-minecraft-platform-and-adapter.md), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)

> **검증 범위 경계 명시**
> 본 보고서에 기록된 모든 성공 결과는 실제 격리된 **Paper `1.21.11` Build `133`** 서버와 **Node.js 24** 클라이언트 프로세스 간 실제 통신·블록 변경·재시작·`SIGKILL`로 실증한 사실만 포함한다. 후속 단계(04~07단계) 범위인 전체 `bridge-ledger.log`, HMAC `ClosedWrite`/`ObservationReceipt`, 세션 펜싱/툼스톤, 전체 `OwnershipLedger`/`RecoveryGuard`, `@voxelmind/minecraft-adapter` 제품 `WorldPort`는 아직 구현·실증되지 않았으며 완료로 간주하지 않는다.

---

## 1. 기술 실증 목적 및 범위

M3 03/12는 [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)의 핵심 기술 가정 5가지를 실제 Paper 서버에서 실증하는 Go/No-Go 게이트다.

1. **PoC 1**: JDK 21 `ServerSocketChannel(StandardProtocolFamily.UNIX)` ↔ Node.js 24 `node:net` UDS NDJSON 통신, 파일 권한(`0700`/`0600`), 32B CSPRNG 회전 토큰 인증, `107B` UTF-8 경로·`drvfs`/`9p` 거절·`256 KiB` 프레임 경계.
2. **PoC 2**: Paper 단일 메인 스레드(`BukkitScheduler#callSyncMethod`)에서의 조건부 블록 변경 원자성(정상 일치, `before` 불일치, 동일 좌표 동시 경쟁).
3. **PoC 3**: 지지 없는 `minecraft:stone` 및 `minecraft:oak_planks` 공중 배치(`y=3`, 아래 `y=2` 공기), `applyPhysics=false` vs `true` 비교, 다중 틱 경과 및 실제 서버 재시작 후 영속 보존.
4. **PoC 4**: 정상 종료 체크포인트 2회 연속 일치, `.mca` 파일 해시 vs 논리적 블록 상태 해시 실증 비교, 실제 오프라인 변조·체크포인트 손상·누락·타 세계·비인가 플러그인 탐지.
5. **PoC 5**: 실제 Paper JVM `SIGKILL` 장애 주입(정상 종료 후 재기동 → **블록 0변경 `SIGKILL`** 포함) 시 이전 정상 체크포인트 재사용 차단 및 연속성 무효화, 잔존 소켓 안전 정리·토큰 회전.

---

## 2. 실제 실행 환경

| 항목                               | 실측 값                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS / 커널 / 파일시스템             | Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`), Ubuntu 24.04.5 LTS, `ext4`                                                                                                                                                                                                                                     |
| JDK / Gradle                       | OpenJDK `21.0.13.1` (`major version: 65`), 공식 Gradle Wrapper `8.14.3`                                                                                                                                                                                                                                                 |
| Node.js / pnpm                     | Node.js `v24.13.1`, pnpm `12.21.0`                                                                                                                                                                                                                                                                                      |
| Minecraft / Paper                  | Minecraft `1.21.11`, Paper Build `133` (`paper-1.21.11-133.jar`, SHA-256 `2b1e11c0...8db1`)                                                                                                                                                                                                                             |
| 03단계 전용 격리 서버 경로         | `.local-mc-test/poc-03/` (02단계 `.local-mc-test/server/`와 분리, `server-ip=127.0.0.1`, `server-port=25566`, `level-name=poc03_world`, `gamemode=creative`, `level-type=minecraft\:flat`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`, `online-mode=true`, `enable-rcon=false`, `enable-query=false`) |
| 03단계 전용 UDS 런타임/데이터 경로 | `.local-mc-test/poc-03/rt/bridge.sock` (UTF-8 `71B <= 107B`, `0700`/`0600`), `.local-mc-test/poc-03/data/` (`0700`)                                                                                                                                                                                                     |

---

## 3. 구현한 Java 및 Node.js 구성

- **Java 플러그인 확장 (`integrations/minecraft-paper-plugin/`, 외부 런타임 의존성 0개)**:
  - `VoxelMindBridgePlugin.java`: 기본 `mode=bootstrap-only` 유지(02단계 호환), opt-in `mode=poc-03` 지원.
  - `security/FilesystemSecurity.java`: `0700`/`0600` 권한 강제, 심볼릭 링크 거부, `/proc/self/mountinfo` 기반 `drvfs`/`9p`/`v9fs` 거절, `sun_path` UTF-8 `107B` 검사, 32B CSPRNG `bridge.token` 생성, 원자적 임시파일+`FileChannel.force(true)`+`ATOMIC_MOVE`+디렉터리 `fsync`.
  - `protocol/BridgeProtocol.java`: `mc-bridge-v1` 닫힌 스키마 검증, 엄격 UTF-8 디코딩(`CodingErrorAction.REPORT`), `256 KiB` 상한, 허용 메서드 5종 한정(임의 콘솔 명령 메서드 0개).
  - `ipc/BridgeUdsServer.java`: 전용 데몬 accept 스레드 + 고정 4워커 풀(`VoxelMind-UDS-Worker-*`)로 메인 스레드 비차단. 크기 초과 프레임은 무제한 버퍼링 없이 `LIMIT_EXCEEDED` 반환 후 즉시 연결 종료.
  - `world/PocWorldOperations.java`: 고정 실증 영역 `(0,0,0)~(4,4,4)` 및 지반 프로브 `(0,-64,0)~(0,-58,0)` 한정, 사전 승인 토큰(`pocPlanId` + `pocApprovalToken`) 필수, `BukkitScheduler#callSyncMethod` 단일 메인 스레드 실행(`!Bukkit.isPrimaryThread()` 가드).
  - `checkpoint/ShutdownCheckpointManager.java`: 2단계 세션 수명주기(`active-session.json` + `boot-history.json` `bootSeq` + `shutdown-checkpoint.json` SHA-256 무결성 + 논리적 블록 상태 해시 + 진단용 `.mca` 해시).
- **Java 단위 테스트 (총 11건)**: 기존 `VoxelMindBridgePluginTest`(6건) + 신규 `BridgeSecurityAndProtocolTest`(4건) + `CheckpointManagerTest`(1건, 6개 부트 시나리오).
- **Node.js 24 실증 하네스**: `scripts/poc/minecraft-bridge/verify.mjs` (`node:net` UDS NDJSON 클라이언트, 9회 실제 Paper 기동·종료·`SIGKILL` 자동 검증, 2회 연속 실행 통과).

---

## 4. UDS 통신 구조, 인증 및 접근 권한 (PoC 1)

| 검증 항목                          | 실측 결과                                                                                                          | 판정             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------- |
| 런타임 디렉터리 / 소켓 / 토큰 권한 | `rt` = `0700`, `bridge.sock` = `0600` (`isSocket=true`), `bridge.token` = `0600`                                   | **PASS**         |
| UDS 경로 UTF-8 바이트 길이         | 실경로 `71B <= 107B`; 단위 검증 `107B` 허용 / `108B` 및 한글 36자(`109B`) 거절                                     | **PASS**         |
| `drvfs` / `9p` 파일시스템 거절     | `ext4` 허용, `/proc/self/mountinfo`의 `9p`/`drvfs` 거절 단위 검증                                                  | **PASS**         |
| 32B CSPRNG 세션 토큰 회전          | 매 기동 64자리 hex 갱신, 이전 세션 토큰 재사용 시 `FORBIDDEN` 거절                                                 | **PASS**         |
| 로그 민감정보 미노출               | 서버 전체 로그에 `bridge.token` 및 `pocApprovalToken` 원문 `0건`                                                   | **PASS**         |
| 타 OS 사용자 접근 제한             | `ext4` POSIX 소유자 전용 `0700`/`0600` 확인 (비루트 제약으로 별도 OS 계정 전환 실행은 미수행 — 미검증 범위로 명시) | **PASS (POSIX)** |
| 종료 시 정리 및 재기동 복구        | 정상 `stop` 시 `bridge.sock`·`bridge.token` 삭제; `SIGKILL` 잔존 `bridge.sock`은 다음 기동 시 안전 교체            | **PASS**         |

---

## 5. NDJSON 메시지 규약 및 경계 테스트 결과

허용 메서드 5종(`bridge.handshake`, `bridge.health`, `poc.readRegion`, `poc.applyConditional`, `poc.checkpointStatus`)과 닫힌 봉투 `{ protocolVersion, requestId, method, payload }`를 실증했다.

| 테스트 사례                                                                         | 실제 Paper UDS 응답                                                                             | 판정     |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------- |
| 인증 전 `bridge.health` 호출                                                        | `FORBIDDEN` + 연결 종료                                                                         | **PASS** |
| 잘못된 토큰 / 누락 토큰 / 구 세션 토큰                                              | `FORBIDDEN` / `INVALID_INPUT` / `FORBIDDEN`                                                     | **PASS** |
| 미지원 `protocolVersion` (`mc-bridge-v99`) / 임의 명령 메서드(`server.execCommand`) | `UNSUPPORTED`                                                                                   | **PASS** |
| 잘못된 JSON / 빈 프레임 / 잘못된 UTF-8(`0xFF 0xFE 0x80`) / 잘린 NDJSON EOF          | `INVALID_INPUT`                                                                                 | **PASS** |
| `262,144B` (정확히 256 KiB) vs `262,145B` (256 KiB + 1B)                            | `262,144B` 파싱 수용(토큰 검사 도달 `FORBIDDEN`) / `262,145B` 즉시 `LIMIT_EXCEEDED` + 연결 종료 | **PASS** |
| 3분할 전송 프레임 (Split frame)                                                     | 정상 재조립 및 `requestId="split-1"` 응답                                                       | **PASS** |
| 단일 `write` 2중 결합 프레임 (Multi-frame)                                          | `multi-a`, `multi-b` 순서·ID 정확 일치 응답                                                     | **PASS** |
| 연결 종료 및 재접속                                                                 | 신규 연결 시 `sessionEpoch` 증가(`1 -> 2`)                                                      | **PASS** |

---

## 6. 실제 `bridge.handshake` 실행 결과 (마스킹 발췌)

```json
{
  "protocolVersion": "mc-bridge-v1",
  "pocMode": true,
  "serverInstanceId": "<UUID>",
  "worldUid": "<WORLD_UUID>",
  "dimensionKey": "minecraft:overworld",
  "canonicalWorldId": "mc-paper:<UUID>:<WORLD_UUID>:minecraft:overworld",
  "sessionEpoch": 1,
  "capabilities": {
    "conditionalWrite": false,
    "exclusiveEditing": false,
    "placementWithoutSupport": false,
    "readableBlocks": ["minecraft:air", "minecraft:stone", "minecraft:oak_planks"],
    "writableBlocks": []
  },
  "exclusiveEditingStatus": "INTACT",
  "minY": -64,
  "maxY": 320,
  "checkpointStatus": { "code": "INITIAL_BOOT", "exclusiveContinuityIntact": true }
}
```

> 제품용 전체 원장·종결·소유권·`WorldPort`가 미완성이므로 `capabilities`의 쓰기/단독편집 플래그를 보수적으로 `false`로 유지했다.

---

## 7. 메인 스레드 조건부 변경 원자성 실증 (PoC 2)

| 시나리오                                                  | 대상 좌표 / 입력                                   | 실제 결과                                                                                                                            | 판정     |
| --------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| 지반 및 초기 영역 관찰                                    | `(0,-64,0)~(0,-58,0)`, `(0,0,0)~(4,4,4)`           | `y=-64` `bedrock`, `y=-61` `grass_block`, `y=-60..4` 전부 `minecraft:air` (125셀)                                                    | **PASS** |
| 승인 토큰 불일치 / 영역 이탈 / 금지 블록(`sand`)          | `(0,3,0)` / `(10,3,10)` / `minecraft:sand`         | `APPROVAL_REQUIRED` / `OUT_OF_BOUNDS` / `UNSUPPORTED`, 변경 `0회`                                                                    | **PASS** |
| **A. 정상 조건부 변경**                                   | `(0,3,0)`: `air -> stone` (`applyPhysics=false`)   | `APPLIED`, `executedOnPrimaryThread=true`, `threadName="Server thread"`, `mutationSeq=1`                                             | **PASS** |
| **B. `before` 불일치 (외부 변경 후)**                     | `(0,3,0)`: 기대 `air -> oak_planks` (실제 `stone`) | `applied=false`, `WORLD_CONFLICT`, `observedBefore="minecraft:stone"`, 변경 `0회` (`mutationSeq=1`)                                  | **PASS** |
| **C. 동일 좌표 동시 경쟁 (2개 UDS 클라이언트 동시 요청)** | `(1,3,0)`: `air -> stone` vs `air -> oak_planks`   | 정확히 **1건 `APPLIED`** (`poc-race-1` → `stone`), **1건 `WORLD_CONFLICT`** (`applied=false`), 총 변경 정확히 `+1` (`mutationSeq=2`) | **PASS** |

- **보장 구분 명시**: Paper 단일 메인 스레드 콜백(`callSyncMethod`)은 동시 요청·플레이어·틱 간의 **메모리 내 읽기-비교-쓰기 원자성**을 보장하지만, 서버 JVM 크래시 시 `.mca` 디스크 영속 원자성까지 보장하지는 않는다(별도 영속 원장·종결 증거 필요 — 05~06단계).

---

## 8. 무지지 배치 및 `applyPhysics=false` vs `true` 비교 (PoC 3)

실제 Superflat 월드에서 `y=2`가 전부 `minecraft:air`임을 먼저 확인한 뒤 `y=3`에 지지 없이 4개 좌표를 배치하고, 18틱 경과 후 및 **실제 서버 정상 종료·재시작 이후** 재관찰했다.

| 좌표      | 블록                   | `applyPhysics` | 직후 결과                | 인접/하단(`y=2`) 변화   | 18틱 경과 후                | 서버 재시작 후 영속 보존        | 서버 경고/예외 |
| --------- | ---------------------- | -------------- | ------------------------ | ----------------------- | --------------------------- | ------------------------------- | -------------- |
| `(2,3,0)` | `minecraft:stone`      | `false`        | `APPLIED` (`stone`)      | `0건` (하단 `air` 유지) | `minecraft:stone` 유지      | **`minecraft:stone` 보존**      | `0건`          |
| `(2,3,2)` | `minecraft:stone`      | `true`         | `APPLIED` (`stone`)      | `0건` (하단 `air` 유지) | `minecraft:stone` 유지      | **`minecraft:stone` 보존**      | `0건`          |
| `(3,3,0)` | `minecraft:oak_planks` | `false`        | `APPLIED` (`oak_planks`) | `0건` (하단 `air` 유지) | `minecraft:oak_planks` 유지 | **`minecraft:oak_planks` 보존** | `0건`          |
| `(3,3,2)` | `minecraft:oak_planks` | `true`         | `APPLIED` (`oak_planks`) | `0건` (하단 `air` 유지) | `minecraft:oak_planks` 유지 | **`minecraft:oak_planks` 보존** | `0건`          |

- **비교 결론 및 M3 권장안**:
  - `minecraft:stone`과 `minecraft:oak_planks`는 중력·블록 엔티티·블록 상태가 없는 순수 비활성 고체 블록이므로 `applyPhysics=false`와 `true` 모두 무지지 배치·청크 저장·재시작 보존이 동일하게 성공했다.
  - Paper 공식 Javadoc은 `applyPhysics=false`의 일반적 남용을 주의하라고 안내하지만, M3는 **비활성 고체 블록(`stone`, `oak_planks`) + 복구용 `air` 한정 + 격리 테스트 세계**이므로 불필요한 경계 이웃 업데이트를 막으면서도(또는 추후 경계 인접 시 안전하게) 두 옵션 중 **`applyPhysics=false` 기본(비활성 고체 한정)** 또는 **`applyPhysics=true`(Paper 표준 권장)** 모두 안전하다. 단, Paper Javadoc 권고와 향후 클라이언트 동기화·표준 블록 업데이트 정합성을 고려해 **비활성 고체 전용 M3 기본값으로 `applyPhysics=false` 대신 표준 `applyPhysics=true`를 우선 채택하되, 격리 세계 내 비활성 고체 블록만 허용한다**(중력·유체·레드스톤·컨테이너·엔티티는 시험하지 않았으며 지원하지 않는다).

---

## 9. 정상 종료 체크포인트, `.mca` 실증 발견 및 오프라인 변경 탐지 (PoC 4)

### 9.1 중요 실증 발견: `onDisable()` 시점의 `.mca` 파일 해시 vs 논리적 블록 상태 해시

- 실제 Paper `1.21.11` Build `133`에서 `onDisable()` 내부에 `world.save()`를 호출한 뒤 대상 `r.0.0.mca`의 SHA-256을 기록한 결과, **2회 정상 재시작 모두에서 논리적 블록 상태 해시(`regionStateHash`)는 100% 일치(`CLEAN_CONTINUITY_VERIFIED`)했으나, `r.0.0.mca` 파일 해시는 불일치(`mcaFileHashesMatched=false`)** 했다.
- **원인**: Paper의 종료 순서상 플러그인 `onDisable()`이 완료된 **이후에** 서버 코어가 `Saving worlds` → `ChunkHolderManager: Halted chunk system` → `ThreadedAnvilChunkStorage: All chunks are saved` → `Waiting for all RegionFile I/O tasks to complete...`를 실행하여 `.mca` 파일을 최종 플러시하기 때문이다.
- **설계 확정**: 따라서 정상 재시작 연속성의 권위 있는 판별 기준은 **`active-session.json` + `boot-history.json`(`bootSeq`) + `shutdown-checkpoint.json`의 결정론적 논리 블록 상태 SHA-256(`regionStateHash`)** 으로 확정하고, `onDisable()` 내 `.mca` 파일 해시는 진단 참고 정보로만 유지한다.

### 9.2 PoC 4 실증 결과표

| 시나리오                       | 실행 내용                                                                                                                                                               | 실측 `checkpointStatus.code`                       | `exclusiveContinuityIntact`                 | 판정     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------- | -------- |
| 정상 주기 1                    | 배치 후 정상 `stop` → 재기동                                                                                                                                            | `CLEAN_CONTINUITY_VERIFIED`                        | `true` (`priorOwnershipTrusted=true`)       | **PASS** |
| 정상 주기 2                    | `(4,3,4)` `oak_planks` 추가 배치 후 정상 `stop` → 재기동                                                                                                                | `CLEAN_CONTINUITY_VERIFIED`                        | `true` (`priorOwnershipTrusted=true`)       | **PASS** |
| **오프라인 세계 변조**         | 플러그인 임시 제거 후 Paper 기동 → 콘솔 `forceload add 0 0` + `setblock 2 3 0 minecraft:oak_planks` (`Changed the block at 2, 3, 0`) → `stop` → 플러그인 복원 후 재기동 | **`OFFLINE_WORLD_TAMPER_DETECTED`**                | **`false`** (`priorOwnershipTrusted=false`) | **PASS** |
| 체크포인트 손상                | `shutdown-checkpoint.json` 절단(`{corrupted-truncated`) 후 재기동                                                                                                       | **`CHECKPOINT_CORRUPTED`**                         | **`false`**                                 | **PASS** |
| 체크포인트 누락                | `shutdown-checkpoint.json` 삭제 후 재기동                                                                                                                               | **`CHECKPOINT_MISSING`**                           | **`false`**                                 | **PASS** |
| 타 세계 혼입 / 비인가 플러그인 | `CheckpointManagerTest` 단위 검증 + 02단계 실서버 `DummyTestFixture` 검증                                                                                               | `CHECKPOINT_WORLD_MISMATCH` / `UNEXPECTED_PLUGINS` | **`false`**                                 | **PASS** |

- **검증 한계 명시**: 논리적 블록 상태 해시는 최종 블록 상태가 달라진 모든 오프라인 변경(및 백업 복원)을 탐지하지만, 서버 종료 중 제3자가 블록을 부수고 **정확히 동일한 `BlockId`로 재설치**하면서 체크포인트 파일도 건드리지 않은 경우는 논리 해시만으로 탐지할 수 없다. 이는 호스트 파일 격리 및 단독 편집 환경 전제로 방어하며, 조금이라도 비정상 종료·플러그인 추가·불일치가 있으면 즉시 소유권을 무효화한다.

---

## 10. `SIGKILL` 비정상 종료 장애 주입 결과 (PoC 5)

| 시나리오                             | 실행 내용                                                                                        | 재기동 후 실측 결과                                                                                                                                                                                                                                                                              | 판정     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| **5A. 정상 종료 후 0변경 `SIGKILL`** | 정상 체크포인트 존재 상태에서 재기동 → UDS 인증 연결 → **블록 변경 0회** → `SIGKILL` (`kill -9`) | 클라이언트 즉시 단절, 잔존 `bridge.sock` 및 `active-session.json` 확인 → 재기동 시 잔존 소켓 안전 교체, `bridge.token` 회전(구 토큰 `FORBIDDEN`), 블록 상태는 이전 체크포인트와 동일하나 **`UNCLEAN_PREVIOUS_SHUTDOWN` (`exclusiveContinuityIntact=false`, `priorOwnershipTrusted=false`)** 판정 | **PASS** |
| **5B. 블록 변경 직후 `SIGKILL`**     | `(0,3,4)` `stone` 배치 직후 정상 종료 전 `SIGKILL`                                               | 재기동 시 **`UNCLEAN_PREVIOUS_SHUTDOWN` (`exclusiveContinuityIntact=false`, `priorOwnershipTrusted=false`)**, 자동 재발행 `0회`                                                                                                                                                                  | **PASS** |

---

## 11. 반복 안정성, 발견된 결함 및 수정 사항

- **반복 실행 검증**: `node scripts/poc/minecraft-bridge/verify.mjs` (9회 실제 Paper 기동·재시작·`SIGKILL` 포함)를 **2회 연속 실행하여 2/2 통과** (비결정적 실패 0건).
- **발견 및 해결 사항**:
  1. `BridgeOpException` `-Xlint:serial` 경고 → `serialVersionUID = 1L` 추가해 `-Werror` 0경고 달성.
  2. 오프라인 변조 테스트에서 플레이어 미접속 시 `setblock 2 3 0`이 청크 미로드로 미적용됨 → `forceload add 0 0` → `setblock` → `forceload remove 0 0` 및 `Changed the block at 2, 3, 0` 로그 단언 추가로 실제 디스크 변조 검증 완료.
  3. `onDisable()` 내 `.mca` 파일 해시가 Paper Moonrise의 종료 후 비동기 청크 플러시로 인해 정상 재시작에서도 달라지는 실측 현상 확인 → 논리 블록 상태 해시 + `active-session.json`/`bootSeq`를 권위 기준으로 확정하고 `.mca` 해시는 진단 정보로 분리([ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md) 반영).

---

## 12. 실증된 기능 vs 미실증(후속 단계) 기능

- **실증 완료 (M3 03/12)**: JDK 21 UDS ↔ Node 24 NDJSON, `0700`/`0600`·`107B`·`drvfs`·`256 KiB`·토큰 회전, Paper 메인 스레드 조건부 쓰기·경쟁 직렬화, 무지지 `stone`/`oak_planks` 배치·`applyPhysics` 비교·재시작 영속 보존, 2단계 정상 종료 체크포인트·오프라인 변조 탐지·0변경 포함 `SIGKILL` 무효화.
- **미실증 (M3 04~12단계 대상 — 완료로 주장하지 않음)**: 서버 영속 `bridge-ledger.log`(`fsync`), `WorldPort.resolve()` 메인 스레드 세션 펜싱·툼스톤·HMAC `ClosedWrite`, `ObservationReceipt` HMAC 검증기, 전체 `OwnershipLedger`·`RecoveryGuard` 동일 값 외부 편집 방어, `@voxelmind/minecraft-adapter` 제품 패키지 및 `WORLD_PORT_CONFORMANCE_CASES`, CLI `--profile minecraft`, 기준 집 80블록 실제 성능 측정.

---

## 13. `ADR-0009~0011` 채택 판단 및 M3 04단계 Go/No-Go

- **채택 판정**: [M3_PLAN.md](M3_PLAN.md) 03단계 Go/No-Go 조건 8개 항목이 실제 Paper `1.21.11` Build `133`에서 2회 연속 실증 통과했으므로 [ADR-0009](adr/0009-minecraft-platform-and-adapter.md), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)을 **`채택`** 으로 승격한다(미구현 04~07단계 범위는 각 ADR에 명시적 구분 유지).
- **M3 03/12 최종 판정**: **`PASS`** / **M3 04단계 진입 판정**: **`GO`**.
- **M3 04단계 인계 조건**: `WorldIdentityService`, `RegionReader`(`readRegion` 4,096셀·음수 좌표·4청크 교차·`cave_air`/`void_air` 비치환), `bridge.secret` 기반 `ObservationReceipt` HMAC `adapterProvenance` 및 단조 `causalSeq` 구현.
