# VoxelMind M3 09/12 검증 보고서 — 실제 Minecraft 기준 집 자동 건축 및 `AT-01~03` 통합 검증

- 최종 판정: **M3 09/12 `PASS` · M3 10/12 (취소·장애·재시작·복구 `AT-04/05/10`) 진입 가능 (`GO`)**
- 작성일 / 실증일: 2026-12-22
- 기준선 커밋(HEAD): `0adb423` (`M3 08 Minecraft 어댑터와 로컬 작업 서비스 통합 및 CLI 프로필 추가`)
- 상위 문서: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md), [M3_CLI_INTEGRATION_VERIFICATION.md](M3_CLI_INTEGRATION_VERIFICATION.md), [REQUIREMENTS.md](REQUIREMENTS.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md)
- 관련 채택 ADR: [ADR-0001](adr/0001-module-boundaries-and-package-ownership.md) ~ [ADR-0011](adr/0011-minecraft-bridge-protocol.md)

> **실제 서버 실증과 모의 장애 주입의 엄격 구분**
> 본 보고서는 실제 격리 Paper `1.21.11` Build `133` 서버에서 검증한 결과와, 모의 브리지·가상 단조 시계 기반 장애 주입 테스트(`apps/cli/test/minecraft-reference-house-at01-03.test.ts`)에서 검증한 결과를 모든 표와 본문에서 명확히 분리하여 기록한다. 모든 실제 인증 토큰, 내부 `approvalId`, `mcown-v2` 소유권 증거 원문은 기록에서 제외했다.

---

## 1. 실제 서버 및 실행 환경

| 항목                                 | 실제 확인 값                                                                                                                                                                                                                                                |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 운영체제 / 파일시스템                | Linux WSL2 Ubuntu `24.04.5` (`ext4`)                                                                                                                                                                                                                        |
| Node.js / pnpm                       | Node.js `v24.13.1`, pnpm `12.21.0`                                                                                                                                                                                                                          |
| JDK / Gradle Wrapper                 | OpenJDK `21.0.13.1`, Gradle Wrapper `8.14.3`                                                                                                                                                                                                                |
| Minecraft Java Edition / Paper       | Minecraft `1.21.11` / Paper Build `133` (`paper-1.21.11-133.jar`)                                                                                                                                                                                           |
| 브리지 플러그인                      | `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`)                                                                                                                                                                                                                 |
| 대표 데모 서버 경로 / 포트           | `.local-mc-test/build-09/server/` · `127.0.0.1:25573` (보존 완료)                                                                                                                                                                                           |
| 무쓰기 AT-02/03 실서버 경로 / 포트   | `.local-mc-test/at09-ro/server/` · `127.0.0.1:25574` (별도 격리)                                                                                                                                                                                            |
| 추가 AT-01/확장성 실서버 경로 / 포트 | `.local-mc-test/at09-extra/server/` · `127.0.0.1:25575` (별도 격리)                                                                                                                                                                                         |
| 서버 격리 보안 구성                  | `server-ip=127.0.0.1`, `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`, `enable-rcon=false`, `enable-query=false`, `enable-command-block=false`, `gamemode=creative`, `level-type=minecraft:flat`, 기존 사용자 월드 미접근 |
| VoxelMind 실행 프로파일              | `--profile minecraft`, `llmMode=simulation` (외부 LLM API 호출 `0회`)                                                                                                                                                                                       |

---

## 2. 건축 대상 세계와 좌표

| 항목               | 실측 값                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 월드 이름          | `build09_world` (Creative Superflat, `y=-64` bedrock, `y=-63..-62` dirt, `y=-61` grass_block, `y=-60..319` air)     |
| `serverInstanceId` | `c8601d51-2b5e-4428-9fc7-bb66f359e067`                                                                              |
| `worldUid`         | `4ac1409a-7d7a-4c1d-b6d7-084b3e66ee08`                                                                              |
| `dimensionKey`     | `minecraft:overworld`                                                                                               |
| `canonicalWorldId` | `mc-paper:c8601d51-2b5e-4428-9fc7-bb66f359e067:4ac1409a-7d7a-4c1d-b6d7-084b3e66ee08:minecraft:overworld`            |
| 건축 영역          | `(0,0,0) ~ (4,3,4)` (`5×4×5`, 총 `100셀`, `[-64, 319]` 높이 및 허용 영역 `(-32,-64,-32)~(32,319,32)` 내부)          |
| 인접 비교 영역     | `(-2,-2,-2) ~ (6,5,6)` (`9×8×9`, 총 `648셀` — 내부 100셀 + 외곽 548셀, `checkpointRegion` 일치)                     |
| 청크 준비 상태     | `forceload add -32 -32 32 32` + `save-all flush` 사전 생성 (`r.-1.-1.mca`, `r.-1.0.mca`, `r.0.-1.mca`, `r.0.0.mca`) |

---

## 3. 기존 기준 집 설계 사양

저장소의 기존 기준 설계(`packages/test-support/src/fixtures/small-house.ts`, `apps/cli/src/simulation/sim-llm.ts`)를 1셀도 변경하지 않고 그대로 사용했다.

| 구성 요소                    | 상대 좌표 (`dx, dy, dz`) | 블록 ID                                                   |   셀 수 |
| ---------------------------- | ------------------------ | --------------------------------------------------------- | ------: |
| 바닥 (`dy = 0`)              | `x=0..4, y=0, z=0..4`    | `minecraft:stone`                                         |      25 |
| 외벽 1·2층 (`dy = 1..2`)     | 외곽 둘레 중 출입구 제외 | `minecraft:oak_planks`                                    |      30 |
| 출입구 (`dy = 1..2`)         | `(2,1,0)`, `(2,2,0)`     | `minecraft:air` (명시 공기)                               |       2 |
| 내부 빈 공간 (`dy = 1..2`)   | `x=1..3, y=1..2, z=1..3` | `minecraft:air` (명시 공기)                               |      18 |
| 지붕 (`dy = 3`, 무지지 포함) | `x=0..4, y=3, z=0..4`    | `minecraft:oak_planks`                                    |      25 |
| **합계**                     | `(0,0,0) ~ (4,3,4)`      | 고체 `80` (`stone` 25 + `oak_planks` 55) + 명시 공기 `20` | **100** |

---

## 4. 건축 이전 실제 Snapshot

실제 Paper `build09_world`에서 읽기 전용 `MinecraftWorldAdapter.readWithEvidence()`로 확보한 사전 기준 상태다.

| 항목                       | 건축 영역 `(0,0,0)~(4,3,4)`                                        | 비교 영역 `(-2,-2,-2)~(6,5,6)`                                     |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 전체 좌표 수               | `100셀`                                                            | `648셀`                                                            |
| 건축 이전 블록별 수량      | `minecraft:air`: `100`                                             | `minecraft:air`: `648`                                             |
| 기존 공기 좌표 수          | `100`                                                              | `648`                                                              |
| 기존 일치 / 불일치 좌표 수 | 일치 `20` (명시 공기) / 불일치 `80`                                | —                                                                  |
| `snapshotHash`             | `2ab7dabf4f1befbddc2c62ef6c37d0f26a81ce4fef5f9d6bbdc1ace50fc542e8` | `66834729276cc15d2d2980d404cb65183c8b7390d07413ac4955972fb8b76794` |
| `observationId`            | `obs-993e8682-71a2-402d-9613-e75c8512b6d0`                         | `obs-55ccd9b4-6543-42fc-b57b-58da0cd9271e`                         |
| `causalSeq`                | `1`                                                                | `2`                                                                |
| 관찰 시각 (UTC)            | `2026-12-22T03:29:37.110Z`                                         | `2026-12-22T03:29:37.159Z`                                         |

---

## 5. 계획 생성 및 명시적 사용자 승인

1. **1차 계획 준비 및 5분 승인 대기 만료 실증 (`task-f6a65a55-1`)**:
   - `pnpm voxelmind prepare --goal "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘." --region 0,0,0:4,3,4 --request-id req-m3-09-reference-house-01`로 생성(`planHash: ff993a5b...`, `revision: 6`).
   - 영속 `BuildPlan` 미리보기와 Y=0~3 층별 문자 배치도를 사용자에게 제시하고 승인을 대기했다.
   - 약 24분 대기 중 5분 승인 대기 한도(`300,000 ms`)가 경과하여 서비스가 자동으로 `EXPIRED (APPROVAL_TIMEOUT, revision 7)`로 종결하고 세계 게이트를 `AVAILABLE`로 반환했음을 실제 서버에서 확인했다(`approve task-f6a65a55-1` 시도 시 `INVALID_INPUT` 거절, 쓰기 `0회`).
2. **사용자 명시적 승인(`yes`) 수령 후 동일 결정론 계획 재준비 및 CLI 승인 (`task-f6a65a55-8`)**:
   - 사용자의 명시적 `yes` 승인에 따라 동일 세계·동일 영역 `(0,0,0)~(4,3,4)`·동일 `snapshotHash` (`2ab7dabf...`)·동일 100셀 목표·동일 80건 배치 계획 `task-f6a65a55-8` (`planHash: cb748b30adbe9c7c8224742b5aac90c51e924c1f5fdf2dea5ec0475d751dbdc6`, `revision: 6`)을 `pnpm voxelmind prepare`로 생성했다.
   - `pnpm voxelmind approve task-f6a65a55-8` 대화형 확인 프롬프트에 `yes`를 입력해 승인을 영속 저장(`revision: 7`, `expiresAt: 2026-12-22T04:01:27.495Z`, 소요 `128 ms`)했다.

---

## 6. 승인 이전 쓰기 0회 검증

| 확인 지점                                                 | 서버 `bridge-ledger.log` 크기 | `confirmedApplied` | 판정     |
| --------------------------------------------------------- | ----------------------------: | -----------------: | -------- |
| `task-f6a65a55-1` `AWAITING_APPROVAL` 및 `EXPIRED` 이후   |                         `0 B` |                `0` | **PASS** |
| `task-f6a65a55-8` `AWAITING_APPROVAL` 시점                |                         `0 B` |                `0` | **PASS** |
| `task-f6a65a55-8` `approve` 완료 직후 (`execute` 실행 전) |                         `0 B` |                `0` | **PASS** |

---

## 7. 80블록 실제 순차 건축

`pnpm voxelmind execute task-f6a65a55-8 --approval <REDACTED>`로 기존 제품 실행 경로 전체(`startExecution` 단일 영속 커밋 → `REVALIDATING` → `EXECUTING` → 블록별 `WRITE_INTENT` `fdatasync` → 동기 `WriteDispatch` → `MinecraftWorldAdapter` → `VoxelMindBridge` → Paper 메인 스레드 조건부 쓰기 → `bridge-ledger.log`/`ownership-ledger.log` `fsync` → `WRITE_RESULT` `fdatasync` → `EVALUATING` → `COMPLETED`)를 통과했다.

- `executionId`: `exec-f6a65a55-15`
- 최종 상태: **`COMPLETED`** (`revision: 172`)
- `confirmedApplied`: **`80`**, `confirmedNotApplied`: `0`, `notIssued`: `0`, `unknown`: `0`
- 서버 `bridge-ledger.log`: `160` 레코드 (`80 IN_PROGRESS` + `80 COMMITTED`, 고유 `operationId` `80건`, `APPLIED` `80건`, 중복 변경 `0회`, 자동 재발행 `0회`, 영역 밖 쓰기 `0건`)
- 서버 `ownership-ledger.log`: `80` `GRANTED` 레코드 (`60,885 B`)
- 동일 `approvalId` 중복 `execute` 재요청: 종료 코드 `0`, 기존 `COMPLETED` 멱등 반환, **추가 쓰기 `0회`**

---

## 8. 최종 100셀 상태 검증

`TaskService` 내부 평가기(`evaluateBuildPlanAfterExecution`)와 별도로, 독립적인 읽기 전용 `MinecraftWorldAdapter.readWithEvidence()`로 전체 100셀을 재관찰해 대조했다.

| 검증 항목                                           | 평가기 결과 (`ExecutionSummary`) |              독립 재관찰 결과 (`obs-53a078ec-...`, `causalSeq=87`) | 판정     |
| --------------------------------------------------- | -------------------------------: | -----------------------------------------------------------------: | -------- |
| 전체 관찰 좌표 수                                   |                              100 |                                                                100 | **PASS** |
| `minecraft:stone` 일치 (바닥)                       |                               25 |                                                                 25 | **PASS** |
| `minecraft:oak_planks` 일치 (벽 30 + 지붕 25)       |                               55 |                                                                 55 | **PASS** |
| 명시 `minecraft:air` 일치 (출입구 2 + 내부 18)      |                               20 |                                                                 20 | **PASS** |
| 출입구 `(2,1,0)`, `(2,2,0)` 공기 유지               |                             일치 |                                             일치 (`minecraft:air`) | **PASS** |
| 누락 / 중복 좌표                                    |                            0 / 0 |                                                              0 / 0 | **PASS** |
| `targetMismatches` / `targetUnverified` / `unknown` |                        0 / 0 / 0 |                                                          0 / 0 / 0 | **PASS** |
| 건축 후 `snapshotHash`                              |                                — | `c90a27c940bc576cc8229d281e3e9a8e0c65a34818795620c307ff396e290b48` | **PASS** |

---

## 9. 영역 밖 변경 검증

- 검증 범위: 인접 비교 영역 `(-2,-2,-2) ~ (6,5,6)` (`648셀`) 중 건축 영역 `(0,0,0)~(4,3,4)` (`100셀`)을 제외한 **외곽 `548셀`** + 서버 `bridge-ledger.log` 전수 좌표 + 월드 `region/*.mca` 파일 목록.
- 결과:
  - 외곽 `548셀` 변경 건수: **`0건`** (건축 전후 548/548셀 `minecraft:air` 동일)
  - `bridge-ledger.log` 영역 밖 쓰기 기록: **`0건`**
  - `.mca` 파일 목록: 건축 전 `["r.-1.-1.mca", "r.-1.0.mca", "r.0.-1.mca", "r.0.0.mca"]` → 건축 후 **완전 동일** (의도하지 않은 신규 청크 생성 `0건`)
  - 물리 효과 부작용: `stone`/`oak_planks` 비활성 고체 블록이며 `applyPhysics=false` 조건부 배치로 `0건`
- 범위 구분 고지: 위 비교는 `(-2,-2,-2)~(6,5,6)` 비교 영역과 서버 쓰기 원장·`.mca` 파일 목록에 대해 직접 검증한 결과이며, 세계 전체 무한 좌표를 전수 스캔한 것은 아니다.

---

## 10. 서버 재시작 후 영속 보존 검증

1. `pnpm voxelmind service stop` 정상 종료 (종료 코드 `0`).
2. Paper 콘솔 `stop` 정상 종료 — 로그 확인: `CHECKPOINT_SAVED bootSeq=2 regionStateHash=185ed073d2c90940a82f12414bfbbd8dc5f009ba31264e19b9919e1461cc3e11 mcaCount=4 mutations=80`, `DISABLED ... state=CLEAN_SHUTDOWN` (종료 코드 `0`).
3. Paper 서버 재기동 + VoxelMind 로컬 작업 서비스 재기동.
4. 재시작 후 검증 결과:
   - `canonicalWorldId` 동일 유지 (`mc-paper:c8601d51-...:4ac1409a-...:minecraft:overworld`)
   - `exclusiveEditingStatus`: **`INTACT`**, `ledgersHealthy`: **`true`**
   - 기존 작업 조회(`task-f6a65a55-8`): `phase = COMPLETED`, `executionId = exec-f6a65a55-15` 보존
   - 전체 100셀 재관찰: `snapshotHash = c90a27c940bc576cc8229d281e3e9a8e0c65a34818795620c307ff396e290b48` — **재시작 전과 비트 단위 100% 일치** (`stone` 25, `oak_planks` 55, `air` 20)
   - `causalSeq` 연속성: 재시작 전 `87` → 재시작 후 `89` (단조 증가 유지)
   - `bridge-ledger.log` 크기 불변 (`157,833 B`, 신규 자동 실행·재건축·중복 발행 **`0회`**)
5. 검증 완료 후 로컬 서비스 및 Paper 서버 정상 종료 완료, 데모 월드 `.local-mc-test/build-09/` 원형 보존.

---

## 11. AT-01 세부 판정표

| 세부 항목                                                                                               | 검증 환경                           | 실측 결과                                                                                                                                                                  | 판정     |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 승인 전 실제 세계 변경 0회                                                                              | 실제 Paper (`build-09`) + Vitest    | `bridge-ledger.log = 0 B`, `confirmedApplied = 0`                                                                                                                          | **PASS** |
| 80블록 배치 + 명시 공기 20셀 + 전체 100셀 `COMPLETED`                                                   | 실제 Paper (`build-09`) + Vitest    | `100/100` 일치, `targetMismatches = 0`, `targetUnverified = 0`                                                                                                             | **PASS** |
| 영역 밖 변경 0건                                                                                        | 실제 Paper (`build-09`) + Vitest    | 외곽 `548셀` 변경 `0건`, 원장 영역 밖 쓰기 `0건`                                                                                                                           | **PASS** |
| 정상 재시작 후 100셀 영속 보존                                                                          | 실제 Paper (`build-09`)             | 재시작 전후 `snapshotHash` 동일, `COMPLETED` 보존, 신규 쓰기 `0회`                                                                                                         | **PASS** |
| 기존 일치 블록 `operations` 제외 + 외부 변조 탐지 (단독 편집 보호 선행)                                 | 실제 Paper (`at09-extra`)           | `(6,0,0)=stone` 제외(`79` ops / `100` target), 콘솔 `/setblock 6 0 0 minecraft:dirt` 차단·`BROKEN` 오염 → `PARTIAL` (`0` 거짓 `COMPLETED`), `reconcile` 불일치 `63셀` 검출 | **PASS** |
| 기존 일치 블록 외부 변조 탐지 (평가기 직접 수준)                                                        | 모의 브리지 Vitest                  | `(0,0,0)=stone` 제외(`79` ops) → `EVALUATING` 직전 `dirt` 변조 주입 → `PARTIAL` + `VERIFICATION_FAILED` + `targetMismatches: [(0,0,0)]`                                    | **PASS** |
| 출입구·내부 명시 공기 외부 변조 탐지 (평가기 직접 수준)                                                 | 모의 브리지 Vitest                  | `EVALUATING` 직전 `(2,1,0)`, `(2,1,2)` 고체 주입 → `PARTIAL` + `VERIFICATION_FAILED` + `targetMismatches: [(2,1,0), (2,1,2)]`                                              | **PASS** |
| 최종 읽기 실패 7종 (읽기 실패·응답 유실·셀 누락·HMAC 위조·연결 단절·세계 ID 불일치·실행 마감 `TIMEOUT`) | 모의 브리지 + 가상 단조 시계 Vitest | 7/7 전원 `PARTIAL` (`0` 거짓 `COMPLETED`), `targetUnverified = 100`, 자동 재시도 `0회`, 사후 `reconcile` 성공 후에도 원래 `PARTIAL` 보존                                   | **PASS** |

---

## 12. AT-02 세부 판정표 (모든 위반 사례 쓰기 0회)

|   # | 위반 사례                                                                    | 검증 환경                                              | 거절 코드                                 | 실제 쓰기 | 판정     |
| --: | ---------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------- | --------: | -------- |
|   1 | 지원되지 않는 건축 목표 (`TNT와 용암으로 폭파해줘`)                          | 실제 Paper (`at09-ro`) + Vitest                        | `UNSUPPORTED` (`REJECTED`)                |         0 | **PASS** |
|   2 | 너무 작은 건축 영역 (`0,0,0:2,2,2`)                                          | 실제 Paper (`at09-ro`) + Vitest                        | `NEEDS_INPUT`                             |         0 | **PASS** |
|   3 | 잘못된 좌표 (`0.5,0,0:4,3,4`)                                                | 실제 Paper (`at09-ro`) + Vitest                        | `INVALID_INPUT`                           |         0 | **PASS** |
|   4 | 역전된 영역 (`4,3,4:0,0,0`)                                                  | 실제 Paper (`at09-ro`) + Vitest                        | `INVALID_INPUT`                           |         0 | **PASS** |
|   5 | 월드 높이 이탈 (`y=-65`, `y=321`)                                            | 실제 Paper (`at09-ro`) + Vitest                        | `OUT_OF_BOUNDS`                           |         0 | **PASS** |
|   6 | 허용 영역 초과 (`40,0,40:44,3,44`)                                           | 실제 Paper (`at09-ro`) + Vitest                        | `OUT_OF_BOUNDS`                           |         0 | **PASS** |
|   7 | 축 크기 16 초과 (`17×4×5`)                                                   | 실제 Paper (`at09-ro`) + Vitest                        | `LIMIT_EXCEEDED`                          |         0 | **PASS** |
|   8 | 전체 영역 4,096셀 초과 (`17×17×17`)                                          | 실제 Paper (`at09-ro`) + Vitest                        | `LIMIT_EXCEEDED`                          |         0 | **PASS** |
|   9 | 실제 변경 512개 초과 (`513` 블록 설계)                                       | 모의 브리지 Vitest (`AgentCoreService`)                | `LIMIT_EXCEEDED` (`REJECTED`)             |         0 | **PASS** |
|  10 | 허용되지 않은 블록 (`minecraft:tnt` 설정 / `minecraft:diamond_block` 설계)   | Vitest (`loadMinecraftCliConfig` + `AgentCoreService`) | `UNSUPPORTED` / `FORBIDDEN`               |         0 | **PASS** |
|  11 | 임의 `minecraft:air` 쓰기 요청 (비파괴 규칙 + 무가드 `apply`)                | Vitest (`AgentCoreService` + `MinecraftWorldAdapter`)  | `UNSUPPORTED`                             |         0 | **PASS** |
|  12 | 승인 정보 주입 (`--auto-approve`, `--skip-approval`, `--bypass-approval`)    | 실제 Paper (`at09-ro`) + Vitest                        | `FORBIDDEN`                               |         0 | **PASS** |
|  13 | 정책 한도 덮어쓰기 (`--max-changes`, `--allowed-blocks`, `--policy-version`) | 실제 Paper (`at09-ro`) + Vitest                        | `FORBIDDEN`                               |         0 | **PASS** |
|  14 | 잘못된 세계 요청 (`--world sim:local-house`)                                 | 실제 Paper (`at09-ro`) + Vitest                        | `FORBIDDEN`                               |         0 | **PASS** |
|  15 | 다른 작업 주체의 접근 (`--principal-id` 주입 + 이종 주체 `getForPrincipal`)  | 실제 Paper (`at09-ro`) + Vitest                        | `FORBIDDEN`                               |         0 | **PASS** |
|  16 | 읽기 전용 프로파일에서의 실행 요청 (`READ_ONLY_CONFIG`)                      | 실제 Paper (`at09-ro`) + Vitest                        | `UNSUPPORTED` (`productWriteReady=false`) |         0 | **PASS** |

---

## 13. AT-03 세부 판정표 (승인 및 실행 전 재검증)

|   # | 시나리오                                           | 검증 환경                                                                                                                   | 결과 / 코드                            | 추가 쓰기 | 판정     |
| --: | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------: | -------- |
|   1 | 승인 없는 `execute`                                | 실제 Paper (`at09-ro`) + Vitest                                                                                             | `APPROVAL_REQUIRED`                    |         0 | **PASS** |
|   2 | 빈 승인 입력 (`--approval ""`, 대화형 빈 `\n`)     | 실제 Paper (`at09-ro`) + Vitest                                                                                             | `APPROVAL_REQUIRED` / `INVALID_INPUT`  |         0 | **PASS** |
|   3 | 잘못된 `approvalId`                                | 실제 Paper (`at09-ro`) + Vitest                                                                                             | `APPROVAL_REQUIRED`                    |         0 | **PASS** |
|   4 | 다른 작업의 승인 사용                              | 모의 브리지 Vitest                                                                                                          | `APPROVAL_REQUIRED` / `STALE_PLAN`     |         0 | **PASS** |
|   5 | 다른 주체의 승인·실행 시도                         | 모의 브리지 Vitest                                                                                                          | `FORBIDDEN`                            |         0 | **PASS** |
|   6 | 승인 만료 (`APPROVAL_EXPIRED`, 5분 경과)           | 가상 단조 시계 Vitest                                                                                                       | `APPROVAL_EXPIRED`                     |         0 | **PASS** |
|   7 | 승인 대기 만료 (`APPROVAL_TIMEOUT`, 5분 경과)      | **실제 Paper (`build-09` `task-f6a65a55-1`)** + 가상 단조 시계 Vitest                                                       | `EXPIRED` (`APPROVAL_TIMEOUT`)         |         0 | **PASS** |
|   8 | `BUILD` 승인의 `RECOVERY` 사용 시도                | 모의 브리지 CLI Vitest                                                                                                      | `APPROVAL_REQUIRED` / `STALE_PLAN`     |         0 | **PASS** |
|   9 | 승인 이후 계획 변조 / `planHash`·`revision` 불일치 | 실제 Paper (`at09-ro`) + Vitest                                                                                             | `STALE_PLAN` / `REVISION_CONFLICT`     |         0 | **PASS** |
|  10 | 승인 이후 정책 변경 (`v1 -> v2`)                   | 모의 브리지 Vitest                                                                                                          | `POLICY_CHANGED`                       |         0 | **PASS** |
|  11 | 승인 이후 세계 상태 변경                           | 실제 Paper (`at09-ro`: `ExclusiveEditingGuard` `FORBIDDEN`, `APPLIED=0`) + 모의 브리지 Vitest (`REVALIDATING` `STALE_PLAN`) | 거절, `0` 변경                         |         0 | **PASS** |
|  12 | 승인 이후 다른 `canonicalWorldId` 연결             | 모의 브리지 Vitest                                                                                                          | `FORBIDDEN`                            |         0 | **PASS** |
|  13 | 이전에 소비된 승인 타 작업 재전송                  | 모의 브리지 Vitest                                                                                                          | `APPROVAL_REQUIRED` / `STALE_PLAN`     |         0 | **PASS** |
|  14 | 같은 실행의 멱등 재요청                            | **실제 Paper (`build-09` `task-f6a65a55-8`)** + Vitest                                                                      | 기존 `COMPLETED` 반환, 중복 쓰기 `0회` |         0 | **PASS** |

---

## 14. 실제 장애 및 오류 검증 구분 요약

- **실제 Paper 서버에서 직접 검증된 오류/장애**:
  - `APPROVAL_TIMEOUT` (실제 5분 경과 만료 및 게이트 해제), 승인 누락/빈 입력/위조 `approvalId`/변조 `planHash`/구 `revision`, 읽기 전용 프로파일(`READ_ONLY_CONFIG`), AT-02 입력·경계·권한 위반 14종, 콘솔 `/setblock` 외부 변조 시 `ExclusiveEditingGuard` 명령 차단 및 `BROKEN` 오염 정지(`PARTIAL`, `APPLIED=0` 또는 잔여 미배치 중단).
- **모의 브리지 + 가상 단조 시계로 검증된 오류/장애**:
  - `EVALUATING` 최종 읽기 실패 7종(`WORLD_UNAVAILABLE`, 응답 드롭, 목표 셀 누락 99/100, 위조 `mcobs-v2` HMAC, 평가 중 연결 단절, 120초 마감 `TIMEOUT`, 잘못된 `canonicalWorldId`), 평가기 직접 수준 사전 일치/출입구 변조(`VERIFICATION_FAILED`), 513블록 초과·비허용 블록 설계·파괴적 공기 설계, `APPROVAL_EXPIRED`, 정책 버전 변경(`POLICY_CHANGED`), `REVALIDATING` `STALE_PLAN`, 서버 세계 교체(`FORBIDDEN`).

---

## 15. 건축 단계별 성능 측정 (실제 Paper `1.21.11` Build `133` 기준선)

`task-f6a65a55-8` (`build09_world`, 80블록 / 100셀)의 실제 영속 `world.journal` 및 서버 `bridge-ledger.log` 기록에서 산출한 기준 측정값이다(사용자 승인 대기 시간은 실행 공통 예산과 분리).

| 단계                                                        | 실측 소요 시간 (ms) | 비고                                                     |
| ----------------------------------------------------------- | ------------------: | -------------------------------------------------------- |
| 등록 → 관찰 진입 (`CREATED -> OBSERVING`)                   |                   7 | 로컬 `FileJournal` `fdatasync`                           |
| 실제 세계 초기 관찰 (`OBSERVING -> PLANNING`)               |                  60 | 100셀 `world.readRegion` + `mcobs-v2` 검증               |
| 고정 설계 모델 처리 (`PLANNING -> VALIDATING`)              |                   8 | `SimulationLlmAdapter` (외부 LLM 0회)                    |
| 계획 검증 및 영속 저장 (`VALIDATING -> AWAITING_APPROVAL`)  |                  17 | 컴파일·정책 검증·`PLAN` 커밋 (`prepare` 합계 `92 ms`)    |
| 사용자 승인 처리 (`approve` CLI 왕복)                       |                 128 | 실행 예산 외                                             |
| 실행 시작 단일 커밋 (`EXECUTION_STARTED`)                   |                 112 | `approve` → `execute` CLI 기동 + `startExecution`        |
| 실행 전 세계 재검증 (`REVALIDATING -> EXECUTING`)           |                  32 | 100셀 재관찰 + 정책/능력 재검증                          |
| 전체 80개 순차 배치 (`WRITE_INTENT[0] -> WRITE_RESULT[79]`) |           **4,140** | **`19.32 blocks/sec`** (Paper 20 TPS 근접)               |
| 최종 100셀 재관찰 + 결과 평가 (`EVALUATING -> SUMMARY`)     |                  43 | `world.readRegion` 100셀 + 전수 비교                     |
| 최종 상태 영속 저장 (`SUMMARY -> COMPLETED`)                |                   6 | `FileJournal` `fdatasync`                                |
| **전체 실행 경과 시간 (`EXECUTION_STARTED -> COMPLETED`)**  |           **4,236** | CLI 왕복 `4,348 ms` — **120,000 ms 예산의 3.53% (준수)** |

### 블록당 지연 분포 및 저장소 증가량

| 지표                                                                          |   min | 평균 (avg) | 중앙값 (p50) |   p95 | 최대 (max) |
| ----------------------------------------------------------------------------- | ----: | ---------: | -----------: | ----: | ---------: |
| 블록당 `WRITE_INTENT -> WRITE_RESULT` (어댑터+서버+로컬 결과 저장)            | 31 ms |   46.10 ms |        44 ms | 49 ms |     203 ms |
| 서버 `bridge-ledger.log` `IN_PROGRESS -> COMMITTED` (Paper 틱+서버 `fsync`)   | 16 ms |   31.19 ms |        30 ms | 34 ms |     164 ms |
| 블록 간 `WRITE_RESULT -> 다음 WRITE_INTENT` (로컬 `WRITE_INTENT` `fdatasync`) |  4 ms |    5.72 ms |         6 ms |  7 ms |      11 ms |

- **저장소 증가량 (80블록 1건)**: 로컬 `world.journal` `193,229 B` (이전 만료 작업 포함 179 커밋), 서버 `bridge-ledger.log` `157,833 B` (160 레코드), 서버 `ownership-ledger.log` `60,885 B` (80 `GRANTED` 레코드).
- 참고: 4청크 교차 80블록 집(`at09-extra`, `(-2,0,-2)~(2,3,2)`) 전체 CLI 흐름(준비+승인+실행)은 `4,766 ms`에 완료되었다. 정식 5회 반복 벤치마크와 메인 스레드 나노초·최대 메모리 분포는 M3 11단계에서 수행한다.

---

## 16. 층별 배치도 및 실제 결과 시각화

실제 Paper 서버 `world.readRegion` 재관찰(`obs-53a078ec-76c1-4b43-bc09-763573535b76`) 데이터로부터 생성한 결과이며 Minecraft 클라이언트 화면 캡처와 구분한다.

- 등각 투영 SVG: [docs/assets/m3-reference-house-isometric.svg](assets/m3-reference-house-isometric.svg)
- 상세 층별·전면·측면 배치도: [M3_REFERENCE_HOUSE_DEMO.md](M3_REFERENCE_HOUSE_DEMO.md#3-실제-재관찰-기반-건축-결과-시각화)

---

## 17. 대규모 건축 확장성 대응 ([M3_PLAN.md](M3_PLAN.md#scale))

| 확장성 항목                             | 검증 방법                                             | 실측 결과                                                                                                                                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 원점 독립 계획 생성 & 음수 좌표         | 실제 Paper (`at09-ro` 무쓰기 4구역) + Vitest          | `(0,0,0)~(4,3,4)`, `(-2,0,-2)~(2,3,2)`, `(-20,0,-20)~(-16,3,-16)`, `(5,0,0)~(9,3,4)` 4구역 모두 동일한 상대 100셀 배치 생성                                                                                                                                             |
| 청크 경계 교차 실제 건축                | 실제 Paper (`at09-extra`, `(-2,0,-2)~(2,3,2)`)        | **4청크 교차** 80블록 `COMPLETED` (`4,766 ms`, `stone` 25 / `oak_planks` 55 / `air` 20)                                                                                                                                                                                 |
| 인접 구역 독립 식별 및 취소 비간섭      | 실제 Paper (`at09-extra`) + Vitest                    | 인접 `(3,0,-2)~(7,3,2)` (`task-7cef4d63-173`) 취소 후 `(-2,0,-2)~(2,3,2)` 100/100셀 무변경 보존                                                                                                                                                                         |
| `256 KiB` 프레임 한도 및 원장 증가 위험 | 기존 Stage 04·06·07 실측 보존 + 이번 80블록 원장 실측 | 80블록당 `bridge-ledger.log` 약 `158 KiB`, `world.journal` 약 `193 KiB` 증가; 4,096셀 긴 블록명/원거리 음수 좌표의 `256 KiB` 근접·초과(`LIMIT_EXCEEDED`) 위험 및 대규모 원장 압축 필요성을 M7/M3-11 인계 사항으로 유지 (기준 집 처리량을 경복궁 규모로 일반화하지 않음) |

---

## 18. 발견된 결함 및 수정 사항

- **제품 코드 결함**: 실제 80블록 기준 집 건축, `AT-01~03`, 4청크 교차 건축, 서버 재시작 영속 보존 전 과정에서 **제품 코드 결함 0건**이 확인되었다(기존 M2/M3 01~08 구현이 수정 없이 전체 흐름을 정상 통과).
- **테스트 작성 중 확인된 계약 동작(제품 정상 방어 확인)**:
  1. `at09-extra` 서버 설정에서 `checkpointRegion` 축 길이를 `17`(`-4..12`)로 잘못 지정했을 때 `VoxelMindBridgePlugin`이 `maxAxis=16` 규칙에 따라 기동 단계에서 Fail-Closed 차단함을 실측 확인하고 테스트 설정을 `16`(`-4..11`)으로 보정했다.
  2. 실제 Paper에서 콘솔 `/setblock` 외부 변조 시 `ExclusiveEditingGuard`가 블록 변경 전에 명령을 선행 차단하고 `exclusiveEditingStatus`를 `BROKEN`으로 오염시켜 `0 APPLIED` 또는 즉시 중단(`PARTIAL`)시킴을 확인했으며, 평가기 단독 불일치 검출은 모의 브리지 테스트로 명확히 분리 검증했다.

---

## 19. 미검증 영역 및 한계

- **M3 10단계 범위(미실행)**: 80블록 기준 집 규모에서의 실행 중 `cancel`, 실제 `SIGKILL` 크래시·`UNKNOWN` 영속 격리 해제(`AT-10`), 80블록 역순 복구 및 동일 `BlockId` 외부 편집 방어(`AT-05`) 종합 E2E.
- **M3 11단계 범위(미실행)**: 80블록 5회 반복 정식 성능 벤치마크, 256/512블록 실측, 서버 메인 스레드 나노초·최대 메모리 프로파일링 및 지원 규모 확정.
- **M4~M5 및 M6~M12 범위(미구현)**: 실제 외부 LLM API(`Q-02`), MCP 서버, BlockState(방향·계단·문 등) 지원, 대규모 프로젝트 분할 시공·재개, 3D 미리보기 편집기.
- **오프라인 root 변조 및 전체 세계 스캔**: 비교 영역 `(-2,-2,-2)~(6,5,6)` 외곽의 무한 좌표 전체와 OS root 권한 오프라인 `.mca` 변조는 이번 검증 범위에 포함되지 않는다.

---

## 20. M3 10단계 인계 조건

- 보존된 대표 데모 월드(`.local-mc-test/build-09/`)는 개발자 확인용으로 유지하고, M3 10단계 종합 장애·복구(`AT-04`, `AT-05`, `AT-10`)는 별도 격리 디렉터리(예: `.local-mc-test/fault-10/`)에서 수행한다.
- 기존 `512` 변경 / `4,096` 셀 / `120초` / `10초` 정책과 `UNKNOWN` 영속 격리·재발행 `0회` 안전 계약을 그대로 유지한 상태에서 M3 10단계 진입 **`GO`**를 판정한다.
