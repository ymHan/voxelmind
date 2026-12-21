# VoxelMind M3 02/12 격리된 Minecraft 테스트 환경 검증 보고서

- 최종 판정: **M3 02/12 `PASS`** (독립 작업 A 및 실제 Paper 서버 검증 작업 B 전항목 충족)
- M3 03단계 진입 판정: **`GO`** (브리지 통신 및 안전 경계 기술 실증 PoC 진행 가능; `ADR-0009~0011`은 계획대로 03단계 PoC 완료 전까지 `제안` 상태 유지)
- 작성일: 2026-12-21
- 기준선 커밋(HEAD): `35b0621` 이후 M3 02 A 작업 커밋 기준(기존 M2 10개 패키지 · 83개 파일 · 385건 100% 보존)
- 관련 문서: [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_PLAN.md](M3_PLAN.md), [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md), [integrations/minecraft-paper-plugin/README.md](../integrations/minecraft-paper-plugin/README.md)

---

## 1. 실제 WSL2 및 개발 환경 검사 결과 (2026-12-21)

| 항목                       | 실측 결과                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| 운영체제 / 커널            | Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`), Ubuntu 24.04.5 LTS                           |
| Node.js / pnpm             | Node.js `v24.13.1`, pnpm `12.21.0`                                                                    |
| Java / Javac / `JAVA_HOME` | `openjdk version "21.0.13.1"` (`2026-11-17`), `javac 21.0.13.1`, `/usr/lib/jvm/java-21-openjdk-amd64` |
| Gradle Wrapper             | 공식 **Gradle `8.14.3`** (`Kotlin DSL`, `distributionSha256Sum`·`gradle-wrapper.jar` SHA-256 OK)      |
| 메모리 / 저장 공간         | 메모리 `15 GiB` (여유 `13 GiB`, Swap `4.0 GiB`) / `ext4` `1007 GiB` (여유 `920 GiB`, `4%` 사용)       |
| 기존 프로세스 / 포트 충돌  | 착수 전·종료 후 모두 Minecraft/Paper 프로세스 `0건`, TCP `25565`/`25575` 리스너 `0건`                 |

---

## 2. 공식 Paper 서버 다운로드, 무결성 및 EULA 확인

| 항목                        | 확정·실측 값                                                                                                                     | 판정      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Minecraft / Paper 버전      | Minecraft **`1.21.11`**, Paper Build **`133`** (`channel: "STABLE"`, `2026-12-12T19:24:53Z`, `55000b1`)                          | **PASS**  |
| PaperMC 지원 상태 (Fill v3) | `support.status = "UNSUPPORTED"` (`end: "2026-06-15"`), `java.version.minimum = 21` (로컬 격리 테스트 전용)                      | 확인 완료 |
| 공식 다운로드 URL           | `https://fill-data.papermc.io/v1/objects/2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1/paper-1.21.11-133.jar` | 공식 경로 |
| 다운로드 일시 및 위치       | `2026-12-21T10:13:04+09:00`, `.local-mc-test/server/paper-1.21.11-133.jar` (Git 제외)                                            | **PASS**  |
| 파일 크기 검증              | 기대 `54,844,192` bytes / 실측 `54,844,192` bytes                                                                                | **일치**  |
| SHA-256 검증                | `2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1` (`sha256sum -c`: `OK`)                                        | **일치**  |
| `paper-api` Maven 좌표      | `io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT` (`compileOnly`, 스냅샷 `20261212.192922-92`)                                  | **PASS**  |
| EULA 동의 확인              | 1차 기동 시 `eula=false` 생성·안전 중단 확인 후, 사용자가 직접 `.local-mc-test/server/eula.txt`를 `eula=true`로 수정 확인        | **PASS**  |

---

## 3. 실제 Paper 서버 기동, 월드 생성 및 `VoxelMindBridge` 로딩 검증

### 3.1 최초 정상 기동 (Boot 1) 및 재기동 (Boot 2)

| 검증 항목                    | Boot 1 (최초 기동 · 월드 생성)                                                                                                                                             | Boot 2 (재기동 · 기존 월드 재로딩)                                                         | 판정     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------- |
| 실행 명령                    | `java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui`                                                                                                                  | 동일                                                                                       | **PASS** |
| 서버 버전 로그               | `Paper version 1.21.11-133-ver/1.21.11@55000b1 ... (Implementing API version 1.21.11-R0.1-SNAPSHOT)`                                                                       | 동일                                                                                       | **PASS** |
| 기본 게임 모드               | `Default game type: CREATIVE` (`world/level.dat` NBT `GameType = 1` 확인)                                                                                                  | 동일                                                                                       | **PASS** |
| Superflat 테스트 월드        | `No existing world data, creating new world`, `Done preparing level "world" (0.985s)` (`level.dat` NBT `minecraft:flat`, `bedrock`/`dirt`/`grass_block` 확인)              | 기존 `world` 로드 (`Done preparing level "world" (0.241s)`, `Prepared spawn area in 1 ms`) | **PASS** |
| 서버 준비 완료               | `Done (7.505s)! For help, type "help"`                                                                                                                                     | `Done (7.200s)! For help, type "help"`                                                     | **PASS** |
| `VoxelMindBridge` 발견·로딩  | `Paper plugins (1): - VoxelMindBridge (0.1.0)`, `Loading server plugin VoxelMindBridge v0.1.0`                                                                             | 동일                                                                                       | **PASS** |
| `VoxelMindBridge` `onEnable` | `[VoxelMindBridge] ENABLED name=VoxelMindBridge version=0.1.0 mode=bootstrap-only minecraftVersion=1.21.11 javaMajor=21 unexpectedPlugins=0 worldMutations=0 ipc=disabled` | 동일 (클래스 로딩·API 오류·예외 0건)                                                       | **PASS** |
| 콘솔 `plugins` / `version`   | `Server Plugins (1): Paper Plugins: - VoxelMindBridge`                                                                                                                     | 동일                                                                                       | **PASS** |
| `stop` 및 `onDisable`        | `Disabling VoxelMindBridge v0.1.0`, `[VoxelMindBridge] DISABLED name=VoxelMindBridge version=0.1.0 state=CLEAN_SHUTDOWN`, 모든 청크 저장 완료, `exit=0`                    | 동일 (`exit=0`)                                                                            | **PASS** |
| 종료 후 포트·프로세스·잠금   | 리스닝 소켓 `0건`, 잔존 프로세스 `0건`, `world/session.lock` `flock(LOCK_EX\|LOCK_NB)` 해제 확인                                                                           | 동일                                                                                       | **PASS** |

### 3.2 네트워크 격리 실측

- **기동 중 `ss -tln` 실측**: `LISTEN 0 4096 [::ffff:127.0.0.1]:25565 *:*` — 로컬 루프백(`127.0.0.1:25565`)만 수신, `0.0.0.0`·`:::` 외부 인터페이스 노출 **0건**, RCON(`25575`)·Query 비활성화 확인.
- **접속 차단 설정**: `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `whitelist.json`=`[]`, `max-players=0`, `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`.

---

## 4. 장애 및 격리 검증 결과

| #   | 시나리오                             | 검증 방식                                                                         | 확인된 실제 동작                                                                                           | 판정     |
| --- | ------------------------------------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------- |
| 1   | EULA 미동의 중단                     | `eula.txt` 미존재 최초 기동                                                       | `eula=false` 생성, `You need to agree to the EULA...` 출력 후 월드 생성·바인딩 없이 즉시 종료 (`exit=0`)   | **PASS** |
| 2   | 포트 충돌 (`127.0.0.1:25565`)        | 임시 로컬 TCP 리스너가 `25565` 점유 중 Paper 기동                                 | `FAILED TO BIND TO PORT` 출력 후 안전 종료 (`exit=0`), 기존 리스너 무영향                                  | **PASS** |
| 3   | 잘못된 플러그인 설정                 | `plugins/VoxelMindBridge/bridge-bootstrap.properties`에 `unknownOption=true` 주입 | `INIT_FAILED code=INVALID_CONFIG` → `Disabling VoxelMindBridge v0.1.0` → `state=AFTER_INIT_FAILURE`        | **PASS** |
| 4   | 비인가 플러그인 감지 (`warn` 기본값) | 자체 컴파일 테스트 fixture(`DummyTestFixture`) 배치 후 Paper 기동                 | `ISOLATION_WARNING Unexpected non-VoxelMind plugins detected ...: DummyTestFixture`, `unexpectedPlugins=1` | **PASS** |
| 5   | 비인가 플러그인 안전 중단 (`fail`)   | `DummyTestFixture` + `unexpectedPluginPolicy=fail` 주입 후 Paper 기동             | `INIT_FAILED code=UNEXPECTED_PLUGINS` → `Disabling VoxelMindBridge v0.1.0` → `state=AFTER_INIT_FAILURE`    | **PASS** |
| 6   | 지원되지 않는 Java/MC 버전 감지      | `VoxelMindBridgePluginTest` 단위 검증 (Java `17`/`25`, MC `1.21.8`/공백)          | `UNSUPPORTED_JAVA_VERSION`, `UNSUPPORTED_MINECRAFT_VERSION` 정확 반환                                      | **PASS** |
| 7   | 반복 기동·종료 및 최종 정리          | Boot 1 + Boot 2 + 4회 장애 주입 후 테스트 fixture·임시 설정 삭제                  | `plugins/`에 `voxelmind-bridge-0.1.0.jar`만 유지, 잔존 프로세스 `0건`, 잔존 포트 `0건`                     | **PASS** |

---

## 5. 독립 Java 빌드 및 기존 M2 전체 회귀 검증 결과

| 검증 명령                                                                     | 결과     | 세부 내용                                                                                                |
| ----------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `cd integrations/minecraft-paper-plugin && ./gradlew clean build --no-daemon` | **PASS** | Java 21 (`major version: 65`), `-Xlint:all -Werror` 경고 0, JAR Paper API 미번들링, JUnit 5 **6/6** 통과 |
| `TURBO_FORCE=true pnpm build`                                                 | **PASS** | 10/10 패키지 성공, `0 cached`                                                                            |
| `TURBO_FORCE=true pnpm typecheck`                                             | **PASS** | 10/10 패키지 성공, `0 cached`                                                                            |
| `pnpm lint`                                                                   | **PASS** | 오류·경고 0건                                                                                            |
| `TURBO_FORCE=true pnpm test`                                                  | **PASS** | **10개 TypeScript 패키지 · 83개 테스트 파일 · 385건 통과** (`0 cached`, 실패 0, skip 0)                  |
| `pnpm format:check`                                                           | **PASS** | 전체 파일 Prettier 일치                                                                                  |
| `pnpm voxelmind --version` / `--help`                                         | **PASS** | 기존 시뮬레이션 CLI 무회귀 확인                                                                          |
| `git check-ignore` / `git diff --check` / `git status --short`                | **PASS** | `.local-mc-test/`·서버 JAR·월드·`eula.txt`·`.gradle/`·`build/` 완전 제외, 민감정보 유입 0건              |

---

## 6. 후속 단계(M3 03/12) 인계 범위

- 본 M3 02/12 단계에서는 **브리지 IPC/UDS 통신, 블록 읽기·쓰기, 소유권/종결 원장, `@voxelmind/minecraft-adapter`를 의도적으로 구현하지 않았다.**
- M3 02/12 완료 조건 전항목이 충족되었으므로 **M3 03/12(‘서버 통신 및 안전 경계 기술 실증 PoC’)** 진입을 **`GO`** 로 판정한다.
- [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)은 계획대로 M3 03단계 PoC 통과 이후 `채택` 승격을 검토한다.
