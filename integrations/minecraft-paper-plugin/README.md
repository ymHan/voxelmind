# VoxelMindBridge (Paper 1.21.11 독립 Java 플러그인 모듈)

`integrations/minecraft-paper-plugin`은 VoxelMind M3에서 격리된 로컬 Minecraft Java Edition(**Paper `1.21.11`**) 서버에 로드되는 독립 Gradle(Java 21) 플러그인 모듈입니다.

기존 TypeScript/pnpm 모노레포(`packages/*`, `apps/*`)와는 의도적으로 완전히 분리되어 있으며, 루트 `pnpm build`/`pnpm test`에 영향을 주지 않습니다.

## 현재 구현 범위 (M3 02/12 — 최소 부트스트랩)

- **포함된 기능**:
  - `paper-plugin.yml` (`name: VoxelMindBridge`, `api-version: "1.21.11"`, `main: dev.voxelmind.bridge.VoxelMindBridgePlugin`)
  - `onEnable()` / `onDisable()` 구조화 라이프사이클 로그 (`STARTING`, `ENABLED`, `INIT_FAILED`, `DISABLED`)
  - Java 21 및 Minecraft `1.21.11` 런타임 버전 검증 및 미지원 버전 안전 중단(`disablePlugin`)
  - 선택적 설정 파일(`plugins/VoxelMindBridge/bridge-bootstrap.properties`) 닫힌 키·값 검증
  - 격리 테스트 서버 내 비인가 타 플러그인 감지(`warn` / `fail` 정책)
  - JUnit 5 단위 테스트 (`VoxelMindBridgePluginTest`, 6건)
- **의도적 제외 (M3 03~06단계 대상)**:
  - 브리지 IPC / Unix Domain Socket 생성
  - 블록 읽기·조건부 쓰기 API
  - 서버 원장(`bridge-ledger`)·종결 펜싱·소유권·복구 기능
  - 임의 명령 실행 및 외부 네트워크 통신
  - 본 부트스트랩 플러그인은 세계 블록을 단 1개도 변경하지 않습니다.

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

상세한 로컬 Paper 테스트 서버 준비 및 EULA 직접 동의 절차는 [docs/MINECRAFT_DEV_SETUP.md](../../docs/MINECRAFT_DEV_SETUP.md), 실제 Paper `1.21.11` Build `133` 서버 로딩·재시작·장애 주입 검증 결과(`M3 02/12 PASS`)는 [docs/M3_ENVIRONMENT_VERIFICATION.md](../../docs/M3_ENVIRONMENT_VERIFICATION.md)를 참고하세요.
