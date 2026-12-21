# VoxelMind M3 실제 Minecraft 서버 연동 기술 조사 및 아키텍처 설계서

- 상태: **M3 01단계 설계·기술 조사 완료 (제안 — 사용자 ADR 채택 및 M3 02~03단계 실제 서버 기술 실증 전)**
- 작성일 / 기술 조사 기준일: 2026-12-21
- 기준선 커밋(HEAD): `ba82947` (`M2 12 건축·복구 중 동기 예외 처리 보완 및 최종 통합 검증과 CLI 데모 기록`, 직전 M2 11 커밋 `c592ee4`)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [CLI.md](CLI.md), [M2_VERIFICATION.md](M2_VERIFICATION.md), [ADR-0001~0008](adr/README.md)
- 관련 제안 ADR (미채택): [ADR-0009](adr/0009-minecraft-platform-and-adapter.md) (`Q-01`), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md) (`Q-03`), [ADR-0011](adr/0011-minecraft-bridge-protocol.md) (브리지 통신·종결 프로토콜)

> **문서 성격 및 검증 경계 고지**
> 이 문서는 M3 01단계 **설계 및 읽기 전용 기술 조사 산출물**이다. 실제 Minecraft 서버 설치·실행, EULA 동의, Java 플러그인·TypeScript 어댑터 코드 구현, 신규 의존성 설치는 포함하지 않으며, 실제 서버 동작·원자성·성능 수치는 M3 02~11단계의 기술 실증(PoC)과 적합성 검증을 통과하기 전까지 확정 사실로 간주하지 않는다.

---

## 1. 최신 프로젝트 기준선 및 실행 환경 확인 (2026-12-21)

| 항목                             | 확인 결과                                                                                                                                               | 비고                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Git HEAD                         | `ba829473f1f8ff7decf9b301edb8a63f667c33b0`                                                                                                              | M2 12/12 최종 커밋 완료 상태 (부모 커밋 `c592ee4` M2 11/12)                                             |
| 작업 트리 (`git status --short`) | 착수 시점 깨끗함 (미커밋 변경 0건)                                                                                                                      | 기존 M2 구현·테스트 100% 보존                                                                           |
| OS / 커널                        | Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`), Ubuntu 24.04.5 LTS                                                                             | `ext4` POSIX `flock(2)` 지원 환경                                                                       |
| Node.js / pnpm                   | Node.js `v24.13.1`, pnpm `12.21.0`                                                                                                                      | `engines`: `node >=24 <25`, `pnpm >=12 <13` (fnm `v24.13.1` 경로 사용)                                  |
| Java / 빌드 도구                 | `/usr/bin/java`, `/usr/bin/javac` (`OpenJDK 21.0.13.1`, Ubuntu 24.04) 설치됨; `gradle`, `mvn` 미설치                                                    | 이번 단계에서 추가 도구 미설치. M3 02단계에서 Gradle Wrapper(`./gradlew`) 사용 권장                     |
| 활성 워크스페이스 패키지 (10개)  | `shared`, `test-support`(dev 전용), `world-lock`, `world-engine`, `design-engine`, `voxel-engine`, `build-engine`, `journal-store`, `agent-core`, `cli` | `packages/minecraft-adapter`, `packages/llm-provider`, `apps/mcp-server`, `apps/web`는 빈 예약 디렉터리 |
| M2 기준 테스트                   | 10개 패키지 · 83개 테스트 파일 · 385건 통과 (실패 0, skip 0)                                                                                            | `AT-01~11`, `NFR-01~08`, `FR-01~12`, `ADR-0001~0008` 채택 완료                                          |

---

## 2. 기존 실제 연동 경계 감사 (`WorldPort` 및 핵심 공개 계약)

실제 코드베이스(`packages/shared/src/`, `packages/world-engine/src/`, `packages/voxel-engine/src/`, `packages/build-engine/src/`, `packages/agent-core/src/`, `packages/journal-store/src/`, `packages/world-lock/src/`, `packages/test-support/src/`, `apps/cli/src/`)를 전수 감사한 결과, 핵심 엔진의 `WorldPort.apply()` 호출 지점은 오직 `packages/build-engine/src/executor.ts`와 `packages/build-engine/src/recovery-executor.ts`의 동기 `WriteDispatch` 내부 두 곳뿐이며, Minecraft 프로토콜 의존성은 `0건`이다.

### 2.1 공개 계약별 M3 적합성 감사표

평가 등급:

- **그대로 사용 가능**: M2 계약·구현을 수정 없이 재사용
- **어댑터 구현 필요**: `packages/minecraft-adapter`에서 구현
- **서버 측 확장 필요**: Minecraft 서버 측 전용 플러그인/모드 지원 필수
- **추가 설계 검토 필요**: M3 02~06단계 상세 스펙 확정 필요
- **실제 기술 실증 필요**: 실제 서버 환경에서 동작·경합·내구성 PoC 검증 필수
- **현재 방식 보장 불가**: 서버 확장 없는 클라이언트/RCON 방식만으로는 충족 불가

| 공개 계약 / 타입                                                                                        | 위치                                                                                      | 실제 Minecraft 어댑터에서의 의미                                                                           | 평가 판정                                                                      | 주요 주의점                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WorldPort` (`capabilities`, `read`, `readWithEvidence`, `apply`, `resolve`, `verifyOwnership`)         | `packages/shared/src/world-port.ts`                                                       | 모든 실제 Minecraft 세계 관찰·쓰기·종결·소유권 검증의 단일 경계                                            | **어댑터 구현 필요** + **서버 측 확장 필요** + **실제 기술 실증 필요**         | `readWithEvidence`는 `WorldPort`에서 선택 메서드지만 ADR-0008 격리 해제에 사실상 필수. 모의 환경과 달리 네트워크·청크·서버 재시작 장애를 처리해야 함         |
| `WorldCapabilities`                                                                                     | `packages/shared/src/world-port.ts`, `packages/build-engine/src/capabilities.ts`          | `conditionalWrite`, `exclusiveEditing`, `placementWithoutSupport`, `readableBlocks`, `writableBlocks` 선언 | **어댑터 구현 필요** + **서버 측 확장 필요**                                   | `checkAdapterPreconditions()`가 `(!conditionalWrite && !exclusiveEditing)`, `!placementWithoutSupport`, `minecraft:air` 미포함을 즉시 `UNSUPPORTED`로 거절함 |
| `WorldGate` (`AVAILABLE`/`BUSY`/`QUARANTINED`)                                                          | `packages/shared/src/task.ts`                                                             | 로컬 저널·서비스가 소유하는 세계 입장 상태                                                                 | **그대로 사용 가능**                                                           | OS 잠금 해제나 서버 재시작으로 `QUARANTINED`가 풀리지 않으며, 실제 어댑터의 `resolve()`·`readWithEvidence()` 결과에 종속                                     |
| `Snapshot` / `Cell` / `BlockId`                                                                         | `packages/shared/src/contracts.ts`, `primitives.ts`, `snapshot-hash.ts`                   | 요청 영역 전체 셀의 누락·중복 없는 정규 스냅샷, `^[a-z0-9_.-]+:[a-z0-9_./-]+$` 블록 ID                     | **그대로 사용 가능** (계약) + **어댑터/서버 구현 필요** (정규화)               | `minecraft:cave_air`/`void_air`를 `minecraft:air`로 임의 변환 금지. 블록 상태 문자열(`[facing=...]`) 제거·정규화 규칙 명확화 필요                            |
| `BuildPlan` / `Operation`                                                                               | `packages/shared/src/contracts.ts`, `plan-hash.ts`, `operation-id.ts`                     | 불변 `BUILD`/`RECOVERY` 계획, `(y,x,z)` 정렬, `operationId` v1                                             | **그대로 사용 가능**                                                           | M1 고정 SHA-256/`operationId` 규약(`"1"`) 100% 보존                                                                                                          |
| `WriteDispatch` (`(send: () => undefined) => Result<{ issued: true }>`)                                 | `packages/shared/src/world-port.ts`, `packages/build-engine/src/dispatch-gate.ts`         | 11개 안전 검사와 `send()`를 단일 동기 이벤트 루프 턴에서 실행하는 발행 게이트                              | **그대로 사용 가능** (게이트) + **어댑터 구현 필요** + **실제 기술 실증 필요** | 어댑터는 직렬화·연결 준비를 `dispatch()` 이전에 완료하고, `send()` 안에서는 동기 소켓 기록(또는 전송 개시)만 수행해야 함. `await` 금지                       |
| `WriteReceipt` (`APPLIED`/`NOT_APPLIED`/`UNKNOWN`)                                                      | `packages/shared/src/world-port.ts`                                                       | 단일 쓰기 발행의 1차 확정/불명 응답 및 `ownershipEvidence`                                                 | **어댑터 구현 필요** + **서버 측 확장 필요**                                   | 전송 후 연결 단절·타임아웃·예외는 예외 없이 `UNKNOWN` 반환 (자동 재발행 금지)                                                                                |
| `WriteResolution` / `ClosedWrite` (ADR-0008 v2)                                                         | `packages/shared/src/world-port.ts`                                                       | `worldId`·`operationId`·`closedAt`·`causalSeq`·`closureEvidence` 결합 종결 증거                            | **서버 측 확장 필요** + **실제 기술 실증 필요**                                | **현재 방식 보장 불가**(Mineflayer/RCON 단독). 서버 측 영속 원장 + 메인 스레드 펜싱/세션 차단 없이는 지연 적용 불가를 입증할 수 없음                         |
| `ObservationReceipt` / `VerifiedObservation` / `ClosureProofVerifier` / `ObservationProvenanceVerifier` | `packages/shared/src/world-port.ts`, `packages/world-engine/src/observation.ts`           | 방어적 복사·직렬화·재시작을 넘는 출처·인과 순서 증명                                                       | **그대로 사용 가능** (계약/엔진) + **어댑터·서버 구현 필요**                   | 서버 브리지의 단조 `causalSeq`와 HMAC 서명(`bridgeSecret` 기반)을 서비스 조립부 검증기에 연결                                                                |
| `RecoveryGuard` / `RecoveryExclusion`                                                                   | `packages/shared/src/world-port.ts`, `task.ts`, `packages/build-engine/src/recovery-*.ts` | `sourceTaskId`·`sourceOperationId`·`ownershipEvidence`의 원자적 복구 검증 및 제외 사유 기록                | **그대로 사용 가능** (엔진) + **서버 측 확장 필요** + **실제 기술 실증 필요**  | **현재 방식 보장 불가**(클라이언트/RCON 단독). 동일 `BlockId` 외부 재배치 탐지는 서버 측 영속 소유권 원장 + 단독 편집 무결성 추적 필수                       |
| `ExecutionSummary` / `Reconciliation`                                                                   | `packages/shared/src/task.ts`, `packages/build-engine/src/evaluator.ts`, `reconciler.ts`  | 실행 최종 요약과 읽기 전용 사후 대조 분리                                                                  | **그대로 사용 가능**                                                           | 원래 실패/중단 결과를 사후 대조로 `COMPLETED` 덮어쓰기 금지 유지                                                                                             |
| `JournalPort` (`FileJournal`)                                                                           | `packages/shared/src/journal.ts`, `packages/journal-store/`                               | 로컬 영속 저널, 단일 저장 조정자, 손상 A~H/`STORE_UNCERTAIN`                                               | **그대로 사용 가능**                                                           | 로컬 저널은 실행 의도·승인·격리의 권위 원본 유지; 서버 측 브리지 원장과 역할 분리                                                                            |
| `TaskService` (`AgentCoreService`, `WorldRegistry`)                                                     | `packages/shared/src/task-service.ts`, `packages/agent-core/`, `apps/cli/`                | CLI/MCP 공용 로컬 작업 서비스, `WorldLock`, 승인·예산·취소                                                 | **그대로 사용 가능** + **추가 설계 검토 필요** (실제 프로필 조립)              | `apps/cli` 서비스 진입점에 `--profile minecraft` 조립부 및 `WorldRegistry` 실제 서버 식별 검증 추가                                                          |

### 2.2 실제 Minecraft 어댑터가 구현해야 하는 `WorldPort` 메서드 명세

| 메서드                                                   | 입력                                                                              | 필수 동작 및 보장 의미                                                                                                                                                                                                                                                                                               | 허용/필수 오류 코드                                                                                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities()`                                         | 없음                                                                              | 현재 연결 설정·서버 상태 기준 능력의 방어적 복사본 반환 (`conditionalWrite`, `exclusiveEditing`, `placementWithoutSupport`, `readableBlocks`, `writableBlocks`)                                                                                                                                                      | 동기 반환 (예외 금지)                                                                                                                             |
| `read(worldId, region, signal)`                          | 정규화 `worldId`, `Region`, `AbortSignal`                                         | 서버 메인 스레드에서 `region` 전체 좌표의 일관된 단일 틱 블록 스냅샷을 읽어 정규 `Snapshot` + 정식 SHA-256 반환. 블록 변경 0회                                                                                                                                                                                       | `INVALID_INPUT`, `FORBIDDEN`, `OUT_OF_BOUNDS`, `WORLD_UNAVAILABLE`, `CANCELLED`, `TIMEOUT`                                                        |
| `readWithEvidence(worldId, region, signal)`              | 동일                                                                              | `read()`와 동일한 일관 스냅샷 + `observationId`, `startedAt`, 서버 발급 `causalSeq`, 서명된 `adapterProvenance` 반환                                                                                                                                                                                                 | 동일                                                                                                                                              |
| `apply(worldId, operation, dispatch, signal, recovery?)` | `worldId`, `Operation`, 동기 `WriteDispatch`, `AbortSignal`, 선택 `RecoveryGuard` | 비동기 준비 완료 후 `dispatch(send)` 내부에서 동기 전송. 서버 메인 스레드에서 ① `operationId` 멱등/충돌 검사 ② 세계·단독편집·허용블록·청크 검사 ③ `recovery` 시 소유권+`before` 원자 검사 ④ `before` 비교 후 변경 ⑤ 서버 원장 `fsync` 후 `APPLIED`/`NOT_APPLIED` 반환. 전송 후 응답 유실·타임아웃은 반드시 `UNKNOWN` | `WORLD_CONFLICT`, `OWNERSHIP_UNPROVEN`, `UNSUPPORTED`, `OUT_OF_BOUNDS`, `FORBIDDEN`, `CANCELLED`, `TIMEOUT`, `WORLD_UNAVAILABLE`, `WRITE_UNKNOWN` |
| `resolve(worldId, operationId, signal)`                  | `worldId`, `operationId`, `AbortSignal`                                           | **블록 쓰기 0회**. 서버 메인 스레드 펜스 및 원장 조회로 `CLOSED(APPLIED\|NOT_APPLIED\|UNKNOWN)` + 서명된 `closureEvidence`·`causalSeq` 또는 `PENDING`/`UNKNOWN` 반환                                                                                                                                                 | `INVALID_INPUT`, `FORBIDDEN`, `WORLD_UNAVAILABLE`, `CANCELLED`, `TIMEOUT`                                                                         |
| `verifyOwnership(worldId, operation, evidence, signal)`  | `worldId`, 원본 `Operation`, `evidence`, `AbortSignal`                            | **블록 쓰기 0회**. 서버 측 영속 소유권 원장 및 단독 편집 연속성 대조로 `{ owned: boolean }` 반환 (현재 블록 값만으로 `owned: true` 반환 금지)                                                                                                                                                                        | `INVALID_INPUT`, `FORBIDDEN`, `WORLD_UNAVAILABLE`, `CANCELLED`, `TIMEOUT`                                                                         |

---

## 3. 실제 Minecraft 연동 기술 조사 (조사일: 2026-12-21)

### 3.1 조사한 공식 문서 및 원본 출처

| 출처                                        | 공식 URL                                                                                             | 확인한 핵심 사실 (2026-12-21 기준)                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PaperMC Downloads & Docs                    | https://papermc.io/downloads · https://docs.papermc.io/ · https://docs.papermc.io/misc/downloads-api | Minecraft `1.20~1.21.x`는 **Java 21**(class file 65.0), Minecraft `26.1+`는 **Java 25**(class file 69.0) 요구. Downloads API(v2/v3)로 `1.21.4`·`1.21.8`·`1.21.11` 및 `26.x` 빌드 조회 가능. PaperMC 활성 보안 백포트는 최신 릴리스 중심이며 구 버전은 EOL(아카이브 다운로드 가능)                                                                                                     |
| Paper Plugin Dev Docs & Javadoc             | https://docs.papermc.io/paper/dev/ · https://jd.papermc.io/                                          | `paper-plugin.yml`, `io.papermc.paper:paper-api`, `World#getUID()`, `World#getMinHeight()`/`getMaxHeight()`, `World#isChunkLoaded`/`loadChunk(x,z,generate)`, `Block#setType(Material, boolean applyPhysics)`, `Material#getKey()`, `BukkitScheduler#callSyncMethod()`, `BlockBreakEvent`/`BlockPlaceEvent`                                                                           |
| PaperMC GitHub (License)                    | https://github.com/PaperMC/Paper                                                                     | Paper 코어 및 `paper-api` 라이선스는 **GNU GPLv3** (Bukkit/Spigot 계승)                                                                                                                                                                                                                                                                                                               |
| Minecraft Java Edition 공식 & EULA          | https://www.minecraft.net/en-us/eula · https://www.minecraft.net/en-us/usage-guidelines              | 전용 서버 최초 실행 시 `eula.txt` 생성 및 사용자 명시적 `eula=true` 동의 필수. 최신 릴리스는 연도 기반 버전(`26.1~26.4`)으로 전환되었으며 Java 25 요구                                                                                                                                                                                                                                |
| PrismarineJS Mineflayer                     | https://github.com/PrismarineJS/mineflayer · https://www.npmjs.com/package/mineflayer                | Minecraft `1.8~1.21.x` 및 `26.1` 계열 지원, Node.js `>=18`, 내장 TypeScript 타입 선언 제공, MIT 라이선스. `bot.placeBlock(referenceBlock, faceVector)`는 인접 기준 블록·시야·사거리·인벤토리 장착 필요(공중 무지지 배치 불가), Creative/명령 우회 시 OP 및 비동기 desync 한계                                                                                                         |
| Fabric 공식 문서 및 GitHub                  | https://docs.fabricmc.net/ · https://fabricmc.net/ · https://github.com/FabricMC/fabric              | `1.20.5~1.21.x` Java 21, 최신 `26.x` Java 25. `fabric-server` 런처 JAR 및 별도 `fabric-api` 필요. `MinecraftServer#execute()`로 메인 스레드 `ServerWorld#setBlockState()` 수행. Fabric Loader/API/Loom은 **Apache-2.0**, Yarn은 CC0                                                                                                                                                   |
| Minecraft Wiki / Protocol (RCON, 높이 제한) | https://minecraft.wiki/w/RCON · https://minecraft.wiki/w/Server.properties                           | RCON은 Source RCON 기반 평문 TCP 인증·명령 전송, 요청 페이로드 약 1,446B(패킷 1,460B)/응답 분할 4,096B 제약. Overworld 기본 높이 `Y = -64 ~ 319` (`getMaxHeight() = 320` 배타 상한). `online-mode=true/false` 설정                                                                                                                                                                    |
| Oracle JDK 21 공식 API 문서                 | https://docs.oracle.com/en/java/javase/21/docs/api/                                                  | JDK 21 표준 내장: `java.net.UnixDomainSocketAddress`, `java.net.StandardProtocolFamily.UNIX`, `java.nio.channels.ServerSocketChannel` (`AF_UNIX` 네이티브 IPC), `com.sun.net.httpserver.HttpServer` (`InetSocketAddress` 바인딩; `HttpServer`의 `UnixDomainSocketAddress` 직접 바인딩은 후속 JDK 확장으로 JDK 21에서는 `ServerSocketChannel(UNIX)` 또는 `HttpServer(127.0.0.1)` 사용) |
| Gradle 공식 호환성 매트릭스                 | https://docs.gradle.org/current/userguide/compatibility.html                                         | Gradle `8.4+` Java 21 툴체인 컴파일 지원, Gradle `8.5+` (`8.10`·`8.12`·`8.14`·`9.x`) Java 21 JVM 직접 실행 지원                                                                                                                                                                                                                                                                       |

> **미확인 항목 명시**: 본 단계에서는 실제 서버를 다운로드·기동하지 않았으므로, Paper `1.21.x`의 특정 최신 빌드 번호(예: `1.21.4` vs `1.21.11` 최신 build ID), `Block#setType(material, false)` 호출 시 Paper 특정 빌드에서의 청크 저장·클라이언트 패킷 동기화 실측 동작, 그리고 WSL2 환경에서 Paper JVM 메모리/틱 지연 실측치는 **미확인(M3 02~03단계 실증 대상)** 으로 기록한다.

### 3.2 실제 Minecraft 연동 후보 전체 비교표 (후보 A~E)

| 비교 항목                                        | A. Paper 서버 + 단독 Java 플러그인 (일체형)           | B. Mineflayer Node.js/TS 봇                                                             | C. Fabric 서버 모드 (+ TS 어댑터)                    | D. Vanilla/Paper + RCON 명령 실행                        | **E. Paper 서버 + 전용 Java 플러그인 + TS `WorldPort` 어댑터 (분리형, 권장)**                                                     |
| ------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 공식 지원 MC 버전                                | `1.21.x` (Java 21) / `26.x` (Java 25)                 | `1.8~1.21.x`, `26.1` 계열                                                               | `1.20.5~1.21.x` (Java 21) / `26.x` (Java 25)         | 전 버전 (Vanilla/Paper)                                  | **`1.21.x` (Java 21) / `26.x` (Java 25)**                                                                                         |
| 서버 배포판                                      | Paper                                                 | Vanilla / Paper / Fabric 등                                                             | Fabric Server + Fabric API                           | Vanilla / Paper                                          | **Paper (표준 단일 메인 스레드)**                                                                                                 |
| 권장 JDK 버전                                    | Java 21 (`1.21.x`) / Java 25 (`26.x`)                 | 서버 측 Java 21/25 필요                                                                 | Java 21 (`1.21.x`) / Java 25 (`26.x`)                | 서버 측 Java 21/25 필요                                  | **Java 21 (`1.21.x`, 현재 호스트 설치됨)**                                                                                        |
| Node.js / TS 호환성                              | 불가 (엔진을 Java로 재작성 필요, `ADR-0001` 위반)     | 높음 (Node `>=18`, 내장 TS 타입)                                                        | 높음 (TS 어댑터 분리 시 Node 24 + TS)                | 높음 (Node 24 TCP 클라이언트)                            | **높음 (TS 어댑터 Node 24 + TS, 핵심 엔진 100% 보존)**                                                                            |
| 유지보수 상태                                    | 매우 활발 (PaperMC)                                   | 활발 (PrismarineJS, 단 프로토콜 변경마다 추격 필요)                                     | 매우 활발 (FabricMC, 단 버전별 매핑/API 변경 잦음)   | 안정적 (표준 프로토콜, 기능 확장 없음)                   | **매우 활발 (안정된 Paper API + 독립 TS 어댑터)**                                                                                 |
| 공식 API 및 문서                                 | 매우 우수 (`docs.papermc.io`, `jd.papermc.io`)        | GitHub README/API 문서 (비공식 프로토콜 역공학 기반)                                    | 우수 (`docs.fabricmc.net`, 단 NMS/매핑 지식 필요)    | 최소 (명령어 문서만 존재)                                | **매우 우수 (`paper-api` 안정 인터페이스)**                                                                                       |
| 라이선스 / 배포 제약                             | Paper/API **GPLv3** (핵심 전체에 파급 우려)           | MIT (단 MC EULA 별도)                                                                   | Fabric Loader/API/Loom **Apache-2.0**, Yarn CC0      | MC EULA (서버 미배포)                                    | Paper 플러그인은 **GPLv3** 경계 격리 필요; TS 어댑터·핵심 엔진은 독립 IPC 경계로 **Apache-2.0** 유지 가능 (개발자 법률 확인 권장) |
| 개발·운영 복잡도                                 | 높음 (기존 M2 TS 엔진 중복 구현)                      | 낮음~중간 (초기 연결만 쉬움, 안전 계약 충족 불가)                                       | 중상 (Fabric Loom, 버전별 매핑/Fabric API 관리)      | 낮음 (단 안전 계약 충족 불가)                            | **중간 (경량 브리지 플러그인 1개 + 얇은 TS 어댑터)**                                                                              |
| Linux/WSL2 지원                                  | 우수 (Java 21 네이티브)                               | 우수 (Node 24)                                                                          | 우수 (Java 21 네이티브)                              | 우수                                                     | **우수 (WSL2 `ext4` + Java 21 + Node 24 + UDS)**                                                                                  |
| 서버/클라이언트 요구                             | 로컬 헤드리스 Paper 서버 (그래픽 클라이언트 불필요)   | 서버 + 봇 접속 (그래픽 클라이언트 불필요)                                               | 로컬 헤드리스 Fabric 서버 (그래픽 클라이언트 불필요) | 로컬 헤드리스 서버                                       | **로컬 헤드리스 Paper 서버 (`nogui`, 그래픽 클라이언트 불필요)**                                                                  |
| 별도 MC 계정 / 봇 접속                           | 불필요                                                | `online-mode=true` 시 유료 Microsoft 계정 필수; `online-mode=false` 시 오프라인 봇 접속 | 불필요                                               | 불필요                                                   | **불필요 (플레이어/봇 접속 0명, `max-players=0` 가능)**                                                                           |
| OP 및 권한 요구사항                              | 서버 플러그인 설치 (콘솔 명령 실행 불필요)            | Creative + `/setblock` 우회 시 **OP 필수**                                              | 서버 모드 설치                                       | **RCON = OP 레벨 4 전권** (`SECURITY.md` 최소 권한 위반) | **서버 브리지 플러그인의 화이트리스트 블록 API만 노출 (임의 명령 실행 0건, OP 불필요)**                                           |
| 외부 네트워크 필요                               | 최초 JAR/Gradle 의존성 다운로드 후 로컬 오프라인 실행 | `online-mode=true` 시 Mojang 인증 네트워크 필수                                         | 최초 다운로드 후 오프라인 실행                       | 최초 다운로드 후 오프라인 실행                           | **최초 JAR/의존성 준비 후 100% 로컬 오프라인 실행**                                                                               |
| 테스트 자동화 가능성                             | M2 TS 테스트와 단절                                   | 불안정 (봇 스폰·청크·물리·시야·타이밍 의존)                                             | 우수 (헤드리스 서버 + TS 적합성 테스트)              | 낮음 (블록 열거 불가, 파싱 취약)                         | **매우 우수 (헤드리스 Paper + TS `WorldPort` 적합성 테스트 자동화)**                                                              |
| **무지지 고체 배치 (`placementWithoutSupport`)** | 가능 (`Block#setType`)                                | **불가** (`placeBlock`은 기준 블록 필수; `/setblock`은 봇 계약 파괴)                    | 가능 (`ServerWorld#setBlockState`)                   | `/setblock`으로만 가능                                   | **가능 (`Block#setType`, PoC 실증 대상)**                                                                                         |
| **원자적 조건부 쓰기 (`FR-07`, `Q-03`)**         | 가능 (메인 스레드)                                    | **불가** (클라이언트 읽기-패킷 송신 TOCTOU)                                             | 가능 (메인 스레드)                                   | **불가** (원자적 읽기+비교+소유권+기록 불가)             | **가능 (메인 스레드 동기 콜백 단일 실행)**                                                                                        |
| **종결 증거 (`AT-10`, `ADR-0008`)**              | 가능                                                  | **불가**                                                                                | 가능 (직접 구현)                                     | **불가**                                                 | **가능 (서버 영속 원장 + 메인 스레드 펜싱 + HMAC 서명)**                                                                          |
| **소유권·동일 값 외부 편집 방어 (`AT-05`)**      | 가능                                                  | **불가**                                                                                | 가능 (직접 구현)                                     | **불가**                                                 | **가능 (영속 소유권 원장 + 단독 편집 무결성 감시)**                                                                               |
| **최종 판정**                                    | **기각** (`ADR-0001~0003` 위배)                       | **기각** (안전 계약 다수 미충족)                                                        | **차선(2순위)** (Apache-2.0 필요 시 대안)            | **기각** (읽기 불가·최소 권한 위반·안전 계약 미충족)     | **1순위 권장 채택 후보**                                                                                                          |

---

## 4. `Q-01` Minecraft 플랫폼 및 어댑터 권장 결정안

상세 결정 초안은 [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)(**제안**)에 기록한다.

### 4.1 권장 구성 요약

| 항목                        | 권장안 (제안)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 대안 및 재검토 조건                                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Minecraft Java Edition 버전 | **`1.21.x` 안정 빌드** (권장 고정 후보: `1.21.4` 또는 `1.21.11` 중 M3 02단계 다운로드 시점 안정 Paper 빌드 1개 고정)                                                                                                                                                                                                                                                                                                                                              | 최신 릴리스 보안 패치 우선 및 JDK 25 설치 허용 시 `26.1.x`                                                                |
| 서버 배포판                 | **Paper** (단일 메인 스레드 표준 서버; 멀티리전 Folia는 제외)                                                                                                                                                                                                                                                                                                                                                                                                     | 서버 측 코드까지 Apache-2.0 통일이 필수면 Fabric `1.21.x`                                                                 |
| JDK 버전                    | **OpenJDK 21** (현재 WSL2 호스트에 `21.0.13.1` 기설치, 추가 설치 불필요)                                                                                                                                                                                                                                                                                                                                                                                          | `26.x` 선택 시 OpenJDK 25 필요                                                                                            |
| Java 빌드 도구              | **Gradle `8.14` (Kotlin DSL) + Gradle Wrapper (`./gradlew`)**                                                                                                                                                                                                                                                                                                                                                                                                     | 전역 Gradle 설치 불필요; Java 21 공식 호환 확인됨                                                                         |
| 서버 측 확장 방식           | 전용 경량 Paper 플러그인 **`VoxelMindBridge`** (`paper-plugin.yml`, `api-version: '1.21'`, 외부 Java 라이브러리 0개 목표 — JDK 21 표준 라이브러리 + Paper API 내장 Gson/표준 API 활용)                                                                                                                                                                                                                                                                            | Fabric 모드 (`fabric-loom` + `fabric-api`)                                                                                |
| TypeScript 어댑터           | `packages/minecraft-adapter` (`@voxelmind/minecraft-adapter`, 의존성 `@voxelmind/shared` + Node.js 24 내장 모듈만 사용)                                                                                                                                                                                                                                                                                                                                           | 없음 (`ADR-0002` 준수)                                                                                                    |
| 기존 `WorldPort` 연결       | `apps/cli` 로컬 서비스 진입점에 `--profile minecraft` 추가, 신뢰 설정에서 `MinecraftWorldAdapter` + `ClosureProofVerifier` + `ObservationProvenanceVerifier` 주입                                                                                                                                                                                                                                                                                                 | 핵심 엔진(`agent-core`, `build-engine`, `world-engine`, `voxel-engine`, `journal-store`) 무수정                           |
| 테스트 월드 구성            | 격리된 단일 평지(Superflat) Creative 테스트 세계 (`level-type=minecraft:flat`, Overworld 단일 차원, 원점 주변 `[-32,-64,-32]~[32,128,32]` 사전 생성, 바닥층 `y=-1` bedrock/grass 고정, 건축 영역 `(0,0,0)~(4,3,4)` 전부 `minecraft:air`)                                                                                                                                                                                                                          | 좌표계 음수 테스트용 서브 영역 `(-16,0,-16)~(-1,15,-1)` 포함                                                              |
| 기본 게임 모드 및 게임 규칙 | `gamemode=creative`, `difficulty=peaceful`, `max-players=0` (운영자 관찰 필요 시 `gamemode=spectator` 화이트리스트 전용), `online-mode=false`(로컬 루프백 전용 `server-ip=127.0.0.1` + `max-players=0`), `enable-rcon=false`, `enable-command-block=false`, `spawn-monsters=false`, `spawn-animals=false`, `spawn-npcs=false`, `doDaylightCycle=false`, `doWeatherCycle=false`, `doFireTick=false`, `randomTickSpeed=0`, `mobGriefing=false`, `tntExplodes=false` | 외부 접속 필요 시 절대 `online-mode=false` 금지                                                                           |
| 허용 블록 및 API 매핑       | `BUILD` 쓰기 허용: `minecraft:stone` (`Material.STONE`), `minecraft:oak_planks` (`Material.OAK_PLANKS`). 읽기·목표·제한 복구 전용: `minecraft:air` (`Material.AIR`). `minecraft:cave_air`/`void_air`는 `minecraft:air`로 자동 치환 금지                                                                                                                                                                                                                           | 비허용 블록·상태/엔티티/중력/유체 블록은 읽기 시 `Material#getKey().toString()` 정규화만 수행, 쓰기 시 `UNSUPPORTED` 거절 |
| 최소 권한                   | 서버 콘솔/OP/RCON 미사용. 브리지 플러그인이 허용 세계·허용 영역·허용 블록(`stone`, `oak_planks`, 복구 한정 `air`)에 한정한 좁은 연산만 제공. 임의 명령 실행 API 0개                                                                                                                                                                                                                                                                                               | 없음                                                                                                                      |

### 4.2 기준 5×4×5 작은 집과의 일치성 검증

- 영역: `(0, 0, 0)` ~ `(4, 3, 4)` (Overworld `y ∈ [-64, 319]` 내부, 청크 `(0, 0)` 단일 청크; 청크 경계 테스트는 `(-2, 0, -2)` ~ `(2, 3, 2)`로 4개 청크 교차 검증).
- 실제 배치 80개: `minecraft:stone` 바닥 25개(`y=0`), `minecraft:oak_planks` 외벽 30개(`y=1..2`, 출입구 2셀 제외), `minecraft:oak_planks` 지붕 25개(`y=3`, 아래가 빈 공기인 **무지지 고체 배치** 포함).
- 명시 공기 20셀: 실내 18셀 + 출입구 2셀 (`minecraft:air`) — 전체 100셀을 최종 `EVALUATING`에서 전수 대조.
- `minecraft:stone`과 `minecraft:oak_planks`는 블록 상태 속성(`BlockData` 프로퍼티)과 중력·블록 엔티티가 없는 순수 비활성 고체 블록이며, `Block#setType(material, false)` 또는 `Block#setType(material, true)`의 실제 청크 저장·클라이언트 동기화 여부는 M3 03단계 PoC에서 직접 실증한다.

---

## 5. `Q-03` 실제 세계 조건부 쓰기 안전성 설계

상세 결정 초안은 [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md)(**제안**)에 기록한다.

### 5.1 핵심 결론: 이중 방어(메인 스레드 원자적 조건부 쓰기 + 검증 가능한 단독 편집 세계)

단순한 클라이언트 측 `read()` 후 `write()`는 원자적이지 않다. 또한 Paper 서버 메인 스레드에서 단일 `apply()`를 원자적으로 처리하더라도, **두 쓰기 사이나 `BUILD`~`RECOVERY` 사이에 외부 주체(타 플러그인, 콘솔 `/setblock`, 오프라인 월드 편집 도구)가 같은 `BlockId`로 블록을 부수고 다시 놓는 행위**는 Bukkit/Paper 이벤트만으로 100% 차단할 수 없다(`Block#setType()` 직접 호출과 `/setblock`은 `BlockPlaceEvent`/`BlockBreakEvent`를 발생시키지 않음).

따라서 VoxelMind M3는 두 보장을 **모두** 결합한 이중 방어를 채택한다.

1. **보장 계층 1 — 서버 메인 스레드 원자적 조건부 쓰기 (`conditionalWrite: true`)**
   - 브리지 플러그인의 IPC 워커 스레드는 쓰기 요청을 파싱·인증한 뒤 `Bukkit.getScheduler().callSyncMethod(plugin, task)`로 **Paper 단일 메인 스레드**에 작업을 제출한다.
   - Paper 단일 메인 스레드 콜백 내부에서는 다른 게임 틱, 플레이어 패킷, 명령어, 플러그인 콜백이 선점할 수 없으므로 다음 5단계가 **단일 원자 구간**에서 실행된다:
     1. **식별·단독편집·멱등성 검사**: `worldUid`·`dimensionKey` 일치, `exclusiveEditing` 무결성, `operationId` 중복/충돌 검사
     2. **현재 블록 읽기**: 대상 청크 로드 확인(`isChunkLoaded`, 미로드 시 `loadChunk(cx, cz, false)`) 후 `block.getType().getKey().toString()` 읽기
     3. **기대 `before` 및 소유권 비교**: `BUILD`는 `current === before === "minecraft:air"` 및 `after ∈ {stone, oak_planks}`; `RECOVERY`는 `RecoveryGuard`의 영속 소유권 레코드 유효성 + `current === before` + `after === "minecraft:air"` 동시 검증
     4. **실제 블록 변경**: `block.setType(targetMaterial, applyPhysics)` 실행 후 즉시 재확인
     5. **원장 기록 및 결과 반환**: 서버 단조 `causalSeq` 증가, `operationId` 종결 결과·소유권 레코드 갱신 및 플러그인 WAL `fsync` 후 응답 반환
2. **보장 계층 2 — 검증 가능한 격리 단독 편집 세계 (`exclusiveEditing: true`)**
   - **격리 세계**: 테스트 전용 Paper 서버 및 전용 평지 세계(`voxelmind_test`), `max-players=0`(관찰용 예외 시 `spectator` 전용 화이트리스트).
   - **외부 플레이어 편집 차단**: `BlockBreakEvent`, `BlockPlaceEvent`, `PlayerInteractEvent`, `PlayerBucketEmptyEvent`, `PlayerBucketFillEvent`, `EntityExplodeEvent`, `BlockExplodeEvent`, `BlockPistonExtendEvent`, `BlockPistonRetractEvent`, `BlockBurnEvent`, `BlockFadeEvent`, `BlockFromToEvent`, `StructureGrowEvent`, `EntityChangeBlockEvent`를 `EventPriority.LOWEST`에서 모두 취소하고 발생 시 단독 편집 무결성 경고/오염(`taint`) 기록.
   - **타 플러그인 차단**: 기동 시 및 매 쓰기 직전 `Bukkit.getPluginManager().getPlugins()`를 검사해 `VoxelMindBridge` 외 **타 플러그인이 1개라도 로드되어 있으면 즉시 `exclusiveEditing = false`로 강등**하고 쓰기 거절(`FORBIDDEN`/`UNSUPPORTED`).
   - **콘솔/관리자 명령 통제**: `ServerCommandEvent` 및 `PlayerCommandPreprocessEvent`에서 세계 변경 가능 명령(`/setblock`, `/fill`, `/clone`, `/execute`, `/summon`, `/data`, `/gamerule`, `/forceload`, `/reload`, `/stop` 외)을 차단하거나, 실행이 허용된 경우 즉시 해당 세계의 `exclusiveEpochBroken = true`로 영속 마킹하여 **기존 모든 소유권 증거를 무효화**(`OWNERSHIP_UNPROVEN`).
   - **재시작 간 오프라인 편집 탐지**: 정상 종료(`onDisable`) 시 `world.save()` 직후 테스트 대상 청크가 속한 `region/r.*.mca` 파일의 SHA-256과 `bridgeLedgerSeq`를 서명된 `shutdown-checkpoint.json`에 `fsync` 기록한다. 다음 기동 시 `shutdown-checkpoint.json` 누락(비정상 종료), `region/*.mca` 해시 불일치(오프라인 MCEdit/Amulet 편집·백업 복원), 타 플러그인 추가가 감지되면 **`exclusiveContinuityIntact = false`로 전환**하고, 기존 소유권 레코드를 전면 무효화한다(단, `bridge-ledger`의 종결 기록과 `OWNERSHIP_UNPROVEN` 판별은 유지).

### 5.2 위협 요인별 평가표

| 위협 / 동시성 요인             | 메인 스레드 원자 쓰기 대응                             | 단독 편집 세계 대응                                                               | 잔여 한계 및 처리                                                                                     |
| ------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 동일 좌표 동시 변경            | 메인 스레드 직렬화 + 로컬 `WorldLock`/작업 잠금        | 단일 서비스 연결만 허용                                                           | 완전 차단                                                                                             |
| 플레이어 직접 편집             | 단일 쓰기 중 TOCTOU 차단                               | `max-players=0` + 모든 Block/Interact 이벤트 취소                                 | 관찰용 Spectator 외 접속 금지                                                                         |
| 타 플러그인 변경               | 단일 콜백 중 차단                                      | 타 플러그인 존재 시 `exclusiveEditing=false` 및 쓰기 거절                         | Paper 런타임 내 타 플러그인 0개 강제                                                                  |
| 관리자 콘솔 명령               | 단일 콜백 중 차단                                      | `ServerCommandEvent` 차단 + 우회 감지 시 `exclusiveEpochBroken`                   | 우회 시 즉시 소유권 전면 무효화                                                                       |
| 동일 `BlockId` 외부 재배치     | 감지 불가 (값 동일)                                    | 외부 편집 차단 + 오염 시 소유권 무효화                                            | **단독 편집 깨지면 즉시 `OWNERSHIP_UNPROVEN`**                                                        |
| 서버 틱 및 물리 효과           | 비활성 고체 블록(`stone`/`oak_planks`) 한정            | `randomTickSpeed=0`, `doFireTick=false`, `mobGriefing=false`, `tntExplodes=false` | `applyPhysics` 동작은 03단계 실증                                                                     |
| 청크 로드 / 언로드             | 메인 스레드 내 `isChunkLoaded`/`loadChunk(..., false)` | 테스트 영역 플러그인 청크 티켓 유지                                               | 미생성 청크 자동 생성 금지(`WORLD_UNAVAILABLE`)                                                       |
| 서버 비정상 재시작 (`SIGKILL`) | `setType`과 `.mca` 저장 사이 비원자 구간 존재          | 미완료 WAL 엔트리 → `CLOSED(UNKNOWN)`, 체크포인트 누락 → 소유권 무효화            | **증명 불가 시 복구 제외·격리 절차 강제**                                                             |
| 독립 오프라인 월드 편집 도구   | 런타임 감지 불가                                       | 정상 종료/기동 시 테스트 `r.*.mca` SHA-256 대조                                   | 호스트 root가 `.mca`와 플러그인 비밀키·체크포인트를 동시 위조하는 위협은 로컬 신뢰 모델 한계로 명문화 |

### 5.3 연동 후보별 `FR-10` 및 `AT-05` 충족 판정

| 후보                                         | `FR-10` (격리·재시작·복구) | `AT-05` (소유권·동일 값 외부 편집 방어) | 판정 사유                                                                       |
| -------------------------------------------- | -------------------------- | --------------------------------------- | ------------------------------------------------------------------------------- |
| B. Mineflayer                                | **불충족 (FAIL)**          | **불충족 (FAIL)**                       | 서버 측 종결 증거·영속 소유권 원장·무지지 배치 모두 불가                        |
| D. RCON                                      | **불충족 (FAIL)**          | **불충족 (FAIL)**                       | 블록 열거 불가, OP 전권, 종결·소유권 증거 불가                                  |
| C. Fabric + TS 어댑터                        | **충족 가능 (실증 필요)**  | **충족 가능 (실증 필요)**               | 서버 메인 스레드 제어·영속 원장 구현 가능 (유지보수 비용 Paper 대비 높음)       |
| **E. Paper + `VoxelMindBridge` + TS 어댑터** | **충족 가능 (실증 필요)**  | **충족 가능 (실증 필요)**               | 메인 스레드 원자 실행 + 영속 브리지 원장 + 단독 편집 감시로 전체 계약 매핑 가능 |

---

## 6. 실제 쓰기 발행, `WriteDispatch` 보존 및 중복 실행 방지 설계

### 6.1 M2 쓰기 결과 4분류의 실제 서버 매핑

| M2 결과       | 발생 조건 (실제 Paper + TS 어댑터)                                                                                                                                                   | 로컬 저널 처리                                                                   | 서버 원장 상태                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `NOT_ISSUED`  | `dispatch(send)` 호출 전 실패, 또는 `dispatch` 내부 11개 동기 검사(취소·마감·정책·잠금·격리·`RecoveryGuard`)에서 거절되어 `send()`가 **단 한 번도 호출되지 않음**                    | `WRITE_RESULT(NOT_ISSUED)`                                                       | 요청 미도달 (기록 없음)                                                           |
| `APPLIED`     | `send()` 호출 완료 후 서버가 메인 스레드 적용 + 서버 원장 `fsync` 완료 + 서명된 확정 응답(`outcome: "APPLIED"`, `ownershipEvidence`)을 정상 수신                                     | `WRITE_RESULT(APPLIED, ownershipEvidence)`                                       | `COMMITTED(APPLIED)`                                                              |
| `NOT_APPLIED` | `send()` 호출 완료 후 서버가 `before` 불일치(`WORLD_CONFLICT`), 소유권 무효(`OWNERSHIP_UNPROVEN`), 정책/영역/블록 거절 등으로 **변경 0회 확정** + 서버 원장 `fsync` + 확정 응답 수신 | `WRITE_RESULT(NOT_APPLIED, reason)`                                              | `COMMITTED(NOT_APPLIED)`                                                          |
| `UNKNOWN`     | `send()`가 호출되었으나 예외 발생, 전송 직후 연결 단절, 호출 타임아웃, 응답 파싱/검증 실패, 서버 프로세스 종료 등으로 **확정 응답 미수신**                                           | `WRITE_RESULT(UNKNOWN)` + **영속 세계 격리 (`QUARANTINED`)** + 자동 재발행 `0회` | 미도달 / 큐 대기 / WAL `IN_PROGRESS` / `COMMITTED` 중 하나 (`resolve()`로만 판명) |

### 6.2 실제 발행 경계 정의 및 장애 시점별 분석

- **발행 시점 정의**: `createOperationWriteDispatch()` (`packages/build-engine/src/dispatch-gate.ts`)가 `SingleUseWritePermit`을 소비하고 `send()` 콜백을 진입시키는 **그 동기 시점**부터 실제 발행(`ISSUED`)으로 간주한다.
- **어댑터의 `WriteDispatch` 구현 패턴**:
  1. `apply()` 진입 → 입력 검증 → 요청 JSON 직렬화 및 NDJSON 프레임 `Buffer` 사전 생성 → 연결 준비·인증 상태 비동기 확보 (`await`).
  2. `dispatch(() => { socket.write(frameBuffer); return undefined; })` 호출 — 검사~`socket.write()` 사이 `await` **0회**.
  3. `dispatch`가 `err(...)`를 반환하면 `frameBuffer`는 소켓에 쓰이지 않았으므로 `apply()`는 해당 오류(`CANCELLED`/`TIMEOUT`/`POLICY_CHANGED` 등)를 반환하고 `build-engine`이 `NOT_ISSUED`를 기록한다.
  4. `dispatch`가 `ok({ issued: true })`를 반환하면(또는 `send()` 내부에서 예외가 발생하면), 응답 대기 중 어떤 장애가 발생해도 절대 `NOT_ISSUED`로 되돌리지 않고 `UNKNOWN`으로 귀결한다.

| 장애 시점                                                        | 로컬 `send()` 호출 여부  | 로컬 결과 분류      | 서버 상태                            | 후속 필수 동작                                               |
| ---------------------------------------------------------------- | ------------------------ | ------------------- | ------------------------------------ | ------------------------------------------------------------ |
| 1. 요청 직전 취소 / 마감                                         | 미호출                   | `NOT_ISSUED`        | 미도달                               | 즉시 중단, 격리 없음                                         |
| 2. 어댑터 직렬화·연결 준비 중 취소 / 마감                        | 미호출 (`dispatch` 차단) | `NOT_ISSUED`        | 미도달                               | 즉시 중단, 격리 없음                                         |
| 3. `socket.write()` 직후 연결 종료                               | 호출됨                   | **`UNKNOWN`**       | 미도달·대기·적용 모두 가능           | 즉시 중단 + **영속 격리** + 자동 재발행 `0회`                |
| 4. 서버 요청 수신·큐 적재 후 서버 프로세스 종료                  | 호출됨                   | **`UNKNOWN`**       | 미적용 가능 (단, 재시작 시 WAL 대조) | 격리 유지 → 서버 재기동 후 `resolve()`로 `CLOSED` 확인       |
| 5. 서버 WAL `IN_PROGRESS` 기록 후 `setType()` 직전 종료          | 호출됨                   | **`UNKNOWN`**       | 미적용이나 크래시로 확정 불가        | 재기동 시 플러그인이 `CLOSED(UNKNOWN)` 확정 (소유권 없음)    |
| 6. `setType()` 직후 서버 원장 `COMMITTED` `fsync` 전 종료        | 호출됨                   | **`UNKNOWN`**       | `.mca` 반영 여부 불명                | 재기동 시 플러그인이 `CLOSED(UNKNOWN)` 확정 (소유권 없음)    |
| 7. 서버 원장 `COMMITTED` `fsync` 완료 후 응답 유실               | 호출됨                   | **`UNKNOWN`**       | `COMMITTED(APPLIED/NOT_APPLIED)`     | 격리 유지 → `resolve()`로 `CLOSED(APPLIED/NOT_APPLIED)` 확정 |
| 8. 로컬 `FileJournal` `WRITE_RESULT` `fsync` 전 서비스 `SIGKILL` | 호출됨                   | 미결 `WRITE_INTENT` | `COMMITTED` 또는 미적용              | 서비스 재시작 시 `INTERRUPTED` + **영속 격리** → `reconcile` |
| 9. 클라이언트 재접속                                             | 호출됨                   | **`UNKNOWN`** 유지  | 이전 결과 유지                       | 재접속만으로 격리 해제·자동 재발행 금지                      |

### 6.3 서버 측 멱등성 및 자동 재발행 금지 원칙

- **전달 키 결합**: 모든 쓰기 요청은 `(canonicalWorldId, serverInstanceId, worldUid, taskId, executionId, operationId, position, before, after, recoveryGuard?, clientSessionId, sessionEpoch)`를 포함한다.
- **서버 측 영속 처리 기록 (`bridge-ledger.log`)**:
  - 플러그인 데이터 디렉터리(`plugins/VoxelMindBridge/ledgers/<worldUid>/`)에 append-only + 체크섬 + `FileChannel.force(true)`(`fsync`) 원장을 유지한다.
  - 동일 `operationId` 재수신 시: 페이로드 다이제스트가 **완전히 일치**하면 블록을 다시 바꾸지 않고 기존 `COMMITTED` 결과를 반환한다. 페이로드가 **다르면** 즉시 `INVALID_INPUT`으로 거절한다.
- **안전 계약 비완화 원칙**: 서버 측 중복 방지가 존재하더라도, VoxelMind 핵심 엔진(`build-engine`)의 **`UNKNOWN` 쓰기 자동 재발행 0회 및 영속 세계 격리 정책은 단 한 줄도 완화하지 않는다.** 서버 멱등 원장은 최악의 프로토콜 오동작 방어선이자 `resolve()` 종결 증거 저장소로만 기능한다.

---

## 7. `WorldPort.resolve()` 및 `ADR-0008` 종결 증거 설계

### 7.1 7가지 사실의 엄격한 분리

| 구분                          | 질문                                                      | 출처 및 판단 주체                                                              |
| ----------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1. 발행 여부                  | 로컬 서비스가 소켓으로 전송을 개시했는가?                 | 로컬 `FileJournal` (`WRITE_INTENT` + `DispatchObservationState`)               |
| 2. 서버 수신 여부             | 브리지 플러그인이 요청 프레임을 수신했는가?               | 서버 `bridge-ledger` / `inFlightOperations`                                    |
| 3. 대기 여부 (`PENDING`)      | 메인 스레드 큐에 미실행 작업이 남아 있는가?               | 서버 `inFlightOperations`                                                      |
| 4. 처리 종결 (`CLOSED`)       | 이 `operationId`가 앞으로 **절대 지연 적용될 수 없는가?** | 서버 `bridge-ledger` `COMMITTED`/`TOMBSTONED` + 세션 펜싱 + 서명 `ClosedWrite` |
| 5. 과거 적용 여부 (`outcome`) | 그 쓰기가 과거에 블록을 실제로 바꿨는가?                  | `APPLIED` / `NOT_APPLIED` / `UNKNOWN` (종결되어도 `UNKNOWN` 가능)              |
| 6. 현재 블록 상태             | 지금 이 좌표에 어떤 블록이 있는가?                        | 종결(`C_i`) 이후 시작된 `readWithEvidence()` `Snapshot`                        |
| 7. 현재 블록 소유권           | 현재 블록이 원본 작업이 설치한 그 블록인가?               | 서버 영속 소유권 원장 + 단독 편집 연속성 (`verifyOwnership`)                   |

### 7.2 `resolve(worldId, operationId)` 메인 스레드 펜싱 및 툼스톤 프로토콜

상세 프로토콜은 [ADR-0011](adr/0011-minecraft-bridge-protocol.md)(**제안**)에 정의한다.

1. **기존 `COMMITTED` 레코드 존재**: 이미 메인 스레드 처리가 종결되어 `bridge-ledger`에 영속 기록된 경우, 해당 `(worldUid, operationId, outcome, causalSeq, closedAt, ownershipEvidence?)`를 HMAC-SHA256 서명한 `ClosedWrite` v2로 반환한다.
2. **현재 `inFlightOperations` 존재**: 메인 스레드 처리가 끝나지 않았으므로 `{ operationId, processing: "PENDING", outcome: "UNKNOWN" }` 반환 (격리 유지).
3. **서버 원장에 없고 `inFlight`도 없는 경우 (전송 중 유실 가능성)**:
   - 단순히 "없으니 `NOT_APPLIED`"라고 응답하면 **이전 TCP/UDS 버퍼에 지연 도착한 요청이 나중에 실행될 수 있다.**
   - 따라서 브리지 플러그인은 반드시 다음 **펜싱(Fencing) 절차**를 메인 스레드에서 원자 수행한다:
     1. 해당 `operationId`를 발행한 이전 `clientSessionId`/`sessionEpoch` 연결을 즉시 종료·차단(또는 현재 활성 세션의 `minAcceptedEpoch`를 영속 상향해 구 세션 패킷을 영구 거절).
     2. 메인 스레드 동기 콜백(`callSyncMethod`) 안에서 다시 한 번 `bridge-ledger`와 `inFlightOperations`를 확인.
     3. 여전히 미실행이면 `bridge-ledger`에 **`TOMBSTONED(operationId, outcome=NOT_APPLIED, causalSeq=++seq)`를 영속 기록 + `fsync`** 한다. (이후 어떤 경로로 같은 `operationId`가 뒤늦게 도착해도 원장 검사에서 영구 거절되므로 **지연 적용이 수학적으로 불가능**해진다!)
     4. 이 툼스톤 기록을 근거로 `ClosedWrite(processing="CLOSED", outcome="NOT_APPLIED", causalSeq, closedAt, closureEvidence)`를 발급한다.
4. **서버 크래시 후 재시작 시 미완료 WAL `IN_PROGRESS` 엔트리 발견**:
   - 이전 서버 JVM이 종료되었으므로 메인 스레드 큐의 지연 적용은 더 이상 일어날 수 없다(`processing: "CLOSED"`).
   - 그러나 `setType()` 및 `.mca` 반영 여부는 알 수 없으므로, 재기동 복원 시 해당 `operationId`를 **`CLOSED(outcome="UNKNOWN", ownershipEvidence=없음)`** 으로 원장에 확정한다.
   - 이 경우 `ADR-0008` 절차(종결 기록 `C_i` → 종결 이후 `readWithEvidence()` → `releaseQuarantine()`)로 **세계 격리는 안전하게 해제**할 수 있지만, `outcome === "UNKNOWN"`이고 소유권이 없으므로 **해당 좌표는 복구 후보에서 영구 제외(`OWNERSHIP_UNPROVEN`)** 된다.
5. **증명 불가 시 영속 격리 유지 (제한 명문화)**:
   - 서버 미응답, `serverInstanceId`/`worldUid` 불일치, `bridge-ledger` 손상/초기화, `bridgeSecret` 불일치, 구 세션 차단 실패 시 `resolve()`는 반드시 `{ operationId, processing: "UNKNOWN", outcome: "UNKNOWN" }`을 반환한다.
   - **현재 블록이 `minecraft:air`이거나 기대 블록과 일치한다는 사실, TCP/UDS 연결 종료, 30초 경과, 서비스 재시작만으로는 절대 `CLOSED`를 선언하거나 격리를 해제하지 않는다.**

### 7.3 `ADR-0008` 인과 순서 결합

- 브리지 플러그인은 영속 단조 카운터 `causalSeq` (`1, 2, 3, ...`, `bridge-ledger`와 함께 영속화, 서버 재시작 시 이전 최댓값 `+ 1`에서 이어감)를 유지한다.
- 모든 `ClosedWrite`는 해당 쓰기 종결(또는 툼스톤) 시점의 `causalSeq`를 포함한다.
- 모든 `readWithEvidence()`는 메인 스레드에서 `region` 전체 셀을 **단일 틱 내에서 일괄 스캔**한 뒤, 그 스캔이 실행된 시점의 `causalSeq` (`> 직전 쓰기 종결 causalSeq`)와 `adapterProvenance = HMAC(bridgeSecret, ...)`를 발급한다.
- 로컬 서비스(`ReconciliationCoordinator` + `FileJournal`)는 기존 M2 계약 그대로 `startedAfterCommitSeq >= closureCommitSeq` AND `observation.causalSeq > closure.causalSeq` AND `ClosureProofVerifier` + `ObservationProvenanceVerifier`를 검증한 뒤 단일 `releaseQuarantine()` 커밋으로 격리를 해제한다.

---

## 8. 실제 블록 소유권 및 제한된 복구 설계 (`AT-05`)

### 8.1 소유권 vs 현재 값 일치의 엄격한 분리

| 상황                                                                    | 현재 블록              | 소유권 유효 여부        | `verifyOwnership` / `RecoveryGuard` 판정                 |
| ----------------------------------------------------------------------- | ---------------------- | ----------------------- | -------------------------------------------------------- |
| 원본 작업이 `stone` 설치, 이후 무변경                                   | `minecraft:stone`      | **유효 (`true`)**       | 복구 허용 → `minecraft:air`                              |
| 원본 작업이 `stone` 설치, 외부에서 `oak_planks`로 교체                  | `minecraft:oak_planks` | **무효 (`false`)**      | 제외 (`WORLD_CONFLICT` / `OWNERSHIP_UNPROVEN`), 쓰기 0회 |
| 원본 작업이 `stone` 설치, **외부에서 부순 뒤 다시 `stone` 설치**        | `minecraft:stone`      | **무효 (`false`)**      | **제외 (`OWNERSHIP_UNPROVEN`), 쓰기 0회**                |
| 원본 `WRITE_INTENT` 크래시 후 `CLOSED(UNKNOWN)` 확인, 현재 `stone` 존재 | `minecraft:stone`      | **증명 불가 (`false`)** | 제외 (`OWNERSHIP_UNPROVEN`), 쓰기 0회                    |
| 서버 비정상 종료 또는 오프라인 `.mca` 변경 감지 후 재시작               | `minecraft:stone`      | **이력 단절 (`false`)** | 제외 (`OWNERSHIP_UNPROVEN`), 쓰기 0회                    |

### 8.2 서버 측 소유권 원장 및 원자적 복구 실행

- **소유권 레코드 스키마 (서버 영속 원장)**:
  `{ worldUid, position: (x,y,z), sourceTaskId, sourceOperationId, blockId, ownershipEvidence (HMAC/랜덤 토큰), generationSeq, valid: boolean, invalidatedReason? }`
- **소유권 발급**: `BUILD` `apply()`가 메인 스레드에서 성공(`APPLIED`)하고 원장 `fsync`가 완료될 때만 `ownershipEvidence`를 발급한다.
- **소유권 무효화 조건**:
  1. 해당 좌표에 외부 이벤트(`BlockBreakEvent`/`BlockPlaceEvent`/폭발/피스톤 등) 발생 시 즉시 `valid = false`.
  2. 세계에 비인가 명령·타 플러그인 감지(`exclusiveEpochBroken = true`) 시 해당 세계의 **모든** 활성 소유권 레코드 `valid = false`.
  3. 서버 비정상 종료 또는 재시작 시 `shutdown-checkpoint.json`의 테스트 `r.*.mca` 해시 불일치 감지 시 해당 세계의 **모든** 활성 소유권 레코드 `valid = false`.
  4. 복구 성공(`RECOVERY` `APPLIED`)으로 `minecraft:air` 복원 완료 시 해당 소유권 레코드 소비(`valid = false`, 기복구 좌표 재복구 방지).
- **원자적 복구 실행 (`apply(..., recoveryGuard)`)**:
  - `prepareRecovery()` 단계의 `verifyOwnership()`은 **사전 선별**일 뿐이며, 실제 `RECOVERY` `apply()` 실행 시 브리지 플러그인은 메인 스레드 단일 콜백에서 ① `exclusiveEditing` 유효 ② `ownershipRecord.valid === true` ③ `(sourceTaskId, sourceOperationId, ownershipEvidence)` 일치 ④ `currentBlock === operation.before` ⑤ `operation.after === "minecraft:air"`를 **한 번에 검사하고 통과할 때만 `block.setType(Material.AIR, ...)`를 실행**한다.
  - 불일치 시 블록을 건드리지 않고 `NOT_APPLIED` (`OWNERSHIP_UNPROVEN` 또는 `WORLD_CONFLICT`)를 반환하며, `build-engine`의 `recovery-executor.ts`가 기존 계약대로 `recoveryExcluded`에 기록하고 나머지 승인 좌표를 계속 처리한다.

---

## 9. 실제 세계 식별 및 관찰 설계

### 9.1 `canonicalWorldId` 매핑 및 오접속 방어

- **식별자 구성**: `mc-paper:<serverInstanceId>:<worldUid>:<dimensionKey>`
  - `serverInstanceId`: 플러그인 최초 초기화 시 생성해 `<server>/plugins/VoxelMindBridge/server-identity.json`에 영속 저장하는 UUID v4.
  - `worldUid`: Minecraft가 `world/uid.dat`에 영속 저장하고 Paper API `World#getUID()`로 반환하는 UUID.
  - `dimensionKey`: `World#getKey().toString()` (예: `minecraft:overworld`).
  - `worldGenesisHash`: 테스트 세계 초기화 시 `<worldDir>/voxelmind-world-marker.json`에 기록하는 고유 UUID (월드 백업 복원·복제 교차 탐지 보조).
- **시나리오별 안전 동작**:

| 시나리오                                      | 식별 변화                                                         | VoxelMind 동작                                                            |
| --------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 월드 폴더 이름 변경 (`world` → `house_test`)  | `worldUid` 동일                                                   | 동일 `canonicalWorldId` 유지 (설정 매핑 일치 시 정상)                     |
| 서버 주소/포트 또는 소켓 경로 변경            | `serverInstanceId` + `worldUid` 동일                              | 설정 업데이트 후 동일 `canonicalWorldId`로 연속 운영                      |
| 정상 서버 재시작                              | 4요소 모두 동일                                                   | 동일 `canonicalWorldId`, 격리·저널 연속성 유지                            |
| 같은 이름(`world`)의 완전히 다른 새 세계 생성 | `worldUid` 다름                                                   | **핸드셰이크/호출 즉시 `FORBIDDEN` 거절** (기존 승인 적용 불가)           |
| 월드 폴더를 다른 서버에 복사                  | `serverInstanceId` 다름                                           | **즉시 `FORBIDDEN` 거절**                                                 |
| 동일 서버에 과거 월드 백업 덮어쓰기           | `shutdown-checkpoint`의 `.mca` 해시 또는 `bridgeLedgerSeq` 불일치 | **오프라인 변조 감지 → 단독 편집 연속성 단절 + 소유권 무효화 + 경고**     |
| 잘못된 서버 소켓/포트에 오접속                | `serverInstanceId`·`bridgeSecret` 불일치                          | **인증/핸드셰이크 즉시 실패 (`FORBIDDEN`/`WORLD_UNAVAILABLE`), 쓰기 0회** |

### 9.2 좌표·청크·관찰 일관성 설계

- **좌표계 및 음수 좌표**: Minecraft Java Edition 표준 정수 `(x, y, z)`, Overworld `y ∈ [-64, 319]`(`world.getMinHeight() <= y < world.getMaxHeight()`). 청크 좌표는 반드시 Java `Math.floorDiv(x, 16)`, `Math.floorDiv(z, 16)` 사용 (음수 좌표 절단 오류 방지).
- **청크 로딩 정책**: `region`이 덮는 모든 청크 `(cx, cz)`를 계산하여 메인 스레드에서 `world.isChunkLoaded(cx, cz)` 확인. 미로드 시 `world.loadChunk(cx, cz, false)`(`generate = false`로 신규 지형 생성 금지)를 시도하고, 미생성 청크거나 로드 실패 시 전체 읽기를 `WORLD_UNAVAILABLE`로 실패 처리(부분 스냅샷 금지).
- **단일 틱 일관된 `Snapshot`**: `NFR-01` 상한이 최대 4,096셀(기준 집 100셀)이므로, 메인 스레드 단일 콜백에서 전체 셀을 순회해 `(y, x, z)` 정렬 배열로 읽는 비용은 밀리초 미만(03단계 실측 검증 대상)이며, **쓰기와 완전히 직렬화된 선형화 가능한(Linearizable) 스냅샷**을 확보한다.
- **명시 공기 및 최종 재관찰**: `Material.AIR` → `"minecraft:air"`로 누락 없이 포함하며, `EVALUATING`의 전체 `BuildPlan.target` 100셀 재관찰은 실행 후 `readWithEvidence()`로 수행해 기존 일치 블록·명시 공기 20셀의 변조까지 탐지한다.

---

## 10. 권장 아키텍처 및 시퀀스 다이어그램

### 10.1 전체 컴포넌트 아키텍처

```mermaid
flowchart TD
  CLI["사용자 CLI (apps/cli)"] -->|"0700/0600 UDS NDJSON + session.token"| SVC["로컬 작업 서비스 (LocalTaskServiceHost)"]
  SVC -->|"OS flock(2)"| LOCK["@voxelmind/world-lock"]
  SVC -->|"단일 저장 조정자 / fdatasync"| JOURNAL["@voxelmind/journal-store (FileJournal)"]
  SVC --> CORE["@voxelmind/agent-core (TaskService / WorldRegistry / 예산·승인·취소)"]
  CORE --> WORLD_ENG["@voxelmind/world-engine"]
  CORE --> VOXEL_ENG["@voxelmind/voxel-engine"]
  CORE --> BUILD_ENG["@voxelmind/build-engine (동기 WriteDispatch / 평가 / 복구 / 대조)"]
  CORE --> DESIGN_ENG["@voxelmind/design-engine (M3 고정/시뮬레이션 설계)"]

  WORLD_ENG -->|"WorldPort"| MC_ADAPTER["@voxelmind/minecraft-adapter (TypeScript)"]
  BUILD_ENG -->|"WorldPort + WriteDispatch + RecoveryGuard"| MC_ADAPTER

  subgraph TRUST_BOUNDARY ["인증된 로컬 서버 통신 경계 (AF_UNIX 0600 NDJSON + 32B 토큰 / 대안: 127.0.0.1 HTTP)"]
    MC_ADAPTER <-->|"JSON-RPC v1 + HMAC 증거"| BRIDGE_IPC["VoxelMindBridge IPC 워커 (Java 21)"]
  end

  subgraph PAPER_SERVER ["격리된 로컬 Paper 1.21.x 서버 (JVM, max-players=0, nogui)"]
    BRIDGE_IPC -->|"BukkitScheduler.callSyncMethod()"| MAIN_THREAD["Paper 단일 메인 스레드"]
    MAIN_THREAD --> GUARD["단독 편집 감시 + 이벤트/명령 차단기"]
    MAIN_THREAD --> BRIDGE_LEDGER["브리지 영속 원장 (bridge-ledger.log + fsync + causalSeq)"]
    MAIN_THREAD --> CREATIVE_WORLD["격리된 Creative 평지 테스트 세계 (voxelmind_test)"]
  end
```

### 10.2 컴포넌트 책임·역할 분리

| 컴포넌트                                                                                                       | 소유 책임                                                                                                                                                                                                                                                      | 금지 책임                                                                    |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **기존 M2 엔진 (`agent-core`, `build-engine`, `world-engine`, `voxel-engine`, `journal-store`, `world-lock`)** | 작업 등록·승인·만료·`startExecution` 원자 커밋, `WRITE_INTENT`/`WRITE_RESULT` 영속 저장, 동기 `WriteDispatch` 11개 검사, 120s/10s/30s 단조 예산, 취소·정책 감시, 전체 `target` 평가, 사후 대조·격리 해제 오케스트레이션, 제한된 복구 계획·검증                 | Minecraft 프로토콜·Paper API 직접 참조 금지                                  |
| **TypeScript 어댑터 (`@voxelmind/minecraft-adapter`)**                                                         | `WorldPort` 구현, 서버 핸드셰이크(`canonicalWorldId` 일치 검증), 직렬화·비동기 연결 준비, 동기 `WriteDispatch` 내 소켓 전송, `AbortSignal`·호출 타임아웃 전파, `ClosureProofVerifier`/`ObservationProvenanceVerifier` 제공                                     | 자동 쓰기 재발행 금지, `UNKNOWN` 은폐 금지, 승인·정책 우회 금지              |
| **Paper 브리지 플러그인 (`VoxelMindBridge`)**                                                                  | 로컬 인증 IPC 리스너, 메인 스레드 단일 콜백 원자적 `read`/`apply`/`resolve`/`verifyOwnership`, `operationId` 멱등·충돌·툼스톤 영속 원장(`fsync`), 단조 `causalSeq` 및 HMAC 증거 발급, 단독 편집 감시·타 플러그인/명령/이벤트 차단, 정상 종료 `.mca` 체크포인트 | 임의 콘솔 명령 실행 금지, 자연어/LLM 처리 금지, 로컬 `FileJournal` 접근 금지 |
| **로컬 `FileJournal` vs 서버 `bridge-ledger`**                                                                 | `FileJournal`: 사용자 작업·승인·의도·격리·결과의 권위 원본 / `bridge-ledger`: 서버 측 `operationId` 실행 여부·툼스톤·소유권·`causalSeq`의 권위 원본                                                                                                            | 상호 직접 파일 접근 금지 (반드시 인증 프로토콜 경유)                         |

- **서비스 기동·종료 순서**:
  - 기동: ① Paper 서버 기동 → `VoxelMindBridge` 활성화(`server-identity`, `bridge-ledger`, `.mca` 체크포인트, 단독 편집 검증 완료 후 UDS 소켓 오픈) → ② `voxelmind service start --profile minecraft` 기동(`service.lock` → `world.lock` → `FileJournal` 재시작 복원 → 브리지 핸드셰이크로 `canonicalWorldId`·능력 검증 → CLI UDS 서버 오픈).
  - 종료: ① `voxelmind service stop` (진행 중 요청 정리 → `FileJournal` 닫기 → 브리지 연결 종료 → OS 잠금 해제) → ② Paper 서버 정상 `stop` (`VoxelMindBridge.onDisable()`에서 신규 IPC 거절 → 진행 중 메인 스레드 작업 드레인 → `world.save()` → `shutdown-checkpoint.json` `fsync` → UDS 소켓 파일 정리).

### 10.3 핵심 시퀀스 다이어그램 6종

#### (1) 정상 세계 읽기 (`readWithEvidence`)

```mermaid
sequenceDiagram
  participant Engine as "world-engine / agent-core"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Bridge as "VoxelMindBridge IPC (Java)"
  participant Main as "Paper 메인 스레드"

  Engine->>Adapter: readWithEvidence(canonicalWorldId, region, signal)
  Adapter->>Adapter: 입력·영역·연결 핸드셰이크 상태 확인
  Adapter->>Bridge: READ_REGION(requestId, worldUid, region)
  Bridge->>Main: callSyncMethod(단일 틱 스캔)
  Main->>Main: 청크 로드 확인(generate=false) 및 전체 좌표 읽기
  Main->>Main: causalSeq 획득 및 HMAC adapterProvenance 서명
  Main-->>Bridge: cells[], causalSeq, observedAt, adapterProvenance
  Bridge-->>Adapter: READ_REGION_OK
  Adapter->>Adapter: (y,x,z) 정렬, Snapshot SHA-256 계산 및 검증
  Adapter-->>Engine: ok(WorldReadWithEvidenceResult)
```

#### (2) 정상 조건부 블록 변경 (`apply` + 동기 `WriteDispatch`)

```mermaid
sequenceDiagram
  participant Exec as "build-engine (executor.ts)"
  participant Journal as "FileJournal (fsync)"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Bridge as "VoxelMindBridge (Java)"
  participant Main as "Paper 메인 스레드 + bridge-ledger"

  Exec->>Journal: append(WRITE_INTENT) + fdatasync
  Journal-->>Exec: ok(SingleUseWritePermit)
  Exec->>Adapter: apply(worldId, op, dispatch, signal)
  Adapter->>Adapter: JSON 직렬화(frameBuffer) 및 연결 준비 (비동기)
  Adapter->>Exec: dispatch(send) [동기 구간 - await 0회]
  Exec->>Exec: 11개 안전 검사 통과 + Permit 소비
  Exec->>Adapter: send() -> socket.write(frameBuffer)
  Exec-->>Adapter: ok(issued=true)
  Adapter->>Bridge: APPLY_BLOCK(opId, execId, pos, before, after)
  Bridge->>Main: callSyncMethod(원자 조건부 쓰기)
  Main->>Main: 단독편집·멱등성·before 비교 -> setType() -> ledger fsync
  Main-->>Bridge: APPLIED + causalSeq + ownershipEvidence
  Bridge-->>Adapter: APPLY_BLOCK_OK(APPLIED)
  Adapter-->>Exec: ok(WriteReceipt APPLIED)
  Exec->>Journal: append(WRITE_RESULT APPLIED) + fdatasync
```

#### (3) 전송 직전 취소 (`WriteDispatch` 차단 → `NOT_ISSUED`)

```mermaid
sequenceDiagram
  participant User as "사용자 CLI (cancel)"
  participant Exec as "build-engine (executor.ts)"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Bridge as "VoxelMindBridge (Java)"

  Exec->>Adapter: apply(worldId, op, dispatch, signal)
  Note over Adapter: 직렬화·연결 준비(비동기) 도중
  User->>Exec: cancel(taskId) -> syncGate.isCancelled = true
  Adapter->>Exec: dispatch(send) [동기 검사]
  Exec->>Exec: 취소 감지 -> Permit 폐기, send() 미호출
  Exec-->>Adapter: err(CANCELLED)
  Adapter-->>Exec: err(CANCELLED) [소켓 전송 0바이트]
  Note over Bridge: 요청 미수신 (블록 변경 0회)
  Exec->>Exec: WRITE_RESULT(NOT_ISSUED, CANCELLED) 영속 저장
```

#### (4) 응답 유실 및 `UNKNOWN` (영속 세계 격리)

```mermaid
sequenceDiagram
  participant Exec as "build-engine (executor.ts)"
  participant Journal as "FileJournal (fsync)"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Bridge as "VoxelMindBridge (Java)"

  Exec->>Journal: append(WRITE_INTENT) + fdatasync
  Exec->>Adapter: apply(worldId, op, dispatch, signal)
  Adapter->>Exec: dispatch(send) -> socket.write(frameBuffer)
  Exec-->>Adapter: ok(issued=true)
  Adapter->>Bridge: APPLY_BLOCK 전송됨
  Bridge--xAdapter: 소켓 단절 / 타임아웃 (응답 유실)
  Adapter-->>Exec: ok(WriteReceipt UNKNOWN) [자동 재발행 0회]
  Exec->>Journal: append(WRITE_RESULT UNKNOWN) + fdatasync
  Note over Journal: 세계 영속 QUARANTINED (재시작 후에도 유지)
```

#### (5) 처리 종결 확인 및 격리 해제 (`ADR-0008` 8단계)

```mermaid
sequenceDiagram
  participant Recon as "ReconciliationCoordinator"
  participant Journal as "FileJournal (fsync)"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Main as "Paper 메인 스레드 + bridge-ledger"

  Recon->>Journal: listQuarantined(canonicalWorldId)
  Recon->>Adapter: resolve(worldId, opId, signal)
  Adapter->>Main: RESOLVE_WRITE(opId) [메인 스레드 펜싱]
  alt 이미 원장에 COMMITTED
    Main-->>Adapter: ClosedWrite(CLOSED, APPLIED/NOT_APPLIED, causalSeq=S)
  else 미실행 및 미대기
    Main->>Main: 구 세션 epoch 차단 + TOMBSTONED(NOT_APPLIED, causalSeq=S) fsync
    Main-->>Adapter: ClosedWrite(CLOSED, NOT_APPLIED, causalSeq=S)
  end
  Adapter-->>Recon: ok(ClosedWrite)
  Recon->>Recon: ClosureProofVerifier(HMAC) 검증
  Recon->>Journal: recordClosureVerified(ClosedWrite) + fdatasync -> commitSeq=C_i
  Recon->>Adapter: readWithEvidence(worldId, affectedRegion) [startedAfterCommitSeq >= C_i]
  Adapter->>Main: READ_REGION -> causalSeq=S2 (S2 > S) + HMAC provenance
  Main-->>Adapter: VerifiedObservation
  Recon->>Recon: ObservationProvenanceVerifier + S2 > S 검증
  Recon->>Journal: releaseQuarantine(closed[], observations[]) + fdatasync [단일 원자 커밋]
  Journal-->>Recon: ok(released=true) -> WorldGate AVAILABLE
```

#### (6) 소유권 검증 및 제한된 복구 (`RecoveryGuard`)

```mermaid
sequenceDiagram
  participant Core as "agent-core / recovery-executor"
  participant Adapter as "MinecraftWorldAdapter (TS)"
  participant Main as "Paper 메인 스레드 + 소유권 원장"

  Core->>Adapter: verifyOwnership(worldId, sourceOp, evidence) [준비 사전 선별]
  Adapter->>Main: VERIFY_OWNERSHIP(sourceOpId, pos, evidence)
  Main-->>Adapter: ok(owned=true)
  Note over Core: 별도 RECOVERY 계획 저장 + 명시적 복구 사용자 승인
  Core->>Adapter: apply(worldId, recoveryOp, dispatch, signal, recoveryGuard)
  Adapter->>Main: APPLY_BLOCK(op, recoveryGuard) [메인 스레드 원자 검사]
  alt 단독편집 유지 + 소유권 valid + current==before
    Main->>Main: setType(AIR) + 소유권 소비 + ledger fsync
    Main-->>Adapter: APPLIED
  else 외부 동일 값 재배치 / 소유권 무효 / current!=before
    Main->>Main: 블록 무변경 + ledger(NOT_APPLIED) fsync
    Main-->>Adapter: err(OWNERSHIP_UNPROVEN 또는 WORLD_CONFLICT)
  end
  Adapter-->>Core: 결과 반환 (제외 좌표는 recoveryExcluded 기록 후 다음 좌표 진행)
```

---

## 11. 서버 통신 및 보안 설계

상세 프로토콜 규격은 [ADR-0011](adr/0011-minecraft-bridge-protocol.md)(**제안**)에 기록한다.

### 11.1 통신 방식 비교

| 평가 항목          | **1순위: 로컬 UDS (`AF_UNIX`) + NDJSON**                                        | 2순위(대안): Loopback HTTP (`127.0.0.1`)                            | WebSocket (`127.0.0.1`)     | 직접 TCP (`127.0.0.1`)                | 게임 프로토콜 / RCON    |
| ------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------- | ------------------------------------- | ----------------------- |
| 구현 복잡도        | 낮음~중간 (JDK 21 `ServerSocketChannel(UNIX)` + Node `node:net`, M2 IPC 재사용) | 낮음 (JDK 21 `jdk.httpserver` + Node `http`)                        | 높음 (외부 라이브러리 필요) | 중간 (프레이밍 직접 구현 + 포트 노출) | 불가 (안전 계약 미충족) |
| 외부 의존성        | **Java 0개, Node 0개**                                                          | **Java 0개, Node 0개**                                              | Java/Node 외부 의존성 필요  | Java 0개, Node 0개                    | 외부 봇/RCON 패키지     |
| 로컬 OS 격리       | **최상 (`0700` 디렉터리 + `0600` 소켓, 타 OS 사용자 접근 차단)**                | 보통 (동일 호스트 타 로컬 사용자가 포트 연결 시도 가능 → 토큰 필수) | 보통                        | 보통                                  | 최하 (RCON 평문)        |
| 요청/응답 상관관계 | `requestId` + 단일 요청 직렬화/맵                                               | HTTP 요청/응답 내장                                                 | 프레임 `requestId`          | `requestId`                           | RCON ID 불안정          |
| 인증               | OS 파일 권한 + 32B CSPRNG `bridge.token` + HMAC 서명                            | 32B CSPRNG Bearer 토큰 + HMAC                                       | 핸드셰이크 토큰             | 토큰 + HMAC                           | 평문 비밀번호           |
| 요청 크기 제한     | 프레임 최대 `256 KiB` 엄격 강제 (초과 시 즉시 연결 종료)                        | `Content-Length` `256 KiB` 강제                                     | 프레임 제한 필요            | 프레임 제한 필요                      | 1,446B 제약             |
| 메시지 형식 검증   | 닫힌 JSON 스키마(미지 필드 거절, 타입 엄격 검사)                                | 동일                                                                | 동일                        | 동일                                  | 비구조화 문자열         |
| 타임아웃/연결 종료 | 소켓 타임아웃 + 즉시 `UNKNOWN` 분류 + 구 세션 epoch 차단                        | HTTP 타임아웃 + 연결 드롭 `UNKNOWN` + 세션 epoch                    | 핑/퐁·재연결 복잡           | 동일                                  | 불명확                  |
| 프로토콜 버전      | 핸드셰이크 `protocolVersion: "mc-bridge-v1"` 협상                               | `X-Bridge-Protocol: mc-bridge-v1`                                   | 서브프로토콜                | 핸드셰이크                            | 고정                    |
| 민감정보 보호      | `bridge.token`·`bridge.secret` 파일 `0600`, 로그·저널·CLI 출력 마스킹           | 동일 (Authorization 헤더 로그 제외)                                 | 동일                        | 동일                                  | 평문 노출 위험          |

### 11.2 보안 불변조건

1. **외부 네트워크 포트 개방 금지**: Paper 게임 포트는 `server-ip=127.0.0.1`, `max-players=0`, `enable-rcon=false`, `enable-query=false`. 브리지 통신은 기본 `AF_UNIX`(`0600`)이며, HTTP 대안 선택 시에도 반드시 `127.0.0.1`만 바인딩(`0.0.0.0` 설정 시 기동 자체를 거부).
2. **임의 명령 실행 경로 0개**: 브리지 프로토콜 메서드는 오직 `bridge.handshake`, `bridge.health`, `world.readRegion`, `world.applyBlock`, `world.resolveWrite`, `world.verifyOwnership` 6개뿐이며, 콘솔 명령·스크립트 실행·임의 NBT·엔티티 조작 엔드포인트를 절대 만들지 않는다.
3. **기존 승인·정책 우회 불가**: 브리지 어댑터는 오직 `apps/cli` 로컬 작업 서비스 조립부에서만 주입되며, `TaskService`·승인·`build-engine` 정책 검증·`WriteDispatch` 없이 CLI나 외부에서 직접 쓰기를 호출할 수 없다.
4. **비밀정보 관리**: `bridge.token`(인증용)과 `bridge.secret`(증거 HMAC 검증용)은 플러그인 초기화 시 `0600` 파일로 생성하고 `.gitignore`로 저장소 유입을 차단하며, `TaskAuditLogger`의 `secretValuesToRedact`에 실시간 등록해 모든 로그·오류에서 마스킹한다.

---

## 12. 패키지 및 저장소 구조 제안 (이번 단계 미생성)

기존 TypeScript 모노레포(pnpm + Turborepo)와 Java Gradle 모듈의 빌드 도구를 깨끗이 분리해 M2 테스트 환경과 캐시를 전혀 오염시키지 않는 구조를 제안한다.

```text
voxelmind/
├── apps/
│   └── cli/                              # (기존) --profile minecraft 조립부만 M3 08단계에서 확장
├── packages/
│   ├── shared/                           # (기존 보존) 공개 계약 불변
│   ├── ... (기존 M2 9개 패키지 보존)
│   └── minecraft-adapter/                # (M3 07단계 구현 — 기존 빈 디렉터리 활용)
│       ├── package.json                  # @voxelmind/minecraft-adapter (deps: @voxelmind/shared만)
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts                  # 공개 API: MinecraftWorldAdapter, 검증기 팩토리, 설정 타입
│       │   ├── protocol.ts               # mc-bridge-v1 닫힌 스키마 및 검증기
│       │   ├── transport.ts              # AF_UNIX NDJSON (및 선택적 127.0.0.1 HTTP) 전송 계층
│       │   ├── evidence.ts               # HMAC ClosureProofVerifier / ObservationProvenanceVerifier
│       │   ├── world-identity.ts         # canonicalWorldId <-> (serverInstanceId, worldUid, dimensionKey)
│       │   └── adapter.ts                # WorldPort 구현 (동기 WriteDispatch 전송 경계 포함)
│       └── test/
│           ├── unit/                     # 모의 브리지 소켓 서버 대상 단위·장애 주입 테스트 (pnpm test 포함)
│           └── integration/              # 실제 Paper 서버 대상 적합성·E2E 테스트 (opt-in 스크립트 분리)
├── integrations/
│   └── minecraft-paper-plugin/           # (M3 03단계 신규 — pnpm 워크스페이스 외부 독립 Gradle 프로젝트)
│       ├── gradlew / gradlew.bat / gradle/wrapper/
│       ├── settings.gradle.kts
│       ├── build.gradle.kts              # Java 21 toolchain, compileOnly paper-api, 외부 런타임 의존성 0
│       └── src/
│           ├── main/java/dev/voxelmind/bridge/
│           │   ├── VoxelMindBridgePlugin.java
│           │   ├── ipc/                  # AF_UNIX NDJSON 서버, 인증, 프레임 제한
│           │   ├── world/                # 메인 스레드 관찰·원자 조건부 쓰기·블록 정규화
│           │   ├── ledger/               # bridge-ledger.log(fsync), 툼스톤, causalSeq, HMAC 서명
│           │   ├── ownership/            # 영속 소유권 원장, 단독 편집 감시, .mca 체크포인트
│           │   └── security/             # 이벤트/명령/타 플러그인 차단 리스너
│           ├── main/resources/paper-plugin.yml
│           └── test/java/...             # JUnit 5 단위 테스트 (원장/체크섬/HMAC/펜싱)
├── docs/
│   ├── M3_TECHNICAL_REVIEW.md            # (이 문서)
│   ├── M3_PLAN.md                        # M3 12단계 구현 계획
│   ├── MINECRAFT_DEV_SETUP.md            # (M3 02단계 작성 예정) 로컬 Paper 테스트 서버 수동 준비·실행 가이드
│   └── adr/0009~0011-*.md                # M3 제안 ADR
└── .local-mc-test/                       # (.gitignore 제외!) 로컬 Paper JAR, eula.txt, 테스트 월드, 비밀 토큰 격리
```

- **pnpm / Turborepo 통합 원칙**:
  - `pnpm-workspace.yaml`은 기존 `apps/*`, `packages/*`를 유지하므로 `integrations/minecraft-paper-plugin/`은 `pnpm build`/`pnpm test`의 기본 실행에 영향을 주지 않는다.
  - `@voxelmind/minecraft-adapter`의 **단위·프로토콜·장애 주입 테스트**는 가짜 로컬 UDS 브리지 서버를 사용해 실제 Paper 서버 없이도 루트 `pnpm test`에서 항상 실행·통과한다.
  - 실제 Paper 서버가 필요한 **실제 통합 테스트**는 전용 환경 변수(예: `VOXELMIND_REAL_MC_TEST=1`) 및 전용 스크립트(`pnpm test:minecraft-real`)로 분리하여 기존 M2 회귀 테스트(`pnpm test`)가 서버 없이도 100% 결정론적으로 통과하도록 보존한다.
- **Git 제외 추가 예정 (M3 02단계)**: `.local-mc-test/`, `integrations/minecraft-paper-plugin/.gradle/`, `integrations/minecraft-paper-plugin/build/`, `bridge.token`, `bridge.secret`, `server-identity.json`, `*.mca` (기존 `.gitignore`에 이미 `*.jar`, `eula.txt`, `/world/`, `/logs/`, `/backups/` 포함 확인됨).

---

## 13. 실제 적합성 테스트 계획 (`@voxelmind/test-support` 연계)

기존 `packages/test-support/src/conformance.ts`의 `WORLD_PORT_CONFORMANCE_CASES`(5건) 및 `JOURNAL_QUARANTINE_CONFORMANCE_CASES`(3건)를 기반으로, 실제 Minecraft 어댑터가 통과해야 할 적합성 테스트를 **모의 브리지(단위/결정론) 증명 항목**과 **실제 Paper 서버 필수 실증 항목**으로 분리한다.

| #   | 테스트 범주                                | 검증 내용                                                                                                             | 모의 브리지 검증 (CI/기본 `pnpm test`) | 실제 Paper 서버 필수 실증 (`M3 03~10`)                    |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| 1   | 블록·좌표 정규화                           | `minecraft:stone`/`oak_planks`/`air` 정확 매핑, `cave_air`/`void_air` 미치환, 음수 좌표·정수 검증                     | O (프로토콜 매핑)                      | **필수** (`Material#getKey()`, 음수 좌표 청크 `floorDiv`) |
| 2   | 세계 식별                                  | `serverInstanceId`+`worldUid`+`dimensionKey` 일치 검증, 타 세계/오접속 `FORBIDDEN`                                    | O (핸드셰이크 검증)                    | **필수** (월드 이름 변경·재시작·복사본 거절)              |
| 3   | 일반 블록·공기 읽기                        | 영역 전체 누락·중복 0건, 정식 SHA-256 일치, `minecraft:air` 명시 포함                                                 | O                                      | **필수** (100셀 기준 집 초기/최종 스냅샷)                 |
| 4   | 청크 경계·음수 좌표 읽기                   | 4개 청크 교차 영역(`(-2,0,-2)~(2,3,2)`), 미생성 청크 `generate=false` 거절                                            | O (경계 계산)                          | **필수** (실제 Paper 청크 로드/언로드 경계)               |
| 5   | 조건부 쓰기 성공 및 `before` 불일치        | `air -> stone` `APPLIED`, 동일 좌표 재시도 `WORLD_CONFLICT` (`NOT_APPLIED`, 변경 0)                                   | O                                      | **필수** (메인 스레드 단일 틱 원자성)                     |
| 6   | 미지원 블록 거절                           | `minecraft:sand`, `water`, `tnt`, `command_block`, `BUILD`의 `after=air` 거절 (`UNSUPPORTED`, 쓰기 0)                 | O                                      | **필수** (서버 측 2차 화이트리스트 검증)                  |
| 7   | 지지 없는 고체 배치                        | `y=3` 지붕 25셀(아래 `y=2` 실내 공기) 배치 및 청크 재로드 후 유지                                                     | X (모의로는 물리 불가)                 | **필수** (실제 Paper 물리/저장 확인)                      |
| 8   | 취소와 마감 (`WriteDispatch`)              | 직렬화 중 취소·마감·정책 변경 시 `send()` 0회, 소켓 0바이트, `NOT_ISSUED`                                             | O (결정론 게이트)                      | **필수** (실제 UDS 소켓 무전송 확인)                      |
| 9   | 응답 유실·결과 불명 (`UNKNOWN`)            | `socket.write()` 직후 연결 강제 단절·타임아웃 → `UNKNOWN`, 자동 재발행 0회, 영속 격리                                 | O (소켓 드롭 주입)                     | **필수** (실제 Paper 브리지 응답 드롭·타임아웃)           |
| 10  | 지연 적용 및 `CLOSED` 증거                 | 지연 도착 패킷 차단(세션 epoch/툼스톤), `resolve()` `CLOSED` + `causalSeq` + HMAC 검증                                | O (지연 프레임 주입)                   | **필수** (실제 Paper 메인 스레드 펜싱·툼스톤)             |
| 11  | 재관찰 및 격리 해제 (`AT-10`)              | 종결 이전 시작 읽기 거절, 종결 이후 `readWithEvidence()`(`obs.causalSeq > closure.causalSeq`) + `releaseQuarantine()` | O                                      | **필수** (실제 `FileJournal` + Paper E2E)                 |
| 12  | 변경 소유권 및 동일 값 외부 편집 (`AT-05`) | `verifyOwnership` 후 외부에서 같은 `BlockId`로 파괴·재설치 시 `RecoveryGuard`가 `OWNERSHIP_UNPROVEN`으로 차단(쓰기 0) | O                                      | **필수** (실제 서버 이벤트/명령/오프라인 변조 주입)       |
| 13  | 원자적 역순 복구                           | 기준 집 80블록 역순 `air` 복원, 외부 편집 좌표만 제외 후 나머지 복구, 비공기 잔존 0                                   | O                                      | **필수** (실제 Paper 세계 블록 상태 육안/API 확인)        |
| 14  | 서버 재시작 (`SIGKILL` 포함)               | 정상 재시작(소유권·원장 연속) vs `SIGKILL` 비정상 재시작(`IN_PROGRESS` → `CLOSED(UNKNOWN)`, 소유권 단절)              | O (프로세스 재기동)                    | **필수** (실제 Paper JVM 정상 `stop` 및 `SIGKILL`)        |
| 15  | 재접속 및 잘못된 세계 거절                 | 재접속만으로 격리 해제 불가, 타 월드 교체 후 기존 승인 실행 거절(쓰기 0)                                              | O                                      | **필수** (실제 별도 테스트 월드 교체 검증)                |

---

## 14. 실제 Minecraft 성능 측정 계획 (기준 5×4×5 집 — 80블록 / 100셀)

M2 모의 환경 실측값(`executeTask` 총합 `856~875ms`, 단일 `FileJournal` `fdatasync` 중앙 `4.17ms`, WSL2 일시 디스크 스파이크 `3,072ms`)은 **참고 기준선일 뿐 실제 Minecraft 서버 성능으로 일반화하지 않는다.** 또한 실측 없이 512블록 변경이 120초 공통 예산 안에 완료된다고 가정하지 않는다.

### 14.1 측정 대상 구간 및 수집 지표

M3 11단계에서 실제 격리된 Paper 1.21.x 서버 + `FileJournal` + CLI 환경으로 기준 집(전체 목표 100셀, 실제 변경 80개, 명시 공기 20셀)을 최소 **5회 반복 측정** (단조 시계 `performance.now()`, 중앙값·평균·p95·최댓값 기록)한다.

| 측정 구간                             | 포함 비용                                                                                         | 예산 기준                     | 주요 병목 관찰 포인트                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| 1. 초기 세계 관찰 (`OBSERVING`)       | UDS/HTTP 왕복 + Paper 메인 스레드 100셀 스캔 + SHA-256                                            | 호출 ≤ 10초                   | 청크 로드 완료 상태 vs 최초 로드 지연                                                |
| 2. 실행 전 재검증 (`REVALIDATING`)    | `startExecution` `fdatasync` + 전체 100셀 재관찰 + 정책 재검증                                    | 공통 120초 포함 (호출 ≤ 10초) | 틱 대기(최대 50ms/tick) 편차                                                         |
| 3. `WRITE_INTENT` 영속 저장 (×80)     | 로컬 `FileJournal` `fdatasync` × 80                                                               | 공통 120초 포함               | WSL2 호스트 디스크 `fdatasync` 지연 스파이크                                         |
| 4. 실제 블록 변경 (×80)               | UDS 전송 + Paper 메인 스레드 스케줄링(틱 경계) + `Block#setType()` + 서버 `bridge-ledger` `fsync` | 호출 ≤ 10초, 공통 120초 포함  | **틱당 1작업 직렬화 시 최소 `80 × 50ms = 4,000ms` 가능** + 서버 측 `fsync` × 80 지연 |
| 5. 서버 응답 수신 (×80)               | 응답 직렬화·UDS 수신·`WriteReceipt` 검증                                                          | 위와 합산                     | 직렬화/HMAC 오버헤드                                                                 |
| 6. `WRITE_RESULT` 영속 저장 (×80)     | 로컬 `FileJournal` `fdatasync` × 80                                                               | 공통 120초 포함               | 로컬 `FileJournal` + 서버 `bridge-ledger` 이중 `fsync` 총합 (총 240회 `fsync`!)      |
| 7. 전체 최종 재관찰 (`EVALUATING`)    | `readWithEvidence()` 100셀 스캔 + 출처/SHA-256 검증                                               | 호출 ≤ 10초, 공통 120초 포함  | 실행 후 청크 일관성                                                                  |
| 8. 결과 평가 및 `COMPLETED` 커밋      | `compareTargetAgainstSnapshot` + `SUMMARY`/`PHASE_CHANGED` `fdatasync`                            | 공통 120초 포함               | 순수 CPU + 2회 `fdatasync`                                                           |
| 9. 제한된 역순 복구 (`RECOVERY` ×80)  | `prepareRecovery`(`verifyOwnership` ×80) + 복구 실행 80블록 + 80셀 최종 재관찰                    | 실행 공통 120초               | `verifyOwnership` 일괄 vs 단건 왕복 지연                                             |
| 10. 읽기 전용 사후 대조 (`reconcile`) | `resolve()` + `readWithEvidence()` + `RECONCILIATION` `fdatasync`                                 | 대조 30초 / 호출 10초         | 다중 격리 원인 시 예산 충분성                                                        |

### 14.2 예상 리스크 및 실제 지원 규모 확정 기준

- **핵심 예상 병목**:
  1. **Paper 20 TPS(50ms/tick) 경계**: 순차 실행(`ADR-0003`)에서 매 블록이 다음 서버 틱을 기다릴 경우 80블록 = `~4.0초`, 512블록 = `~25.6초`의 순수 틱 대기 발생.
  2. **이중 `fsync` 누적 (로컬 `FileJournal` 2회 + 서버 `bridge-ledger` 1회 = 블록당 3회 `fsync`)**: WSL2 `ext4` 기준 `fsync` 1회 중앙 `4.2ms` 가정 시 80블록 = `240 × 4.2ms ≈ 1.0초`이나, WSL2 호스트 디스크 스파이크(M2에서 2초 이상 스파이크 관측) 발생 시 변동폭 확대.
- **지원 규모 확정 규칙 (M3 11단계)**:
  - 80블록 기준 집 실행 p95가 **120초의 50%(60초) 이하**이고 개별 호출 최댓값이 **10초 미만**이면 기준 집 규모 PASS.
  - 512블록 지원 여부는 80블록 실측치의 단순 외삽으로 확정하지 않고, 별도 대규모 실측(또는 정책 기본값 하향 조정 권고)으로 결정해 문서화한다.

---

## 15. 기술 실증이 필요한 항목 및 현재 미확인 사항

### 15.1 M3 02~03단계에서 반드시 실증해야 하는 항목 (Go/No-Go 게이트)

1. **Paper `1.21.x` + Java 21 헤드리스 기동 및 안정성**: WSL2 `ext4` 환경에서 `nogui` 서버 기동 시간, 메모리 점유, 정상 `stop` / `SIGKILL` 동작.
2. **JDK 21 `ServerSocketChannel(StandardProtocolFamily.UNIX)` ↔ Node.js 24 `node:net` UDS 상호운용성**: WSL2 `ext4`에서 `0600` 권한 설정, 107B `sun_path`, 프레임 절단/강제 단절 시 즉시 EOF 감지 실증.
3. **메인 스레드 `callSyncMethod()` 지연 및 `Block#setType(material, false/true)` 실증**: `minecraft:stone`·`minecraft:oak_planks` 무지지 배치(특히 `y=3` 지붕 25셀) 시 물리 이상 없음, 청크 저장(`.mca`) 후 재기동 시 블록 보존, 관찰용 클라이언트 동기화 여부.
4. **단독 편집 감시 및 `.mca` 체크포인트 실증**: 정상 `stop` 시 `world.save()` 완료 후 `r.*.mca` 해시 안정성(서버가 종료 직전 비동기 I/O로 `.mca`를 추가로 바꾸지 않는지 검증 필수!).
5. **이중 `fsync` + 20 TPS 틱 대기 실측**: 80블록 순차 실행 시 실제 소요 시간과 WSL2 스파이크 빈도.

### 15.2 현재 확인할 수 없는 사항 (추측 금지)

- M3 02단계 시점 PaperMC Downloads API가 제공하는 `1.21.x` 최신 정확한 빌드 번호 및 SHA-256 해시.
- Paper `onDisable()` 내부에서 `world.save()` 호출 후 모든 지역 파일(`.mca`) 플러시가 완료되는 정확한 시점(플러그인 종료 후 서버가 마지막 청크를 저장한다면 체크포인트 해시 시점을 `ServerLoadEvent`/별도 월드 스냅샷 해시 또는 Region 파일 대신 월드 내부 테스트 영역 블록 해시 대조로 조정해야 함 — **03단계 핵심 PoC 포인트!**).
- Paper `paper-api`(GPLv3) 기반 플러그인 배포 시 저장소 라이선스 정책에 대한 개발자 최종 결정(Paper GPLv3 격리 vs Fabric Apache-2.0 전환).
- 실제 WSL2 하드웨어에서 Paper JVM + 로컬 서비스 동시 실행 시 80블록·512블록 실제 소요 시간.
