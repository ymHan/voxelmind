# VoxelMind M3 로컬 격리 Minecraft (Paper) 개발 환경 가이드

- 대상 단계: M3 02/12 — 격리된 Minecraft 테스트 환경 구축
- 작성일: 2026-12-21
- 기준 문서: [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md), [M3_PLAN.md](M3_PLAN.md), [ADR-0009](adr/0009-minecraft-platform-and-adapter.md), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)

> **안전 및 법적 경계 고지**
>
> - 이 가이드의 테스트 서버는 저장소 루트 아래 Git 제외 디렉터리 `.local-mc-test/`에서만 실행하며, **기존 사용자의 Windows/Linux Minecraft 월드(`saves/` 등)에 절대 접근하거나 수정하지 않습니다.**
> - Minecraft 전용 서버 실행에는 Mojang/Microsoft의 **Minecraft EULA**([https://www.minecraft.net/en-us/eula](https://www.minecraft.net/en-us/eula))에 대한 **개발자 본인의 직접 확인 및 동의**가 필수입니다. 자동화 스크립트나 에이전트가 대신 `eula=true`를 기록하지 않습니다.
> - Paper `1.21.11`은 PaperMC Fill v3 API 기준 `support.status = "UNSUPPORTED"`(`end: "2026-06-15"`, 상위 보안 백포트 종료) 상태이나 `build 133`(`channel: "STABLE"`)이 공식 다운로드 가능하며, **외부 네트워크에 절대 노출하지 않는 로컬 루프백 격리 테스트 전용**으로만 사용합니다.

---

## 1. 실행 환경 및 고정 버전

| 항목                   | 확정 기준                                                                     | 확인 근거 (2026-12-21)                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 운영체제               | Linux WSL2 Ubuntu 24.04.5 LTS (`ext4` 파일시스템)                             | `6.18.58.1-microsoft-standard-WSL2 x86_64`, 여유 디스크 `920 GiB`, 여유 메모리 `13 GiB`                         |
| Node.js / pnpm         | Node.js `v24.13.1`, pnpm `12.21.0`                                            | 기존 M2 TypeScript 워크스페이스 기준                                                                            |
| Minecraft Java Edition | **`1.21.11`**                                                                 | PaperMC Fill v3 API 확인                                                                                        |
| Paper 서버 배포판      | **Paper `1.21.11` Build `133`** (`channel: "STABLE"`, `2026-12-12T19:24:53Z`) | `https://fill.papermc.io/v3/projects/paper/versions/1.21.11/builds/latest`                                      |
| Paper 서버 JAR         | `paper-1.21.11-133.jar` (`54,844,192` bytes)                                  | 공식 SHA-256: `2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1`                                |
| Paper API 좌표         | `io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT` (`compileOnly`)            | 공식 저장소: `https://repo.papermc.io/repository/maven-public/` (최신 스냅샷 `1.21.11-R0.1-20261212.192922-92`) |
| JDK                    | **OpenJDK 21** (`21.0.13.1`, `JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64`)  | Paper `1.21.11` 공식 최소 요구 `java.version.minimum = 21`                                                      |
| Java 빌드 도구         | **Gradle Wrapper `8.14.3`** (`Kotlin DSL`, 전역 Gradle 설치 불필요)           | `gradle-wrapper.jar` SHA-256 `7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172`                 |
| 플러그인 이름 / 버전   | `VoxelMindBridge` `0.1.0` (`paper-plugin.yml`, `api-version: "1.21.11"`)      | 독립 모듈 `integrations/minecraft-paper-plugin/`                                                                |

---

## 2. 격리 디렉터리 구조 (Git 제외)

모든 서버 바이너리·설정·로그·월드 데이터·향후 브리지 비밀 파일은 저장소 루트의 `.local-mc-test/` 아래에 격리되며 `.gitignore`와 `.prettierignore`에서 완전히 제외되어 있습니다.

```text
.local-mc-test/                 # Git 제외 (기존 사용자 월드와 완전 분리)
├── server/
│   ├── paper-1.21.11-133.jar   # 공식 Paper 서버 JAR (SHA-256 검증 필수)
│   ├── server.properties       # 로컬 루프백 격리 설정
│   ├── eula.txt                # 개발자가 EULA 확인 후 직접 동의
│   ├── plugins/
│   │   └── voxelmind-bridge-0.1.0.jar
│   ├── logs/
│   └── world/                  # 테스트 전용 Superflat Creative 월드
├── runtime/                    # 향후 M3 03단계 UDS 소켓·토큰용 (권한 0700)
└── data/                       # 향후 M3 04~06단계 브리지 원장·식별자용 (권한 0700)
```

---

## 3. Java 플러그인(`VoxelMindBridge`) 빌드

저장소 루트에서 아래 명령으로 독립 Gradle Wrapper를 실행합니다. (`pnpm` 워크스페이스와 완전히 분리되어 있습니다.)

```bash
cd integrations/minecraft-paper-plugin
./gradlew --version --no-daemon
./gradlew clean build --no-daemon
```

생성된 플러그인 JAR 경로:

```text
integrations/minecraft-paper-plugin/build/libs/voxelmind-bridge-0.1.0.jar
```

생성물 확인(descriptor·메인 클래스·Java 21 바이트코드·Paper API 미번들링):

```bash
jar tf build/libs/voxelmind-bridge-0.1.0.jar
unzip -p build/libs/voxelmind-bridge-0.1.0.jar paper-plugin.yml
javap -cp build/libs/voxelmind-bridge-0.1.0.jar -v dev.voxelmind.bridge.VoxelMindBridgePlugin | grep "major version"
```

---

## 4. 공식 Paper 서버 다운로드 및 SHA-256 무결성 검증

> **사용자 승인 필요**: 서버 JAR 다운로드는 사용자가 명시적으로 허용했거나 직접 실행할 때만 수행합니다. PaperMC Fill v3 API 정책([https://docs.papermc.io/misc/downloads-service/](https://docs.papermc.io/misc/downloads-service/))에 따라 반드시 프로젝트 식별이 포함된 사용자 정의 `User-Agent` 헤더를 전송합니다. 비공식 미러는 사용하지 않습니다.

```bash
# 저장소 루트에서 실행
mkdir -p .local-mc-test/server/plugins .local-mc-test/runtime .local-mc-test/data
chmod 700 .local-mc-test/runtime .local-mc-test/data

curl -fL \
  -H "User-Agent: VoxelMind/0.1.0 (local-dev; https://docs.papermc.io/misc/downloads-service/)" \
  "https://fill-data.papermc.io/v1/objects/2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1/paper-1.21.11-133.jar" \
  -o .local-mc-test/server/paper-1.21.11-133.jar

# 공식 SHA-256 무결성 검증 (반드시 OK 출력 확인; 불일치 시 즉시 삭제하고 실행 금지)
echo "2b1e11c038d4ea44d7932c3bbd00c41b120f7e5b7824dd008fdc4dd18e5e8db1  .local-mc-test/server/paper-1.21.11-133.jar" \
  | sha256sum -c -
```

---

## 5. 로컬 격리 `server.properties` 구성

### 5.1 기본 모드: 로컬 헤드리스 격리 테스트 서버 (권장)

- **`server-ip=127.0.0.1`**: 외부 네트워크 인터페이스 공개를 차단하고 로컬 루프백에만 바인딩합니다.
- **`enable-rcon=false`, `enable-query=false`, `enable-command-block=false`**: 원격 관리·명령 블록 경로를 비활성화합니다.
- **플레이어 접속 차단 다중 방어**: `max-players=0`만으로 접속 차단이 100% 보장된다고 가정하지 않고, **`online-mode=true`(인증 유지 기본값) + `white-list=true` + `enforce-whitelist=true` + 빈 `whitelist.json` + `max-players=0`** 을 함께 적용합니다.
- **포트 충돌 방지**: 기본 `server-port=25565` 사용 전 `ss -tln | grep :25565`로 충돌이 없는지 확인합니다(충돌 시 `25566` 등 미사용 로컬 포트로 변경).

```bash
cat <<'EOF' > .local-mc-test/server/server.properties
server-ip=127.0.0.1
server-port=25565
online-mode=true
white-list=true
enforce-whitelist=true
max-players=0
enable-rcon=false
enable-query=false
enable-command-block=false
gamemode=creative
force-gamemode=true
difficulty=peaceful
level-name=world
level-type=minecraft\:flat
generate-structures=false
spawn-protection=0
pvp=false
allow-flight=true
allow-nether=false
spawn-monsters=false
spawn-animals=false
spawn-npcs=false
view-distance=4
simulation-distance=4
motd=VoxelMind M3 Isolated Local Test Server
EOF
```

### 5.2 향후 선택 모드: 실제 플레이어 관찰자(Spectator) 접속 모드

추후 개발자가 Windows Minecraft 클라이언트로 건축 결과를 눈으로 관찰하고 싶을 때만 별도로 적용하며, **단독 편집 안전성 테스트 시에는 기본 격리 모드(`white-list=true`, `max-players=0`)로 되돌려야 합니다.**

- `online-mode=true` 유지 (Mojang/Microsoft 정품 계정 인증 유지 — 인증 비활성화를 기본값으로 삼지 않음)
- `white-list=true`, `enforce-whitelist=true` 유지 후 개발자 본인 계정 1개만 화이트리스트에 등록
- `max-players=1`, `gamemode=spectator`, `force-gamemode=true`로 설정해 관찰 전용(블록 편집 불가)으로 제한

---

## 6. 플러그인 배치 및 Minecraft EULA 직접 동의

### 6.1 `VoxelMindBridge` 플러그인 배치

```bash
cp integrations/minecraft-paper-plugin/build/libs/voxelmind-bridge-0.1.0.jar \
   .local-mc-test/server/plugins/
```

### 6.2 최초 기동(EULA 미동의 중단 확인) 및 개발자 직접 EULA 동의

1. 먼저 EULA 파일이 없는 상태에서 서버를 실행해 정상적으로 `eula.txt`가 생성되고 서버가 안전하게 중단되는지 확인합니다.

```bash
cd .local-mc-test/server
java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
```

2. 공식 Minecraft EULA 전문을 직접 읽고 검토합니다:
   - [https://www.minecraft.net/en-us/eula](https://www.minecraft.net/en-us/eula)
3. 동의하는 경우에만 개발자가 직접 `.local-mc-test/server/eula.txt`를 열어 `eula=false`를 `eula=true`로 수정합니다.

```text
# 파일 위치: <repo>/.local-mc-test/server/eula.txt
eula=true
```

---

## 7. 서버 시작, 정상 종료 및 로그 확인

### 7.1 합리적인 JVM 메모리로 서버 시작

WSL2 여유 메모리(`13 GiB`) 대비 가볍고 안정적인 기본 힙으로 **`-Xms512M -Xmx1G`** (필요 시 최대 `-Xmx2G`)를 사용합니다.

```bash
cd .local-mc-test/server
java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
```

### 7.2 정상 기동 및 플러그인 로딩 확인 로그

`.local-mc-test/server/logs/latest.log` 또는 콘솔에서 다음을 확인합니다:

- `Done (7.505s)! For help, type "help"` — Creative Superflat 테스트 월드(`world`) 생성 및 서버 준비 완료 (재기동 시 기존 월드 로드 약 `0.24s` / 전체 약 `7.2s`)
- `[VoxelMindBridge] STARTING name=VoxelMindBridge version=0.1.0 server=Paper serverVersion=1.21.11-133-55000b1 (MC: 1.21.11) minecraftVersion=1.21.11 java=21.0.13.1+2-1-24.04.1-Ubuntu`
- `[VoxelMindBridge] ENABLED name=VoxelMindBridge version=0.1.0 mode=bootstrap-only minecraftVersion=1.21.11 javaMajor=21 unexpectedPlugins=0 worldMutations=0 ipc=disabled`
- 읽기 전용 콘솔 `plugins` 명령 확인: `Server Plugins (1): Paper Plugins: - VoxelMindBridge`
- 로컬 바인딩 확인(다른 터미널): `ss -tln | grep 25565` → `[::ffff:127.0.0.1]:25565` (또는 `127.0.0.1:25565`) 루프백만 수신 (`0.0.0.0` 또는 `:::` 미노출, `25575` RCON 미수신)
- 참고: 오프라인 격리 환경에서는 Paper의 선택적 버전 조회(`PaperVersionFetcher`)나 `authlib` 공개키 조회가 실패 로그를 남길 수 있으며, `generator-settings={}` 기본 Superflat 생성 시 `No key layers in MapLike[{}]` 로그가 1회 출력되지만 `level.dat`에는 표준 Superflat(`minecraft:flat`, `bedrock`/`dirt`/`grass_block`)과 `GameType=1 (CREATIVE)`이 정상 생성됩니다.

### 7.3 서버 정상 종료 및 잔존 프로세스 확인

서버 콘솔에 `stop`을 입력합니다.

- `[VoxelMindBridge] DISABLED name=VoxelMindBridge version=0.1.0 state=CLEAN_SHUTDOWN` 확인
- `Closing Server` / 프로세스 종료 코드 `0` 확인
- 잔존 프로세스·포트 확인:
  ```bash
  ps aux | grep -iE 'paper-1\.21\.11|VoxelMindBridge' | grep -v grep || echo "clean"
  ss -tln | grep -E ':(25565|25575)\b' || echo "clean"
  ```

### 7.4 테스트 월드 초기화 절차

테스트 월드를 완전히 새로 만들고 싶을 때는 **서버가 완전히 종료된 상태**에서 `.local-mc-test/server/world/`만 삭제한 뒤 재기동합니다(기존 사용자 월드에는 영향 없음).

```bash
rm -rf .local-mc-test/server/world
```

---

## 8. 문제 해결 가이드

| 증상 / 로그 코드                                                   | 원인                                                                 | 조치 방법                                                                                                                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `You need to agree to the EULA in order to run the server.`        | `.local-mc-test/server/eula.txt` 미동의                              | 공식 EULA 확인 후 개발자가 직접 `eula=true` 설정                                                                                                                              |
| `[VoxelMindBridge] INIT_FAILED code=UNSUPPORTED_JAVA_VERSION`      | Java 21 이외 JVM으로 기동                                            | `java -version` 확인 후 OpenJDK 21(`JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64`) 사용                                                                                       |
| `[VoxelMindBridge] INIT_FAILED code=UNSUPPORTED_MINECRAFT_VERSION` | `1.21.11` 이외 Paper 서버에 배치                                     | Paper `1.21.11` Build `133` 사용 여부 확인                                                                                                                                    |
| `[VoxelMindBridge] INIT_FAILED code=INVALID_CONFIG`                | `plugins/VoxelMindBridge/bridge-bootstrap.properties` 오타·미지원 키 | 허용 모드(`bootstrap-only`/`read-only`/`conditional-write`/`bridge-v1`/`poc-03`) 및 해당 모드별 필수/금지 키([README](../integrations/minecraft-paper-plugin/README.md)) 확인 |
| `[VoxelMindBridge] ISOLATION_WARNING` 또는 `UNEXPECTED_PLUGINS`    | `.local-mc-test/server/plugins/`에 타 플러그인 존재                  | 격리 테스트 서버에서 `VoxelMindBridge` 외 플러그인 제거                                                                                                                       |
| `FAILED TO BIND TO PORT`                                           | `127.0.0.1:25565` 이미 사용 중                                       | `ss -tln` 확인 후 기존 프로세스 정리 또는 `server.properties`의 `server-port` 변경                                                                                            |
| `sha256sum: WARNING: 1 computed checksum did NOT match`            | 다운로드 손상 또는 위변조                                            | 해당 JAR 즉시 삭제 후 공식 Fill v3 URL에서 재다운로드                                                                                                                         |

---

## 9. 기존 사용자 월드 및 외부 접속 보호 원칙

1. `.local-mc-test/`는 저장소 루트 내부의 격리 경로이며 Windows `%APPDATA%\.minecraft\saves` 또는 Linux `~/.minecraft`를 절대 참조하지 않습니다.
2. Windows 방화벽 변경, WSL 포트 포워딩, `0.0.0.0` 바인딩, RCON 활성화를 수행하지 않습니다.
3. `.local-mc-test/`, `*.jar`(공식 `gradle-wrapper.jar` 예외), `eula.txt`, `server.properties`, `*.mca`, `bridge.token`, `bridge.secret`, `write-approval.token`, `server-identity.json`, `minecraft-config.local.json`, `*.mc-config.json`은 모두 `.gitignore`로 차단됩니다.
4. M3 09단계의 최초 기준 집 실증 월드(`.local-mc-test/build-09/`)는 보존 대상이며, M3 10단계 장애·복구 실증은 `.local-mc-test/fault-10/`(포트 `25576~25586`), M3 11단계 성능 벤치마크는 `.local-mc-test/benchmark-11/`(포트 `25590~25593`), M3 12단계 최종 CLI 통합 데모는 `.local-mc-test/final-12/`(포트 `25595`) 격리 디렉터리에서만 수행합니다. 전체 CLI 실행 절차는 [M3_CLI_DEMO.md](M3_CLI_DEMO.md)를 참고하세요.

---

## 10. VoxelMind CLI (`--profile minecraft`) 연결 안내 (M3 08단계)

격리된 Paper `1.21.11` Build `133` 서버를 `mode=bridge-v1`로 기동한 뒤, 비밀값이 없는 템플릿 [docs/examples/minecraft-config.example.json](examples/minecraft-config.example.json)을 `0700` 디렉터리에 복사해 `0600` 권한으로 설정하고 로컬 작업 서비스를 연결합니다.

```bash
pnpm voxelmind service start \
  --profile minecraft \
  --config <0600 설정파일 경로> \
  --data-dir <로컬 저널 데이터 경로> \
  --runtime-dir <로컬 IPC 런타임 경로>
```

상세 3터미널 절차 및 검증 결과는 [M3_CLI_INTEGRATION_VERIFICATION.md](M3_CLI_INTEGRATION_VERIFICATION.md)와 [CLI.md](CLI.md)를 참고하세요.

---

## 11. M3 09단계 기준 집 데모 월드(`.local-mc-test/build-09/`) 및 안전 관찰 안내

실제 Paper `1.21.11` Build `133`에서 5×4×5 기준 집(80블록 배치 · 명시 공기 20셀 · 전체 100셀 일치 · 재시작 영속 보존)을 자동 건축한 대표 데모 월드는 `.local-mc-test/build-09/server/build09_world/`(`127.0.0.1:25573`)에 보존되어 있습니다. 원본 실증 세계의 단독 편집 보호(`max-players=0`, `white-list=true`, `online-mode=true`)를 해제하지 않고 별도 관찰 전용 복제본(`gamemode=spectator`)으로 직접 확인하는 절차는 [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md)를 참고하세요.
