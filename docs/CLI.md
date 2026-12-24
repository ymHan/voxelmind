# VoxelMind CLI 사용자 실행 가이드

이 문서는 Linux/WSL 터미널에서 VoxelMind 로컬 작업 서비스와 CLI를 직접 실행해 **시뮬레이션 기준 집 건축·미리보기·명시적 승인·실행·취소·제한된 복구·사후 대조**를 수행하는 방법을 설명합니다.

> **실행 프로파일 안내 (M4 09/12 기준)**
> 현재 CLI는 **로컬 결정론 시뮬레이션 프로파일(`--profile simulation`)**과 **실제 Minecraft Paper 브리지 프로파일(`--profile minecraft --config <0600 설정파일>`)**을 모두 지원합니다. 두 세계 모두 기본 설계 모델은 로컬 모의 모델(`llmMode: "simulation"`)입니다. OpenAI는 설정과 동의 및 원장 조회만 지원합니다. 외부 전송과 원격 토큰 계수는 차단됩니다. 실제 Paper 서버 5×4×5 기준 집 80블록 자동 건축 데모와 안전 관찰 복제본 절차는 [M3 기준 집 데모 가이드](M3_REFERENCE_HOUSE_DEMO.md) 및 [M3 기준 집 검증 보고서](M3_REFERENCE_HOUSE_VERIFICATION.md)를, 3터미널 통합 검증은 [M3 CLI 통합 검증 보고서](M3_CLI_INTEGRATION_VERIFICATION.md)를 참고하세요.

---

## 1. 실행 환경 및 준비

- **운영체제**: Linux 또는 WSL2 (`ext4` 등 POSIX `flock(2)` 지원 파일시스템; Windows `drvfs`/9p 마운트 경로는 데이터 디렉터리로 거절됩니다)
- **Node.js**: `>= 24 < 25` (검증 기준: `v24.13.1`)
- **pnpm**: `>= 12 < 13` (검증 기준: `12.21.0`)

저장소 루트에서 의존성 설치 및 빌드를 실행합니다.

```bash
pnpm install --frozen-lockfile
pnpm build
```

빌드 후 저장소 루트에서 `pnpm voxelmind <명령>` 또는 `node apps/cli/dist/cli.js <명령>`으로 실행할 수 있습니다.

```bash
pnpm voxelmind --version
pnpm voxelmind --help
```

---

### 세계와 모델 선택

세계는 `--profile`로, AI는 `--llm-profile`로 고릅니다. 시작할 때 생략하면 각각 `simulation`입니다. 이미 실행 중인 서비스에 명령을 보낼 때는 지정한 값이 일치해야 합니다. 서비스 변경은 종료 후 다시 시작해야 합니다. 같은 옵션이나 별칭을 중복 지정할 수 없습니다.

| 세계       | AI         | 동작                                                                     |
| ---------- | ---------- | ------------------------------------------------------------------------ |
| simulation | simulation | 키 없이 기존 기준 집·표식 설계와 로컬 실행                               |
| minecraft  | simulation | 기존 `--config`와 Paper 브리지 계약 유지                                 |
| simulation | openai     | 설정·키 형식·동의 검증 후 상태와 원장 조회. 제품 `prepare`는 `FORBIDDEN` |
| minecraft  | openai     | 두 설정과 동의 검사 후 브리지 접속 전에 중단                             |

### 개인 설정과 동의

기본 경로는 `~/.config/voxelmind`입니다. `XDG_CONFIG_HOME`이 있으면 그 아래 `voxelmind`를 사용합니다. 로컬 Linux 파일시스템에서 현재 사용자가 소유한 `0700` 디렉터리와 `0600` 일반 파일을 사용하세요. 링크와 drvfs·9p는 거부합니다. CLI는 공급자 설정이나 비밀 파일을 생성하거나 덮어쓰지 않습니다.

- `provider.json`은 `{"provider":"openai","model":"gpt-6-luna"}`만 받습니다. 주소, 키, 예산, 대체 모델을 넣을 수 없습니다.
- 서비스는 `openai.key`를 우선 검사하며 파일이 없을 때만 서비스 환경의 `VOXELMIND_OPENAI_API_KEY`를 확인합니다. **이번 단계에서 실제 키를 준비할 필요가 없습니다.** 키를 옵션이나 목표에 넣으면 셸 기록에 남을 수 있습니다.
- `consent.json`은 외부 전송 동의입니다. 동의만으로 건축·복구·실제 API 평가를 실행할 수 없습니다.

다음은 각 명령의 용도입니다. 동의는 필요할 때만 별도로 진행하세요.

| 명령                                                            | 의미                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `pnpm voxelmind llm consent status --json`                      | 현재 공급자·모델, 항목, 존재·유효 여부, 동의 시각, 재동의 필요 여부와 전송 차단 확인 |
| `pnpm voxelmind llm consent grant`                              | 터미널에서 목적·항목·원격 계수·비용을 확인하고 `동의`를 정확히 입력하면 새 기록 저장 |
| `pnpm voxelmind llm consent revoke`                             | 동의만 철회. 이미 발행한 시도의 정산과 기존 기록은 유지                              |
| `pnpm voxelmind service status --json`                          | 인증된 서비스의 세계와 `status.llmProvider` 확인                                     |
| `pnpm voxelmind llm budget` / `pnpm voxelmind llm usage --json` | 같은 서비스의 모델·잔여 금액·누적 사용량 확인                                        |

빈 입력, 취소, EOF, 파이프, `--yes`로는 동의할 수 없습니다. JSON 모드에서는 안내와 질문을 표준 오류로 보냅니다. 모델이나 항목이 바뀌면 기존 동의를 확인해 철회한 다음 새 내용을 검토하세요. 부적절한 권한이나 링크가 발견되면 먼저 개인 파일과 소유권을 점검하세요. 동의 관리는 로컬 설정에서 동작하므로 서비스와 같은 사용자와 설정 경로를 사용해야 합니다.

`service start --profile simulation --llm-profile openai`는 합성 설정을 갖춘 격리 환경에서 검증했습니다. 무동의 시작은 거부됩니다. `providerVerified=false`와 `externalRequests=false`는 설정과 동의가 유효해도 유지됩니다. 서비스 실행 상태는 공급자 연결 성공을 뜻하지 않습니다. 모의 전송은 [테스트 조립부](M4_CLI_INTEGRATION.md)에서만 주입합니다.

### 비용 읽기

`budget/budget-ledger.json`은 설정 디렉터리 아래에 있으며 서비스만 엽니다. 요청 $0.01, 작업 $0.02, UTC 일간 $0.50, 월간 $5.00, 평가 누적 $1.00이 상한입니다. 작업당 최대 8,000토큰, 호출 2회에 재시도 1회가 포함됩니다. JSON 금액은 정수 μUSD입니다. 잔액에는 예약이 이미 반영되어 있습니다. 전체 기간의 예약 중·확정·불명 보수 정산·초과 정산 금액을 따로 표시합니다. 불명 건수에는 캐시 내역이 불명인 초과도 포함될 수 있습니다. 원장을 확인할 수 없으면 `budget: null`로 표시하고 새 호출을 막습니다. 원장 디렉터리를 삭제하거나 변경해 한도를 재설정하지 마세요.

---

## 2. 로컬 작업 서비스 시작과 종료 (터미널 1 / 터미널 2)

CLI 클라이언트는 직접 세계를 변경하지 않고, OS 배타 잠금(`flock`)과 UDS(`0600`)·세션 토큰으로 보호되는 **단일 로컬 작업 서비스**에 연결합니다.

### 터미널 1 — 포그라운드 로컬 서비스 시작

```bash
pnpm voxelmind service start --profile simulation
```

특정 임시 디렉터리로 격리해 시험하려면 `--data-dir`과 `--runtime-dir`을 지정할 수 있습니다.

```bash
pnpm voxelmind service start --profile simulation \
  --data-dir /tmp/voxelmind-demo-data \
  --runtime-dir /tmp/voxelmind-demo-rt
```

실제 격리 Paper `1.21.11` (`VoxelMindBridge` `mode=bridge-v1`) 서버에 연결하려면 `0600` 설정 파일([예시 템플릿](examples/minecraft-config.example.json))을 준비한 뒤 `--profile minecraft`로 시작합니다(연결 실패 시 `simulation`으로 자동 대체하지 않습니다).

```bash
chmod 600 /path/to/minecraft-config.local.json
pnpm voxelmind service start --profile minecraft \
  --config /path/to/minecraft-config.local.json \
  --data-dir .local-mc-test/cli-08/sdata \
  --runtime-dir .local-mc-test/cli-08/srt
```

> 동일한 `--runtime-dir` 또는 `--data-dir`에서 서비스를 중복 실행하면 `BUSY` (종료 코드 `5`)로 차단됩니다. `--bridge-token`, `--bridge-secret`, `--write-approval-token`을 CLI 인자로 직접 전달하는 것은 `FORBIDDEN`으로 차단됩니다.

### 터미널 2 — 서비스 상태 확인

```bash
pnpm voxelmind service status
# (격리 경로를 썼다면 모든 명령에 --runtime-dir /tmp/voxelmind-demo-rt 추가)
```

### 서비스 정상 종료

터미널 1에서 `Ctrl-C`를 누르거나 터미널 2에서 아래 명령을 실행합니다.

```bash
pnpm voxelmind service stop
```

정상 종료 시 진행 중 요청을 안전하게 정리하고 `FileJournal` 닫기 → `service.sock`·`session.token`·`confirm.secret` 삭제 → OS `flock` 해제를 순서대로 수행합니다.

---

## 3. 기준 집 건축 전체 흐름 (`prepare → get → approve → execute → get`)

### 3.1 건축 작업 요청 (`prepare`)

```bash
pnpm voxelmind prepare \
  --goal "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘."
```

- 기본값: `--world sim:local-house`, `--region 0,0,0:4,3,4` (음수 좌표 예: `--region -8,-3,-6:-4,0,-2`)
- 등록 직후 `taskId`와 `requestId`를 즉시 반환하며, 관찰·설계·검증은 서비스 백그라운드에서 진행됩니다.
- 응답을 놓쳤을 때는 같은 `--request-id`로 재요청해 기존 `taskId`를 멱등하게 받을 수 있습니다.

### 3.2 상태 및 계획 미리보기 조회 (`get`)

```bash
pnpm voxelmind get <BUILD_TASK_ID>
```

단계가 `승인 대기 (AWAITING_APPROVAL)`에 도달하면 목표 좌표 수(`100셀`, 명시 공기 `20셀`), 예정 변경 수(`80건`), 사용 블록(`minecraft:oak_planks x55, minecraft:stone x25`), `planHash`를 확인할 수 있습니다. 승인 전에는 세계 변경이 **0건**입니다.

### 3.3 명시적 사용자 승인 (`approve`)

```bash
pnpm voxelmind approve <BUILD_TASK_ID>
```

- 검증된 미리보기(`BUILD`/`RECOVERY`, 대상 세계, 영역, 변경 수, 블록, `planHash`, 제한, 복구 범위)가 먼저 출력됩니다.
- 프롬프트에서 **`yes`** 또는 **`planHash` 앞 8자리**를 직접 입력해야 승인이 발급됩니다.
- 빈 입력, `Enter`, `EOF`, `Ctrl-C`, 오타는 모두 **기본 거부**(`APPROVAL_REQUIRED`, 종료 코드 `6`)로 처리됩니다.
- 비대화형 자동화에서도 `--confirm-plan-hash <64자 해시> --confirm-revision <리비전> --confirm-yes` 세 옵션을 모두 정확히 일치시켜야만 발급됩니다.
- 발급된 `approvalId` (`appr_...`)는 최대 5분 유효합니다.

### 3.4 실행 (`execute`) 및 결과 확인 (`get`)

```bash
pnpm voxelmind execute <BUILD_TASK_ID> --approval <APPROVAL_ID>
pnpm voxelmind get <BUILD_TASK_ID>
```

- 단일 영속 `startExecution` 커밋 → 전체 영역 `REVALIDATING` → 순차 80블록 배치 → 전체 100셀 재관찰 `EVALUATING` → `COMPLETED` 순서로 완료됩니다.
- 실행 응답이 유실된 경우 소비된 동일한 `--approval`로 `execute`를 재요청하면 중복 쓰기 없이 기존 상태·결과를 멱등하게 반환합니다.

---

## 4. 작업 취소 (`cancel`)

준비 중(`OBSERVING`/`PLANNING`/`VALIDATING`), 승인 대기(`AWAITING_APPROVAL`), 실행/평가 중 언제든 취소할 수 있습니다.

```bash
pnpm voxelmind cancel <TASK_ID>
```

- 확정 적용 0건 및 미확인 쓰기 0건이면 `CANCELLED`, 1건 이상 존재하면 `PARTIAL`로 영속 기록됩니다.
- 이미 종결된 작업에 다시 `cancel`을 호출하면 `accepted=false`로 안전하게 멱등 처리됩니다.

---

## 5. 제한된 복구 (`recover → get → approve → execute → get`)

종결된 `BUILD` 작업에서 원본 작업이 공기(`minecraft:air`)에서 설치했고 소유 증거가 검증된 좌표만 **원본 적용 역순**으로 `minecraft:air`로 되돌립니다.

```bash
pnpm voxelmind recover <BUILD_TASK_ID>
pnpm voxelmind get <RECOVERY_TASK_ID>
pnpm voxelmind approve <RECOVERY_TASK_ID>
pnpm voxelmind execute <RECOVERY_TASK_ID> --approval <RECOVERY_APPROVAL_ID>
pnpm voxelmind get <RECOVERY_TASK_ID>
```

- 복구 계획 생성만으로 실행되지 않으며, 원본 `BUILD` 승인은 복구에 재사용할 수 없습니다(`APPROVAL_REQUIRED`).
- 외부 편집(동일 `BlockId` 외부 재배치 포함), 미종결 쓰기, 소유 증거 부족 좌표는 `recoveryExcluded`로 안전하게 제외됩니다.
- 복구 후보가 0건이면 `REJECTED (RECOVERY_UNAVAILABLE)`로 종결됩니다.

---

## 6. 읽기 전용 사후 대조 (`reconcile`)

실패·취소·시간초과·재시작 중단(`INTERRUPTED`)·세계 격리(`QUARANTINED`) 발생 후 읽기 전용 사후 대조(호출당 10초, 총 30초 예산)를 수행합니다.

```bash
pnpm voxelmind reconcile <TASK_ID>
```

- 세계 쓰기 0회이며, 대조 결과를 원래 `ExecutionSummary`와 별도로 영속 기록합니다.
- `QUARANTINED` 세계의 경우, 모든 미확인 쓰기에 유효한 `CLOSED` 종결 증거와 종결 이후 재관찰이 확보된 경우에만 격리를 원자적으로 해제합니다(`--no-release-quarantine` 지정 시 대조만 수행).
- 사후 대조가 성공해도 원래 `PARTIAL`/`FAILED`/`CANCELLED`/`INTERRUPTED` 결과는 `COMPLETED`로 덮어쓰지 않습니다.

---

## 7. JSON 출력 모드 (`--json`)

모든 조회·제어 명령에 `--json`을 붙여 순수 JSON 응답을 받을 수 있습니다.

```bash
pnpm voxelmind service status --json
pnpm voxelmind get <TASK_ID> --json
```

`--json` 모드는 ANSI 색상 코드나 진행 문자열을 `stdout`에 섞지 않으며, `approve`의 명시적 승인 절차를 절대 우회하지 않습니다.

---

## 8. 데이터 저장 위치 및 서비스 재시작 동작

- **영속 저널 및 시뮬레이션 세계 데이터 (`--data-dir`)**:
  - 우선순위: `--data-dir` > `VOXELMIND_DATA_DIR` > `${XDG_DATA_HOME}/voxelmind` > `~/.local/share/voxelmind`
  - 저널 파일(`worlds/<worldKey>/world.journal`)과 시뮬레이션 세계 상태 파일(`simulation-world.json`)은 분리 저장됩니다.
- **런타임 소켓·토큰 (`--runtime-dir`)**:
  - 우선순위: `--runtime-dir` > `VOXELMIND_RUNTIME_DIR` > `${XDG_RUNTIME_DIR}/voxelmind` > `/tmp/voxelmind-<uid>`
  - 권한: 디렉터리 `0700`, `service.sock`·`session.token`·`confirm.secret`·`service.lock` 모두 `0600` (현재 OS 사용자 전용).
- **비정상 종료(`SIGKILL`) 후 재시작**:
  - 미완료 작업은 자동으로 `INTERRUPTED` 처리되며 **자동 쓰기 재실행은 0회**입니다.
  - 미결 `WRITE_INTENT` 또는 `UNKNOWN` 쓰기가 남아 있으면 세계 격리(`QUARANTINED`)가 재시작 후에도 유지됩니다.
  - `simulation-world.json`이 삭제되거나 소유 증거가 사라진 경우 저널만으로 소유권을 임의 복원하지 않습니다.

---

## 9. 종료 코드 및 오류 해결

| 종료 코드 | 대표 오류 코드                                                                                                                 | 의미 및 조치                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `0`       | 정상                                                                                                                           | 명령 성공 (`get`으로 `FAILED`/`PARTIAL`/`INTERRUPTED` 작업을 조회한 경우도 `0`)  |
| `2`       | `INVALID_INPUT`                                                                                                                | 명령·옵션 문법 오류, 잘못된 `--region`, 존재하지 않는 `taskId` 확인              |
| `3`       | `WORLD_UNAVAILABLE`, `INTERNAL_ERROR`                                                                                          | 로컬 서비스 미실행 또는 연결 실패 → `service start` 실행 및 `--runtime-dir` 확인 |
| `4`       | `FORBIDDEN`, `OUT_OF_BOUNDS`, `UNSUPPORTED`                                                                                    | 인증 실패, 권한 부족, 금지 플래그, 미지원 목표/영역 이탈                         |
| `5`       | `BUSY`, `REVISION_CONFLICT`                                                                                                    | 다른 활성 작업 진행 중 또는 중복 서비스 기동 → `get`/`cancel` 또는 완료 대기     |
| `6`       | `APPROVAL_REQUIRED`, `APPROVAL_EXPIRED`, `APPROVAL_TIMEOUT`, `STALE_PLAN`, `POLICY_CHANGED`, `LIMIT_EXCEEDED`, `NEEDS_INPUT`   | 승인 거부/미발급/만료 또는 계획 변경 → `get` 확인 후 재준비·재승인               |
| `7`       | `VERIFICATION_FAILED`, `WORLD_CONFLICT`, `OWNERSHIP_UNPROVEN`, `RECOVERY_UNAVAILABLE`, `TIMEOUT`, `JOURNAL_ERROR`, `CANCELLED` | 실행·검증·복구 실패 또는 부분 완료 → `get` 및 `reconcile`로 원인 확인            |
| `8`       | `WORLD_QUARANTINED`, `WRITE_UNKNOWN`                                                                                           | 미확인 쓰기로 세계 격리됨 → `reconcile <taskId>`로 종결 증거·재관찰 확인         |
