# VoxelMind M3 02/12 격리된 Minecraft 테스트 환경 검증 보고서

- 최종 판정: **PARTIAL (독립 작업 A 전항목 완료 · 사용자 승인·EULA 필수 작업 B 대기)**
- 작성일: 2026-12-21
- 기준선 커밋(HEAD): `35b0621b3ab1de556ecf134d10c8cad3fa23b47b` (`M3 01 Minecraft 서버 연동 기술 조사와 구현 계획 및 ADR 0009~0011 제안`)
- 관련 문서: [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_PLAN.md](M3_PLAN.md), [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md), [integrations/minecraft-paper-plugin/README.md](../integrations/minecraft-paper-plugin/README.md)

> **판정 원칙 준수**: [M3_PLAN.md](M3_PLAN.md) 및 M3 02/12 완료 조건에 따라 **실제 Paper 서버 JAR 다운로드(사용자 승인 필요), 사용자 직접 Minecraft EULA 동의, 실제 서버 기동·플러그인 로딩·장애 주입 검증이 아직 수행되지 않았으므로 전체 `PASS`로 판정하지 않고 `PARTIAL`로 기록한다.**

---

## 1. 실제 WSL2 및 개발 환경 검사 결과 (2026-12-21)

| 항목                         | 실측 결과                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 운영체제 / 커널              | Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`), Ubuntu 24.04.5 LTS (Noble Numbat)                      |
| Node.js / pnpm               | Node.js `v24.13.1`, pnpm `12.21.0`                                                                              |
| Java / Javac / `JAVA_HOME`   | `openjdk version "21.0.13.1"` (`2026-11-17`), `javac 21.0.13.1`, `JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64` |
| 전역 Gradle / Maven          | 미설치 (독립 Gradle Wrapper `8.14.3` 구성 및 검증 완료)                                                         |
| 메모리                       | 총 `15 GiB`, 사용 가능 `13 GiB`, Swap `4.0 GiB`                                                                 |
| 저장 공간                    | `/dev/sdd` (`ext4`) 총 `1007 GiB`, 여유 `920 GiB` (사용률 `4%`)                                                 |
| 기존 Java/Minecraft 프로세스 | 없음 (`0건`)                                                                                                    |
| 포트 `25565` / `25575` 점유  | 없음 (`0건`)                                                                                                    |

---

## 2. 공식 PaperMC 메타데이터 조회 결과 (읽기 전용)

PaperMC Fill v3 Downloads API(`User-Agent: VoxelMind/0.1.0 (...)`) 및 공식 PaperMC Maven 저장소에서 2026-12-21 직접 조회해 확정했다. (서버 JAR 파일 자체는 사용자 다운로드 승인 전이므로 내려받지 않았다.)

| 항목                              | 공식 조회 값                                                                                                                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 대상 Minecraft 버전               | `1.21.11`                                                                                                                        |
| Paper 지원 상태 (Fill v3)         | `support.status = "UNSUPPORTED"`, `end = "2026-06-15"` (상위 보안 백포트 종료; **로컬 격리 테스트 전용으로만 사용**)             |
| Paper 최소 Java 요구              | `java.version.minimum = 21`                                                                                                      |
| 확정 Paper 빌드 번호              | **`133`** (`channel = "STABLE"`, `time = "2026-12-12T19:24:53Z"`, commit `55000b168182ade302b22cdcd118e8d11547fb89`)             |
| 공식 파일명 및 크기               | `paper-1.21.11-133.jar` (`54,844,192` bytes)                                                                                     |
| 공식 다운로드 URL                 | `https://fill-data.papermc.io/v1/objects/2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1/paper-1.21.11-133.jar` |
| 공식 SHA-256                      | `2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1`                                                               |
| 공식 `paper-api` Maven 좌표       | `io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT` (확인 스냅샷: `1.21.11-R0.1-20261212.192922-92`)                              |
| 공식 PaperMC Maven 저장소         | `https://repo.papermc.io/repository/maven-public/`                                                                               |
| Paper / `paper-api` 원본 라이선스 | GNU GPLv3 (기여자별 일부 MIT 예외 포함, `PaperMC/Paper` `LICENSE.md`)                                                            |

---

## 3. 완료된 독립 작업 (A 항목) 검증 결과

### 3.1 `.gitignore` 및 `.prettierignore` 검증

- `git check-ignore -v`로 17개 제외 대상 경로(`.local-mc-test/server/paper.jar`, `logs/latest.log`, `world/region/r.0.0.mca`, `cache/mojang_1.21.11.jar`, `server.properties`, `eula.txt`, `bridge.token`, `bridge.secret`, `server-identity.json`, `integrations/minecraft-paper-plugin/.gradle/`, `integrations/minecraft-paper-plugin/build/libs/*.jar` 등)가 모두 차단됨을 확인.
- Java 소스, Gradle 설정, `paper-plugin.yml`, `README.md`, 공식 `gradle-wrapper.jar` (`!integrations/minecraft-paper-plugin/gradle/wrapper/gradle-wrapper.jar` 예외)가 정상 추적 가능함을 확인.

### 3.2 공식 Gradle Wrapper `8.14.3` 및 플러그인 빌드 검증

- `gradle-8.14.3-bin.zip` 공식 SHA-256 검증: `bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531` → **OK** (`gradle-wrapper.properties`에 `distributionSha256Sum` 고정).
- `integrations/minecraft-paper-plugin/gradle/wrapper/gradle-wrapper.jar` 공식 SHA-256 검증: `7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172` → **OK**.
- `./gradlew --version --no-daemon`: `Gradle 8.14.3`, `Launcher JVM: 21.0.13.1`, `Kotlin: 2.0.21`.
- `./gradlew clean build --no-daemon`: **`BUILD SUCCESSFUL`** (`-Xlint:all -Werror` 경고/오류 0건, Java 21 바이트코드 `major version: 65`).
- `jar tf build/libs/voxelmind-bridge-0.1.0.jar`: `META-INF/MANIFEST.MF`, `VoxelMindBridgePlugin*.class`, 확장된 `paper-plugin.yml`(`name: VoxelMindBridge`, `version: "0.1.0"`, `main: dev.voxelmind.bridge.VoxelMindBridgePlugin`, `api-version: "1.21.11"`)만 포함 — **Paper API 클래스 번들링 0건**.
- JUnit 5 단위 테스트 (`VoxelMindBridgePluginTest`): **6/6 통과** (Java 21/MC `1.21.11` 수락, Java 17·25 미지원 거절, MC `1.21.8`·공백 거절, 비인가 타 플러그인 탐지, 기본 설정 로드, 미지 키/잘못된 설정 거절).

### 3.3 기존 M2 TypeScript 회귀 검증

저장소 루트에서 실행한 결과는 최종 보고서 및 아래 검증 표를 따른다. (기존 10개 TypeScript 패키지, 83개 테스트 파일, 385개 테스트 100% 보존, `pnpm voxelmind --version` / `--help` 정상 동작 확인.)

---

## 4. 미검증 항목 (B 항목 — 사용자 다운로드 승인 및 직접 EULA 동의 후 실행)

| 항목                                                                                                       | 현재 상태         | 선행 요구 조건                                   |
| ---------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------ |
| `paper-1.21.11-133.jar` 실제 다운로드 및 로컬 SHA-256 비교                                                 | **미실행 (대기)** | 사용자의 Paper 서버 JAR 다운로드 명시적 승인     |
| EULA 미동의 상태 최초 기동 및 정상 중단 확인                                                               | **미실행 (대기)** | Paper JAR 다운로드 및 서버 기동 승인             |
| 사용자 직접 EULA 동의 (`.local-mc-test/server/eula.txt`)                                                   | **미동의 (대기)** | 개발자가 공식 EULA 확인 후 직접 `eula=true` 작성 |
| Paper 서버 최초 정상 기동 및 Creative Superflat 월드 생성                                                  | **미실행 (대기)** | EULA 직접 동의                                   |
| `VoxelMindBridge` 실제 서버 로딩 · `onEnable` · `onDisable` 로그                                           | **미실행 (대기)** | 서버 정상 기동                                   |
| 서버 정상 `stop` 및 잔존 프로세스/포트 확인                                                                | **미실행 (대기)** | 서버 정상 기동                                   |
| 네트워크 격리 실측(`127.0.0.1:25565` 바인딩, RCON 미수신)                                                  | **미실행 (대기)** | 서버 정상 기동                                   |
| 실제 서버 장애 주입(포트 충돌, 잘못된 설정, 비인가 테스트 fixture 플러그인, 반복 재시작, 기존 월드 재기동) | **미실행 (대기)** | 서버 정상 기동                                   |

> 위 B 항목이 모두 실증 완료될 때까지 M3 02/12 최종 판정은 **`PARTIAL`**을 유지하며, M3 03단계(브리지 통신 PoC)로 진입하지 않는다.
