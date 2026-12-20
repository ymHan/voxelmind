# VoxelMind M2 실제 CLI 최종 데모 실행 기록

- 작성일: 2026-12-20
- 실행 환경: Linux WSL2 (`6.18.58.1-microsoft-standard-WSL2 x86_64`), Node.js `v24.13.1`, pnpm `12.21.0`
- 실행 대상: 빌드된 제품 CLI (`node apps/cli/dist/cli.js`, 루트 `pnpm voxelmind`와 동일 진입점), `--profile simulation`
- 격리 원칙: 전용 임시 디렉터리(`<TEMP_DATA_DIR>`, `<TEMP_RUNTIME_DIR>`, 권한 `0700`)를 사용하고 종료 후 정리하여 기존 사용자 데이터에 영향을 주지 않음.
- 마스킹 원칙: `approvalId` 원문(`<REDACTED_APPROVAL_ID>`), 소유권 증거 원문(`<REDACTED_OWNERSHIP_EVIDENCE>`), 세션 토큰(`session.token`), 개인 경로(`<TEMP_DATA_DIR>`, `<TEMP_RUNTIME_DIR>`)를 마스킹함.

> 주의: 아래 출력은 로컬 경량 시뮬레이션 프로파일(`SimulationWorldAdapter` + `SimulationLlmAdapter`, `@voxelmind/test-support` 비의존) 실행 기록이다. 실제 Minecraft 서버(M3) 및 실제 LLM API(M4)는 연결되어 있지 않다.

---

## 데모 A. 정상 건축 (5×4×5 기준 집 — 80블록 배치, 100셀 전체 검증)

### 1. 시뮬레이션 로컬 작업 서비스 시작

```bash
pnpm voxelmind service start --profile simulation \
  --data-dir <TEMP_DATA_DIR> \
  --runtime-dir <TEMP_RUNTIME_DIR> \
  --world-id sim:local-house
```

- 기동 완료 시간: `102.97ms`
- 대표 출력:

```text
[VoxelMind 로컬 작업 서비스 시작 완료]
프로파일: simulation (경량 로컬 시뮬레이션 — 실제 Minecraft 서버 및 외부 LLM 미연동)
대상 세계: sim:local-house
데이터 디렉터리: <TEMP_DATA_DIR>
런타임 디렉터리: <TEMP_RUNTIME_DIR>
인증 주체: local-uid-1000
다른 터미널에서 `voxelmind service status`, `voxelmind prepare ...`, `voxelmind service stop`을 실행하세요.
종료하려면 Ctrl-C 또는 `voxelmind service stop`을 실행하세요.
```

### 2. 서비스 상태 확인 (`exit 0`)

```bash
pnpm voxelmind service status --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[VoxelMind 로컬 작업 서비스 상태]
서비스 상태: READY
인증 주체: local-uid-1000
프로토콜 버전: v1
시작 시각: 2026-12-20T14:22:38.827Z
등록 세계 (1개):
  - sim:local-house | 상태: READY | 게이트: 사용 가능 (AVAILABLE) | 미완료: 0건 | 격리 쓰기: 0건 | commitSeq: 0
```

### 3. 기준 집 `prepare` (`exit 0`, 등록 응답 `128.78ms`, `AWAITING_APPROVAL` 도달 `215.65ms`)

```bash
pnpm voxelmind prepare \
  --goal "작은 나무 집을 지어줘" \
  --world sim:local-house \
  --region 0,0,0:4,3,4 \
  --request-id req-demo-a-build \
  --runtime-dir <TEMP_RUNTIME_DIR> --json
```

- 발급된 작업 ID: `task-a1f94a4a-1`
- **승인 이전 세계 쓰기 확인**: `<TEMP_DATA_DIR>/simulation-world.json` 미생성 (`worldWritesBeforeApprove = 0`)

### 4. `get`으로 계획 미리보기 (`exit 0`)

```bash
pnpm voxelmind get task-a1f94a4a-1 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[작업 조회 — task-a1f94a4a-1]
작업 ID: task-a1f94a4a-1
작업 종류: BUILD
현재 단계: 승인 대기 (AWAITING_APPROVAL) (revision 6)
세계 게이트: 작업 진행 중 (BUSY)
대상 세계: sim:local-house
요청 영역: (0,0,0) ~ (4,3,4) [5x4x5]
정책 버전: sim-policy-v1
계획 해시 (planHash): 56db0a14f5725ebede0fd206d6c5b380ea8acf623dc99333411b157f8c4741e0
목표 좌표 수: 100셀 (명시 공기 20셀) | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
진행 현황: 예정 80 | 확인 적용 0 | 미확인 0
승인 상태: 명시적 사용자 승인 대기 중 (대기 만료: 계획 생성 후 최대 5분)
다음 명령: voxelmind approve task-a1f94a4a-1
```

### 5. 명시적 사용자 `approve` (`yes` 입력, `exit 0`, `95.61ms`)

```bash
pnpm voxelmind approve task-a1f94a4a-1 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
============================================================
[승인 미리보기 — BUILD]
작업 ID: task-a1f94a4a-1
대상 세계: sim:local-house
변경 영역: (0,0,0) ~ (4,3,4) [5x4x5]
목표 좌표 수: 100셀 | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
정책 버전: sim-policy-v1
계획 해시 (planHash): 56db0a14f5725ebede0fd206d6c5b380ea8acf623dc99333411b157f8c4741e0
리비전 (revision): 6
승인 필요 여부: 예 (명시적 사용자 확인 없이는 실행되지 않습니다)
실행 제한: 실행 예산 최대 120초(호출당 최대 10초), 승인 유효기간 최대 5분
복구 가능 범위: 실제 적용되고 소유 증거가 기록된 배치에 한해 사후 제한 복구 가능.
============================================================
위 계획을 승인하시겠습니까? 승인하려면 'yes' 또는 '56db0a14' 입력 [기본: 거부]: [승인 발급 완료]
작업 ID: task-a1f94a4a-1
승인 ID (approvalId): <REDACTED_APPROVAL_ID>
결합된 계획 해시: 56db0a14f5725ebede0fd206d6c5b380ea8acf623dc99333411b157f8c4741e0
만료 시각 (UTC): 2026-12-20T14:27:27.550Z
다음 명령: voxelmind execute task-a1f94a4a-1 --approval <REDACTED_APPROVAL_ID>
```

### 6. `execute` 실행 및 최종 `get` (`exit 0`, 실행 `937.94ms`, 80블록 적용 · 100셀 일치 · `COMPLETED`)

```bash
pnpm voxelmind execute task-a1f94a4a-1 --approval <REDACTED_APPROVAL_ID> --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[실행 완료 보고]
작업 ID: task-a1f94a4a-1
실행 ID (executionId): exec-a1f94a4a-8
최종 상태: COMPLETED
실제 적용: 80건 | 미적용: 0건 | 미발행: 0건 | 미확인: 0건
목표 불일치: 0셀 | 목표 미확인: 0셀 | 복구 제외: 0건
다음 명령: voxelmind get task-a1f94a4a-1
```

```bash
pnpm voxelmind get task-a1f94a4a-1 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[작업 조회 — task-a1f94a4a-1]
작업 ID: task-a1f94a4a-1
작업 종류: BUILD
현재 단계: 완료 (COMPLETED) (revision 172)
세계 게이트: 사용 가능 (AVAILABLE)
대상 세계: sim:local-house
요청 영역: (0,0,0) ~ (4,3,4) [5x4x5]
정책 버전: sim-policy-v1
계획 해시 (planHash): 56db0a14f5725ebede0fd206d6c5b380ea8acf623dc99333411b157f8c4741e0
목표 좌표 수: 100셀 (명시 공기 20셀) | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
실행 ID (executionId): exec-a1f94a4a-8
진행 현황: 예정 80 | 확인 적용 80 | 미확인 0
--- 실행 결과 (ExecutionSummary) ---
최종 상태: COMPLETED
적용 80 | 미적용 0 | 미발행 0 | 미확인 0
목표 불일치: 0셀 | 목표 미확인: 0셀 | 복구 제외: 0건
다음 명령(복구 필요 시): voxelmind recover task-a1f94a4a-1
```

---

## 데모 B. 정상 복구 (80블록 역순 복원 · 별도 승인 · 원본 BUILD 결과 보존)

### 1. `recover` 요청 (`exit 0`, `AWAITING_APPROVAL` 도달 `211.98ms`)

```bash
pnpm voxelmind recover task-a1f94a4a-1 \
  --request-id req-demo-b-recover \
  --runtime-dir <TEMP_RUNTIME_DIR> --json
```

- 생성된 복구 작업 ID: `task-a1f94a4a-173` (예정 복구 변경 80건, 원본 역순)

### 2. 복구 미리보기 조회 (`exit 0`)

```bash
pnpm voxelmind get task-a1f94a4a-173 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[작업 조회 — task-a1f94a4a-173]
작업 ID: task-a1f94a4a-173
작업 종류: RECOVERY
현재 단계: 승인 대기 (AWAITING_APPROVAL) (revision 6)
세계 게이트: 작업 진행 중 (BUSY)
대상 세계: sim:local-house
원본 작업 (sourceTaskId): task-a1f94a4a-1
요청 영역: (0,0,0) ~ (4,3,4) [5x4x5]
정책 버전: sim-policy-v1
계획 해시 (planHash): 6692c6a1edf90ad39c7cfe9a7f31bcacf215cae174bd636695211aeec17d666f
목표 좌표 수: 80셀 (명시 공기 80셀) | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
진행 현황: 예정 80 | 확인 적용 0 | 미확인 0
승인 상태: 명시적 사용자 승인 대기 중 (대기 만료: 계획 생성 후 최대 5분)
다음 명령: voxelmind approve task-a1f94a4a-173
```

### 3. 별도 `approve` (`yes` 입력, `exit 0`) 및 복구 `execute` (`exit 0`, `946.05ms`)

```bash
pnpm voxelmind approve task-a1f94a4a-173 --runtime-dir <TEMP_RUNTIME_DIR>
pnpm voxelmind execute task-a1f94a4a-173 --approval <REDACTED_APPROVAL_ID> --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[실행 완료 보고]
작업 ID: task-a1f94a4a-173
실행 ID (executionId): exec-a1f94a4a-180
최종 상태: COMPLETED
실제 적용: 80건 | 미적용: 0건 | 미발행: 0건 | 미확인: 0건
목표 불일치: 0셀 | 목표 미확인: 0셀 | 복구 제외: 0건
다음 명령: voxelmind get task-a1f94a4a-173
```

- 복구 완료 후 시뮬레이션 세계 잔존 비공기 블록 수: **`0`개** (80개 전체 `minecraft:air` 복원 확인)
- 원본 BUILD 작업(`task-a1f94a4a-1`) 재조회: 상태 `COMPLETED`, 적용 `80건` **불변 보존** 확인

---

## 데모 C. 취소 및 읽기 전용 사후 대조 (원래 실행 상태 보존)

### 1. 새 작업 준비 후 승인 대기 중 `cancel` (`exit 0`) 및 반복 취소 멱등성 (`exit 0`, `accepted=false`)

```bash
pnpm voxelmind cancel task-a1f94a4a-345 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[작업 취소 결과]
작업 ID: task-a1f94a4a-345
취소 요청 접수: 예 (accepted=true)
현재 상태: 취소됨 (CANCELLED)
진행 현황: 예정 80 | 확인 적용 0 | 미확인 0
```

- 동일 `cancel` 재호출 결과: `exit 0`, `accepted=false` (상태 변화 없음)

### 2. `reconcile` 실행 (`exit 0`, `106.43ms`) 및 원래 상태 보존 확인

```bash
pnpm voxelmind reconcile task-a1f94a4a-345 --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[사후 대조 결과 (읽기 전용) — task-a1f94a4a-345]
대상 세계: sim:local-house
대조 시각: 2026-12-20T14:22:30.977Z
원래 실행 상태: 취소됨 (CANCELLED)
쓰기 대조: 총 0건 (종결 확인 0건, 미확인/진행 중 0건)
목표 불일치: 80셀 | 목표 미확인: 0셀 | 복구 제외: 0건
세계 격리 상태: 사용 가능 (AVAILABLE)
```

- 사후 대조 이후 `get task-a1f94a4a-345`: `phase = CANCELLED` 유지, 별도 `reconciliation` 기록 영속 보존 확인

---

## 데모 D. 다중 CLI 동시성, 서비스 `SIGKILL` 재시작 복원 및 정상 종료

### 1. 두 CLI 동시 연결 및 `BUSY` / 조회 / 취소 확인

- CLI A가 `task-a1f94a4a-354`를 `AWAITING_APPROVAL` 상태로 점유한 동안 CLI B에서 신규 `prepare` 요청:
  - 종료 코드: **`5`** (`BUSY`)
  - stderr:
    ```text
    오류 [BUSY]: World "sim:local-house" already has an active unfinished task
    ```
- 동일 시점 CLI B에서 `get task-a1f94a4a-354` (`exit 0`) 및 `cancel task-a1f94a4a-354` (`exit 0`) 모두 정상 허용 확인

### 2. 전용 서비스 프로세스 `SIGKILL` 및 재기동 후 `INTERRUPTED` 복원·사후 대조

- 새 작업 `task-a1f94a4a-362`가 `AWAITING_APPROVAL`인 상태에서 전용 테스트 서비스 프로세스에 `SIGKILL` 전송
- 동일 `<TEMP_DATA_DIR>`, `<TEMP_RUNTIME_DIR>`로 서비스 재기동(`121.46ms`): kernel `flock(2)` 자동 해제 및 재획득 성공
- `get task-a1f94a4a-362` (`exit 0`):

```text
[작업 조회 — task-a1f94a4a-362]
작업 ID: task-a1f94a4a-362
작업 종류: BUILD
현재 단계: 재시작으로 중단 (INTERRUPTED) (revision 7)
세계 게이트: 사용 가능 (AVAILABLE)
대상 세계: sim:local-house
요청 영역: (0,0,0) ~ (4,3,4) [5x4x5]
정책 버전: sim-policy-v1
계획 해시 (planHash): f5c5415771751a2983a95de050b2b307bca9dd3ebbfd7ba478ab1ff4971d471f
목표 좌표 수: 100셀 (명시 공기 20셀) | 예정 변경 수: 80건
사용 블록: minecraft:oak_planks x55, minecraft:stone x25
진행 현황: 예정 80 | 확인 적용 0 | 미확인 0
다음 명령: voxelmind reconcile task-a1f94a4a-362
```

- `reconcile task-a1f94a4a-362` (`exit 0`):

```text
[사후 대조 결과 (읽기 전용) — task-a1f94a4a-362]
대상 세계: sim:local-house
대조 시각: 2026-12-20T14:22:43.662Z
원래 실행 상태: 재시작으로 중단 (INTERRUPTED)
쓰기 대조: 총 0건 (종결 확인 0건, 미확인/진행 중 0건)
목표 불일치: 80셀 | 목표 미확인: 0셀 | 복구 제외: 0건
세계 격리 상태: 사용 가능 (AVAILABLE)
```

### 3. 정상 종료 및 런타임 잠금·소켓·토큰 정리 (`exit 0`)

```bash
pnpm voxelmind service stop --runtime-dir <TEMP_RUNTIME_DIR>
```

```text
[VoxelMind 로컬 작업 서비스 정상 종료 요청 완료]
```

- 종료 후 `<TEMP_RUNTIME_DIR>` 잔존 파일 확인: `["service.lock"]`만 유지 (`service.sock`, `session.token`, `confirm.secret` 모두 정상 삭제, ADR-0007 inode 보존 규칙에 따라 `service.lock` 파일은 남기고 커널 `flock(2)` 잠금은 해제됨).
