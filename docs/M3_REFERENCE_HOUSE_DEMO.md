# VoxelMind M3 09/12 기준 집 자동 건축 데모 및 직접 확인 가이드

- 대상 단계: **M3 09/12 — 실제 Minecraft 기준 집 자동 건축 및 `AT-01~03` 통합 검증**
- 작성일 / 실증일: 2026-12-22
- 상위 문서: [M3_REFERENCE_HOUSE_VERIFICATION.md](M3_REFERENCE_HOUSE_VERIFICATION.md), [M3_PLAN.md](M3_PLAN.md), [CLI.md](CLI.md), [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md)
- 검증 환경: Minecraft Java Edition `1.21.11` · Paper Build `133` · `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`) · OpenJDK `21.0.13.1` · Node.js `v24.13.1` · pnpm `12.21.0` · Linux WSL2 Ubuntu `24.04.5` (`ext4`)

> **보안 및 비밀정보 비노출 고지**
> 이 문서의 모든 명령 로그에서 실제 `bridge.token`, `bridge.secret`, `write-approval.token`, `session.token`, `confirm.secret`, 내부 `approvalId` 및 `mcown-v2` 소유권 증거 원문은 제외하거나 `<REDACTED>`로 표기했습니다.

---

## 1. 보존된 기준 집 데모 월드 요약

| 항목                             | 값                                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 보존된 테스트 루트 경로          | `.local-mc-test/build-09/` (Git 미추적, 기존 사용자 월드와 완전 분리)                                                               |
| 서버 실행 경로                   | `.local-mc-test/build-09/server/` (`paper-1.21.11-133.jar`)                                                                         |
| 보존된 월드 디렉터리             | `.local-mc-test/build-09/server/build09_world/`                                                                                     |
| Minecraft Java Edition 대상 버전 | `1.21.11` (Paper Build `133`)                                                                                                       |
| 로컬 바인딩                      | `127.0.0.1:25573` (RCON 비활성화, Query 비활성화, `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`) |
| `canonicalWorldId`               | `mc-paper:c8601d51-2b5e-4428-9fc7-bb66f359e067:4ac1409a-7d7a-4c1d-b6d7-084b3e66ee08:minecraft:overworld`                            |
| 건축 좌표 / 크기                 | `(0,0,0) ~ (4,3,4)` / `5×4×5` (`minecraft:stone` 25개, `minecraft:oak_planks` 55개, 명시 `minecraft:air` 20셀)                      |
| 출입구 좌표                      | `(2,1,0)`, `(2,2,0)` (전면 `z=0` 중앙, 폭 1 × 높이 2)                                                                               |
| 완료 작업 ID / 실행 ID           | `task-f6a65a55-8` / `exec-f6a65a55-15` (`COMPLETED`, 서버 재시작 후 100/100셀 영속 보존 확인)                                       |

---

## 2. 실제 실행된 3터미널 제품 경로 재현 절차

### 터미널 1 — 격리 Paper 서버 기동

```bash
cd .local-mc-test/build-09/server
java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
```

정상 기동 확인:

- `[VoxelMindBridge] Loading server plugin VoxelMindBridge v0.1.0`
- `Starting Minecraft server on 127.0.0.1:25573`
- `Done (...)! For help, type "help"`

### 터미널 2 — VoxelMind 로컬 작업 서비스 기동 (`--profile minecraft`)

```bash
pnpm voxelmind service start \
  --profile minecraft \
  --config "$PWD/.local-mc-test/build-09/cfg/minecraft-config.local.json" \
  --data-dir "$PWD/.local-mc-test/build-09/sdata" \
  --runtime-dir "$PWD/.local-mc-test/build-09/srt"
```

실제 출력 요약:

```text
[VoxelMind 로컬 작업 서비스 시작 완료]
프로파일: minecraft (실제 Minecraft Paper 브리지 연동 · 설계 모델: 모의 모델)
대상 세계 (canonicalWorldId): mc-paper:c8601d51-2b5e-4428-9fc7-bb66f359e067:4ac1409a-7d7a-4c1d-b6d7-084b3e66ee08:minecraft:overworld
브리지 모드: bridge-v1 | 단독 편집: INTACT | 제품 쓰기 준비: 예 (개별 작업 승인 필수)
인증 주체: local-uid-1000
```

### 터미널 3 — 상태 확인 → 계획 준비 → 미리보기 → 사용자 승인 → 80블록 건축 → 결과 확인

```bash
export VOXELMIND_RUNTIME_DIR="$PWD/.local-mc-test/build-09/srt"

# 1. 서비스·브리지·단독 편집 상태 확인
pnpm voxelmind service status

# 2. 기준 집 계획 준비 (외부 LLM 호출 없음, 블록 변경 0회)
pnpm voxelmind prepare \
  --goal "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘." \
  --region 0,0,0:4,3,4 \
  --request-id req-m3-09-reference-house-02

# 3. 영속 저장된 계획 미리보기 조회 (승인 전 변경 0회 확인)
pnpm voxelmind get task-f6a65a55-8

# 4. 명시적 사용자 승인 (프롬프트에 'yes' 또는 planHash 앞 8자리 입력)
pnpm voxelmind approve task-f6a65a55-8

# 5. 승인 소비 및 80블록 순차 건축 실행
pnpm voxelmind execute task-f6a65a55-8 --approval <APPROVAL_ID_REDACTED>

# 6. 최종 영속 결과 조회
pnpm voxelmind get task-f6a65a55-8
```

실제 최종 `get` 출력:

```text
[작업 조회 — task-f6a65a55-8]
작업 ID: task-f6a65a55-8
작업 종류: BUILD
현재 단계: 완료 (COMPLETED) (revision 172)
세계 게이트: 사용 가능 (AVAILABLE)
실행 프로파일: minecraft (실제 Minecraft Paper 서버 · 모의 설계 모델)
대상 세계: mc-paper:c8601d51-2b5e-4428-9fc7-bb66f359e067:4ac1409a-7d7a-4c1d-b6d7-084b3e66ee08:minecraft:overworld
요청 영역: (0,0,0) ~ (4,3,4) [5x4x5]
정책 버전: minecraft-policy-v1
계획 해시 (planHash): cb748b30adbe9c7c8224742b5aac90c51e924c1f5fdf2dea5ec0475d751dbdc6
목표 좌표 수: 100셀 (명시 공기 20셀, 이미 일치 20셀) | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
실행 ID (executionId): exec-f6a65a55-15
진행 현황: 예정 80 | 확인 적용 80 | 미확인 0
--- 실행 결과 (ExecutionSummary) ---
최종 상태: COMPLETED
적용 80 | 미적용 0 | 미발행 0 | 미확인 0
목표 불일치: 0셀 | 목표 미확인: 0셀 | 복구 제외: 0건
다음 명령(복구 필요 시): voxelmind recover task-f6a65a55-8
```

### 서버 및 서비스 정상 종료 순서

```bash
# 터미널 3: 로컬 작업 서비스 정상 종료
pnpm voxelmind service stop

# 터미널 1: Paper 서버 콘솔에 stop 입력 (체크포인트 저장 및 청크 플러시 완료 후 종료 코드 0)
stop
```

---

## 3. 실제 재관찰 기반 건축 결과 시각화

> 아래 배치도와 SVG 등각 투영도는 저장된 계획이 아니라 **실제 Paper 서버 `world.readRegion` 재관찰 데이터**(`snapshotHash: c90a27c940bc576cc8229d281e3e9a8e0c65a34818795620c307ff396e290b48`, 재시작 후 동일 해시 검증 완료)로부터 생성한 시각화이며, **Minecraft 클라이언트 화면 캡처가 아닙니다.**

- 등각 투영 SVG (의존성 없음): [m3-reference-house-isometric.svg](assets/m3-reference-house-isometric.svg)
- 범례: `S` = `minecraft:stone` (25개), `W` = `minecraft:oak_planks` (55개), `.` = `minecraft:air` (20셀)

```text
[Y = 0 : 돌 바닥 (stone 25)]          [Y = 1 : 벽 1층 (oak_planks 15, air 10)]
z=0: S S S S S                        z=0: W W . W W   <- 출입구 (2,1,0)
z=1: S S S S S                        z=1: W . . . W
z=2: S S S S S                        z=2: W . . . W
z=3: S S S S S                        z=3: W . . . W
z=4: S S S S S                        z=4: W W W W W

[Y = 2 : 벽 2층 (oak_planks 15, air 10)]  [Y = 3 : 지붕 (oak_planks 25, 무지지 배치)]
z=0: W W . W W   <- 출입구 (2,2,0)        z=0: W W W W W
z=1: W . . . W                            z=1: W W W W W
z=2: W . . . W                            z=2: W W W W W
z=3: W . . . W                            z=3: W W W W W
z=4: W W W W W                            z=4: W W W W W

[전면 입면도 (z=0, 북쪽 +Z 방향 바라봄)]   [측면 입면도 (x=0, 동쪽 +X 방향 바라봄)]
y=3: W W W W W                            y=3: W W W W W
y=2: W W . W W                            y=2: W W W W W
y=1: W W . W W                            y=1: W W W W W
y=0: S S S S S                            y=0: S S S S S
     x=0 1 2 3 4                               z=0 1 2 3 4
```

---

## 4. 개발자가 직접 Minecraft 클라이언트에서 확인하는 방법 (안전 관찰 복제본 절차)

### 4.1 원본 실증 세계 보호 원칙

- 원본 실증 서버(`.local-mc-test/build-09/`)는 **단독 편집 모드(`max-players=0`, `white-list=true`, `enforce-whitelist=true`, `online-mode=true`, `VoxelMindBridge` 단독 편집 감시)**로 보호됩니다.
- **원본 `.local-mc-test/build-09/server/build09_world/`에 플레이어 접속을 허용하거나 단독 편집 보호를 해제하지 마세요.** 플레이어가 원본 세계에 접속하면 단독 편집 연속성 및 체크포인트 검증 대상이 오염됩니다.
- 또한 **인증 비활성화(`online-mode=false`)나 외부 포트 공개(`0.0.0.0`)를 기본 방법으로 사용하지 마세요.**

### 4.2 별도 관찰용 복제 월드 생성 및 접속 절차 (개발자 요청 시)

1. **원본 서버가 완전히 종료된 상태인지 확인**합니다.
   ```bash
   ps aux | grep -i paper-1.21.11 | grep -v grep || echo "clean"
   ```
2. **별도 관찰 전용 디렉터리로 월드와 서버 JAR만 복제**합니다(`VoxelMindBridge` 플러그인은 복사하지 않거나 `mode=bootstrap-only`로 분리해 원본 원장/체크포인트와 완전히 단절).
   ```bash
   mkdir -p .local-mc-test/build-09-view
   cp .local-mc-test/build-09/server/paper-1.21.11-133.jar .local-mc-test/build-09-view/
   cp .local-mc-test/build-09/server/eula.txt .local-mc-test/build-09-view/
   cp -r .local-mc-test/build-09/server/build09_world .local-mc-test/build-09-view/
   ln -s "$PWD/.local-mc-test/server/cache" .local-mc-test/build-09-view/cache
   ln -s "$PWD/.local-mc-test/server/libraries" .local-mc-test/build-09-view/libraries
   ln -s "$PWD/.local-mc-test/server/versions" .local-mc-test/build-09-view/versions
   ```
3. **관찰 전용 `server.properties` 작성** (로컬 루프백 전용, 정품 인증 유지, 화이트리스트 유지, 관전자 모드 강제, RCON/Query 비활성화):
   ```properties
   server-ip=127.0.0.1
   server-port=25580
   online-mode=true
   white-list=true
   enforce-whitelist=true
   max-players=1
   gamemode=spectator
   force-gamemode=true
   difficulty=peaceful
   level-name=build09_world
   enable-rcon=false
   enable-query=false
   enable-command-block=false
   allow-flight=true
   ```
4. **관찰용 복제 서버 기동 및 본인 정품 계정 1개만 화이트리스트 등록**:
   ```bash
   cd .local-mc-test/build-09-view
   java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
   ```
   서버 콘솔에서:
   ```text
   whitelist add <본인_마인크래프트_계정명>
   ```
5. **Windows Minecraft Java Edition `1.21.11`에서 WSL2 `localhost` 접속**:
   - WSL2는 기본적으로 `localhost` 포워딩을 지원하므로 Windows Minecraft Java Edition `1.21.11` → 멀티플레이어 → 직접 연결에서 **`127.0.0.1:25580`** (또는 `localhost:25580`)으로 접속합니다. (만약 WSL2 미러드/NAT 설정상 `localhost` 포워딩이 비활성화된 환경이라면 방화벽을 열지 말고 WSL2 내부 IP 확인 후 로컬 전용으로만 접근하세요.)
6. **건축물 관찰 추천 위치 및 방향**:
   - 기준 집 좌표: **`(0, 0, 0) ~ (4, 3, 4)`** (Superflat 지반 `y=-61` 위 공중 배치; `y=0..3` 구간에 돌 바닥과 참나무 판자 벽·지붕이 떠 있는 형태)
   - 서버 콘솔에서 관전자 텔레포트:
     ```text
     # 전면 출입구 (2,1,0)~(2,2,0) 정면 관찰 (남쪽에서 북쪽 +Z 방향을 바라봄)
     tp <본인_계정명> 2.5 2.0 -4.5 0 10

     # 북동쪽 대각선 항공 조감 (지붕·벽·바닥 동시 확인)
     tp <본인_계정명> 8.5 6.5 -4.5 135 28

     # 내부 3×3 빈 공간 및 출입구 확인
     tp <본인_계정명> 2.5 1.5 2.5 180 0
     ```
7. **관찰 완료 후 정상 종료**:
   - 복제 서버 콘솔에 `stop`을 입력해 종료합니다. 관찰이 끝난 `.local-mc-test/build-09-view/`는 언제든 삭제해도 원본 `.local-mc-test/build-09/`에는 영향이 없습니다.
