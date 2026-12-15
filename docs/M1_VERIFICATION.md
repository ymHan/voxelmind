# VoxelMind M1 검증 보고서

- 상태: M1 완료 판정 (`PASS`) / 기준일: 2026-12-15
- 기준 문서: [ROADMAP.md](ROADMAP.md), [REQUIREMENTS.md](REQUIREMENTS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md), [ADR 목록](adr/README.md)

> 이 보고서는 **M1(계약과 순수 계획 엔진)** 범위의 검증 증거를 기록한다. 실제 Minecraft 연동(M3), 실제 LLM 자연어 추론(M4), 로컬 영속 작업 서비스·승인 실행 루프·CLI(M2) 및 MCP(M5)는 범위 밖이며, 전체 제품 인수와 구분한다.

---

## 1. 검증 목적과 범위

- **목적**: [ROADMAP.md](ROADMAP.md) M1의 모든 필수 구현 항목과 완료 증거(`AT-02`, `AT-06`, `AT-07`, `NFR-01`)가 실제 코드와 실행된 테스트로 입증되었는지 판정한다.
- **포함 범위**: 공통 런타임 계약·해시 규약(`@voxelmind/shared`), 모의 포트·메모리 저널·기준 집 fixture(`@voxelmind/test-support`), 읽기 전용 관찰·차이 계산(`@voxelmind/world-engine`), 순수 BUILD 계획 컴파일러(`@voxelmind/voxel-engine`), 쓰기 없는 독립 정책 검증기(`@voxelmind/build-engine`), 공개 API 통합 흐름.
- **제외 범위**: `agent-core`, 실제 `TaskService`, 승인 소비·실행 루프, 파일 기반 영속 저널, OS 배타 잠금, 실제 Minecraft 서버, 실제 LLM API, CLI·MCP.

## 2. 검증 환경

- **OS**: Linux (WSL2)
- **Node.js**: `v24.13.1` (`package.json` `engines.node >=24 <25` 일치)
- **pnpm**: `12.21.0` (`package.json` `packageManager` 일치)
- **도구**: TypeScript `6.0.3`, Turborepo `2.11.12`, Vitest `5.1.0`, ESLint `10.15.0`, Prettier `3.10.1`
- **외부 연동**: 실제 Minecraft 서버 없음, 실제 LLM API 키·네트워크 요청 0건

## 3. 실제 구현 패키지 목록

| 패키지                    | 경로                    | 구분                    | 주요 책임                                                                                                                                       |
| ------------------------- | ----------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`       | `packages/shared`       | 제품                    | 오류·`Result`, 데이터·포트·상태 전이 계약, 런타임 검증, 정식 Snapshot/BuildPlan SHA-256 및 `operationId`, 초기 블록·NFR-01 공통 규약            |
| `@voxelmind/test-support` | `packages/test-support` | 테스트 전용 (`private`) | `MockWorldAdapter`, `MockLlmProvider`, `InMemoryJournal`, 결정론 시계·게이트, 포트 적합성 테스트, 기준 집 fixture                               |
| `@voxelmind/world-engine` | `packages/world-engine` | 제품                    | `WorldPort` 주입 기반 읽기 전 검증·관찰(`observeWorld`), 스냅샷 생성·무결성 검증, O(S) 인덱스 기반 차이 계산(`diffSnapshots`)                   |
| `@voxelmind/voxel-engine` | `packages/voxel-engine` | 제품                    | 순수 결정론적 BUILD 계획 컴파일러(`compileBuildPlan`), 비파괴 규칙, `(y, x, z)` 정렬, `target`/`operations` 분리                                |
| `@voxelmind/build-engine` | `packages/build-engine` | 제품                    | `compileBuildPlan` 비의존 독립 정책 검증기(`validateBuildPlanForPolicy`), 5단계 검증 우선순위, 해시·변조·능력·NFR-01 검사 (`authorized: false`) |

## 4. 패키지 의존성 구조

```text
@voxelmind/shared (외부 의존성 0; Node 내장 node:crypto 사용)
  ├── @voxelmind/test-support (테스트 전용; dependencies: @voxelmind/shared)
  ├── @voxelmind/world-engine (dependencies: @voxelmind/shared / devDependencies: @voxelmind/test-support)
  ├── @voxelmind/voxel-engine (dependencies: @voxelmind/shared / devDependencies: @voxelmind/test-support, @voxelmind/world-engine)
  └── @voxelmind/build-engine (dependencies: @voxelmind/shared / devDependencies: @voxelmind/test-support, @voxelmind/world-engine, @voxelmind/voxel-engine)
```

- 모든 제품 패키지 간 의존성은 공개 API(`exports: "."`)만 사용한다.
- 제품 `dependencies`에 `@voxelmind/test-support`, 공급자 SDK, Minecraft 프로토콜이 유입되지 않았음을 감사로 확인했다.

## 5. 전체 통합 흐름

`packages/build-engine/test/m1-e2e-integration.test.ts`의 `runM1PlanningPipeline()`에서 다음 공개 API 흐름을 연결해 검증한다.

```text
TaskRequest
  → validateTaskRequest / validatePolicy (shared)
  → observeWorld (world-engine + WorldPort)
  → verifySnapshotIntegrity (world-engine)
  → ModelWorldState 인코딩·검증 (default-exceptions-v1, 무손실 왕복 확인)
  → LlmPort.generateDesign (MockLlmProvider 또는 대체 LlmPort 실제 호출)
  → validateDesign (shared)
  → compileBuildPlan (voxel-engine)
  → verifyBuildPlanIntegrity (shared)
  → validateBuildPlanForPolicy (build-engine → ValidationReport { authorized: false })
  → 테스트 전용 순수 투영 계산 (WorldPort.apply 미호출, 쓰기 0회)
```

## 6. 기준 집 설계 및 층별 ASCII 도면

- 원점 기본값 `(0, 0, 0)`, 크기 `5(X) × 4(Y) × 5(Z)` = **100셀** (지반은 영역 밖 분리)
- 재료·출입구 고정 규격 (`packages/test-support/src/fixtures/small-house.ts`):
  - 바닥(`y=0`): `minecraft:stone` 25개
  - 외벽(`y=1..2`): `minecraft:oak_planks` 30개 (층별 15개), 출입구 상대 `(x=2, z=0, y=1..2)` 공기 2개, 실내 `3×3×2` 공기 18개
  - 지붕(`y=3`): `minecraft:oak_planks` 25개 (아래 지지 없는 비활성 고체 포함)

```text
[y=0 바닥: stone 25]   [y=1 벽1: oak 15, air 10]   [y=2 벽2: oak 15, air 10]   [y=3 지붕: oak 25]
SSSSS                  WW.WW                       WW.WW                       WWWWW
SSSSS                  W...W                       W...W                       WWWWW
SSSSS                  W...W                       W...W                       WWWWW
SSSSS                  W...W                       W...W                       WWWWW
SSSSS                  WWWWW                       WWWWW                       WWWWW
```

## 7. 기준 집 컴파일 결과

| 시나리오                        | `target` 셀 | `operations` 수 | 순수 투영 최종 상태 (100셀)               | 실제 세계 쓰기 |
| ------------------------------- | ----------- | --------------- | ----------------------------------------- | -------------- |
| 빈 영역 `(0,0,0)`               | 100         | 80              | 고체 80 / 공기 20 독립 기대값 일치        | 0회            |
| 기존 일치 1블록                 | 100         | 79              | 고체 80 / 공기 20 독립 기대값 일치        | 0회            |
| 기존 일치 40블록                | 100         | 40              | 고체 80 / 공기 20 독립 기대값 일치        | 0회            |
| 이미 완성된 집                  | 100         | 0               | 고체 80 / 공기 20 독립 기대값 일치        | 0회            |
| 음수 원점 `(-10,-4,-7)`         | 100         | 80              | 동일 상대 구조 100셀 일치                 | 0회            |
| 이동 원점 `(7,2,5)` + 외부 블록 | 100         | 80              | 동일 상대 구조 100셀 일치, 외부 블록 보존 | 0회            |

- 빈 기준 집 정식 해시 (`mock-world-1`, `task-house-integration-1`):
  - `snapshotHash`: `b06f2f6933443cd79abe7ee89ae34bac859efee29b929d1af8723828443128a0`
  - `planHash`: `a544faf541842e583cd1a769a804100c064e70ebf1e5028f5e88e83d0db48466`

## 8. AT-02 검증 결과 (M1 범위: PASS)

- 입력·형식 위반(`REQUEST_VALIDATION`), 영역·권한·규모 위반(`OBSERVE_WORLD`)은 어댑터 읽기(`readCalls === 0`) 및 모델 호출(`llmCalls === 0`) 이전에 조기 차단된다.
- 지원 범위 밖 목표(모의 모델 `UNSUPPORTED`, 고체 파괴·교체, 미지원 어댑터, `RECOVERY` 혼입), 비허용·동적 블록(`sand`, `gravel`, `water`, `lava`, `tnt`, `command_block`, `chest`, `redstone_wire`, `oak_button`, `white_concrete_powder`, `custom:magic_block`, `diamond_block`), 정책 변경(`POLICY_CHANGED`), 기존 해시 및 재해시 변조 23종 모두 구체 `ErrorCode`로 거절되며 **실제 쓰기 발행 0회**를 확인했다.
- 자연어 목표의 실제 LLM 분류 품질은 M4 검증 항목으로 구분한다.

## 9. AT-06 검증 결과 (M1 범위: PASS)

- **동일 `taskId` 10회 재실행** (`m1-e2e-integration.test.ts`, `voxel-engine/test/determinism.test.ts`): 입력 `Design.target`·`Snapshot.cells` 순서 회전, 필드 삽입 순서 변경, `observedAt` 변경에도 `snapshotHash`, `planHash`, 80개 `operationId`, 좌표·블록·순서·`target` 100셀·`ValidationReport`·순수 투영 최종 상태가 10회 모두 일치한다.
- **독립 `taskId` 10개 실행**: 10개 `planHash` 전부 상이, 총 **800개 `operationId` 재사용 0건**, 좌표·블록·배치 순서·`target` 100셀·순수 투영 최종 상태가 모두 일치하며 실제 쓰기 0회를 확인했다.

## 10. AT-07 검증 결과 (M1 범위: PASS)

- `MockWorldAdapter` / 독립 구현 `AlternateInMemoryWorldPort` × `MockLlmProvider` / 독립 구현 `AlternateStaticLlmPort` **4개 조합** 모두 실제 서버·API 키·네트워크 요청 0건으로 동일한 논리 계획과 해시를 생성했다.
- 두 대체 포트 모두 `WORLD_PORT_CONFORMANCE_CASES`, `LLM_PORT_CONFORMANCE_CASES`를 통과하고 `WORLD_UNAVAILABLE`·`PROVIDER_ERROR`를 `Result`로 전파함을 확인했다.

## 11. NFR-01 검증 결과 (PASS)

- 축 `15 / 16` 허용·`17` 거절 (`X/Y/Z` 전 축, 정책이 32를 허용해도 기본 상한 16 적용)
- 부피 `4,096` 허용, 독립 부피 검사(`10×10×10 = 1,000`)에서 `maxVolume: 1000` 허용·`maxVolume: 999` 거절
- 실제 변경 `0 / 1 / 511 / 512` 허용·`513` 거절 (`target 4,096 / ops 512` 허용 vs `target 4,096 / ops 513` 거절로 목표 수와 변경 수 분리 확인)
- 거대 좌표(`±1,000,000,000`)는 `BigInt` 계산으로 `observeWorld`에서 읽기 0회·모델 호출 0회로 즉시 거절

## 12. 모의 저널 및 안전성 회귀 검증

- `InMemoryJournal`·`MockWorldAdapter` 테스트에서 `requestId`·`eventId` 멱등성 및 내용 충돌, `revision` 충돌, 동시 `append`·동시 `startExecution` 경쟁, 승인 중복 소비 차단, 일반 `append` 우회 차단(`EXECUTION_STARTED`, `WORLD_GATE`, `REGISTERED`, `REVALIDATING`), 결과 누락 `WRITE_INTENT`·종결 작업 `UNKNOWN` 격리 유지, 동일 밀리초 선후 순서·위조 스냅샷 거절, `observeWorld` 방어적 복사 경계 테스트가 모두 통과했다.
- 10단계 `UNKNOWN` 지연 적용 통합 시나리오(`quarantine-integration.test.ts`)에서 최초 발행 포함 **모의 발행 횟수 정확히 1회**를 유지했다. (M1 계획 파이프라인 통합 테스트의 쓰기 0회와 구분되며, 디스크 영속성·크래시 재시작 내구성은 M2 검증 범위다.)

## 13. 요구사항 추적표

| 요구사항 ID                                                                              | 검증 목적                                                                 | 관련 구현 파일                                                                                                   | 테스트 파일                                                                                                                                                         | 실제 테스트 이름                                                                                                                                                                                                                                     | 기대 결과                                | 실제 결과 | 판정                                   | 후속 검증 단계               |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | --------- | -------------------------------------- | ---------------------------- |
| `FR-01`                                                                                  | 목표·세계·정수 좌표·역전 영역·미지/한도 주입 거절                         | `packages/shared/src/{geometry,contracts}.ts`                                                                    | `packages/shared/test/contracts.test.mjs`, `packages/build-engine/test/m1-e2e-integration.test.ts`                                                                  | `prevents TaskRequest from overriding trusted policy`, `rejects every AT-02 violation category at the earliest responsible stage with 0 writes`                                                                                                      | `INVALID_INPUT`, 읽기/쓰기 0회           | 일치      | `PASS`                                 | M2 CLI 입력 경계             |
| `FR-02`                                                                                  | 전체 영역 관찰·무결성 검증·실패 시 공기 대체 금지                         | `packages/world-engine/src/{observation,snapshot}.ts`                                                            | `packages/world-engine/test/observation.test.ts`                                                                                                                    | `observes 1x1x1, negative, origin-crossing, 5x5x4 (100 cells), and 16x16x16 (4,096 cells) regions with 0 writes`, `rejects malformed, incomplete, duplicate, out-of-bounds, mismatched, or hash-tampered adapter snapshots`                          | 누락/변조/실패 거절, 0 쓰기              | 일치      | `PASS`                                 | M3 실제 Minecraft 읽기       |
| `FR-03`                                                                                  | 지원 범위 밖 목표 및 잘못된 모델 출력 경계 거절                           | `packages/shared/src/llm-port.ts`, `packages/test-support/src/mock-llm.ts`                                       | `packages/test-support/test/mock-llm.test.ts`, `packages/build-engine/test/m1-e2e-integration.test.ts`                                                              | `rejects malformed raw model output at the LlmPort boundary without type bypasses`, `rejects every AT-02 violation category at the earliest responsible stage with 0 writes`                                                                         | `UNSUPPORTED` / `PROVIDER_ERROR`, 0 쓰기 | 일치      | `PARTIAL` (M1 모의 계약 통과)          | M4 실제 LLM 자연어 목표 평가 |
| `FR-04`                                                                                  | 결정론적 계획 컴파일, 중복·비허용·파괴·교체 거절                          | `packages/voxel-engine/src/{compiler,validation}.ts`, `packages/shared/src/{plan-hash,operation-id}.ts`          | `packages/voxel-engine/test/{compiler,operation,determinism,house}.test.ts`                                                                                         | `produces identical planHash, operationIds, operations, and target across 10 recompiles of the same taskId`, `rejects solid replacement, solid destruction, forbidden blocks, and gravity/fluid blocks atomically`                                   | 결정론 `(y,x,z)` 계획 및 위반 거절       | 일치      | `PASS`                                 | M2 실행기 연계               |
| `FR-05`                                                                                  | 형식·영역·권한·기존 블록·규모·어댑터 능력 독립 검증                       | `packages/build-engine/src/{validation,policy,capabilities,consistency,limits}.ts`                               | `packages/build-engine/test/{validation,policy,capabilities,limits,tampering,integration}.test.ts`                                                                  | `re-evaluates actual policy contents even when policyVersion is unchanged`, `rejects operation deletion, addition, duplication, reorder, ID change, and cross-task ID reuse (Case A & B)`                                                            | 위반 거절, `authorized: false`, 0 쓰기   | 일치      | `PASS`                                 | M2 실행 직전 재관찰          |
| `FR-11` / `AT-07`                                                                        | 모의 모델·세계 포트 대체, 서버·API 키·SDK 비의존                          | `packages/shared/src/{world-port,llm-port}.ts`, `packages/test-support/src/{mock-world,mock-llm,conformance}.ts` | `packages/build-engine/test/m1-e2e-integration.test.ts`                                                                                                             | `runs all 4 WorldPort x LlmPort combinations to identical logical plans and passes conformance cases on alternate ports`                                                                                                                             | 4조합 동일 계획, 적합성 통과, 0 네트워크 | 일치      | `PASS`                                 | M3~M4 실제 어댑터 적합성     |
| `AT-02`                                                                                  | 지원 밖 목표·형식·영역·권한·블록·규모·변조 위반 거절                      | `shared`, `world-engine`, `voxel-engine`, `build-engine`                                                         | `packages/build-engine/test/{m1-e2e-integration,tampering,policy,limits,capabilities}.test.ts`                                                                      | `rejects every AT-02 violation category at the earliest responsible stage with 0 writes`                                                                                                                                                             | 전 위반 구체 코드, 0 쓰기                | 일치      | `PASS` (M1 범위; 자연어 분류는 M4)     | M4 실제 LLM                  |
| `AT-06` / `NFR-06`                                                                       | 동일 작업 10회 해시·ID 일치 및 독립 작업 10회 구조·최종 상태 일치         | `packages/shared/src/{snapshot-hash,plan-hash,operation-id}.ts`, `packages/voxel-engine/src/compiler.ts`         | `packages/build-engine/test/m1-e2e-integration.test.ts`, `packages/voxel-engine/test/determinism.test.ts`                                                           | `produces identical snapshotHash, planHash, operationIds, and projected state across 10 runs with shuffled inputs and timestamps`, `reuses 0 operationIds across 10 independent tasks (800 unique IDs) with identical structure and projected state` | 10회 일치, 800개 ID 고유, 0 쓰기         | 일치      | `PASS`                                 | M2~M3 실행 재현성            |
| `NFR-01`                                                                                 | 축 16/17, 부피 4,096 및 정책 부피, 변경 512/513 경계                      | `packages/shared/src/build-rules.ts`, `world-engine`, `voxel-engine`, `build-engine`                             | `packages/build-engine/test/{limits,m1-e2e-integration}.test.ts`                                                                                                    | `enforces X, Y, Z axis boundaries at 16 (allow) and 17 (reject), even if policy sets higher limit`, `enforces axis 15/16/17, volume 4096 and independent policy maxVolume 999/1000, changes 512/513, and huge coordinates`                           | 경계 허용·초과 `LIMIT_EXCEEDED`          | 일치      | `PASS`                                 | M3 실제 서버 규모 실측       |
| `FR-06`~`10`, `FR-12`, `NFR-02`~`05`, `NFR-07`~`08`, `AT-01`, `AT-03`~`05`, `AT-08`~`11` | 작업 서비스·승인·실행·취소·시간/토큰 예산·영속 저널·복구·세계 격리 실동작 | M1에서는 계약(`shared`)과 모의 포트(`test-support`)만 구현                                                       | `packages/shared/test/ports-and-lifecycle.test.mjs`, `packages/test-support/test/{in-memory-journal,quarantine-integration,quarantine-ordering-regression}.test.ts` | 계약·모의 포트 적합성 및 10단계 격리 시나리오 통과                                                                                                                                                                                                   | M1 계약·모의 검증 통과                   | 일치      | `DEFERRED` (M2~M5 제품 실행 검증 대상) | M2~M5                        |

## 14. 실제 실행한 테스트 파일과 건수 및 참고 성능

### 14.1 패키지·테스트 파일별 실행 건수 (총 5개 패키지, 26개 파일, 175건)

- **`@voxelmind/shared`** (4개 파일, 89건):
  - `test/vec3.test.mjs` (10), `test/contracts.test.mjs` (61), `test/ports-and-lifecycle.test.mjs` (16), `test/ports-types.test.ts` (2)
- **`@voxelmind/test-support`** (6개 파일, 28건):
  - `test/mock-world.test.ts` (10), `test/mock-llm.test.ts` (5), `test/in-memory-journal.test.ts` (7), `test/journal-runtime-bypass.test.mjs` (1), `test/quarantine-integration.test.ts` (1), `test/quarantine-ordering-regression.test.ts` (4)
- **`@voxelmind/world-engine`** (4개 파일, 13건):
  - `test/observation.test.ts` (4), `test/snapshot.test.ts` (5), `test/diff.test.ts` (3), `test/quarantine-boundary.test.ts` (1)
- **`@voxelmind/voxel-engine`** (5개 파일, 14건):
  - `test/operation.test.ts` (3), `test/compiler.test.ts` (5), `test/determinism.test.ts` (2), `test/house.test.ts` (3), `test/integration.test.ts` (1)
- **`@voxelmind/build-engine`** (7개 파일, 31건):
  - `test/validation.test.ts` (4), `test/policy.test.ts` (4), `test/capabilities.test.ts` (6), `test/limits.test.ts` (3), `test/tampering.test.ts` (4), `test/integration.test.ts` (2), `test/m1-e2e-integration.test.ts` (8)

### 14.2 시간복잡도 및 참고 측정값 (`S` = 스냅샷 셀, `T` = 목표 셀, `M` = 배치 수)

| 기능                                     | 시간복잡도                 | 공간복잡도     | 비고                                                                                                |
| ---------------------------------------- | -------------------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| Snapshot 정규화·해시                     | `O(S log S)`               | `O(S)`         | 숫자 `(y, x, z)` 정렬 + UTF-8 JSON SHA-256                                                          |
| Snapshot 차이 계산 (`diffSnapshots`)     | `O(S log S)`               | `O(S)`         | 양쪽 무결성 검증 `O(S log S)` + 좌표 인덱스 비교 `O(S)`                                             |
| 계획 컴파일 (`compileBuildPlan`)         | `O(S log S + T log T + M)` | `O(S + T + M)` | 스냅샷 해시 검증 `O(S log S)` + 인덱싱 `O(S)` + 목표 정렬 `O(T log T)` + 계획 해시 `O(T log T + M)` |
| `operationId` 생성                       | `O(1)` (항목당)            | `O(1)`         | 고정 7필드 정규화 JSON SHA-256                                                                      |
| BuildPlan 해시 (`computeBuildPlanHash`)  | `O(T log T + M)`           | `O(T + M)`     | `target` 정렬 + `operations` 순서 유지 직렬화                                                       |
| 정책 검증 (`validateBuildPlanForPolicy`) | `O(S log S + T log T + M)` | `O(S + T + M)` | `compileBuildPlan` 미호출, 독립 도출·대조                                                           |

- **참고 측정 (Node.js v24.13.1, Linux, 메모리 `MockWorldAdapter`, 워밍업 후 단일 실행; 합격 기준 아님)**:
  - 100셀 / 80변경 (기준 집): observe `0.28ms`, compile `1.04ms`, validate `0.94ms` (합계 `2.25ms`)
  - 1,000셀 / 512변경: observe `1.70ms`, compile `7.07ms`, validate `6.28ms` (합계 `15.05ms`)
  - 4,096셀 / 512변경: observe `6.02ms`, compile `12.86ms`, validate `13.67ms` (합계 `32.56ms`)

## 15. 품질 검증 명령 결과

- Turbo 캐시 우회(`TURBO_FORCE=true`, `0 cached`) 기준:
  - `pnpm build` (5/5 패키지): **통과**
  - `pnpm typecheck` (9/9 작업, `src` + `test/*.ts` 포함): **통과**
  - `pnpm lint` (루트 `eslint .`): **통과** (오류 0, 경고 0)
  - `pnpm test` (10/10 작업, 26개 파일, 175/175 통과, 경고 0, 반복 실행 일치): **통과**
  - `pnpm format:check` (루트 `prettier --check .`): **통과**

## 16. 발견한 결함과 수정 사항

1. **04~05단계 발견·수정**: `InMemoryJournal.releaseQuarantine`의 `>= closedAtMs` 동일 밀리초 취약점 및 위조 관찰 통과 위험 → `MockWorldAdapter`의 단조 시퀀스(`closedSeq`/`observedSeq`)·`WeakMap` 출처 검증과 시각 전용 엄격 `>` 보수적 거절로 보완 및 회귀 테스트 4건 추가.
2. **06단계 발견·기록**: `observeWorld` → `verifySnapshotIntegrity` 방어적 복사로 인한 `WeakMap` 참조 변경 경계 재현 → 제품 경계·방어적 복사·위조 거절을 유지한 테스트 조립부 캡처 브리지 추가 및 M2 설계 검토 항목 기록.
3. **07단계 발견·수정**: 정책 오설정 시 `voxel-engine`이 미지원 블록(`oak_button`, `custom:magic_block` 등)을 통과시킬 수 있던 틈 → `@voxelmind/shared`의 `INITIAL_SUPPORTED_BUILD_BLOCKS` 교집합 적용 및 회귀 테스트 추가.
4. **08단계 감사·수정**: `packages/voxel-engine/src/compiler.ts`와 `packages/world-engine/src/diff.ts`의 주석에 `computeSnapshotHash` 내부 정렬 비용 `O(S log S)`가 누락되어 있던 점을 실제 복잡도(`O(S log S + T log T + M)` / `O(S log S)`)로 정정.

## 17. 남은 제한 및 M1 완료 판정

- **남은 제한**: 실제 Minecraft 서버 연동(M3), 실제 LLM 자연어 추론·토큰 직렬화(M4), 로컬 영속 작업 서비스·승인/실행/취소/복구·CLI(M2), MCP 호스트 승인 연동(M5)은 아직 구현되지 않았으며, 순수 투영 계산은 실제 세계 실행을 대체하지 않는다.
- **M1 최종 판정**: **`PASS`** — [ROADMAP.md](ROADMAP.md) M1의 필수 구현 항목과 완료 증거(`AT-02` M1 범위, `AT-06`, `AT-07`, `NFR-01`), 공개 API·의존성 경계, 기준 집 100셀/80배치, 쓰기 0회, 루트 5개 품질 명령(캐시 우회 포함)을 모두 충족했다.

## 18. M2 진입 전 설계 검토 목록

- `ClosedWrite`에 정규화 `worldId` 및 서버 처리 종결 시각/증거 메타데이터 결합 방식 확정
- 종결 이후 재관찰의 인과 순서 증명 방식 (단조 순서·서버 인과 토큰 또는 서비스 조정자 영속 결합)
- `WeakMap` 객체 참조에 의존하지 않고 방어적 복사·직렬화 이후에도 유지되는 관찰 출처 증명
- `Q-04` 해소: 파일 기반 영속 `JournalPort` 포맷(프레이밍·체크섬·fsync·불완전 레코드 배제) 및 보존·삭제 정책
- 승인 소비·`executionId`·`EXECUTION_STARTED`·`REVALIDATING` 단일 원자 영속 커밋 및 크래시 전후 재시작 내구성
- `WRITE_INTENT` 선행 영속 저장, 결과 누락/UNKNOWN 시 미완료·격리 인덱스 재구축 및 종결 후 격리 유지
- 정규화 세계별 OS 배타 잠금, 로컬 단일 작업 서비스와 다중 CLI 클라이언트 연결 경계, 단일 저장 조정자의 `sequence`·`revision` 발급
- 승인 대기 5분/발급 승인 만료·취소·`execute` 경쟁 직렬화, `WriteDispatch` 동기 전송 경계에서의 취소·마감·정책 버전 재검증
- 결과 불명 쓰기 재발행 금지, `RecoveryGuard` 기반 소유권·현재 값 원자 검사 및 제한된 복구 흐름
