# VoxelMind M3 단계별 구현 계획 (실제 Minecraft 서버 연동)

- 상태: **M3 01~12단계 전체 완료 (`PASS`) · `ADR-0009~0011` 채택 완료 · M4(`Q-02` 실제 LLM 연동) 진입 가능 (`GO`, 조건부)**
- 작성일: 2026-12-21 / 갱신일: 2026-12-22
- 기준선 커밋(HEAD): `ba82947` (`M2 12/12 PASS`, 10개 패키지 · 83개 테스트 파일 · 385건 통과)
- 상위 문서: [ROADMAP.md](ROADMAP.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md)
- 관련 제안 ADR: [ADR-0009](adr/0009-minecraft-platform-and-adapter.md) (`Q-01`), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md) (`Q-03`), [ADR-0011](adr/0011-minecraft-bridge-protocol.md) (브리지 프로토콜·펜싱)

> **안전 계약 절대 불변 원칙**
> M3의 모든 단계에서 기존 M2 안전 계약(명시적 승인 전 쓰기 0회, `startExecution` 단일 영속 커밋, 동기 `WriteDispatch`, `UNKNOWN` 자동 재발행 0회 및 영속 격리, `ADR-0008` 종결+재관찰 원자 해제, `RecoveryGuard` 소유권·동일 값 외부 편집 방어)은 **어떠한 경우에도 완화하지 않는다.** 기술 실증(PoC)이 실패하면 안전 계약을 낮추지 않고 해당 단계에서 **NO-GO(중단 및 대안 전환/재설계)** 판정한다.

---

<a id="scale"></a>

## 대규모 건축을 위한 M3 설계 기준

[M6~M12 대규모 건축 로드맵](ROADMAP.md#large-builds)을 위해 M3에서는 한 구역을 정확히 다루는 API와 측정 근거를 확보한다. 프로젝트 분할·재개는 M7에서 구현한다. 기존 01~03단계의 실증 범위와 채택 ADR은 유지한다.

- **04 세계 관찰** — 세계 절대 좌표와 양 끝 포함 영역을 사용한다. 청크는 읽기 단위이며 건물 경계와 독립적이다. 음수·원점·청크 경계를 넘는 영역을 한 번에 읽은 결과와 겹치지 않는 인접 구역으로 나눠 읽은 결과를 정지된 동일 세계에서 좌표별로 비교한다. 셀 누락·중복은 0건이어야 한다. 각 관찰의 세계·영역·시점·증거를 유지한다. 서로 다른 틱의 결과를 단일 관찰로 인증하지 않는다.
- **04~07 데이터와 전송** — 기준 집 크기나 원점에 의존하지 않는다. 4,096셀의 실제 UTF-8 응답 크기와 메인 스레드 점유 시간을 측정한다. 256 KiB를 넘으면 잘라서 성공 처리하지 않는다. 한도 내 무손실 표현 또는 명시적 실패를 검증하고 계약 변경이 필요하면 ADR에서 검토한다. 방향·모양 등 현재 BlockId로 구분할 수 없는 상태의 한계를 기록한다.
- **05~08 실행과 복구** — 청크별로 쓰기 권한을 나누지 않는다. 세계 단위 잠금·격리와 작업별 승인·원본 배치 참조를 유지한다. 인접 영역 작업도 독립된 작업·실행·배치 ID로 추적한다. 결과 불명 쓰기가 남으면 같은 세계의 다른 구역에도 새 쓰기를 발행하지 않는다.
- **09~10 통합 검증** — 기존 80블록 기준 집에 더해 경계를 가로지르는 소형 사례를 검증한다. 서로 인접한 두 작업 중 하나의 취소·재시작·복구가 다른 작업의 블록을 변경하지 않는지 확인한다. 실제 변경은 저장 계획과 명시적 승인 범위로 제한한다.
- **11~12 측정과 인계** — 동일한 셀 수에서 청크 수를 달리해 읽기 지연, 틱 점유, 전송 바이트, 메모리, 저널 증가량을 비교한다. 검증된 단일 작업 한도와 병목, 미검증 규모를 M7에 인계한다. 측정 없이 전체 궁궐의 처리량을 추정하거나 현행 한도를 올리지 않는다.

## 1. M3 전체 12단계 개요 및 의존성 흐름

```mermaid
flowchart LR
  S01["01. 기술 조사·설계 (완료)"] --> S02["02. 격리 테스트 환경 (완료)"]
  S02 --> S03["03. 통신·안전 경계 PoC (완료)"]
  S03 --> S04["04. 실제 세계 식별·관찰 (완료)"]
  S04 --> S05["05. 조건부 블록 변경 (완료)"]
  S05 --> S06["06. 쓰기 종결·소유권 증거 (완료)"]
  S06 --> S07["07. Minecraft WorldPort 어댑터 (완료)"]
  S07 --> S08["08. 작업 서비스·CLI 통합 (완료)"]
  S08 --> S09["09. 실제 기준 집 건축 (AT-01) (완료)"]
  S09 --> S10["10. 취소·장애·재시작·복구 (AT-04/05/10) (완료)"]
  S10 --> S11["11. 실제 성능 측정·지원 규모 확정 (완료)"]
  S11 --> S12["12. M3 전체 통합 검증 (PASS/GO) (완료)"]
```

---

## 2. 단계별 상세 구현 계획 (01~12단계)

### 01단계. 기술 조사 및 설계 결정

- **단계명**: 01. 실제 Minecraft 서버 연동 기술 조사, 아키텍처 설계 및 구현 계획 수립
- **목적**: 실제 Minecraft 연동 후보(A~E)를 공식 문서 기준으로 비교하고, 기존 M2 안전 계약을 보존하는 권장 아키텍처(`Q-01`, `Q-03`, 브리지 프로토콜)와 M3 전체 구현 로드맵을 확정한다.
- **선행 조건**: M2 12/12 `PASS` 및 M3 준비 `GO` ([M2_VERIFICATION.md](M2_VERIFICATION.md)), 기준 커밋 `ba82947`.
- **실제 구현 범위**: 기준선 감사, `WorldPort` 계약 감사, 공식 문서 기반 기술 조사, `docs/M3_TECHNICAL_REVIEW.md`, `docs/M3_PLAN.md`, 제안 `ADR-0009`·`0010`·`0011` 작성, 상위 문서 링크/상태 갱신, M2 전체 무캐시 회귀 검증.
- **제외 범위**: 서버 다운로드·설치·실행, EULA 동의, Java/도구 설치, 플러그인·어댑터 코드 구현, 의존성 설치, 커밋/푸시.
- **관련 패키지**: 기존 10개 패키지(회귀 검증 전용, 제품 코드 무변경).
- **신규 및 수정 예정 파일**: 신규 `docs/M3_TECHNICAL_REVIEW.md`, `docs/M3_PLAN.md`, `docs/adr/0009-minecraft-platform-and-adapter.md`, `docs/adr/0010-minecraft-write-safety-and-ownership.md`, `docs/adr/0011-minecraft-bridge-protocol.md`; 수정 `docs/adr/README.md`, `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`, `docs/ARCHITECTURE.md`, `README.md`.
- **관련 공개 계약**: `@voxelmind/shared` 전체(`WorldPort`, `WorldCapabilities`, `WriteDispatch`, `ClosedWrite`, `ObservationReceipt`, `RecoveryGuard`, `JournalPort`, `TaskService`).
- **필수 테스트**: 기존 M2 무캐시 전체 회귀(`TURBO_FORCE=true pnpm build/typecheck/test`, `pnpm lint`, `pnpm format:check`), 10개 패키지·83개 파일·385건 100% 보존.
- **장애 주입 시나리오**: 해당 없음(문서·설계 단계).
- **완료 조건**: 28개 보고 항목 완비, 외부 공식 출처 URL·조사일 기록, 미검증 사항과 실증 대상 분리 명시, M2 회귀 0실패.
- **관련 AT/NFR**: M3 전체 `AT-01~05`, `AT-10`, `NFR-01~08` 추적 기준선 정의.
- **다음 단계 진입 조건**: 개발자가 `ADR-0009`~`0011` 핵심 선택지(Paper `1.21.x`+Java 21 vs `26.x`+Java 25, GPLv3 플러그인 격리 vs Fabric Apache-2.0, UDS NDJSON vs `127.0.0.1` HTTP)를 결정하고 채택 승인.

---

### 02단계. 격리된 Minecraft 테스트 환경 구축

- **단계명**: 02. 격리된 로컬 Paper 테스트 서버 및 Gradle 플러그인 빌드 골격 구축
- **목적**: 개발자 수동 EULA 동의와 로컬 격리 Paper `1.21.x` Creative 평지 테스트 세계를 준비하고, pnpm 모노레포와 분리된 Java 21 Gradle Wrapper 프로젝트 골격을 구축한다.
- **선행 조건**: 01단계 완료 및 개발자의 `ADR-0009`~`0011` 방향 확정.
- **실제 구현 범위**:
  - `.gitignore`에 `.local-mc-test/`, `integrations/minecraft-paper-plugin/.gradle/`, `integrations/minecraft-paper-plugin/build/`, `bridge.token`, `bridge.secret`, `server-identity.json`, `*.mca` 추가.
  - `docs/MINECRAFT_DEV_SETUP.md` 작성 (Paper `1.21.x` 공식 Downloads API 다운로드 절차, 정확한 버전/빌드 번호/SHA-256 고정, 개발자 직접 `eula=true` 동의 안내, `server.properties` 격리 설정 템플릿, Superflat 테스트 월드 초기화 절차).
  - `integrations/minecraft-paper-plugin/` Gradle Wrapper(`8.14`, Kotlin DSL, Java 21 toolchain, `compileOnly paper-api`, `paper-plugin.yml`, 최소 기동 `VoxelMindBridgePlugin.java`) 골격 생성.
  - 로컬 `.local-mc-test/`(Git 미추적)에 격리 Paper `1.21.x` 헤드리스 서버(`server-ip=127.0.0.1`, `max-players=0`, `enable-rcon=false`, `online-mode=false`, `gamemode=creative`, `level-type=minecraft:flat`) 기동 및 `VoxelMindBridge` 로딩 확인.
- **제외 범위**: 브리지 IPC 구현, 블록 읽기/쓰기 API, TypeScript 어댑터 코드.
- **관련 패키지**: 기존 TS 10개 패키지 무변경; 신규 Java 독립 모듈 `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: 수정 `.gitignore`; 신규 `docs/MINECRAFT_DEV_SETUP.md`, `integrations/minecraft-paper-plugin/{gradlew,settings.gradle.kts,build.gradle.kts,src/main/resources/paper-plugin.yml,src/main/java/dev/voxelmind/bridge/VoxelMindBridgePlugin.java}`.
- **관련 공개 계약**: 없음(인프라·빌드 골격).
- **필수 테스트**: `./gradlew build` 성공(Java 21), Paper `nogui` 기동 로그에서 `VoxelMindBridge` 정상 Enable 및 `stop` 정상 종료 확인, 기존 루트 `pnpm test` 385건 무영향 확인.
- **장애 주입 시나리오**: 비인가 타 플러그인 JAR 배치 시 감지 경고(또는 로딩 차단) 기본 훅 확인, `eula=false` 시 서버 자동 중단 확인.
- **완료 조건**: 고정된 Paper 버전/빌드 SHA-256 문서화, 헤드리스 기동·종료 재현 성공, 테스트 월드 `(0,0,0)~(4,3,4)` 영역이 전부 `minecraft:air`이고 `y=-1`이 고정 지반임을 확인.
- **관련 AT/NFR**: `NFR-05` 환경 격리 기반, `SECURITY.md` §1·§4.
- **다음 단계 진입 조건 (Go/No-Go)**: **GO** — Java 21 + Gradle Wrapper 빌드 성공 및 WSL2 `ext4`에서 Paper `nogui` 안정 기동·종료 확인. **NO-GO** — Paper `1.21.x` 다운로드·기동 불가 또는 라이선스 정책 충돌 시 Fabric 대안 재검토.
- **완료 판정 (2026-12-21): `PASS` (03단계 진입 `GO`).** 상세 실증 결과는 [M3_ENVIRONMENT_VERIFICATION.md](M3_ENVIRONMENT_VERIFICATION.md) 및 [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md)에 기록했다. Minecraft `1.21.11` / Paper Build `133` 공식 JAR SHA-256 검증, 사용자 직접 `eula=true` 동의, 독립 Gradle Wrapper `8.14.3` + Java 21 `VoxelMindBridge` 빌드·JUnit 5(6/6), 실제 Paper 서버 최초 기동·Superflat Creative 월드 생성·재기동·`VoxelMindBridge` Enable/Disable·`stop` 정상 종료·`127.0.0.1:25565` 격리·5종 장애 주입(EULA 미동의·포트 충돌·잘못된 설정·비인가 fixture `warn`/`fail`) 및 M2 385건 전체 회귀 통과를 확인했다.

---

### 03단계. 서버 통신 및 안전 경계 기술 실증 (PoC — 핵심 Go/No-Go 게이트)

- **단계명**: 03. 로컬 브리지 통신·메인 스레드 원자성·무지지 배치·체크포인트 기술 실증
- **목적**: [ADR-0009](adr/0009-minecraft-platform-and-adapter.md)~[ADR-0011](adr/0011-minecraft-bridge-protocol.md)의 핵심 기술 가정 5가지를 실제 Paper 서버에서 코드 수준으로 실증하고, 실패 시 안전 계약을 완화하지 않고 설계를 조정/중단한다.
- **선행 조건**: 02단계 완료(격리 Paper 서버 기동 가능).
- **실제 구현 범위**:
  - JDK 21 `ServerSocketChannel(StandardProtocolFamily.UNIX)` (`0700`/`0600` 권한) ↔ Node.js 24 `node:net` NDJSON 통신 및 `bridge.token` 인증 PoC.
  - `BukkitScheduler#callSyncMethod()` 단일 메인 스레드 콜백 내 `read → compare → Block#setType(material, false/true)` 실증.
  - `minecraft:stone`·`minecraft:oak_planks` 무지지 배치(`y=3` 공중 배치) 및 서버 재시작 후 `.mca` 보존 실증.
  - 정상 `stop` 시 `world.save()`와 테스트 영역 해시 / `.mca` 체크포인트 안정성 실증.
  - `docs/M3_BRIDGE_POC.md` 실증 보고서 작성.
- **제외 범위**: 전체 `WorldPort` 어댑터 완성, CLI 통합, 복구 엔진 연결.
- **관련 패키지**: `integrations/minecraft-paper-plugin/`, 임시/PoC 검증 스크립트(또는 `packages/minecraft-adapter` 초안 테스트).
- **신규 및 수정 예정 파일**: `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/ipc/*`, `docs/M3_BRIDGE_POC.md`.
- **관련 공개 계약**: `mc-bridge-v1` 초안, `WorldCapabilities`.
- **필수 테스트**: ① UDS `0600` 권한·107B 경로·256 KiB 초과 연결 종료 ② 무지지 `stone`/`oak_planks` 배치 후 재시작 영속 보존 ③ `applyPhysics=false` vs `true` 부작용 비교 ④ 정상 종료 체크포인트 재기동 일치 vs 오프라인 변조 탐지 ⑤ `drvfs` 경로 거절.
- **장애 주입 시나리오**: 소켓 절단 프레임, 잘못된 토큰, 타 OS 사용자 접근 시뮬레이션, Paper JVM `SIGKILL` 후 체크포인트 누락 감지.
- **완료 조건**: 5개 PoC 항목 모두 실제 Paper 서버에서 실측 증거와 함께 `PASS` 판정 및 `docs/M3_BRIDGE_POC.md` 기록.
- **관련 AT/NFR**: `Q-01`, `Q-03`, `ADR-0009~0011` 채택 최종 근거.
- **다음 단계 진입 조건 (엄격 Go/No-Go)**:
  - **GO**: UDS(또는 2순위 `127.0.0.1` HTTP) 통신·메인 스레드 원자 쓰기·무지지 배치 영속 보존·체크포인트 오프라인 변조 탐지가 모두 실증됨 → `ADR-0009~0011`을 **`채택`**으로 승격.
  - **NO-GO**: 메인 스레드 무지지 배치 보존 불가 또는 오프라인 변조/단독 편집 검증 불가 시 **절대 안전 계약을 완화하지 않고** 원인 해결 또는 대안(Fabric 등)으로 회귀.
- **완료 판정 (2026-12-21): `PASS` / 기술 실증 `GO` (04단계 진입 `GO`).** 상세 실증 증거는 [M3_BRIDGE_POC.md](M3_BRIDGE_POC.md)에 기록했다. 실제 Paper `1.21.11` Build `133` + Node.js 24 환경에서 PoC 1~5(`AF_UNIX` `0700`/`0600` NDJSON·`107B`·`drvfs`·32B 토큰 회전·`256 KiB` 경계, 메인 스레드 조건부 쓰기 및 동시 경쟁 `1 APPLIED + 1 WORLD_CONFLICT`, `y=3` 무지지 `stone`/`oak_planks` 배치·`applyPhysics=false/true` 비교·재시작 영속 보존, 2회 연속 정상 종료 체크포인트 및 `onDisable()` 이후 `.mca` 플러시 실증 발견 반영, 오프라인 `setblock` 변조·손상·누락 탐지, 0변경 포함 `SIGKILL` 연속성 무효화)를 2회 연속 실증 통과했으며 `ADR-0009~0011`을 `채택`으로 승격했다(04~07단계 제품 원장·종결·소유권·`WorldPort` 구현은 미완료 유지).

---

### 04단계. 실제 세계 식별 및 관찰 (`WorldPort.read` / `readWithEvidence`)

- **단계명**: 04. 서버 측 세계 식별·단일 틱 일관 관찰 및 HMAC 관찰 영수증 구현
- **목적**: `bridge.handshake`, `bridge.health`, `world.readRegion`을 서버 플러그인에 구현해 누락·중복 없는 정규 스냅샷과 `ADR-0008` 관찰 출처(`causalSeq` + HMAC `adapterProvenance`)를 제공한다.
- **선행 조건**: 03단계 PoC `PASS` 및 `ADR-0009~0011` 채택.
- **실제 구현 범위**:
  - `server-identity.json` (`serverInstanceId`), `World#getUID()`, `World#getKey()` 기반 `canonicalWorldId` 생성 및 핸드셰이크 일치 검증.
  - 메인 스레드 단일 틱 `region` 일괄 스캔, `Math.floorDiv(coord, 16)` 청크 경계 처리, `isChunkLoaded`/`loadChunk(cx, cz, false)`(`generate=false`), `Material#getKey().toString()` 정규화(`cave_air`/`void_air` 비치환).
  - `bridge.secret` (`0600`) 기반 `mcobs-v2-...` HMAC-SHA256 `adapterProvenance` 및 영속 단조 `causalSeq` 발급.
- **제외 범위**: 블록 변경(`world.applyBlock`), 종결 펜싱, 복구.
- **관련 패키지**: `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: `integrations/minecraft-paper-plugin/src/main/java/dev/voxelmind/bridge/world/{WorldIdentityService.java,RegionReader.java}`, `ledger/EvidenceSigner.java`, JUnit 단위 테스트.
- **관련 공개 계약**: `Snapshot`, `Cell`, `BlockId`, `WorldReadWithEvidenceResult`, `ObservationReceipt`.
- **필수 테스트**: 일반 블록·공기 읽기, 음수 좌표(`-16~-1`)·4청크 교차 영역 읽기, 월드 높이 범위(`getMinHeight()`~`getMaxHeight()-1`) 이탈 `OUT_OF_BOUNDS`, 미생성 청크 `WORLD_UNAVAILABLE`, `cave_air` 비치환, `worldUid` 불일치 `FORBIDDEN`.
- **장애 주입 시나리오**: 잘못된 `worldUid` 요청, 4,096셀 초과 영역 요청, 월드 폴더 이름 변경 후 동일 `worldUid` 유지 확인, 새 세계 교체 후 `FORBIDDEN` 거절.
- **완료 조건**: 실제 Paper 서버에서 100셀 및 4,096셀 단일 틱 읽기 일관성·정식 SHA-256·HMAC 서명 검증 통과(블록 쓰기 0회).
- **관련 AT/NFR**: `FR-02`, `NFR-01`, `ADR-0008`.
- **다음 단계 진입 조건**: 모든 읽기/식별/출처 검증 테스트 통과.
- **완료 판정 (2026-12-21): `PASS` (05단계 진입 `GO`).** 상세 실증 결과와 규모별 측정·256 KiB 경계·BlockState 한계·05단계 인계 사항은 [M3_WORLD_OBSERVATION_VERIFICATION.md](M3_WORLD_OBSERVATION_VERIFICATION.md)에 기록했다. `WorldIdentityService`·`RegionReader`·`EvidenceSigner` 및 인증된 제품용 읽기 전용 모드(`mode=read-only`: `bridge.handshake`, `bridge.health`, `world.readRegion`; `poc.*`/쓰기 전면 `UNSUPPORTED`)를 구현하고, JUnit 5(7개 스위트 · 28건) 및 실제 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/obs-04/`, 블록 쓰기 `0회`) 대상 Node 통합 테스트(2회 연속 통과: 100셀/4,096셀, 음수·4청크, 인접 4분할 비교 누락·중복 0건, TS SHA-256·`mcobs-v2` HMAC 교차 검증, 영속 단조 `causalSeq`, 1~4,096셀 응답 바이트·지연·틱 점유 측정, 월드 이름 변경 보존·교체 거절·Fail-Closed 기동 가드)와 루트 M2 385건 회귀 통과를 확인했다.

---

### 05단계. 조건부 블록 변경 및 단독 편집 보호 (`world.applyBlock`)

- **단계명**: 05. 메인 스레드 원자적 조건부 쓰기, 서버 멱등 원장 및 단독 편집 감시 구현
- **목적**: 서버 플러그인에 `world.applyBlock`과 영속 `bridge-ledger.log`(`fsync`), 단독 편집 감시 리스너(이벤트·명령·타 플러그인 차단)를 구현한다.
- **선행 조건**: 04단계 완료.
- **실제 구현 범위**:
  - `bridge-ledger.log` append-only 바이너리/프레이밍 + SHA-256 체크섬 + `FileChannel.force(true)`(`fsync`), `IN_PROGRESS` WAL 및 `COMMITTED` 레코드, 재시작 재생·손상 감지.
  - 메인 스레드 `world.applyBlock`: `sessionEpoch` 검사 → `exclusiveEditing` 검사 → `operationId` 멱등/충돌 검사 → 허용 블록·영역·청크 검사 → `before` 비교 → `setType()` → 재확인 → `causalSeq` 증가 및 원장 `fsync`.
  - 단독 편집 감시 리스너(`BlockBreakEvent`/`BlockPlaceEvent`/폭발/피스톤/명령/타 플러그인 검사) 및 `exclusiveEpochBroken` 오염 전파.
- **제외 범위**: `world.resolveWrite` 툼스톤 및 `RecoveryGuard` 복구 실행(06단계).
- **관련 패키지**: `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: `ledger/BridgeLedger.java`, `world/ConditionalBlockWriter.java`, `security/ExclusiveEditGuard.java`, JUnit 및 실제 서버 통합 테스트.
- **관련 공개 계약**: `Operation`, `WriteReceipt`, `WorldCapabilities`.
- **필수 테스트**: `air -> stone`/`oak_planks` `APPLIED`, `before` 불일치 `WORLD_CONFLICT` (`NOT_APPLIED`, 변경 0), 금지 블록(`sand`/`water`/`tnt`/`air` BUILD) `UNSUPPORTED`, 동일 `operationId` 동일 페이로드 멱등 응답(블록 재변경 0), 동일 `operationId` 상이 페이로드 `INVALID_INPUT`, 무지지 지붕 배치, 타 플러그인·콘솔 명령 주입 시 `exclusiveEditing=false` 강등.
- **장애 주입 시나리오**: `bridge-ledger` 손상 주입 시 쓰기 전면 차단, 쓰기 중 콘솔 `/setblock` 주입, 플레이어 파괴 이벤트 주입.
- **완료 조건**: 실제 Paper 서버에서 조건부 쓰기 원자성·멱등성·단독 편집 차단 테스트 100% 통과.
- **관련 AT/NFR**: `FR-05`, `FR-07`, `NFR-04`, `Q-03`, `ADR-0010`.
- **다음 단계 진입 조건 (Go/No-Go)**: 실제 서버에서 `WORLD_CONFLICT` 변경 0회 및 타 플러그인/명령 오염 탐지 100% 통과.
- **완료 판정 (2026-12-21): `PASS` (06단계 진입 `GO`).** 상세 실증 증거·장애 주입·성능 측정·외부 편집 보호 한계·06단계 인계 조건은 [M3_CONDITIONAL_WRITE_VERIFICATION.md](M3_CONDITIONAL_WRITE_VERIFICATION.md)에 기록했다. `integrations/minecraft-paper-plugin/`에 `ConditionalBlockWriter`·`BlockMutationValidator`·`BlockMutationResult`·`ExclusiveEditingGuard` 및 opt-in `mode=conditional-write`(`productWriteReady: false` 정직 광고, `mode=read-only`·`poc-03`·`bootstrap-only` 무회귀 보존)를 구현하고, JUnit 5(10개 스위트 · 39건) 및 실제 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/write-05/`, `127.0.0.1:25568`) 대상 통합 테스트(`tests/minecraft-conditional-write.integration.mjs`)에서 무지지 `stone`/`oak_planks`, 13개 음수·청크 경계 좌표, `minY`/`maxY-1`, 원점·청크 경계 동시 경쟁, 다중 구역·다중 청크 격리, 콘솔 `/setblock` 차단·오염 잠금, 오프라인 변조·타 플러그인·`SIGKILL` 잠금, 응답 유실 `UNKNOWN`(자동 재발행 0회), 단일/경계 청크 성능 실측(메인 스레드 중앙값 ~0.5ms, RTT ~50.4ms) 및 기존 04단계 관찰·M2 385건 전체 회귀 통과를 확인했다. (전체 영속 `bridge-ledger.log` WAL, `world.resolveWrite` 펜싱·종결 증거 및 영속 `OwnershipLedger`/`RecoveryGuard`는 계획대로 06단계로 분리 인계.)

---

### 06단계. 쓰기 종결(`resolveWrite`) 및 변경 소유권(`verifyOwnership` / `RecoveryGuard`)

- **단계명**: 06. 메인 스레드 펜싱·툼스톤 종결 증거 및 영속 소유권·원자적 복구 구현
- **목적**: `world.resolveWrite`, `world.verifyOwnership`, `world.applyBlock(recoveryGuard)`를 서버 플러그인에 완성해 `AT-10` 종결 증거와 `AT-05` 동일 값 외부 편집 방어를 실제 서버에서 구현한다.
- **선행 조건**: 05단계 완료.
- **실제 구현 범위**:
  - `world.resolveWrite`: `COMMITTED` 조회, `PENDING` 보고, 미실행 시 구 세션 소켓 차단 + `minAcceptedSessionEpoch` 영속 상향 + `TOMBSTONED(NOT_APPLIED, causalSeq)` `fsync`, 크래시 미완료 `IN_PROGRESS` WAL → `CLOSED(UNKNOWN, ownershipEvidence 없음)` 확정, `mccls-v2-...` HMAC 서명 발급.
  - 영속 소유권 원장(`OwnershipLedger`): `BUILD APPLIED` 시 발급, 외부 이벤트·`exclusiveEpochBroken`·비정상 종료/체크포인트 불일치·복구 소비 시 `valid=false` 영속 무효화.
  - `world.verifyOwnership` 및 `world.applyBlock(recoveryGuard)` 메인 스레드 원자적 소유권+`before` 검증 후 `Material.AIR` 복원.
- **제외 범위**: TypeScript 어댑터 및 CLI 통합(07~08단계).
- **관련 패키지**: `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: `ledger/ClosureResolver.java`, `ownership/OwnershipLedger.java`, `ownership/ShutdownCheckpoint.java`, JUnit 및 실제 서버 테스트.
- **관련 공개 계약**: `ClosedWrite`, `WriteResolution`, `RecoveryGuard`, `OwnershipVerificationResult`.
- **필수 테스트**: 응답 유실 후 `resolveWrite` `CLOSED(APPLIED)`, 미도달 후 펜싱·툼스톤 `CLOSED(NOT_APPLIED)` 및 지연 프레임 영구 거절, `SIGKILL` 후 `IN_PROGRESS` → `CLOSED(UNKNOWN)` + `OWNERSHIP_UNPROVEN`, 동일 `BlockId` 외부 재배치 후 `verifyOwnership=false` 및 `RecoveryGuard` `OWNERSHIP_UNPROVEN`(블록 무변경), 정상 재시작 소유권 유지 vs 비정상/오프라인 변조 후 소유권 무효화.
- **장애 주입 시나리오**: 구 세션 epoch 지연 패킷 재전송, `bridge-ledger` 삭제/손상 시 `resolveWrite` `UNKNOWN` 반환(거짓 `CLOSED` 0건), Paper `SIGKILL` 직후 재기동.
- **완료 조건**: `ADR-0008` 종결 인과 순서와 `AT-05` 동일 값 외부 편집 방어 서버 측 전 시나리오 통과.
- **관련 AT/NFR**: `FR-10`, `AT-05`, `AT-10`, `ADR-0005`, `ADR-0008`, `ADR-0010`, `ADR-0011`.
- **다음 단계 진입 조건 (Go/No-Go)**: 지연 프레임 적용 0회, 거짓 `CLOSED` 0회, 동일 값 외부 편집 복구 쓰기 0회 실증.
- **완료 판정 (2026-12-21): `PASS` (07단계 진입 `GO`).** 상세 검증 증거·15개 `SIGKILL` 매트릭스·이중 저장소 크래시 구간 분석·100/1,000/10,000건 합성 원장 확장성 측정은 [M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md](M3_WRITE_RESOLUTION_OWNERSHIP_VERIFICATION.md)에 기록했다. `integrations/minecraft-paper-plugin/`에 `BridgeLedger`(`bridge-ledger.log` SHA-256 `fsync` WAL), `SessionFenceStore`(`session-fence.json`), `OwnershipLedger`(`ownership-ledger.log`), `EvidenceSigner`(`mccls-v2`/`mcown-v2` 확장), `DurableWriteCoordinator`, `TestFaultHook`(서버 설정 전용) 및 `mode=bridge-v1`(`productWriteReady: false` 유지, 기존 `bootstrap-only`/`poc-03`/`read-only`/`conditional-write` 무회귀 보존)을 구현하고, JUnit 5(13개 스위트 · 48건) 및 실제 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/ledger-06/`) 통합 테스트(`tests/minecraft-write-resolution-ownership.integration.mjs` + `tests/minecraft-sigkill-crash-matrix.integration.mjs` 15지점)에서 Java↔TS `validateClosedWrite`/`mccls-v2` 상호운용, `causalSeq` 인과 순서, 구 세션 강제 종료·영속 펜싱·툼스톤 지연 적용 0회, `world.verifyOwnership`·원자적 `RecoveryGuard` 복구, 동일 `BlockId` 외부 편집 차단(쓰기 0회), 원장 손상 Fail-Closed(거짓 `CLOSED` 0건), 15개 크래시 지점 복원(중복 변경 0회·자동 재발행 0회) 및 04~05단계·M2 385건 전체 회귀 통과를 확인했다.

---

### 07단계. TypeScript Minecraft `WorldPort` 어댑터 구현 (`@voxelmind/minecraft-adapter`)

- **단계명**: 07. `@voxelmind/minecraft-adapter` 구현 및 포트 적합성·모의 브리지 검증
- **목적**: `packages/minecraft-adapter`에 `WorldPort` 구현체(`MinecraftWorldAdapter`)와 `ClosureProofVerifier`/`ObservationProvenanceVerifier` 팩토리를 구현하고, 기존 `@voxelmind/test-support` `WORLD_PORT_CONFORMANCE_CASES` 및 장애 주입 테스트를 통과시킨다.
- **선행 조건**: 06단계 완료.
- **실제 구현 범위**:
  - `packages/minecraft-adapter/package.json` (`dependencies`: `@voxelmind/shared` 단독; `devDependencies`: `@voxelmind/test-support`), `tsconfig.json`, `vitest.config.ts`.
  - `src/protocol.ts` (`mc-bridge-v1` 닫힌 검증기), `src/transport.ts` (UDS NDJSON 클라이언트, 프레임 크기·타임아웃·`AbortSignal`·단절 감지), `src/world-identity.ts`, `src/evidence.ts` (HMAC 검증기), `src/adapter.ts` (`WorldPort` 전체 구현 + `WriteDispatch` 동기 `send()` 경계), `src/index.ts`.
  - 모의 브리지 UDS 서버 기반 단위·적합성·장애 주입 테스트(루트 `pnpm test` 포함) + 실제 Paper 서버 opt-in 적합성 테스트(`VOXELMIND_REAL_MC_TEST=1`).
- **제외 범위**: `apps/cli` 프로필 통합(08단계), 핵심 엔진 코드 수정 금지.
- **관련 패키지**: `@voxelmind/minecraft-adapter` (신규 활성화), `@voxelmind/shared`(참조), `@voxelmind/test-support`(dev).
- **신규 및 수정 예정 파일**: `packages/minecraft-adapter/{package.json,tsconfig.json,vitest.config.ts,src/*.ts,test/unit/*.test.ts,test/integration/*.test.ts}`.
- **관련 공개 계약**: `WorldPort`, `WorldCapabilities`, `WriteDispatch`, `WriteReceipt`, `ClosedWrite`, `WorldReadWithEvidenceResult`, `ClosureProofVerifier`, `ObservationProvenanceVerifier`, `RecoveryGuard`.
- **필수 테스트**: `WORLD_PORT_CONFORMANCE_CASES` 전원 통과(모의 브리지 + 실제 Paper 서버), `WriteDispatch` 전송 직전 취소 0바이트 검증, 소켓 단절 `UNKNOWN` 검증, HMAC 위조 거절, 잘못된 `serverInstanceId`/`worldUid` 거절, `pnpm build/typecheck/lint/test/format:check` 통과.
- **장애 주입 시나리오**: `send()` 직후 소켓 파괴, 타임아웃 초과, 응답 JSON 변조, 256 KiB 초과 응답, `AbortSignal` 중도 취소, 재접속 후 `UNKNOWN` 유지.
- **완료 조건**: 11개 워크스페이스 패키지 전체 `pnpm test` 통과 + 실제 Paper 서버 opt-in 적합성 스위트 100% 통과.
- **관련 AT/NFR**: `FR-11`, `AT-07`, `NFR-04`, `ADR-0002`, `ADR-0011`.
- **다음 단계 진입 조건**: 모의 브리지 및 실제 Paper 적합성 테스트 전원 PASS.
- **완료 판정 (2026-12-21): `PASS` (08단계 진입 `GO`).** 상세 검증 증거·`WorldPort` 매핑·3단계 준비 플래그 분리·`WORLD_PORT_CONFORMANCE_CASES` 5/5 양측 결과·`SIGKILL` `FileJournal` 격리 해제·동일 `BlockId` 외부 편집 보호·성능 및 `256 KiB` 실측치는 [M3_MINECRAFT_ADAPTER_VERIFICATION.md](M3_MINECRAFT_ADAPTER_VERIFICATION.md)에 기록했다. 독립 제품 패키지 `packages/minecraft-adapter/`(`@voxelmind/minecraft-adapter`, 런타임 `dependencies`: `@voxelmind/shared` 단독, `@voxelmind/test-support` 제품 의존 0건)에 `MinecraftWorldAdapter implements WorldPort`·`createMinecraftObservationProvenanceVerifier`·`createMinecraftClosureProofVerifier`를 구현하고(`productWriteReady: false` 유지, M2 핵심 계약 무수정), Vitest 단위·적합성·장애 주입 4파일 19건 및 실제 격리 Paper `1.21.11` Build `133` 복제본(`.local-mc-test/adapter-07/`) 통합 테스트(`tests/minecraft-adapter.integration.mjs`)에서 `WORLD_PORT_CONFORMANCE_CASES` 5/5, 1/100/4,096셀 `mcobs-v2` 관찰(`196,097 B / 262,144 B`), 동기 `WriteDispatch`, `SIGKILL` → `UNKNOWN`(재발행 0회) → 토큰 회전 재접속 → `resolve()` `mccls-v2` → `FileJournal` 원자 격리 해제, 동일 `BlockId` 외부 편집 차단, 타 서버 재접속 `FORBIDDEN`, 비밀정보 노출 0건 및 Java 48건·04~06단계·루트 11개 패키지 무캐시 2회 연속 회귀 통과를 확인했다.

---

### 08단계. 기존 로컬 작업 서비스 및 CLI 통합 (`--profile minecraft`)

- **단계명**: 08. `apps/cli` 로컬 작업 서비스에 `--profile minecraft` 조립 및 설정 경계 통합
- **목적**: 기존 `LocalTaskServiceHost`와 `voxelmind service start`에 실제 Minecraft 프로필을 조립해 CLI가 기존과 동일한 `prepare`/`get`/`approve`/`execute`/`cancel`/`recover`/`reconcile` 명령으로 실제 Paper 서버를 제어하게 한다. (M3에서는 기존 고정/시뮬레이션 `LlmPort` 유지 — 실제 LLM은 M4.)
- **선행 조건**: 07단계 완료.
- **실제 구현 범위**:
  - `apps/cli/package.json`에 `@voxelmind/minecraft-adapter` 의존성 추가 (서비스 진입점 조립부 전용).
  - 신뢰된 Minecraft 서버 설정 파일 로더(`--minecraft-config <path>`, `0600` 권한 검사, `bridgeSocketPath`, `tokenFilePath`, `secretFilePath`, `canonicalWorldId`, `aliases`, `allowedRegion`, `allowedBlocks` 로드; CLI 인자로 정책 한도/소유권 증거/자동 승인 주입 금지 유지).
  - `service start --profile minecraft`에서 `MinecraftWorldAdapter`, `ClosureProofVerifier`, `ObservationProvenanceVerifier`, `bridge.token`/`bridge.secret` 실시간 마스킹(`secretValuesToRedact`)을 `LocalTaskServiceHost`에 주입.
  - 기존 `--profile simulation` 및 모든 M2 CLI 테스트 100% 무변경 보존.
- **제외 범위**: 실제 LLM API 연동(M4), MCP 서버(M5), 기존 `agent-core`/`build-engine` 안전 계약 변경.
- **관련 패키지**: `@voxelmind/cli` (`apps/cli`), `@voxelmind/minecraft-adapter`.
- **신규 및 수정 예정 파일**: `apps/cli/src/minecraft/{config.ts,profile.ts,index.ts}`, `apps/cli/src/service/bootstrap.ts`·`apps/cli/src/cli-runner.ts` 최소 확장, `apps/cli/test/minecraft-profile-config.test.ts`.
- **관련 공개 계약**: `TaskService`, `WorldRegistry`, `Policy`, `LocalTaskServiceOptions`.
- **필수 테스트**: 설정 검증(`0600` 미충족·미등록 세계·금지 블록·잘못된 소켓 경로 거절), `bridge.token`/`bridge.secret` 로그·오류 마스킹, `service status` 실제 세계 `READY` 보고, 기존 M2 385건 + 07단계 단위 테스트 무회귀.
- **장애 주입 시나리오**: Paper 서버 미기동 시 `service start --profile minecraft` Fail-Closed(`WORLD_UNAVAILABLE`), 설정 `canonicalWorldId`와 서버 `worldUid` 불일치 시 기동/연결 거절(`FORBIDDEN`).
- **완료 조건**: `pnpm voxelmind service start --profile minecraft` 정상 기동·`service status`·`service stop` 검증 완료.
- **관련 AT/NFR**: `FR-01`, `FR-05`, `FR-12`, `NFR-05`, `NFR-07`, `ADR-0003`, `ADR-0007`.
- **다음 단계 진입 조건**: CLI↔로컬 서비스↔Paper 브리지 핸드셰이크 및 설정 보안 테스트 전원 통과.
- **완료 판정 (2026-12-21): `PASS` (09단계 진입 `GO`).** 상세 검증 증거·잠금-선행-핸드셰이크·동적 `ActiveExecutionScope`/`ActiveRecoveryVerificationScope`·`productWriteReady` 조건·3터미널 가이드는 [M3_CLI_INTEGRATION_VERIFICATION.md](M3_CLI_INTEGRATION_VERIFICATION.md)에 기록했다. `packages/shared`(선택 `profile`/`llmMode`/`minecraftBridge` IPC 상태), `packages/agent-core`(동적 실행·복구 검증 문맥 훅), `packages/minecraft-adapter`(`requireDynamicExecutionContext=true`·`cliApprovalIntegrated`), `apps/cli/src/minecraft/`(`0600` 설정 로더·`createMinecraftServiceHost`) 및 `--profile minecraft --config <path>` CLI 통합을 구현하고, 신규 Vitest 2파일+1건(7건) 및 실제 4프로세스 격리 Paper `1.21.11` Build `133` + CLI 통합(`tests/minecraft-cli-integration.integration.mjs`)에서 미기동 `WORLD_UNAVAILABLE`(시뮬레이션 대체 0), 중복 서비스 `BUSY`(브리지 핸드셰이크 0), 80블록 집 미리보기·취소(쓰기 0), 제한 2블록 승인·실행·중복 실행 멱등·복구·대조, 서비스/Paper 재시작·토큰 회전 재접속, 독립 `simulation` 회귀, 비밀정보 노출 0건 및 Java 48건·TS 11패키지 89파일 411건 무캐시 2회 연속 통과를 확인했다(80블록 기준 집 실제 건축은 M3 09단계 보존).

---

### 09단계. 실제 기준 집 건축 검증 (`AT-01`, `AT-02`, `AT-03`)

- **단계명**: 09. 격리된 실제 Paper 세계에서 5×4×5 기준 집 건축 끝단 검증
- **목적**: 실제 Minecraft Paper 서버 + `FileJournal` + `LinuxFlockWorldLockPort` + 실행형 CLI로 기준 집(80블록 배치, 명시 공기 20셀 포함 전체 100셀)의 `prepare → get → approve → execute → get` 전체 흐름과 `AT-01~03`을 실증한다.
- **선행 조건**: 08단계 완료.
- **실제 구현 범위**:
  - 실제 Paper 서버 대상 `AT-01`, `AT-02`, `AT-03` E2E 통합 테스트 스위트 작성(`packages/minecraft-adapter/test/integration/` 또는 `apps/cli/test/minecraft-real-e2e.test.ts`, `VOXELMIND_REAL_MC_TEST=1` 전용).
  - 승인 전 실제 서버 블록 쓰기 0회 확인, 80블록(`stone` 25 + `oak_planks` 55, `y=3` 무지지 지붕 포함) 배치, 전체 100셀 최종 재관찰 `COMPLETED`, 영역 밖 변경 0개, 서버 재시작 후 100셀 블록 영속 보존 확인.
  - `AT-02`(범위 밖·금지 블록·한도 초과 → 실제 서버 쓰기 0회) 및 `AT-03`(승인 누락/만료/타 주체/재사용/승인 후 외부 세계 변경 시 `REVALIDATING` 거절 → 실제 서버 쓰기 0회) 실증.
- **제외 범위**: 장애·복구 시나리오(10단계), 대규모 성능 벤치마크(11단계).
- **관련 패키지**: `@voxelmind/cli`, `@voxelmind/minecraft-adapter`, `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: `apps/cli/test/minecraft-real-build-e2e.test.ts`, `docs/M3_CLI_DEMO.md`(초안 시작).
- **관련 공개 계약**: `TaskService`, `ExecutionSummary`, `BuildPlan`, `Snapshot`.
- **필수 테스트**: `AT-01` 정상 기준 집 80블록/100셀 `COMPLETED` + 사전 일치 블록/명시 공기 변조 탐지(`VERIFICATION_FAILED`), `AT-02` 위반 쓰기 0회, `AT-03` 승인 위반·스냅샷 변경 쓰기 0회, 청크 경계 교차 위치(`(-2,0,-2)~(2,3,2)`) 건축 1회.
- **장애 주입 시나리오**: 승인 후 `execute` 직전 테스트 세계 블록 외부 변조(사전 재검증 `STALE_PLAN` 거절 확인), 최종 `EVALUATING` 직전 브리지 단절(`WORLD_UNAVAILABLE`, `COMPLETED` 금지).
- **완료 조건**: 실제 Paper 세계에서 `AT-01`, `AT-02`, `AT-03` 전원 통과 및 재시작 후 블록 상태 보존 확인.
- **관련 AT/NFR**: `FR-01~09`, `AT-01`, `AT-02`, `AT-03`, `NFR-06`.
- **다음 단계 진입 조건**: 실제 기준 집 건축 100/100셀 일치 및 위반 사례 쓰기 0회 증거 확보.
- **완료 판정 (2026-12-22): `PASS` (10단계 진입 `GO`).** 상세 실증 증거·`AT-01~03` 판정표·성능 기준선·시각화·대규모 확장성 검토는 [M3_REFERENCE_HOUSE_VERIFICATION.md](M3_REFERENCE_HOUSE_VERIFICATION.md) 및 [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md)에 기록했다. 전용 격리 Paper `1.21.11` Build `133` 서버(`.local-mc-test/build-09/`, `127.0.0.1:25573`, `build09_world`)에서 기존 CLI·로컬 작업 서비스(`--profile minecraft`, `llmMode=simulation`) 및 명시적 사용자 승인(`yes`)으로 5×4×5 기준 집 80블록(`stone` 25 + `oak_planks` 55, 명시 공기 20셀, 총 100셀 `COMPLETED`, 실행 `4,236 ms` / CLI `4,348 ms`, 승인 전 쓰기 `0회`, 인접 548셀 변경 `0건`, 정상 재시작 후 100/100셀 동일 `snapshotHash` 영속 보존)을 실증하고, 신규 Vitest 8건(`apps/cli/test/minecraft-reference-house-at01-03.test.ts`)과 실서버 통합 스위트(`tests/minecraft-reference-house-readonly.integration.mjs`, `tests/minecraft-reference-house-at01-extra.integration.mjs`)로 `AT-01~03`·4청크 교차 기준 집 건축·사전 일치 블록 외부 변조 보호·기존 전체 무캐시 회귀 2회 연속 통과를 확인했다(데모 월드 `.local-mc-test/build-09/` 보존).

---

### 10단계. 취소·장애·재시작·격리 해제·제한된 복구 검증 (`AT-04`, `AT-05`, `AT-10`)

- **단계명**: 10. 실제 서버 장애 주입, `SIGKILL` 재시작, `UNKNOWN` 격리 해제 및 역순 복구 검증
- **목적**: 실제 Paper 서버와 로컬 작업 서비스 양측에 취소·응답 유실·지연 패킷·서버/서비스 `SIGKILL`·동일 값 외부 편집을 주입하여 `AT-04`, `AT-05`, `AT-10`을 실증한다.
- **선행 조건**: 09단계 완료.
- **실제 구현 범위**:
  - 실제 서버 대상 장애 주입 E2E 테스트 스위트 작성(테스트 전용 브리지 장애 주입 훅은 **테스트 전용 설정 플래그/빌드 프로파일로 엄격 격리**, 제품 기본 기동에서는 비활성화).
  - `AT-04`: 실행 중 `cancel`, 전송 직전 취소(`NOT_ISSUED`), 응답 유실(`UNKNOWN`), 최종 읽기 실패, 로컬 서비스 `SIGKILL` 및 Paper JVM `SIGKILL` 후 재시작 `INTERRUPTED`·자동 재발행 0회·사후 대조 원래 결과 보존.
  - `AT-10`: `UNKNOWN` 발생 → 공기 관찰·재접속·시간 경과·서비스 재시작 후에도 격리 유지 → 지연 패킷 차단 확인 → `reconcile`의 `resolve()` + `CLOSURE_VERIFIED` + 종결 이후 `readWithEvidence()` + `releaseQuarantine()` 원자 해제. 증명 불가 장애(원장 손상/서버 불일치) 시 영속 격리 유지 확인.
  - `AT-05`: 기준 집 80블록 정상 역순 복구(비공기 0개 복원), 부분 실행 후 복구, `verifyOwnership` 통과 후 동일 `BlockId` 외부 재배치 주입 시 해당 좌표 `OWNERSHIP_UNPROVEN` 제외(쓰기 0회) 및 나머지 좌표 복구, Paper 비정상 재시작(`SIGKILL`) 후 단독 편집 단절로 `OWNERSHIP_UNPROVEN` → `RECOVERY_UNAVAILABLE` 확인.
- **제외 범위**: 성능 수치 확정(11단계).
- **관련 패키지**: `@voxelmind/cli`, `@voxelmind/minecraft-adapter`, `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: `apps/cli/test/minecraft-real-fault-recovery-e2e.test.ts`, `docs/M3_RECOVERY_QUARANTINE_VERIFICATION.md`.
- **관련 공개 계약**: `WriteResolution`, `ClosedWrite`, `VerifiedObservation`, `RecoveryGuard`, `RecoveryExclusion`, `Reconciliation`, `WorldGate`.
- **필수 테스트**: `AT-04`, `AT-05`(A~F 대응), `AT-10` 전체 실제 서버 실증.
- **장애 주입 시나리오**: 소켓 응답 드롭, 구 세션 지연 프레임 재전송, 로컬 서비스 `SIGKILL` 5개 지점, Paper JVM `SIGKILL` 3개 지점, 동일 `BlockId` 외부 편집, 타 월드 교체 오접속, `bridge-ledger` 손상.
- **완료 조건**: 자동 재발행 0회, 부당한 격리 해제 0건, 동일 값 외부 편집 파괴 0건, 모든 시나리오 실측 로그 확보.
- **관련 AT/NFR**: `FR-08`, `FR-10`, `FR-12`, `AT-04`, `AT-05`, `AT-10`, `NFR-04`, `NFR-05`, `NFR-08`.
- **다음 단계 진입 조건 (Go/No-Go)**: `AT-04`, `AT-05`, `AT-10` 전 항목 실제 Paper 서버 PASS (단 1건이라도 안전 계약 위반 시 NO-GO).
- **완료 판정 (2026-12-22): `PASS` (11단계 진입 `GO`).** 상세 실증 증거·`AT-04/05/10` 판정표·성능 참고 기준선·확장성 검토는 [M3_FAULT_RECOVERY_VERIFICATION.md](M3_FAULT_RECOVERY_VERIFICATION.md), 전체 크래시 지점별 매트릭스 및 재현 절차는 [M3_CRASH_MATRIX.md](M3_CRASH_MATRIX.md)에 기록했다. 기존 `.local-mc-test/build-09/` 원본을 SHA-256 100% 보존한 상태에서 전용 격리 환경(`.local-mc-test/fault-10/`, 포트 `25576~25586`)으로 정상 80블록 건축(`4,316 ms`)·별도 승인 80블록 엄격 역순 복구(`4,227 ms`)·정상 재시작 영속 보존, 전 구간 취소 및 4청크 교차 부분 건축·분할 복구, 로컬 서비스 `SIGKILL` 8지점, Paper JVM `SIGKILL` 4지점(`bridge-ledger.log` fsync vs `.mca` 간극 실증), 양측 동시 `SIGKILL`, 테스트 UDS 프록시 응답 드롭 `UNKNOWN`→영속 격리→`reconcile` 원자 해제→구 세션 재전송 `FORBIDDEN`, 실 Paper 동일 `BlockId` 외부 편집 보호 및 비정상 `SIGKILL` 소유권 무효화, 신규 Vitest 5건(`apps/cli/test/minecraft-fault-recovery-at04-05-10.test.ts`, 음성 격리·개별 좌표 제외·툼스톤·원장 I/O/손상) 및 Java 48건·TS 11패키지 91파일 424건 무캐시 2회 연속 회귀 통과를 확인했다.

---

### 11단계. 실제 성능 측정 및 지원 범위 확정

- **단계명**: 11. 80블록 기준 집 및 확장 규모 실제 성능 측정·실제 지원 한도 확정
- **목적**: [M3_TECHNICAL_REVIEW.md](M3_TECHNICAL_REVIEW.md) §14의 10개 구간을 실제 Paper 서버 + `FileJournal` + CLI 환경에서 최소 5회 반복 실측하여 120초/10초 예산 적합성과 실제 지원 블록 규모를 확정한다.
- **선행 조건**: 10단계 완료.
- **실제 구현 범위**:
  - 80블록 기준 집(100셀) 10개 세부 구간(초기 관찰, 재검증, `WRITE_INTENT` `fdatasync`, 실제 블록 변경+서버 `fsync`, 응답, `WRITE_RESULT` `fdatasync`, 최종 재관찰, 평가, 80블록 복구, 사후 대조) 5회 반복 실측.
  - WSL2 `fdatasync`/서버 `fsync` 스파이크 분포 및 20 TPS 틱 대기 실측.
  - 선택적 256/512블록 실측을 통해 120초 공통 예산 내 실제 안정 지원 상한을 문서화(미충족 시 512개 지원을 주장하지 않고 실제 정책 권장 상한을 하향 명시).
- **제외 범위**: 안전 계약(`fdatasync`, 순차 실행, `WriteDispatch`)을 훼손하는 성능 편법 금지.
- **관련 패키지**: `@voxelmind/cli`, `@voxelmind/minecraft-adapter`.
- **신규 및 수정 예정 파일**: `docs/M3_PERFORMANCE_BENCHMARK.md`, 측정 스크립트(테스트 전용).
- **관련 공개 계약**: `Policy` (`maxExecutionMs`, `maxCallMs`, `maxChanges`), `NFR-01`, `NFR-02`.
- **필수 테스트**: 80블록 기준 집 5회 연속 `COMPLETED` (전 회 120초 미만, 개별 호출 10초 미만), 80블록 복구 5회 연속 `COMPLETED`.
- **장애 주입 시나리오**: 의도적 10초 호출 타임아웃 / 짧은 `maxExecutionMs` 주입 시 마감 후 신규 세계 호출 0회 및 `TIMEOUT`→`PARTIAL` 확인.
- **완료 조건**: 10개 구간 중앙값/평균/p95/최댓값 표와 실제 지원 규모 권고안 문서화 완료.
- **관련 AT/NFR**: `NFR-01`, `NFR-02`, `AT-08`.
- **다음 단계 진입 조건**: 80블록 기준 집 5/5회 예산 준수 통과 및 지원 규모 확정.
- **완료 판정 (2026-12-22): `PASS` (12단계 진입 `GO`).** 상세 실측 분석·21단계 분해·병목 순위·M6~M12 이론 추정은 [M3_PERFORMANCE_BENCHMARK.md](M3_PERFORMANCE_BENCHMARK.md), 계층별 지원 한도 판정은 [M3_SUPPORTED_LIMITS.md](M3_SUPPORTED_LIMITS.md), 시각화 SVG·JSON·CSV는 `docs/assets/m3-performance/`에 기록했다. `.local-mc-test/build-09/` 및 `.local-mc-test/fault-10/`을 SHA-256 100% 보존한 상태에서 전용 격리 환경(`.local-mc-test/benchmark-11/`, `25590~25593`)에서 **80블록 기준 집 5/5회(`4.08~4.11 s`, `19.58 blk/s`, 예산 `3.43%`) + 80블록 복구 5/5회(`4.08~4.09 s`)**, **256블록 5/5회(`12.93~25.75 s`, 예산 `21.46%`)**, **512블록 5/5회(`25.72~52.13 s`, 예산 `43.44%`, 최대 단일 호출 `119.98 ms`)**, **관찰 1~4,096셀 11종(음수 4,096셀 `251,749 B` = `96.03%`)**, **합성 `FileJournal` 냉간 재생(10k/50k)** 및 신규 Vitest 4건(`AT-08` 10초 타임아웃·`>256 KiB` 초과 거절 포함)과 Java 48건·루트 TS 11패키지 92파일 428건 무캐시 2회 연속 통과를 확인했다. 현행 제품 `SimulationLlmAdapter` 생성 한도(80블록), 실행 엔진 권장 상한(256블록), 정책 상한 조건부 검증(512블록)을 분리 확정했다.

---

### 12단계. M3 전체 통합 검증, 감사 및 완료 판정

- **단계명**: 12. M3 전체 통합 검증, 보안 감사, 실제 CLI 데모 기록 및 M4 진입 판정
- **목적**: [ROADMAP.md](ROADMAP.md) M3 완료 증거와 `REQUIREMENTS.md` §5.2 2단계(실제 Minecraft + 모의 LLM + CLI) 통과 조건을 전수 감사하고 최종 `PASS`/`GO` 판정을 기록한다.
- **선행 조건**: 01~11단계 전체 완료.
- **실제 구현 범위**:
  - 실제 Paper 서버 + CLI 데모(건축·복구·취소·`UNKNOWN` 격리 해제·`SIGKILL` 재시작) 마스킹 로그 기록 (`docs/M3_CLI_DEMO.md`).
  - 전체 품질 명령 무캐시 2회 연속 실행(`TURBO_FORCE=true pnpm build/typecheck/test`, `pnpm lint`, `pnpm format:check`), Java `./gradlew test`, 실제 Paper 통합 테스트(`pnpm test:minecraft-real`).
  - 패키지 의존성 감사(핵심 엔진 Minecraft 프로토콜 의존 `0건`, `@voxelmind/test-support` 제품 의존 `0건`, `WorldPort.apply` 우회 경로 `0건`, 비밀정보 마스킹 감사).
  - `docs/M3_VERIFICATION.md` 최종 보고서 작성 및 `docs/ROADMAP.md`·`docs/REQUIREMENTS.md`·`README.md` 갱신.
- **제외 범위**: 실제 LLM API 연동(M4), MCP 서버(M5).
- **관련 패키지**: 전체 워크스페이스 11개 패키지 + `integrations/minecraft-paper-plugin/`.
- **신규 및 수정 예정 파일**: 신규 `docs/M3_VERIFICATION.md`, `docs/M3_CLI_DEMO.md`; 수정 `docs/ROADMAP.md`, `docs/REQUIREMENTS.md`, `README.md`.
- **관련 공개 계약**: 전체 공개 계약 일관성 검증.
- **필수 테스트**: 모의 전체 스위트 무캐시 2회 연속 + Java 단위 테스트 + 실제 Paper `AT-01~05`·`AT-10` 통합 스위트 전체 통과.
- **장애 주입 시나리오**: 10단계 전체 회귀 재확인.
- **완료 조건**: `ROADMAP.md` M3 완료 증거 충족, 미해결 제한(오프라인 root 변조, `SIGKILL` 시 `CLOSED(UNKNOWN)` 소유권 제외, 실제 지원 규모) 공개, M4(`Q-02`) 진입 판정 기록.
- **관련 AT/NFR**: `AT-01~05`, `AT-07`, `AT-10`, `NFR-01~08`, `FR-01~12` (자연어 해석 품질 제외).
- **다음 단계 진입 조건**: M3 12/12 `PASS` 및 M4(`Q-02` 실제 LLM 연동) 준비 `GO` 판정.
- **완료 판정 (2026-12-22): `PASS` / M3 전체 마일스톤 `PASS` (M4 진입 `GO` — `Q-02` 확정 조건부).** 상세 감사 결과·요구사항 및 인수 테스트 추적표·안전 계약 감사·11단계 성능 독립 재검산(P3 단위·환산·표현 3건 수정)·M4 및 M6~M12 확장성 평가는 [M3_VERIFICATION.md](M3_VERIFICATION.md), 실제 CLI 데모 가이드 및 `.local-mc-test/final-12/` 18단계 마스킹 실행 기록은 [M3_CLI_DEMO.md](M3_CLI_DEMO.md)에 기록했다. 기존 `.local-mc-test/{build-09,fault-10,benchmark-11}/` 및 `docs/assets/*` 원본을 SHA-256 100% 보존하고, Java 클린 빌드(48건) 및 루트 TypeScript 무캐시 2회 연속 회귀(11패키지 92파일 428건) 통과를 확인했다.
