# VoxelMind M3 04/12 실제 세계 식별 및 관찰 엔진 검증 보고서

- 최종 판정: **M3 04/12 `PASS` (M3 05단계 진입 가능 `GO`)**
- 작성일 / 실증일: 2026-12-21
- 관련 문서: [M3_PLAN.md](M3_PLAN.md), [ROADMAP.md](ROADMAP.md), [M3_BRIDGE_POC.md](M3_BRIDGE_POC.md), [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md)
- 관련 채택 ADR: [ADR-0008](adr/0008-observation-and-closure-evidence.md), [ADR-0009](adr/0009-minecraft-platform-and-adapter.md), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)

> **검증 범위 및 안전 경계 고지**
> 본 보고서에 기록된 실제 서버 검증 결과는 기존 `.local-mc-test/server/`의 사용자 직접 동의 `eula=true` 상태를 보존하여 별도 복제한 로컬 루프백(`127.0.0.1:25567`) 격리 **Paper `1.21.11` Build `133`** 인스턴스(`.local-mc-test/obs-04/`)에서 **블록 쓰기 0회**(`mode=read-only`, 쓰기 PoC 미실행)로 실증한 사실만 포함한다. 후속 단계인 조건부 쓰기(`world.applyBlock`, 05단계), 종결 펜싱·소유권(`resolveWrite`/`verifyOwnership`, 06단계), `@voxelmind/minecraft-adapter`(07단계), CLI 통합(08단계), 실제 LLM(M4), MCP(M5)는 구현·검증되지 않았으며 완료로 간주하지 않는다.

---

## 1. 구현 구성 요약

기존 `mode=bootstrap-only`(02단계)와 `mode=poc-03`(03단계)을 보존한 채, 인증된 제품용 읽기 전용 모드(`mode=read-only`)와 서버 측 세계 식별·관찰·증거 서명 엔진을 `integrations/minecraft-paper-plugin/`에 구현했다(외부 Java 런타임 의존성 0개 유지).

| 구성 요소                  | 파일 경로                                                                                                | 핵심 책임                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 세계 식별 서비스           | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/WorldIdentityService.java` | `0600` 영속 `server-identity.json` 관리(손상·심볼릭 링크 Fail-Closed), `World#getUID()` + `World#getKey()` 기반 `canonicalWorldId` (`mc-paper:<serverInstanceId>:<worldUid>:<dimensionKey>`) 생성, `expectedCanonicalWorldId`·`worldUid` 상수 시간 검증, 기동 후 라이브 `UUID` 재조회                                                                                                                                                                                  |
| 영역 관찰 엔진             | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/RegionReader.java`         | 양 끝 포함 축 `16` / 부피 `4,096` 한도(`long` 오버플로 방지), 높이 `[minHeight, maxHeight-1]` 검증, 음수 좌표 `Math.floorDiv(coord, 16)`, 미생성 청크 `loadChunk(cx, cz, false)` (`generate=false` → `WORLD_UNAVAILABLE`), 전체 청크 준비 후 단일 Paper 메인 스레드 틱 일괄 스캔(틱 불변 검증), `Material#getKey().toString()` 원본 namespaced `BlockId` 보존(`cave_air`/`void_air` 비치환), `@voxelmind/shared`와 바이트 단위 일치 정규 `(y, x, z)` JSON·SHA-256 계산 |
| 관찰 증거 서명기           | `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/ledger/EvidenceSigner.java`      | `0600` 영속 `bridge.secret`(32B CSPRNG, 약한 권한/손상 Fail-Closed), `0600` 영속 단조 `causal-seq.json`(메인 스레드 선형화 할당 + 응답 전 워커 스레드 `fsync` 영속화, 재시작 재사용 0건), ADR-0011 §5 `mcobs-v2-<hex>` HMAC-SHA256 서명 및 상수 시간 검증                                                                                                                                                                                                              |
| 프로토콜·UDS·플러그인 통합 | `BridgeProtocol.java`, `BridgeUdsServer.java`, `VoxelMindBridgePlugin.java`                              | `mode=read-only` 전용 허용 메서드 3종(`bridge.handshake`, `bridge.health`, `world.readRegion`) 제한, `poc.*` 및 미구현 쓰기 메서드 전면 `UNSUPPORTED` 차단, `sessionEpoch` 검증·재핸드셰이크 차단, **256 KiB (`262,144B`) UTF-8 응답 상한 검사 및 잘림 금지(`LIMIT_EXCEEDED` 명시 실패)**                                                                                                                                                                              |

---

## 2. 테스트 환경 및 실행 자산

| 항목                       | 실측 값                                                                                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS / 파일시스템            | Linux WSL2 (`ext4`), 기존 `.local-mc-test/server/`·`.local-mc-test/poc-03/` 및 사용자 월드 무변경                                                                                                                                                                                              |
| JDK / Gradle               | OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3` (`-Xlint:all -Werror` 0경고)                                                                                                                                                                                                                      |
| Node.js / pnpm             | Node.js `v24.13.1`, pnpm `12.21.0`                                                                                                                                                                                                                                                             |
| 실제 격리 서버 복제본      | `.local-mc-test/obs-04/server/` — Paper `1.21.11` Build `133`, `127.0.0.1:25567`, `max-players=0`, `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`, `gamemode=creative`, `level-type=minecraft\:flat` |
| 플러그인 설정              | `mode=read-only`, `unexpectedPluginPolicy=fail`, `runtimeDir=.local-mc-test/obs-04/rt` (`0700`), `dataDir=.local-mc-test/obs-04/data` (`0700`)                                                                                                                                                 |
| Java JUnit 5 스위트        | 7개 테스트 스위트 · **28건 통과** (기존 11건 보존 + 신규 17건: `WorldIdentityServiceTest` 3, `RegionReaderTest` 7, `EvidenceSignerTest` 3, `ReadOnlyBridgeProtocolTest` 4)                                                                                                                     |
| Node 실제 서버 통합 테스트 | [minecraft-world-observation.integration.mjs](../tests/minecraft-world-observation.integration.mjs) — 4회 실제 Paper 기동·재시작·이름 변경·세계 교체·Fail-Closed 시나리오, **2회 연속 실행 통과**, 블록 쓰기 **0회**                                                                           |

---

## 3. 실제 Paper 서버 및 JUnit 검증 결과

### 3.1 인증, 세션, 세계 식별 및 제품 모드 격리

| 검증 항목                                | 검증 경로                   | 실측 결과                                                                                                                                                                                                                          | 판정     |
| ---------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 디렉터리·소켓·비밀파일 권한              | 실제 Paper Boot 1 + JUnit   | `rt`/`data` = `0700`, `bridge.sock`/`bridge.token`/`bridge.secret`/`server-identity.json`/`causal-seq.json` = `0600`; 약한 권한(`0644`)·심볼릭 링크·손상 JSON 시 Fail-Closed                                                       | **PASS** |
| 비인증 호출 / 잘못된 토큰 / 구 세션 토큰 | 실제 Paper Boot 1·2 + JUnit | 즉시 `FORBIDDEN` + 연결 종료; 재시작 시 `bridge.token` 32B 회전                                                                                                                                                                    | **PASS** |
| `expectedCanonicalWorldId` 불일치        | 실제 Paper Boot 1·3 + JUnit | 핸드셰이크 `FORBIDDEN` + 연결 종료                                                                                                                                                                                                 | **PASS** |
| 잘못된 `sessionEpoch` 및 재핸드셰이크    | 실제 Paper Boot 1 + JUnit   | `bridge.health`·`world.readRegion`의 `sessionEpoch` 불일치 및 인증 소켓 재핸드셰이크 `FORBIDDEN`                                                                                                                                   | **PASS** |
| 잘못된 `worldUid` 요청                   | 실제 Paper Boot 1·3 + JUnit | `world.readRegion` 즉시 `FORBIDDEN`                                                                                                                                                                                                | **PASS** |
| 제품 모드 PoC·쓰기·명령 메서드 차단      | 실제 Paper Boot 1 + JUnit   | `poc.applyConditional`, `poc.readRegion`, `poc.checkpointStatus`, `world.applyBlock`, `world.resolveWrite`, `world.verifyOwnership`, `server.execCommand` 전원 `UNSUPPORTED`; `capabilities.writableBlocks=[]`, `worldMutations=0` | **PASS** |
| 민감정보 로그 미노출                     | 실제 Paper Boot 1~4 전 로그 | 전체 서버 로그 내 `bridge.token` 및 `bridge.secret` 원문 출현 `0건`                                                                                                                                                                | **PASS** |

### 3.2 영역 관찰, 음수/4청크, 인접 분할 비교, TS SHA-256 및 HMAC 교차 검증

| 검증 항목                                                    | 검증 경로                               | 실측 결과                                                                                                                                                                                                                                                   | 판정                 |
| ------------------------------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 100셀 공기(`(0,0,0)~(4,3,4)`) 및 지반(`(0,-64,0)~(4,-61,4)`) | 실제 Paper Boot 1                       | 공기 100셀 전부 `minecraft:air`; 지반 `y=-64 bedrock`, `y=-63..-62 dirt`, `y=-61 grass_block` 정확 관찰                                                                                                                                                     | **PASS**             |
| 음수 단일 청크(`(-16,-64,-16)~(-1,-61,-1)`)                  | 실제 Paper Boot 1 + JUnit               | `Math.floorDiv(-16,16)=-1`, `Math.floorDiv(-1,16)=-1` → `chunkCount=1`, 1,024셀 정확 반환                                                                                                                                                                   | **PASS**             |
| 4,096셀 원점/4청크/전음수 관찰                               | 실제 Paper Boot 1                       | `(0,0,0)~(15,15,15)`(1청크), `(-8,-64,-8)~(7,-49,7)`(4청크), `(-16,-64,-16)~(-1,-49,-1)`(1청크) 모두 단일 메인 스레드 틱 일괄 스캔(`executedOnPrimaryThread=true`) 성공                                                                                     | **PASS**             |
| 정지 세계 인접 4분할 vs 전체 4,096셀 비교                    | 실제 Paper Boot 1 + JUnit               | 전체 `(-8,-64,-8)~(7,-49,7)`(4,096셀) vs 인접 4구역(각 1,024셀): **누락 0건, 중복 0건, 블록 불일치 0건**, 결합 스냅샷 SHA-256이 전체 `snapshotHash`와 100% 일치, 전체+4분할 **5건의 서로 다른 `observationId`/`causalSeq`/`adapterProvenance` 영수증 유지** | **PASS**             |
| 정규 `(y, x, z)` 순서 및 TS SHA-256 교차 검증                | 실제 Paper Boot 1~3 + JUnit             | Java `RegionReader.computeSnapshotHash`가 `@voxelmind/shared` `computeSnapshotHash`, `@voxelmind/world-engine` `verifySnapshotIntegrity`, M1 고정 벡터(`34a73432...`, `4f0bdadf...`)와 100% 일치                                                            | **PASS**             |
| `mcobs-v2` HMAC-SHA256 발급·검증·재시작 보존                 | 실제 Paper Boot 1~3 + JUnit             | Node `crypto.createHmac("sha256", bridgeSecret)` + `timingSafeEqual` 100% 일치; `validateObservationReceipt`·`validateVerifiedObservation` 통과; 단일 필드 변조 시 검증 실패; Boot 1 영수증이 Boot 2 재시작 후에도 검증 통과                                | **PASS**             |
| 영속 단조 `causalSeq` 재사용 방지                            | 실제 Paper Boot 1→2→3 + JUnit           | Boot 1 최종 `51` → Boot 2 첫 관찰 `52` → Boot 3 첫 관찰 `53` (재사용 `0건`)                                                                                                                                                                                 | **PASS**             |
| 원본 namespaced `BlockId` (`cave_air`/`void_air`) 보존       | JUnit (`RegionReaderTest`) + 실제 Paper | JUnit에서 `minecraft:cave_air`·`minecraft:void_air`·`minecraft:air` 비치환 검증; 실제 Superflat에서는 `bedrock`/`dirt`/`grass_block`/`air` 원본 ID 확인                                                                                                     | **PASS (분리 기록)** |

### 3.3 오류 주입, 재시작, 월드 이름 변경 및 세계 교체

| 시나리오                                                            | 검증 경로                                         | 실측 결과                                                                                                                                                                            | 판정                 |
| ------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| 축 17(`(0,0,0)~(16,0,0)`) / 정수 오버플로 범위                      | 실제 Paper Boot 1 + JUnit                         | `LIMIT_EXCEEDED`                                                                                                                                                                     | **PASS**             |
| 높이 이탈 `y=-65`, 배타 상한 `y=320` vs 허용 상한 `y=319`           | 실제 Paper Boot 1 + JUnit                         | `-65`·`320` → `OUT_OF_BOUNDS`; `319` → `ok: true` (`minecraft:air`)                                                                                                                  | **PASS**             |
| 미생성 원거리 청크 `(500,500)` (`(8000,0,8000)`)                    | 실제 Paper Boot 1                                 | `WORLD_UNAVAILABLE`, 디스크 `r.15.15.mca` 미생성(`generate=false` 실증)                                                                                                              | **PASS**             |
| Minecraft `1.21.11` 부분 생성 청크(`Status=minecraft:spawn`)        | 실제 Paper Boot 1 최초 실행 실측                  | 신규 Superflat 생성 직후 `(0,0)`만 `minecraft:full`이고 `(-1,-1)`이 `minecraft:spawn` 상태일 때 `loadChunk(-1,-1,false)`가 자동 생성하지 않고 `WORLD_UNAVAILABLE` 반환함을 실측 확인 | **PASS (실증 발견)** |
| 잘못된 `startedAt` (미래 `2099`, 존재하지 않는 날짜 `2026-02-30`)   | 실제 Paper Boot 1 + JUnit                         | `INVALID_INPUT`                                                                                                                                                                      | **PASS**             |
| **월드 폴더 이름 변경** (`obs04_world` → `obs04_world_renamed`)     | 실제 Paper Boot 2                                 | 동일 `uid.dat` 유지 → `worldUid` 및 `canonicalWorldId` 100% 유지, Boot 1 `expectedCanonicalWorldId` 핸드셰이크 통과, `causalSeq` `51 → 52` 연속 증가                                 | **PASS**             |
| **동일 폴더명 새 세계 교체** (`obs04_world_renamed` 삭제 후 재생성) | 실제 Paper Boot 3                                 | `serverInstanceId` 유지, `worldUid`·`canonicalWorldId` 변경 → 구 `expectedCanonicalWorldId` 핸드셰이크 `FORBIDDEN`, 구 `worldUid` `readRegion` `FORBIDDEN`                           | **PASS**             |
| **서버 측 기동 시 기대 세계 불일치**                                | 실제 Paper Boot 4                                 | `INIT_FAILED code=READ_ONLY_INIT_FAILED`로 Fail-Closed 비활성화, `bridge.sock` 미개방                                                                                                | **PASS**             |
| **256 KiB (`262,144B`) 응답 상한 초과 잘림 금지**                   | JUnit (`ReadOnlyBridgeProtocolTest` + 라이브 UDS) | 정확히 `262,144B` → `ok: true`; `262,145B` 및 4,096셀 `minecraft:oak_planks`(약 `267 KiB`) → 잘림 없이 `LIMIT_EXCEEDED` 반환                                                         | **PASS**             |

---

## 4. 규모별 응답 바이트·지연·메인 스레드 틱 점유 실측 (실제 Paper `1.21.11`)

실제 격리 Paper `1.21.11` Build `133` 서버(WSL2 `ext4`, `mode=read-only`, 0회 쓰기)에서 규모별 각 5회 반복 측정한 결과(2회차 연속 실행 기준, 1회차와 편차 < 2ms):

| 규모 / 영역                                | 셀 수 | 청크 수 | 실제 UTF-8 응답 크기 | 256 KiB 대비 비율 | 왕복 지연 (중앙값 / 최대) | 메인 스레드 스캔 점유 (중앙값 / 최대) | 50 ms 틱 대비 점유율 |
| ------------------------------------------ | ----: | ------: | -------------------: | ----------------: | ------------------------: | ------------------------------------: | -------------------: |
| `(0,-64,0)~(0,-64,0)`                      |     1 |       1 |                892 B |             0.34% |       50.05 ms / 54.38 ms |                   0.008 ms / 0.008 ms |                0.02% |
| `(0,-64,0)~(4,-61,4)` (5×4×5 지반)         |   100 |       1 |              7,082 B |             2.70% |       49.66 ms / 50.32 ms |                   0.038 ms / 0.045 ms |                0.08% |
| `(0,-64,0)~(7,-57,7)` (8×8×8)              |   512 |       1 |             31,937 B |            12.18% |       49.78 ms / 50.68 ms |                   0.142 ms / 0.157 ms |                0.28% |
| `(-8,-64,-8)~(7,-61,7)` (16×4×16)          | 1,024 |       4 |             65,860 B |            25.12% |       50.05 ms / 51.24 ms |                   0.291 ms / 0.293 ms |                0.58% |
| `(-8,-64,-8)~(7,-57,7)` (16×8×16)          | 2,048 |       4 |            127,300 B |            48.56% |       49.66 ms / 50.54 ms |                   0.553 ms / 0.599 ms |                1.11% |
| `(0,0,0)~(15,15,15)` (공기, 원점)          | 4,096 |       1 |            238,914 B |            91.14% |       49.91 ms / 51.98 ms |                   0.977 ms / 1.006 ms |                1.95% |
| `(-8,-64,-8)~(7,-49,7)` (지반+공기, 4청크) | 4,096 |       4 |            250,181 B |            95.44% |       48.84 ms / 50.22 ms |                   1.098 ms / 1.272 ms |                2.20% |
| `(-16,-64,-16)~(-1,-49,-1)` (전음수)       | 4,096 |       1 |        **257,865 B** |        **98.37%** |       49.14 ms / 51.95 ms |                   1.116 ms / 1.219 ms |                2.23% |

### 실측 핵심 발견 및 256 KiB 전송 한계 분석

1. **메인 스레드 점유 여유**: 4,096셀 4청크 일괄 스캔의 Paper 메인 스레드 점유 시간은 중앙값 **`1.10 ms`**(최대 `1.27 ms`)로 20 TPS 틱 예산(50 ms)의 **약 2.2%** 에 불과하다. `causal-seq.json` `fsync`, 정규 SHA-256 계산, HMAC-SHA256 서명을 모두 UDS 워커 스레드로 분리했으므로 메인 스레드 디스크 대기 시간은 `0 ms`다.
2. **왕복 지연 특성**: 1셀~4,096셀 전체 구간에서 왕복 지연은 약 **49~50 ms**로 일정하며, 이는 UDS/JSON 비용이 아니라 `BukkitScheduler#callSyncMethod`의 다음 틱(50 ms 주기) 진입 대기 시간 때문이다.
3. **256 KiB UTF-8 전송 경계 위험 (중요 발견 — [M3_PLAN.md](M3_PLAN.md#scale) 대응)**:
   - 현재 채택된 [ADR-0011](adr/0011-minecraft-bridge-protocol.md)의 셀 배열 표현(`{"position":{"x":...,"y":...,"z":...},"block":"..."}`)은 원점 근처 Superflat 4,096셀에서는 256 KiB(`262,144B`) 안에 들어오지만, 전음수 `(-16,-64,-16)~(-1,-49,-1)`에서 이미 **`257,865B` (98.37%, 여유 4,279B)** 에 도달한다.
   - 따라서 좌표 자릿수가 큰 원거리 구역(예: `x=-10000`)이나 긴 `BlockId`가 밀집된 4,096셀 구역(예: `minecraft:oak_planks` 4,096셀 ≈ `267 KiB`)은 **256 KiB를 초과**하며, 현재 구현은 잘림 없이 명시적으로 **`LIMIT_EXCEEDED`** 를 반환한다.
   - **권고 (M3 07단계 및 M6~M12 진입 전 ADR 검토)**: 원점·블록명 길이에 무관하게 4,096셀을 256 KiB 이내로 무손실 전송하려면, 향후 [ADR-0011](adr/0011-minecraft-bridge-protocol.md) 개정에서 `world.readRegion`의 유선 표현을 무손실 팔레트 배열(예: `palette[]` + `(y,x,z)` 인덱스 배열 — 4,096셀 기준 약 `10~15 KiB`, 좌표 크기 무관)로 확장하거나 프레임 상한을 재검토해야 한다. (본 04단계에서는 채택된 ADR 계약을 임의로 변경하지 않고 명시적 `LIMIT_EXCEEDED`와 실측 수치를 기록했다.)

---

## 5. BlockState 확장성 및 현재 한계

### 5.1 현재 `BlockId` 모델의 한계

- 현재 M3의 `RegionReader`는 `Material#getKey().toString()`을 사용해 정규 namespaced `BlockId`(`^[a-z0-9_.-]+:[a-z0-9_./-]+$`)만 보존한다(`SCHEMA_VERSION = "1"`, `SNAPSHOT_HASH_VERSION = "1"`).
- 따라서 `Block#getBlockData().getAsString()`에 포함되는 **BlockState 속성** — 방향(`facing=north|south|east|west`), 반블록 상하(`type=top|bottom|double`), 계단 모양(`half`, `shape=straight|inner_left|...`), 문/다락문(`hinge`, `open`), 침수(`waterlogged`), 통나무 축(`axis=x|y|z`), 레드스톤 전력(`power`, `powered`), 블록 엔티티 NBT(상자 내용물·표지판 텍스트) — 은 현재 `Snapshot`과 `snapshotHash`에서 **구분되지 않는다**.
- M3 초기 허용 블록(`minecraft:stone`, `minecraft:oak_planks`, `minecraft:air`)은 추가 BlockState가 없는 비활성 고체/공기이므로 M3 범위에서는 손실이 없지만, 지붕 기와 계단·기둥 축·전통 문루를 다루는 **M6~M12 대규모 건축**에서는 필수 확장 대상이다.

### 5.2 M6 확장 경로

- M1~M5의 `SNAPSHOT_HASH_VERSION = "1"` 고정 벡터를 깨지 않도록, M6에서 별도 ADR로 `Cell`에 선택적 정규 `state?: Readonly<Record<string, string>>`(키 알파벳 정렬) 또는 정규 `BlockState` 필드를 도입하고 `SNAPSHOT_HASH_VERSION`·`BUILD_PLAN_SCHEMA_VERSION`을 독립 버전으로 상향한다.
- Paper 측 `RegionReader`는 `block.getBlockData().getAsString()` 파싱을 통해 동일 단일 틱 스캔 경계 안에서 무손실 확장 가능하다.

### 5.3 검증된 범위와 미검증·제한 사항의 구분

- **`cave_air`/`void_air` 비치환**: JUnit(`RegionReaderTest`)에서 직접 검증했으며, 실제 Superflat 테스트 월드에는 자연 생성된 `cave_air`/`void_air`가 없고 04단계 쓰기 0회 원칙에 따라 임의 블록 주입을 수행하지 않았으므로 실제 서버 관찰은 `bedrock`/`dirt`/`grass_block`/`air`로 검증했다.
- **`> 256 KiB` 명시적 `LIMIT_EXCEEDED`**: JUnit(`ReadOnlyBridgeProtocolTest` 및 라이브 `AF_UNIX` UDS 서버)에서 `262,144B` vs `262,145B` 및 4,096셀 `oak_planks`로 실증했다. 실제 Paper Superflat 스폰 청크에서는 모든 4,096셀 측정 사례가 `257,865B` 이하로 수용되었다.
- **타 OS 사용자 접근 차단**: `ext4` POSIX `0700`/`0600` 권한 적용 및 검증을 확인했으며, 별도 OS 계정 전환 실행은 수행하지 않았다.
- **미구현 후속 단계**: `world.applyBlock`, `bridge-ledger.log`, `ExclusiveEditGuard`(05단계), `resolveWrite`/`verifyOwnership`/`OwnershipLedger`(06단계), `@voxelmind/minecraft-adapter`(07단계), CLI `--profile minecraft`(08단계)는 미구현이다.

---

## 6. 품질 검증 실행 기록

| 명령 / 대상                                                                          | 실행 결과           | 비고                                                                                            |
| ------------------------------------------------------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------- |
| `integrations/minecraft-paper-plugin`: `./gradlew clean build --no-daemon --offline` | **PASS**            | Java 21 `-Xlint:all -Werror` 0경고, 7개 JUnit 스위트 · **28건 통과**                            |
| `node tests/minecraft-world-observation.integration.mjs`                             | **PASS (2/2 연속)** | 실제 격리 Paper `1.21.11` Build `133` 4회 기동, 블록 쓰기 `0회`, TS SHA-256·HMAC 교차 검증 통과 |
| `TURBO_FORCE=true pnpm build`                                                        | **PASS**            | 기존 10개 워크스페이스 패키지 전체 무캐시 빌드 통과                                             |
| `TURBO_FORCE=true pnpm typecheck`                                                    | **PASS**            | 10개 패키지 타입 검사 통과                                                                      |
| `pnpm lint`                                                                          | **PASS**            | 신규 `tests/minecraft-world-observation.integration.mjs` 포함 0경고·0오류                       |
| `TURBO_FORCE=true pnpm test`                                                         | **PASS**            | 기존 10개 패키지 · 83개 파일 · **385건 통과** (회귀 0건)                                        |
| `pnpm format:check`                                                                  | **PASS**            | 전체 저장소 포맷 일치                                                                           |
| `git diff --check`                                                                   | **PASS**            | 공백·충돌 마커 오류 0건                                                                         |

---

## 7. M3 05단계(조건부 블록 변경 및 단독 편집 보호) 인계 사항

1. **재사용 자산**:
   - `WorldIdentityService`: 모든 `world.applyBlock` 요청에서 `worldUid` 및 라이브 바인딩 `UUID`/`dimensionKey` 검증에 그대로 재사용한다.
   - `EvidenceSigner`: `causalSeq` 단조 카운터(`allocateLinearizedCausalSeq` + `ensureCausalSeqDurable`)와 `0600` `bridge.secret`를 쓰기/종결 서명(`mccls-v2-...`)과 공유해 관찰과 쓰기가 단일 서버 인과 순서를 공유하도록 확장한다.
   - `RegionReader`: `Math.floorDiv` 청크 준비(`generate=false`), 높이 검증, `BlockId` 정규화 규칙을 조건부 쓰기 전제 검사에 일관 적용한다.
2. **모드 분리 원칙 유지**:
   - `mode=read-only`는 앞으로도 **쓰기 0회 전용 모드**로 유지하고, 05단계 조건부 쓰기 및 단독 편집 감시(`ExclusiveEditGuard`, `bridge-ledger.log`, `ConditionalBlockWriter`)는 별도 명시 모드(예: `mode=bridge-v1`)로 분리해 활성화한다.
3. **05단계 착수 전 유의점**:
   - Minecraft `1.21.11`에서는 스폰 직후 인접 청크(`(-1,-1)` 등)가 `Status=minecraft:spawn`까지만 생성되어 있을 수 있으므로, 05단계 이후 청크 경계 테스트 세계 준비 시 대상 청크가 `minecraft:full` 상태인지 사전 확인해야 한다.
   - `capabilities.conditionalWrite`/`exclusiveEditing`/`placementWithoutSupport`/`writableBlocks`는 05~06단계 구현과 실증이 완료될 때까지 `false`/`[]`를 유지한다.
