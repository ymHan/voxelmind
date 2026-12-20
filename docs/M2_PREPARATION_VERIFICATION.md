# VoxelMind M2 05/12 검증 보고서: Design Engine 및 작업 준비 생명주기

- 상태: 검증 완료 (`PASS` — M2 06/12 진입 가능)
- 작성일: 2026-12-16
- 검증 단계: M2 05/12 (`@voxelmind/design-engine` + `TaskService.prepare`/`get`/`cancel` + UDS IPC 준비 통합)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M2_PLAN.md](M2_PLAN.md), [M1_VERIFICATION.md](M1_VERIFICATION.md), [M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [REQUIREMENTS.md](REQUIREMENTS.md), [SECURITY.md](SECURITY.md), 채택 [ADR-0001](adr/0001-monorepo-typescript.md)~[0008](adr/0008-observation-and-closure-evidence.md)

> 이 문서는 M2 05/12 단계의 구현과 통합 검증 결과를 기록한다. 기존 9개 패키지 245건 기준선, 과거 검증 보고서([M1_VERIFICATION.md](M1_VERIFICATION.md), [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md), [M2_SERVICE_BOOTSTRAP_VERIFICATION.md](M2_SERVICE_BOOTSTRAP_VERIFICATION.md)), `scripts/poc/world-lock/`, 채택된 ADR-0001~0008, M1 해시·`operationId` 규약 v1, 증거·저널 이벤트 v2, 파일 저널 포맷 v1을 모두 보존했다.

---

## 1. 구현 목적과 범위

- **구현 범위**:
  - `@voxelmind/design-engine` (신규): 무손실 `ModelWorldState` 압축(`default-exceptions-v1`), NFR-03/NFR-04 작업 모델 예산 추적(`TaskModelBudgetTracker`), 입력·응답 검증, `LlmPort` 주입 기반 `generateDesign()`.
  - `@voxelmind/shared`: `LlmPort` 하위 호환 선택 확장(`estimateReservation?`, `generateDesignDetailed?` — 기존 `LlmPort.generateDesign` 시그니처 불변), UDS IPC v1 준비·조회·페이지 분할 계획 미리보기·취소 메서드(`task.prepare`, `task.get`, `task.getPlanPage`, `task.cancel`) 및 검증기 추가.
  - `@voxelmind/agent-core`: `TaskService.prepare()`/`get()`/`cancel()` 및 주체 바인딩(`prepareForPrincipal`/`getForPrincipal`/`cancelForPrincipal`), `CREATED → OBSERVING → PLANNING → VALIDATING → AWAITING_APPROVAL` 준비 상태 머신, `requestId` 멱등성·중복 준비 차단, `revision` 직렬화 취소, `NEEDS_INPUT` 보완(`sourceTaskId`), 읽기/모델 최대 1회 재시도, 정책 변경·소유권 상실·격리 차단.
  - `@voxelmind/cli` (`apps/cli`): `LocalTaskServiceHost`에 추상 포트(`WorldPort`/`LlmPort`/`PolicyResolver`) 주입 연결, `UdsIpcServer`의 64 KiB 프레임 상한 유지 및 대형 `BuildPlan` 자동 페이지 분할(`task.getPlanPage`), `LocalServiceIpcClient`의 `prepare`/`getTask`/`getTaskRaw`/`getPlanPage`/`cancelTask` 구현.
- **제외 범위 (M2 06~12단계 유지)**: 실제 사용자 승인 발급·소비, `startExecution` 서비스 연결, 블록 실행 루프(`WorldPort.apply`·`WRITE_INTENT`), 복구 실행, 전체 실행 시간 예산 엔진, 최종 세계 상태 평가, 전체 CLI 사용자 인터페이스, MCP, 실제 Minecraft/LLM API 연결. 미구현 `execute()`/`prepareRecovery()`는 명시적 `UNSUPPORTED`를 반환한다.

---

## 2. 패키지 의존성 구조

총 **10개 워크스페이스 패키지**(`packages/*` 9개 + `apps/cli` 1개):

| 패키지                     | 런타임 `dependencies`                                                     | `devDependencies`                                                               |
| -------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `@voxelmind/shared`        | 없음                                                                      | 없음                                                                            |
| `@voxelmind/test-support`  | `@voxelmind/shared`                                                       | 없음                                                                            |
| `@voxelmind/world-engine`  | `@voxelmind/shared`                                                       | `@voxelmind/test-support`                                                       |
| `@voxelmind/voxel-engine`  | `@voxelmind/shared`                                                       | `@voxelmind/test-support`, `@voxelmind/world-engine`                            |
| `@voxelmind/build-engine`  | `@voxelmind/shared`                                                       | `@voxelmind/test-support`, `@voxelmind/voxel-engine`, `@voxelmind/world-engine` |
| `@voxelmind/design-engine` | `@voxelmind/shared`                                                       | `@voxelmind/test-support`                                                       |
| `@voxelmind/journal-store` | `@voxelmind/shared`                                                       | `@voxelmind/test-support`                                                       |
| `@voxelmind/world-lock`    | `@voxelmind/shared`                                                       | 없음                                                                            |
| `@voxelmind/agent-core`    | `shared`, `design-engine`, `world-engine`, `voxel-engine`, `build-engine` | `@voxelmind/test-support`                                                       |
| `@voxelmind/cli`           | `shared`, `agent-core`, `journal-store`, `world-lock`                     | `@voxelmind/test-support`                                                       |

```mermaid
flowchart TD
  Client["apps/cli/src/client"] -->|UDS NDJSON 64KiB| Server["apps/cli/src/service/server"]
  Host["apps/cli/src/service/bootstrap"] --> Server
  Host --> Core["@voxelmind/agent-core"]
  Host -. 주입 .-> Lock["@voxelmind/world-lock"]
  Host -. 주입 .-> Journal["@voxelmind/journal-store"]
  Core --> WorldEng["@voxelmind/world-engine"]
  Core --> DesignEng["@voxelmind/design-engine"]
  Core --> VoxelEng["@voxelmind/voxel-engine"]
  Core --> BuildEng["@voxelmind/build-engine"]
  Core --> Shared["@voxelmind/shared"]
  DesignEng --> Shared
  WorldEng --> Shared
  VoxelEng --> Shared
  BuildEng --> Shared
```

- **경계 감사**: 제품 `dependencies`의 `@voxelmind/test-support` 의존 **0건**, `agent-core/src`·`design-engine/src`·`apps/cli/src/client`의 `journal-store`/`world-lock` import **0건**, 외부 공급자 SDK·Minecraft 프로토콜·`scripts/poc` import **0건**, 순환 의존성 **0건**.

---

## 3. Design Engine 공개 API 및 `ModelWorldState` 압축

- **공개 API (`packages/design-engine/src/index.ts`)**:
  - `generateDesign({ goal, snapshot, policy, llm, budget, signal })`: 입력·`Snapshot` SHA-256 검증 → 사전 취소·예산·예약량 확인 → `ModelWorldState` 압축 → `LlmPort` 호출(최소 데이터만 전달; 승인/인증/저널/로컬 경로 제외) → 응답 스키마·영역·토큰 검증. `Operation`/`BuildPlan`은 직접 생성하지 않으며 `voxel-engine`과 `build-engine`에 위임한다.
  - `encodeSnapshotToModelWorldState(snapshot)` / `decodeModelWorldStateToCells(state)` / `selectDefaultBlockForCells(cells)`:
    - 최빈 블록을 `defaultBlock`으로 선택하며 동률 시 결정론 규칙(`minecraft:air` 우선, 그 외 사전순 최소 `BlockId`)을 적용해 입력 셀 순서와 무관하게 동일 결과를 생성한다.
    - 예외 셀은 숫자 `(y, x, z)` 정규 정렬 방어적 복사본으로 출력하며 `defaultBlock`과 같은 예외·중복·영역 밖 좌표를 차단한다.
    - 전체 공기, 공기 90/돌 10, 공기 20/참나무 55/돌 25, 음수 좌표, 최대 4,096셀(16×16×16) 왕복 복원(`computeSnapshotHash` 일치) 및 원본 불변성을 검증했다.

---

## 4. 토큰·호출 예산 및 재시도 정책

- **단일 권위 예산 (`TaskModelBudgetTracker`)**:
  - `min(policy.maxModelCalls, 2)`(최대 2회), `min(policy.maxTokens, 8_000)`(합계 8,000토큰), 실패·재시도 모두 동일 작업 예산에 누적.
  - 호출 전 `canReserveCall()` 및 선택적 `LlmPort.estimateReservation()`으로 입력+출력 예약량 초과를 호출 전 `LIMIT_EXCEEDED`로 차단(모델 호출 0회).
  - 경계 검증: 호출 2→1→0→3회차 차단, 토큰 7,999/8,000/8,001, 정책 축소, 실패 호출 사용량 반영, **사용량 불명(`usage: undefined`) 및 잘못된 사용량(`-10` 등)을 0토큰으로 간주하지 않고 즉시 `usageUncertain = true`로 후속 모델 호출 차단**.
- **제한된 재시도 (`shouldRetryReadError`, `shouldRetryModelError`)**:
  - 세계 읽기·모델 호출 각각 최대 **1회** 재시도(`NFR-04`), 쓰기 자동 재시도 **0회**.
  - `error.retryable`만으로 재시도하지 않고 취소·정책 변경·오류 유형(`WORLD_UNAVAILABLE`/`PROVIDER_ERROR`/`TIMEOUT` 한정)·잔여 예산·사용량 확정 여부를 모두 확인한다.

---

## 5. 준비 상태 머신, 즉시 응답, 멱등성 및 취소 경쟁

- **즉시 `TaskReceipt` 반환**: `prepare(request, requestId, signal)`은 요청·세계 정규화·`sourceTaskId` 소유권·정책 범위 검증 및 `JournalPort.register()` 영속 커밋 직후 `{ taskId, phase: "CREATED" }`를 즉시 반환하고, `OBSERVING → PLANNING → VALIDATING → PLAN 저장 → AWAITING_APPROVAL` 파이프라인은 백그라운드에서 실행한다. 등록 완료 후 요청 연결 `signal`이 끊겨도 영속 등록 작업을 임의로 취소하지 않는다.
- **`requestId` 멱등성 및 단일 실행기**:
  - `(principalId, worldId, requestId)` 동시/순차 재요청 및 등록 응답 유실 후 재요청은 `BUSY`·`WORLD_QUARANTINED`보다 우선해 원래 `{ taskId, phase: "CREATED" }`를 반환하며 `PreparationTaskRegistry.markLaunched()`와 커밋 상태 검사로 중복 읽기·중복 LLM 호출을 **0회**로 보장한다.
  - 동일 키·다른 입력은 `INVALID_INPUT`, 타 주체의 동일 키는 격리(`BUSY`/`FORBIDDEN`), 재시작 후 `INTERRUPTED` 작업의 동일 `requestId` 재요청은 원래 영수증만 반환하고 **자동 재실행 0회**를 유지한다.
- **취소 및 지연 응답 경쟁**:
  - `cancel(taskId)`은 `revision` 비교 루프로 `CANCELLING`을 영속 커밋한 뒤 `accepted: true`를 반환하고 진행 중 `AbortController`를 중단한다. 이미 종결된 작업은 `accepted: false`, 타 주체는 `FORBIDDEN`, 저널 커밋 실패는 `JOURNAL_ERROR`를 반환한다.
  - 공급자가 `AbortSignal`을 무시하고 늦게 유효한 `Design`을 반환해도 `expectedRevision`/취소 가드에서 차단되어 `CANCELLED` 상태를 절대 `AWAITING_APPROVAL`로 되돌리지 못한다.
- **세계별 잠금 3중 분리**: OS 배타 소유권(`WorldLockHandle`), 세계 활성 작업(`BUSY` — 별칭 우회 차단, 종결/취소 후 해제), 영속 세계 격리(`WORLD_QUARANTINED` — 작업 종결·OS 잠금 해제와 독립 유지)를 분리 검증했다.

---

## 6. IPC `TaskView` 실제 크기 측정 및 분할 미리보기 설계

`IPC_MAX_MESSAGE_BYTES = 64 KiB (65,536 bytes)` 상한을 유지한 채 3개 규모 `TaskView`의 실제 UTF-8 JSON 직렬화 크기를 실측했다.

| 규모                                                | `TaskView` JSON 크기 |          IPC 응답 프레임 크기 | 64 KiB 초과 여부 | 전송 방식 및 페이지당 최대 프레임 크기                                                                                      |
| --------------------------------------------------- | -------------------: | ----------------------------: | :--------------: | --------------------------------------------------------------------------------------------------------------------------- |
| **100셀 / 80 operations** (기준 집)                 |     **18,179 bytes** |   **18,319 bytes** (17.9 KiB) |      아니오      | `task.get` 단일 응답 인라인(`planInline: true`)                                                                             |
| **1,000셀 / 512 operations** (10×10×10)             |    **132,402 bytes** | **132,542 bytes** (129.4 KiB) |      **예**      | `planInline: false` + `task.getPlanPage` 분할 (`target` 최대 **15,678 B**, `operations` 최대 **17,286 B**)                  |
| **4,096셀 / 512 operations** (16×16×16 NFR-01 최대) |    **313,869 bytes** | **314,009 bytes** (306.7 KiB) |      **예**      | `planInline: false` + `task.getPlanPage` 분할 (`target` 17페이지 최대 **15,858 B**, `operations` 5페이지 최대 **17,328 B**) |

- **채택 방식**: 64 KiB 프레임 상한 유지 + 64 KiB 이하 계획은 인라인(`planInline: true`), 64 KiB 초과 계획은 `planPreview` 메타데이터와 페이지 단위 `task.getPlanPage` (`IPC_MAX_PLAN_TARGET_PAGE_ITEMS = 250`, `IPC_MAX_PLAN_OPERATIONS_PAGE_ITEMS = 120`)로 조회.
- **안전 결합**: 모든 페이지 요청은 `(taskId, planHash, revision)` 일치를 강제해 불일치 시 `STALE_PLAN`/`REVISION_CONFLICT`로 거절하므로 서로 다른 계획/리비전 페이지 혼합을 원천 차단하고, `LocalServiceIpcClient.getTask()`가 재조립 후 `verifyBuildPlanIntegrity()`로 SHA-256 무결성을 검증해 `target`/`operations` 누락 0건을 보장한다.

---

## 7. 기준 집 통합 및 영속 재시작 검증 결과

- **기준 집 (`"지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘."`, 5×4×5)**:
  - `CREATED → OBSERVING → PLANNING → VALIDATING → PLAN → AWAITING_APPROVAL` 전이 확인.
  - `taskId` 1개, 모델 호출 1회, `target` 100셀(고체 80 + 공기 20), `operations` 80개, 정식 Snapshot/BuildPlan SHA-256 일치, `APPROVAL` 0건, `executionId` 0건, `WRITE_INTENT`/`WRITE_RESULT` 0건, `WorldPort.apply` **0회**.
  - 변형 사례(기존 일치 1→79 ops, 40→40 ops, 완성→0 ops, 음수 원점 `(-8,-3,-6)`, 별도 세계 동시 준비) 전부 통과.
- **실제 `FileJournal` + OS `flock(2)` 재시작 검증 (`apps/cli/test/preparation-e2e-and-ipc.test.ts`)**:
  - `AWAITING_APPROVAL` 도달 후 서비스 종료·재시작 → `INTERRUPTED` 복원, `taskId`·`planHash`·100 `target`·80 `operations` 보존, 0 승인/0 실행/0 쓰기, 동일 `requestId` 재요청 시 0 자동 재실행·0 LLM 호출 확인.
  - 별도 OS 프로세스 `PLANNING` 중 `SIGKILL` → 새 `LocalTaskServiceHost`가 `flock(2)` 재획득·`INTERRUPTED` 복원·0 LLM 호출 확인 후 후속 신규 작업 정상 진행.

---

## 8. AT 및 NFR 검증 대응표 (M2 05 준비 범위)

| 항목                  | M2 05 검증 범위                                                                                  | 구현 파일                                                                            | 테스트 파일 및 검증 결과                                                                                                                         | 비고 (후속 단계)                          |
| --------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **AT-02**             | 범위 밖 목표(`UNSUPPORTED`), 영역/축/블록/파괴/기능 위반 거절, 쓰기 0회                          | `design-engine/src/*`, `agent-core/src/prepare.ts`                                   | `agent-core/test/preparation-lifecycle.test.ts` (**PASS**)                                                                                       | 실제 자연어 분류는 M4                     |
| **AT-08** (준비 범위) | 모델 예산(2회/8,000토큰), 두 클라이언트 동시 `prepare`/`BUSY` vs `get`/`cancel`, 비밀정보 미노출 | `design-engine/src/budget.ts`, `agent-core/src/prepare.ts`, `apps/cli/src/service/*` | `design-engine/test/budget.test.ts`, `agent-core/test/preparation-lifecycle.test.ts`, `apps/cli/test/preparation-e2e-and-ipc.test.ts` (**PASS**) | 실행 중 취소·예산은 M2 08                 |
| **AT-11** (준비 범위) | 등록 응답 유실 복원, 동일 키 다른 입력 거절, 준비 취소·지연 응답 차단, 준비 중 정책 변경         | `agent-core/src/{prepare,cancellation}.ts`                                           | `agent-core/test/preparation-lifecycle.test.ts`, `apps/cli/test/preparation-e2e-and-ipc.test.ts` (**PASS**)                                      | 전송 경계 `dispatch`/승인 경쟁은 M2 06~08 |
| **NFR-03**            | 최대 2회 호출, 8,000토큰(7,999/8,000/8,001), 예약량 초과, 실패·불명 사용량 처리                  | `design-engine/src/{budget,design}.ts`, `agent-core/src/budget.ts`                   | `design-engine/test/{budget,design}.test.ts`, `agent-core/test/preparation-lifecycle.test.ts` (**PASS**)                                         | 실제 공급자 토크나이저는 M4               |
| **NFR-04**            | 읽기·모델 각 최대 1회 재시도, 쓰기 자동 재시도 0회                                               | `agent-core/src/{budget,prepare}.ts`                                                 | `agent-core/test/preparation-lifecycle.test.ts` (**PASS**)                                                                                       | 실행기 쓰기 0회 재시도는 M2 07            |
| **NFR-05**            | 세계별 작업 잠금, `BUSY` vs 동일 `requestId` 복원, 별칭 우회 차단                                | `agent-core/src/prepare.ts`                                                          | `agent-core/test/preparation-lifecycle.test.ts`, `apps/cli/test/preparation-e2e-and-ipc.test.ts` (**PASS**)                                      | 승인·실행 잠금은 M2 06~07                 |

---

## 9. 테스트 통계 및 회귀 결과

Turbo 캐시 우회(`TURBO_FORCE=true pnpm test`) **2회 연속 실행 100% 통과**:

| 패키지                     |         테스트 파일 |             테스트 수 | 비고                                                  |
| -------------------------- | ------------------: | --------------------: | ----------------------------------------------------- |
| `@voxelmind/shared`        |                   5 |                    92 | 기존 92건 보존 (`ports-types.test.ts` 포함)           |
| `@voxelmind/test-support`  |                   6 |                    31 | 기존 31건 보존                                        |
| `@voxelmind/world-engine`  |                   4 |                    13 | 기존 13건 보존                                        |
| `@voxelmind/voxel-engine`  |                   5 |                    14 | 기존 14건 보존                                        |
| `@voxelmind/build-engine`  |                   7 |                    31 | 기존 31건 보존                                        |
| `@voxelmind/journal-store` |                  10 |                    43 | 기존 43건 보존                                        |
| `@voxelmind/world-lock`    |                   1 |                     5 | 기존 5건 보존                                         |
| `@voxelmind/design-engine` |        **4 (신규)** |         **13 (신규)** | 압축·예산·검증·`generateDesign`                       |
| `@voxelmind/agent-core`    | 3 (기존 2 + 신규 1) |  11 (기존 4 + 신규 7) | 준비 생명주기·취소·멱등성·`NEEDS_INPUT`·정책·격리     |
| `@voxelmind/cli`           | 5 (기존 4 + 신규 1) | 15 (기존 12 + 신규 3) | UDS 준비·64KiB 크기 측정/페이지 분할·`SIGKILL` 재시작 |
| **합계 (10개 패키지)**     |       **50개 파일** |             **268건** | **기존 245건 100% 보존 + 신규 23건 (2회 반복 PASS)**  |

---

## 10. 남은 제한 및 06단계 진입 조건

- **남은 제한**: 승인 저장·5분 만료(`APPROVAL_TIMEOUT`/`APPROVAL_EXPIRED`), `startExecution` 서비스 연결, 순차 블록 실행기(`WorldPort.apply`·`WriteDispatch`), 120초 실행 예산, 최종 평가·복구 엔진, 전체 CLI 명령 UI, 실제 Minecraft/LLM/MCP는 계획대로 후속 단계에 구현한다.
- **M2 06/12 진입 조건 충족 (`GO`)**: 저장된 불변 `BuildPlan`과 `planHash`로 `AWAITING_APPROVAL`에 안전하게 도달하고, `revision` 직렬화 취소·재시작 `INTERRUPTED` 복원·UDS 64 KiB 미리보기 경계가 모두 검증되었으므로 **M2 06/12(승인 저장, 만료 및 원자적 실행 시작)**에 진입할 수 있다.
