# ADR-0009: 실제 Minecraft 플랫폼, 서버 배포판 및 어댑터 방식 (`Q-01`)

- 상태: **채택** (M3 02~03단계 실제 Paper `1.21.11` Build `133` 기술 실증 통과 — 검토·채택일: 2026-12-21; 제품 `WorldPort` 어댑터·원장 구현은 M3 04~07단계 대상)
- 작성일: 2026-12-21 / 채택일: 2026-12-21
- 적용 범위: M3 실제 Minecraft Java Edition 연동 환경(`Q-01`), 서버 측 브리지 확장, `@voxelmind/minecraft-adapter`, 초기 블록 매핑 및 최소 권한 정책
- 연결: [ROADMAP.md](../ROADMAP.md), [REQUIREMENTS.md](../REQUIREMENTS.md), [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md), [M3_TECHNICAL_REVIEW.md](../M3_TECHNICAL_REVIEW.md), [ADR-0001](0001-monorepo-typescript.md), [ADR-0002](0002-provider-world-boundaries.md), [ADR-0003](0003-single-process-execution.md), [ADR-0010](0010-minecraft-write-safety-and-ownership.md), [ADR-0011](0011-minecraft-bridge-protocol.md)

## 맥락

[REQUIREMENTS.md](../REQUIREMENTS.md) `Q-01`과 [ROADMAP.md](../ROADMAP.md) M3는 실제 Minecraft Java Edition 연동을 시작하기 전에 **Minecraft 버전, 서버 배포판, JDK 및 빌드 도구, 어댑터 구현 방식, 허용 블록 매핑, 지지 없는 고체 배치 지원 여부, 최소 권한 요구사항**을 ADR로 확정할 것을 요구한다.

2026-12-21 공식 문서 조사 결과:

1. Mojang의 최신 Minecraft: Java Edition은 연도 기반 버전(`26.1~26.4`)으로 전환되었으며 **Java 25**를 요구한다.
2. Minecraft `1.21.x` 계열은 **Java 21**을 요구하며, 현재 개발 환경(Linux WSL2 Ubuntu 24.04.5 LTS)에는 `OpenJDK 21.0.13.1`이 이미 설치되어 있다.
3. [ADR-0001](0001-monorepo-typescript.md)~[ADR-0003](0003-single-process-execution.md) 및 [ADR-0005](0005-durable-start-world-quarantine.md)·[ADR-0008](0008-observation-and-closure-evidence.md)는 TypeScript 모노레포의 단일 로컬 작업 서비스가 `WorldPort` 경계로 세계를 제어하고, 원자적 조건부 쓰기 또는 검증된 단독 편집, 무지지 비활성 고체 배치, 서버 처리 종결(`CLOSED`) 증거, 소유권 기반 제한 복구를 충족할 것을 요구한다.

## 제안하는 선택

### 1. 분리형 아키텍처 채택 (후보 E)

**Paper 서버 + 전용 경량 Java 플러그인(`VoxelMindBridge`) ↔ 로컬 인증 IPC 경계 ↔ TypeScript `WorldPort` 어댑터(`@voxelmind/minecraft-adapter`)** 구조를 1순위 기준으로 제안한다.

- 기존 M2 핵심 엔진(`shared`, `world-engine`, `voxel-engine`, `build-engine`, `design-engine`, `journal-store`, `world-lock`, `agent-core`)과 CLI/로컬 서비스 구조는 그대로 보존한다.
- `packages/minecraft-adapter`는 `@voxelmind/shared`와 Node.js 24 내장 모듈에만 의존하며, Minecraft 서버 내부 API를 직접 참조하지 않는다.
- 서버 측 확장은 `integrations/minecraft-paper-plugin/`에 독립 Gradle 프로젝트로 격리해 pnpm/Turborepo 빌드·테스트와 분리한다.

### 2. 플랫폼, 버전, JDK 및 빌드 도구

| 항목                    | 제안 기준                                                                                                                                 | 근거                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 게임 에디션             | **Minecraft: Java Edition**                                                                                                               | 초기 목표([REQUIREMENTS.md](../REQUIREMENTS.md) §1) 및 공식 서버 확장 생태계                                                                                             |
| 게임 버전               | **`1.21.x` 안정 빌드 1개 고정** (권장 후보: `1.21.4` 또는 `1.21.11`, M3 02단계에서 PaperMC Downloads API로 정확한 빌드 번호·SHA-256 고정) | 호스트 기설치 **Java 21**과 즉시 호환되며 API·문서가 성숙함. 로컬 격리 테스트 전용이므로 최신 `26.x`의 Java 25 전환 부담을 초기 실증에 강제하지 않음                     |
| 서버 배포판             | **Paper** (단일 메인 스레드 표준 배포판; 멀티리전 Folia 제외)                                                                             | 안정적인 `paper-api`, `BukkitScheduler#callSyncMethod()` 단일 메인 스레드 직렬화, `World#getUID()`, `Material#getKey()`, 헤드리스 `nogui` 실행                           |
| JDK 버전                | **OpenJDK 21** (현재 호스트 `21.0.13.1` 확인됨)                                                                                           | 추가 JDK 설치 없이 즉시 개발·실행 가능                                                                                                                                   |
| Java 빌드 도구          | **Gradle `8.14` (Kotlin DSL) + Gradle Wrapper (`./gradlew`)**                                                                             | Gradle 공식 호환성 매트릭스상 Java 21 툴체인·실행 모두 지원; 전역 Gradle 설치 불필요; 공식 PaperMC Maven 저장소(`https://repo.papermc.io/repository/maven-public/`) 사용 |
| 외부 Java 런타임 의존성 | **0개 목표** (`compileOnly("io.papermc.paper:paper-api:...")` + JDK 21 표준 라이브러리 + Paper 런타임 내장 Gson만 사용)                   | 배포 JAR 경량화, 공급망 위험 최소화                                                                                                                                      |

### 3. 테스트 월드 구성, 블록 매핑 및 허용 기능

- **격리 테스트 월드**: 로컬 전용 헤드리스 Paper 서버(`server-ip=127.0.0.1`, `nogui`), 단일 Superflat Creative 테스트 세계(`voxelmind_test`, Overworld, `level-type=minecraft:flat`, `difficulty=peaceful`, `max-players=0`, `online-mode=false`, `enable-rcon=false`, `enable-command-block=false`, `randomTickSpeed=0`, `doFireTick=false`, `mobGriefing=false`, `tntExplodes=false`). 별도 Minecraft 유료 계정이나 봇 접속이 불필요하다.
- **초기 블록 허용 목록 및 API 매핑 (기준 5×4×5 작은 집 일치)**:
  - `BUILD` 쓰기 허용:
    - `minecraft:stone` ↔ `org.bukkit.Material.STONE`
    - `minecraft:oak_planks` ↔ `org.bukkit.Material.OAK_PLANKS`
  - 읽기·목표 상태 검사·제한된 `RECOVERY` 복원 전용:
    - `minecraft:air` ↔ `org.bukkit.Material.AIR`
  - **공기 변종 비치환 규칙**: `minecraft:cave_air` (`Material.CAVE_AIR`), `minecraft:void_air` (`Material.VOID_AIR`)는 `minecraft:air`로 임의 치환하지 않고 `Material#getKey().toString()` 그대로 반환한다.
  - **`applyPhysics` 실증 반영 (2026-12-21, [M3_BRIDGE_POC.md](../M3_BRIDGE_POC.md))**: Paper `1.21.11` Build `133` 실증에서 `stone`·`oak_planks` 무지지 배치(`y=3`)는 `applyPhysics=false`와 `true` 모두 18틱 및 재시작 이후 동일하게 보존됨을 확인했다. Paper Javadoc의 `applyPhysics=false` 주의 권고를 존중해 M3 비활성 고체 배치 기본값은 표준 `applyPhysics=true`로 정하되 허용 블록을 비활성 고체로 엄격 제한한다.
  - **비허용 블록**: 중력(`sand`, `gravel`, `*_concrete_powder`), 유체(`water`, `lava`), 레드스톤, 컨테이너, 블록 엔티티, 명령 블록은 읽기 시 namespaced ID 정규화만 허용하고 쓰기 시 서버·어댑터 양측에서 `UNSUPPORTED`로 거절한다.
- **`WorldCapabilities` 선언 기준** (M3 03단계 PoC 통과 후 활성화):
  - `conditionalWrite: true` (메인 스레드 원자 비교·변경 실증 시)
  - `exclusiveEditing: true` (격리 세계·타 플러그인 0개·이벤트/명령 차단·체크포인트 무결성 유지 시; 무결성 훼손 시 즉시 `false`로 강등)
  - `placementWithoutSupport: true` (`Block#setType`으로 지지 없는 `y=3` 지붕 25셀 배치·청크 저장 보존 실증 시)
  - `readableBlocks`: `["minecraft:air", "minecraft:stone", "minecraft:oak_planks"]` (읽기 자체는 임의 블록의 정규화 ID 반환 가능, 정책상 초기 허용 읽기·쓰기 집합 준수)
  - `writableBlocks`: `["minecraft:stone", "minecraft:oak_planks"]` (`minecraft:air`는 `RECOVERY` 전용)

### 4. 최소 권한 및 보안 원칙

- 서버 콘솔 OP 권한, RCON(`enable-rcon=false`), 명령 블록(`enable-command-block=false`), 임의 셸/명령 실행 엔드포인트를 모두 배제한다.
- 브리지 플러그인은 허용된 단일 세계·허용 영역·허용 블록(`stone`, `oak_planks`, 복구 한정 `air`)에 대한 6개 고정 연산(`handshake`, `health`, `readRegion`, `applyBlock`, `resolveWrite`, `verifyOwnership`)만 노출한다.
- 기존 `TaskService`·명시적 사용자 승인·`build-engine` 정책 검증·`WriteDispatch`를 우회하는 변경 경로를 금지한다.

## 검토한 대안

1. **Mineflayer 기반 Node.js/TS 봇 (후보 B) — 기각**
   - `bot.placeBlock(referenceBlock, faceVector)`는 인접 기준 블록·사거리·시야·장착 아이템을 요구하므로 기준 집의 **지지 없는 고체 배치(`placementWithoutSupport`)** 를 네이티브로 충족할 수 없다.
   - 클라이언트 읽기 후 패킷 송신은 원자적 조건부 쓰기가 아니며, TCP 단절 시 서버 처리 종결(`CLOSED`) 증거와 동일 `BlockId` 외부 편집 탐지용 소유권 원장을 제공할 수 없다.
   - `/setblock` 채팅 명령으로 우회하면 OP 권한이 필요하고 `SECURITY.md` 최소 권한 및 프로토콜 경계 원칙에 위배된다.
2. **RCON 기반 명령 실행 (후보 D) — 기각**
   - 평문 TCP 인증, ~1,446B 페이로드 제한, **OP 레벨 4 전권** 요구로 최소 권한 원칙을 위반한다.
   - 임의 좌표의 블록 ID를 읽어 스냅샷을 구성하는 네이티브 명령이 없으며, 원자적 소유권 검증과 `CLOSED` 종결 증거를 제공할 수 없다.
3. **Paper 단독 Java 플러그인 일체형 (후보 A) — 기각**
   - 기존 M2 TypeScript 핵심 엔진·저널·잠금·CLI를 Java로 중복 구현해야 하므로 [ADR-0001](0001-monorepo-typescript.md)~[ADR-0003](0003-single-process-execution.md)에 정면 배치된다.
4. **Fabric 서버 모드 + TS 어댑터 (후보 C) — 2순위 대안(보류)**
   - `MinecraftServer#execute()` 메인 스레드 원자 실행과 `Apache-2.0` 라이선스(Fabric Loader/API/Loom)가 강점이다.
   - 다만 `fabric-loom` 매핑과 Minecraft 마이너 패치마다의 내부 클래스/Fabric API 추격 비용이 Paper API 대비 높다. **Paper 플러그인의 GPLv3 라이선스 분리가 프로젝트 정책상 수용 불가하다고 개발자가 판단하는 경우**, 동일한 브리지 프로토콜([ADR-0011](0011-minecraft-bridge-protocol.md))을 유지한 채 서버 측 확장만 Fabric 모드로 교체할 수 있다.
5. **Minecraft `26.1.x` + Paper + Java 25 — 버전 대안**
   - PaperMC의 최신 보안 백포트 대상이나 현재 호스트에 Java 25가 미설치되어 있다. M3는 로컬 격리 테스트 세계가 목표이므로 `1.21.x` + Java 21로 진입하되, 개발자가 JDK 25 설치를 원할 경우 동일 설계로 `26.1.x` 선택이 가능하다.

## 결과 및 트레이드오프

- **장점**:
  - 기존 M2 10개 패키지·385개 테스트·안전 계약(`WriteDispatch`, `FileJournal`, `WorldLock`, `ADR-0008`)을 무변경 보존한다.
  - 플레이어/봇·Microsoft 계정·외부 네트워크 없이 로컬 헤드리스 환경에서 결정론적 자동화 테스트가 가능하다.
  - Java 21이 이미 설치되어 있어 M3 02단계 진입 마찰이 가장 낮다.
- **비용 및 주의사항**:
  - **라이선스 경계 검토 필요**: Paper 서버 및 `paper-api`는 **GPLv3**이다. VoxelMind 루트 저장소는 `Apache-2.0`이며 Paper 서버 JAR는 배포하지 않지만, `integrations/minecraft-paper-plugin/`은 `paper-api`에 링크되므로 해당 플러그인 디렉터리의 라이선스 표기(GPLv3 분리 또는 Fabric Apache-2.0 선택)에 대한 개발자 결정이 필요하다. TypeScript 어댑터(`@voxelmind/minecraft-adapter`)와 핵심 패키지는 독립 IPC 프로토콜로 통신하므로 `Apache-2.0`을 유지할 수 있다.
  - Paper `1.21.x`는 최신 릴리스(`26.x`) 대비 upstream 보안 패치가 중단(EOL)될 수 있으므로, 반드시 **외부 포트 비공개 로컬 격리 테스트 전용**으로만 사용한다.
  - 실제 서버 JAR 다운로드 및 `eula.txt` 동의는 자동화하지 않으며 개발자가 직접 수행한다.

## 기술 실증 결과 및 남은 구현 범위 (2026-12-21 업데이트)

1. **실증 완료 ([M3_ENVIRONMENT_VERIFICATION.md](../M3_ENVIRONMENT_VERIFICATION.md), [M3_BRIDGE_POC.md](../M3_BRIDGE_POC.md))**: Paper `1.21.11` Build `133` 헤드리스 기동·`VoxelMindBridge` 로딩(Java 21 + Gradle Wrapper `8.14.3`), `Block#setType` 무지지 `stone`/`oak_planks` 배치 및 재시작 영속 보존, `Material#getKey()`·`World#getUID()`·`getMinHeight()`(`-64`)·`getMaxHeight()`(`320`) 확인.
2. **후속 구현·검증 대상 (미완성 — 완료로 간주하지 않음)**: `@voxelmind/minecraft-adapter` 제품 패키지(M3 07단계), `apps/cli` `--profile minecraft` 통합(M3 08단계), 기준 집 80블록 실제 건축·성능 측정(M3 09~11단계).

## 재검토 조건

1. 개발자가 서버 측 확장까지 `Apache-2.0` 단일 라이선스를 요구할 때 → 후보 C(Fabric `1.21.x` + 동일 브리지 프로토콜)로 전환.
2. 호스트에 Java 25를 도입하고 최신 Minecraft 릴리스(`26.x`) 지원이 필요해질 때 → `paper-api` 및 대상 서버 버전 상향.
3. 다중 스레드 리전 서버(Folia)나 원격 다중 플레이어 서버 지원이 요구될 때 → 별도 요구사항 및 ADR로 재설계.
