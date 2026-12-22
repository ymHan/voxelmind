# VoxelMind M3 실제 Minecraft CLI 실행 데모 가이드

- 작성일: 2026-12-22
- 검증 환경: Ubuntu `24.04.5` (WSL2 `ext4`), Node.js `v24.13.1`, pnpm `12.21.0`, OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3`, Minecraft Java `1.21.11` / Paper Build `133`, `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`)
- 관련 문서: [M3_VERIFICATION.md](M3_VERIFICATION.md), [CLI.md](CLI.md), [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md)

> **안전 고지**: 본 가이드의 모든 명령은 `pnpm voxelmind --help`에 실제로 존재하는 제품 CLI 명령과 옵션만 사용한다. 실제 인증 토큰(`bridge.token`, `bridge.secret`, `writeApprovalToken`)과 내부 `approvalId` 원문은 모두 `<REDACTED>`로 치환했다. 기존 사용자 Minecraft 월드에는 절대 접근하지 않는다.

---

## 1. 사전 준비 및 지원 환경

- **OS / 파일시스템**: Linux 또는 WSL2 **`ext4`** 등 POSIX `flock(2)` 지원 로컬 파일시스템(`drvfs`/9p 마운트는 자동 거절).
- **런타임**: Node.js `24.x` (`v24.13.1`), pnpm `12.x` (`12.21.0`), OpenJDK `21` (`JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64`).
- **Minecraft 서버**: 공식 Paper `1.21.11` Build `133` (`paper-1.21.11-133.jar`, SHA-256 검증 필수) 및 개발자 본인의 직접 `eula=true` 동의([MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md) §4~§6).
- **빌드 준비**:
  ```bash
  # 1. Java 브리지 플러그인 빌드
  cd integrations/minecraft-paper-plugin
  ./gradlew clean build --offline --no-daemon

  # 2. 저장소 루트 TypeScript 패키지 및 CLI 빌드
  cd ../..
  pnpm build
  ```

---

## 2. 격리 Paper 서버 및 브리지 설정

전용 격리 디렉터리(예: `.local-mc-test/my-demo/`) 아래에 서버·브리지 런타임(`0700`)·브리지 데이터(`0700`)·CLI 설정(`0700`)을 분리한다.

1. **`server.properties`** (로컬 루프백 전용·외부 플레이어 차단):
   - `server-ip=127.0.0.1`, `server-port=25595` (미사용 포트)
   - `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`
   - `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`
   - `gamemode=creative`, `force-gamemode=true`, `level-type=minecraft\:flat`, `level-name=final12_demo_world`
2. **플러그인 배치 및 `plugins/VoxelMindBridge/bridge-bootstrap.properties` (`0600`)**:
   - 최초 1회는 `mode=bootstrap-only`로 기동해 Superflat 월드를 생성하고 대상 영역 청크를 사전 생성(`forceload add -32 -32 32 32` → `save-all flush` → `forceload remove all` → `stop`)한다.
   - 이후 `mode=bridge-v1`, `expectedMinecraftVersion=1.21.11`, `runtimeDir`, `dataDir`, `worldName`, `authorizedPlanId`, `writeApprovalToken`, `allowedWriteBounds=-32,-64,-32:32,319,32`, `checkpointRegion=-2,-2,-2:6,5,6`를 설정하고 `chmod 600`을 적용한다.
3. **CLI Minecraft 프로파일 설정 파일 (`0600`)**:
   - [docs/examples/minecraft-config.example.json](examples/minecraft-config.example.json)을 복사해 `bridgeSocketPath`, `tokenFilePath`, `secretFilePath`, `expectedCanonicalWorldId`, `worldAliases`, `allowedRegion`, `allowedBlocks`(`minecraft:stone`, `minecraft:oak_planks`), `authorizedPlanId`, `writeApprovalTokenFilePath`를 채우고 `chmod 600`을 적용한다.

---

## 3. 3터미널 실행 절차 (실제 지원 CLI 명령 전체)

### 터미널 1 — 격리 Paper 서버 기동

```bash
cd .local-mc-test/final-12/server
java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
```

정상 기동 확인 로그: `[VoxelMindBridge] ENABLED ... mode=bridge-v1` 및 `Done (...)! For help, type "help"`.

### 터미널 2 — 실제 Minecraft 프로파일 로컬 작업 서비스 시작

```bash
pnpm voxelmind service start \
  --profile minecraft \
  --config .local-mc-test/final-12/cfg/minecraft-config.local.json \
  --data-dir .local-mc-test/final-12/sdata \
  --runtime-dir .local-mc-test/final-12/srt
```

실제 출력 예시:

```text
[VoxelMind 로컬 작업 서비스 시작 완료]
프로파일: minecraft (실제 Minecraft Paper 브리지 연동 · 설계 모델: 모의 모델)
대상 세계 (canonicalWorldId): mc-paper:7b9efaa3-879d-4d4b-9c18-70b2d5bf6f20:f2dc3154-54c3-4122-97a5-869d642b1f61:minecraft:overworld
브리지 모드: bridge-v1 | 단독 편집: INTACT | 제품 쓰기 준비: 예 (개별 작업 승인 필수)
```

### 터미널 3 — 실제 CLI 작업 실행

공통 런타임 경로를 환경 변수로 지정하면 모든 명령에서 `--runtime-dir`을 생략할 수 있다(개별 지정도 가능).

```bash
export VOXELMIND_RUNTIME_DIR="$PWD/.local-mc-test/final-12/srt"
```

#### (1) 서비스 상태 및 세계 식별 확인

```bash
pnpm voxelmind service status
# 자동화용 JSON 출력:
pnpm voxelmind service status --json
```

`profile=minecraft`, `llmMode=simulation`, `exclusiveEditingStatus=INTACT`, `ledgersHealthy=true`, `productWriteReady=true`를 확인한다.

#### (2) 건축 계획 준비 (`prepare`, 쓰기 0회)

```bash
pnpm voxelmind prepare \
  --goal "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘." \
  --world mc-final12 \
  --region 0,0,0:4,3,4
```

#### (3) 저장된 계획 조회 및 미리보기 (`get`)

```bash
pnpm voxelmind get <taskId>
```

`phase=AWAITING_APPROVAL`, 대상 영역 `(0,0,0)~(4,3,4)`(5×4×5, 목표 100셀: `stone` 25 + `oak_planks` 55 + 명시 공기 20), `planHash`, `revision`을 확인한다. 이 시점까지 실제 서버 원장(`bridge-ledger.log`) 기록은 **`0 B`**이다.

#### (4) 명시적 사용자 승인 (`approve`)

대화형 확인 프롬프트(기본: 거부)에서 `yes` 또는 `planHash` 앞 8자리를 직접 입력해 승인을 발급한다.

```bash
pnpm voxelmind approve <taskId>
```

(사전에 미리보기를 검증한 자동화·스크립트 환경에서는 세 가지 플래그를 모두 결합할 때만 비대화형 확인이 허용된다: `pnpm voxelmind approve <taskId> --confirm-plan-hash <SHA256> --confirm-revision <N> --confirm-yes`.)

#### (5) 승인된 계획 실행 (`execute`) 및 최종 결과 조회 (`get`)

```bash
pnpm voxelmind execute <taskId> --approval <approvalId>
pnpm voxelmind get <taskId>
```

전체 `target` 100셀 재관찰이 모두 일치할 때만 `COMPLETED`가 기록된다.

#### (6) 실행 전·중 취소 (`cancel`)

```bash
pnpm voxelmind cancel <taskId>
```

변경·미확인 `0건`이면 `CANCELLED`, 일부 변경 또는 미확인이 있으면 `PARTIAL`로 종결되며 취소 접수 이후 신규 발행은 `0회`다.

#### (7) 별도 승인 기반 역순 복구 (`recover` → `get` → `approve` → `execute`)

```bash
pnpm voxelmind recover <sourceTaskId>
pnpm voxelmind get <recoveryTaskId>
pnpm voxelmind approve <recoveryTaskId>
pnpm voxelmind execute <recoveryTaskId> --approval <recoveryApprovalId>
```

복구는 원본 작업이 공기에서 설치했고 `mcown-v2` 소유 증거 및 현재 블록 값이 모두 일치하는 좌표만 **엄격 역순**으로 `minecraft:air`로 되돌린다. 원본 `BUILD` 승인으로는 복구를 실행할 수 없다.

#### (8) 결과 불명(`UNKNOWN`) 세계 격리 사후 대조 및 해제 (`reconcile`)

```bash
# 종결 증거(mccls-v2) 확인 + 후속 재관찰(mcobs-v2) + 격리 원자 해제
pnpm voxelmind reconcile <taskId>

# 격리 해제를 시도하지 않고 읽기 전용 대조 결과만 확인
pnpm voxelmind reconcile <taskId> --no-release-quarantine
```

종결 증거 누락, `PENDING` 잔존, 재관찰 실패 시 격리는 자동 해제되지 않으며 원래 실행 결과(`PARTIAL`/`INTERRUPTED`/`FAILED`)도 `COMPLETED`로 소급 변경되지 않는다.

#### (9) 안전한 종료

```bash
# 터미널 3: 로컬 작업 서비스 정상 종료
pnpm voxelmind service stop
```

이어서 터미널 1(Paper 서버 콘솔)에 `stop`을 입력해 `CHECKPOINT_SAVED` 및 `CLEAN_SHUTDOWN`(종료 코드 `0`)을 확인한다.

---

## 4. M3 12/12 실제 실행 검증 기록 (`.local-mc-test/final-12/`)

아래는 M3 12/12 최종 통합 감사에서 실제 격리 Paper `1.21.11` Build `133` 서버(`127.0.0.1:25595`, `final12_demo_world`)를 대상으로 수행한 마스킹된 실측 결과다.

| 단계                     | 실행 명령 / 작업 ID                                                                                        | 실제 결과 및 검증 증거                                                                                                                                                                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1~4. 서버·서비스 기동    | `service start --profile minecraft` · `service status`                                                     | `INTACT`, `ledgersHealthy=true`, `productWriteReady=true`, `canonicalWorldId` 일치                                                                                                                                                                                           |
| 5. 사전 관찰             | `readWithEvidence` `(0,0,0)~(4,3,4)` & `(-2,-2,-2)~(6,5,6)`                                                | 내부 100셀 전부 `minecraft:air` (`snapshotHash=5d84984285e7e769...`, `causalSeq=1`), 외곽 548셀 기록                                                                                                                                                                         |
| 6~8. 사전 만료·중단 확인 | `task-d31ed4de-1` (서비스 종료→재시작), `task-d31ed4de-8` (5분 대기 만료)                                  | 각각 `INTERRUPTED`, `EXPIRED (APPROVAL_TIMEOUT)` 종결, `bridge-ledger.log = 0 B`                                                                                                                                                                                             |
| 9~12. **BUILD 실행**     | `prepare` → `approve` → `execute` → `get` (`task-d31ed4de-15`, `exec-d31ed4de-22`)                         | **`COMPLETED`** (`execute` `4,361.71 ms`, `80/80` 적용, `mismatches=0`, `unverified=0`, `unknown=0`), 중복 `execute` 0쓰기 멱등, 독립 관찰 100/100셀 일치(`stone` 25 + `oak_planks` 55 + `air` 20, `snapshotHash=2949444c5a2cf630...`, `causalSeq=88`), 외곽 548/548셀 0변경 |
| 13. **정상 재시작 보존** | `service stop` + Paper `stop` → 양측 재기동 → `service status` + `get` + 독립 관찰                         | `CHECKPOINT_SAVED mutations=80`, 재기동 후 `INTACT`, `COMPLETED` 보존, `snapshotHash` 100% 일치, `causalSeq` `88→92`, 추가 쓰기 `0 B`                                                                                                                                        |
| 14~17. **RECOVERY 실행** | `recover task-d31ed4de-15` → 별도 `approve` → `execute` → `get` (`task-d31ed4de-187`, `exec-d31ed4de-194`) | 승인 전 추가 쓰기 `0 B`, 실행 **`COMPLETED`** (`execute` `4,324.81 ms`, 80/80 엄격 역순 복구, 제외 `0건`), 최초 공기 `snapshotHash=5d84984285e7e769...` 100% 복원(`causalSeq=175`), 외곽 548/548셀 0변경, 원본 BUILD `COMPLETED` 보존                                        |
| 18. **정상 종료**        | `service stop` + Paper `stop`                                                                              | 양측 exit `0`, UDS 소켓·토큰 정리 완료, 잔존 프로세스 `0건`                                                                                                                                                                                                                  |

---

## 5. 실제 건축 결과 확인 및 오류 해결

- **직접 Minecraft 클라이언트에서 완성된 기준 집 확인하기**:
  - 최초 기준 집이 영속 보존된 데모 월드(`.local-mc-test/build-09/server/build09_world/`)는 원본 단독 편집 보호를 유지한 채 별도 `spectator` 관찰 복제본으로 안전하게 확인할 수 있다. 상세 절차는 [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md)를 참고한다.
- **주요 오류 해결**:
  - `WORLD_UNAVAILABLE`: Paper 서버 미기동 또는 브리지 소켓 단절 상태. 시뮬레이션으로 자동 대체되지 않으므로 Paper `mode=bridge-v1` 기동 후 재시도한다.
  - `FORBIDDEN` (`canonicalWorldId` 불일치 또는 설정 권한 오류): `minecraft-config.local.json` 및 비밀 파일 권한을 `0600`, 디렉터리를 `0700`으로 맞추고 `expectedCanonicalWorldId`가 실제 서버 `server-identity.json`·`uid.dat`와 일치하는지 확인한다.
  - `APPROVAL_TIMEOUT` / `APPROVAL_EXPIRED`: 승인 대기(5분) 또는 발급된 승인 유효기간(5분) 만료. `prepare`로 새 계획을 준비해 다시 검토·승인한다.
  - `WORLD_QUARANTINED`: 미확인 쓰기(`UNKNOWN`)가 남아 새 쓰기가 차단된 상태. 원인 해소 후 `pnpm voxelmind reconcile <taskId>`로 종결 증거와 재관찰을 확정한다.
  - `BUSY`: 같은 세계에 진행 중·승인 대기 중인 작업이 있거나 중복 서비스가 이미 잠금을 보유한 상태. 기존 작업을 `get`/`cancel`하거나 중복 서비스를 종료한다.
