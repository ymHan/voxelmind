# VoxelMindBridge (Paper 1.21.11 독립 Java 플러그인 모듈)

`integrations/minecraft-paper-plugin`은 VoxelMind M3에서 격리된 로컬 Minecraft Java Edition(**Paper `1.21.11`**) 서버에 로드되는 독립 Gradle(Java 21) 플러그인 모듈입니다.

기존 TypeScript/pnpm 모노레포(`packages/*`, `apps/*`)와는 의도적으로 완전히 분리되어 있으며, 루트 `pnpm build`/`pnpm test`에 영향을 주지 않습니다.

## 현재 구현 범위 (M3 02~06/12 — 부트스트랩 + `poc-03` + `read-only` + `conditional-write` + `bridge-v1`)

- **기본 모드 (`mode=bootstrap-only`, 기본값)**:
  - `paper-plugin.yml` (`name: VoxelMindBridge`, `api-version: "1.21.11"`, `main: dev.voxelmind.bridge.VoxelMindBridgePlugin`)
  - `onEnable()` / `onDisable()` 구조화 라이프사이클 로그, Java 21·MC `1.21.11` 버전 검증, 닫힌 설정 검증, 비인가 타 플러그인 감지(`warn`/`fail`) — IPC 및 세계 접근 `0건`
- **인증된 제품용 읽기 전용 모드 (`mode=read-only`, M3 04/12)**:
  - `world/WorldIdentityService`: 영속 `server-identity.json`(`0600`), `World#getUID()` + `World#getKey()` 기반 `canonicalWorldId` 및 기대 세계/세션 검증
  - `world/RegionReader`: 양 끝 포함 축 `16`/부피 `4,096` 한도, 음수 `Math.floorDiv`, 높이 검증, `generate=false` 청크 준비 후 단일 Paper 메인 스레드 틱 일괄 스캔, 원본 namespaced `BlockId`(`cave_air`/`void_air` 구분), `@voxelmind/shared` 일치 정규 `(y,x,z)` SHA-256
  - `ledger/EvidenceSigner`: 영속 `0600` `bridge.secret` 기반 `mcobs-v2` HMAC-SHA256 서명·검증 및 영속 단조 `causalSeq`(`causal-seq.json`)
  - `bridge.handshake`, `bridge.health`, `world.readRegion` 3종만 허용(PoC 및 쓰기 메서드 전면 `UNSUPPORTED` 차단, `256 KiB` 초과 응답 잘림 금지 `LIMIT_EXCEEDED`)
- **opt-in 조건부 쓰기 및 단독 편집 보호 모드 (`mode=conditional-write`, M3 05/12)**:
  - `world/BlockMutationValidator`: 서버·세계 식별, 사전 승인 결합(`authorizedPlanId`+`writeApprovalToken`), M3 BUILD 허용 목록(`air -> stone|oak_planks`, 공기 쓰기·기존 블록 파괴/교체·금지 블록·BlockData/NBT·M6 `blockState` 거절), 절대 좌표(`±30,000,000`)·높이·다중 승인 구역(`allowedWriteBounds`) 검증
  - `world/ConditionalBlockWriter` + `world/BlockMutationResult`: Paper `Server thread` 단일 콜백 11단계 원자적 조건부 쓰기, 세션 활성·취소 재검사, 세션 내 `operationId` 멱등/충돌 차단, `applyPhysics=true` 배치 후 즉시 재관찰, 선형화 단조 `causalSeq` 영속화, 4분류 결과(`APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`/`UNKNOWN`) 및 단계별 나노초 타이밍
  - `security/ExclusiveEditingGuard`: 격리 서버 설정(`127.0.0.1`, `online-mode`, `white-list`, `max-players=0`, RCON/CommandBlock 비활성) 및 단독 플러그인 검증, `ShutdownCheckpointManager` 연속성 연동, `EventPriority.LOWEST` 이벤트·명령·동적 플러그인 차단 및 오염 시 후속 쓰기 전면 `FORBIDDEN` 잠금
  - 06단계 영속 원장·종결·소유권 미완성 상태를 숨기지 않고 `productWriteReady: false`, `stage06*Ready: false`를 정직하게 보고
- **opt-in 영속 원장·종결·소유권·복구 모드 (`mode=bridge-v1`, M3 06/12)**:
  - `ledger/BridgeLedger`: `bridge-ledger.log`(`0600`, append-only SHA-256 프레이밍 + `fsync`, `IN_PROGRESS`/`COMMITTED`/`TOMBSTONED`/`CRASH_CLOSED_UNKNOWN`, 미완성 마지막 행 안전 절단, 중간 손상·세계 불일치·삭제 Fail-Closed)
  - `ledger/SessionFenceStore`: `session-fence.json`(`0600`, 재시작 간 단조 `sessionEpoch` 및 영속 `minAcceptedSessionEpoch` 펜싱)
  - `ledger/OwnershipLedger`: `ownership-ledger.log`(`0600`, `GRANTED`/`INVALIDATED`/`INVALIDATE_ALL`, `sourceOperationId`·`(x,y,z)` $O(1)$ 조회, `ExclusiveEditingGuard` 오염·체크포인트 단절 즉시 무효화)
  - `ledger/EvidenceSigner` 확장: `mccls-v2` 종결 HMAC + `mcown-v2` 소유권 HMAC + 기존 `mcobs-v2` 단일 단조 `causalSeq` 공유
  - `ledger/DurableWriteCoordinator`: ADR-0011 6종 메서드(`bridge.handshake`, `bridge.health`, `world.readRegion`, `world.applyBlock`[BUILD+원자적 `RecoveryGuard`], `world.resolveWrite`[세션 강제 종료+펜싱+툼스톤], `world.verifyOwnership`), `stage07*Ready=false`/`stage08*Ready=false`/`productWriteReady=false` 정직 보고
- **opt-in 실증 모드 (`mode=poc-03`, M3 03/12 보존)**:
  - `security/FilesystemSecurity`: `0700`/`0600` POSIX 권한, `107B` UTF-8 `sun_path`, `drvfs`/`9p` 거절, 32B CSPRNG `bridge.token` 회전
  - `protocol/BridgeProtocol` + `ipc/BridgeUdsServer`: 전용 스레드 `AF_UNIX` NDJSON(`mc-bridge-v1`, `256 KiB` 상한, 엄격 UTF-8)
  - `world/PocWorldOperations`: 사전 승인 토큰(`pocPlanId`+`pocApprovalToken`) 및 고정 PoC 영역 한정 Paper 메인 스레드 조건부 쓰기
  - `checkpoint/ShutdownCheckpointManager`: 2단계 세션 마커(`active-session.json` + `bootSeq`) + 논리 블록 상태 해시 기반 오프라인 변조·`SIGKILL` 탐지
- **JUnit 5 단위 테스트 (총 48건)**: 기존 10개 스위트(39건) + `BridgeLedgerAndFenceTest`(4) + `OwnershipLedgerAndScaleTest`(3) + `BridgeV1ProtocolTest`(2)
- **의도적 제외 (M3 07~08단계 대상)**:
  - TypeScript `@voxelmind/minecraft-adapter`(`WorldPort` 적합성 및 동기 `WriteDispatch`), `apps/cli --profile minecraft` 로컬 서비스 승인·저널 통합, 임의 콘솔 명령 실행 API

## 요구사항 및 빌드

- **JDK**: OpenJDK 21 (`JAVA_HOME`에 Java 21 지정)
- **Gradle**: 포함된 공식 Gradle Wrapper **`8.14.3`** (`./gradlew`, 전역 Gradle 설치 불필요)
- **의존성**: `compileOnly("io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT")` (외부 런타임 의존성 0개, JAR에 Paper API 미번들링)

```bash
cd integrations/minecraft-paper-plugin
./gradlew --version --no-daemon
./gradlew clean build --no-daemon
```

생성된 산출물:

```text
integrations/minecraft-paper-plugin/build/libs/voxelmind-bridge-0.1.0.jar
```

## 선택 설정 파일 (`bridge-bootstrap.properties`)

파일이 없으면 안전한 기본값으로 기동합니다. 존재할 경우 아래 허용 키만 수락하며 미지 키나 잘못된 값이 있으면 `INIT_FAILED (INVALID_CONFIG)` 로그 후 스스로 비활성화합니다.

```properties
mode=bootstrap-only
expectedMinecraftVersion=1.21.11
unexpectedPluginPolicy=warn
```

- `unexpectedPluginPolicy`: `warn`(기본값, 타 플러그인 발견 시 `ISOLATION_WARNING` 출력) 또는 `fail`(타 플러그인 발견 시 `INIT_FAILED` 후 안전 중단)

## 라이선스 검토 메모 (루트 `Apache-2.0` 무변경)

- Paper 서버와 `io.papermc.paper:paper-api`는 공식 `PaperMC/Paper` 저장소 `LICENSE.md` 기준 **GNU GPLv3**입니다(개별 기여자 일부 MIT 예외 포함).
- VoxelMind 루트 저장소의 `Apache-2.0` 라이선스는 임의로 변경하지 않았습니다.
- 향후 배포 시 `integrations/minecraft-paper-plugin/` 독립 모듈은 **`GPL-3.0-only` 또는 `GPL-3.0-or-later`** 를 별도 명시하여 Paper API 라이선스와 정합성을 맞추고, TypeScript 어댑터(`packages/minecraft-adapter`) 및 핵심 엔진은 독립 로컬 IPC 경계 너머로 통신해 `Apache-2.0`을 유지하는 구성을 권장합니다(개발자 최종 확인 필요).

상세한 로컬 Paper 테스트 서버 준비 및 EULA 직접 동의 절차는 [docs/MINECRAFT_DEV_SETUP.md](../../docs/MINECRAFT_DEV_SETUP.md), M3 02/12 서버 기동 검증은 [docs/M3_ENVIRONMENT_VERIFICATION.md](../../docs/M3_ENVIRONMENT_VERIFICATION.md), M3 03/12 기술 실증 결과는 [docs/M3_BRIDGE_POC.md](../../docs/M3_BRIDGE_POC.md), M3 04/12 실제 세계 식별·관찰 검증 결과(`PASS`/`GO`)는 [docs/M3_WORLD_OBSERVATION_VERIFICATION.md](../../docs/M3_WORLD_OBSERVATION_VERIFICATION.md), M3 05/12 조건부 블록 변경·단독 편집 보호 검증 결과(`PASS`/`GO`)는 [docs/M3_CONDITIONAL_WRITE_VERIFICATION.md](../../docs/M3_CONDITIONAL_WRITE_VERIFICATION.md), M3 06/12 쓰기 종결·변경 소유권·15지점 `SIGKILL` 검증 결과(`PASS`/`GO`)는 [docs/M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md](../../docs/M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md)를 참고하세요.
