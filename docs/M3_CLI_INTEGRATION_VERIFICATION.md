# VoxelMind M3 08단계 검증 보고서 — 실제 Minecraft 어댑터와 로컬 작업 서비스 및 CLI 통합 (`--profile minecraft`)

- 상태: **M3 08/12 완료 (`PASS`) · M3 09/12 (실제 기준 집 건축 `AT-01~03`) 진입 가능 (`GO`)**
- 작성일: 2026-12-21
- 기준선 커밋(HEAD): `d2d6104` (`M3 07 TypeScript Minecraft WorldPort 어댑터 구현 및 적합성·장애 검증 추가`)
- 상위 문서: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [CLI.md](CLI.md), [MINECRAFT_DEV_SETUP.md](MINECRAFT_DEV_SETUP.md), [M3_MINECRAFT_ADAPTER_VERIFICATION.md](M3_MINECRAFT_ADAPTER_VERIFICATION.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md)
- 검증 환경: Minecraft Java Edition `1.21.11` · Paper Build `133` · `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`) · OpenJDK `21.0.13.1` · Gradle Wrapper `8.14.3` · Node.js `v24.13.1` · pnpm `12.21.0` · WSL2 Ubuntu `24.04.5` (`ext4`)

---

## 1. 구현 요약 및 아키텍처

기존 M2 `AgentCoreService`, `FileJournal`, `LinuxFlockWorldLockPort`, `UdsIpcServer`, `LocalServiceIpcClient`, `ExecutionRunner`, `ReconciliationCoordinator`의 핵심 안전 계약을 복제하거나 완화하지 않고, **실행 프로파일 경계(`--profile simulation | minecraft`)**를 로컬 작업 서비스 조립부(`apps/cli/src/minecraft/`)에 추가했다.

| 계층                  | 주요 변경 파일                                                                                                                                                            | 역할                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 공통 IPC 계약         | `packages/shared/src/ipc.ts`, `src/index.ts`                                                                                                                              | `IpcServiceStatusResult`에 하위 호환 선택 필드 `profile`, `llmMode`, `minecraftBridge` (`IpcMinecraftBridgeStatus`) 추가                                                                                                                                                                  |
| 동적 실행/복구 문맥   | `packages/agent-core/src/{service-bootstrap,execution-runner,execution-start,prepare,service-lifecycle,index}.ts`                                                         | `ActiveExecutionScope`(영속 `REVALIDATING -> EXECUTING` 직후 활성화·`finally` 해제) 및 `ActiveRecoveryVerificationScope`(`planRecoveryFromSourceTask` 중 `sourceTaskId`·`sourceOperationIds` 제공·`finally` 해제) 수명주기 훅 추가                                                        |
| 어댑터 엄격 동적 승인 | `packages/minecraft-adapter/src/{config,capabilities,adapter}.ts`                                                                                                         | `writeScope.requireDynamicExecutionContext=true` (활성 승인 실행 문맥 부재 또는 `allowedOperationIds` 미포함 시 `APPROVAL_REQUIRED` 0바이트 차단) 및 `cliApprovalIntegrated` 3계층 `productWriteReady` 산정                                                                               |
| Minecraft 설정·조립부 | `apps/cli/src/minecraft/{config,profile,index}.ts`, `docs/examples/minecraft-config.example.json`                                                                         | `0600` 설정 파일 로더(권한·소유자·`0700` 부모·심볼릭 링크·`drvfs`/`9p`·`107B` UDS·우회/인라인 비밀 필드 거절), 잠금-선행-핸드셰이크 `createMinecraftServiceHost()`                                                                                                                        |
| CLI·포매터·마스킹     | `apps/cli/src/{cli-runner,index}.ts`, `apps/cli/src/service/bootstrap.ts`, `apps/cli/src/formatters/{text,exit-codes}.ts`, `apps/cli/src/simulation/{profile,sim-llm}.ts` | `service start --profile minecraft --config <path>`, `--bridge-token`/`--bridge-secret`/`--write-approval-token` CLI 인자 차단, `service status`/`prepare`/`get`/`approve` 프로파일·브리지·모델 표시, `mcown-v2`/`mccls-v2`/`mcobs-v2` 마스킹, 제한 시험용 소형 표식(1~4블록) 결정론 설계 |

---

## 2. `simulation` 및 `minecraft` 프로파일 분리 방식

- `--profile simulation` (기본값): 기존 `SimulationWorldAdapter` + `SimulationLlmAdapter`를 사용하며 Minecraft 서버 없이 독립 동작한다. `--config` 옵션 결합은 `INVALID_INPUT`으로 거절한다.
- `--profile minecraft --config <0600 설정파일>`: `MinecraftWorldAdapter` + `SimulationLlmAdapter`(M3 단계, `llmMode: "simulation"` 명시)를 조립한다. `--config` 누락 시 `INVALID_INPUT`, `--world-id` 혼용 시 `INVALID_INPUT`, 알 수 없는 프로파일은 `UNSUPPORTED`로 거절한다.
- **상호 자동 대체 금지**: Paper 브리지 미기동 또는 연결 실패 시 `WORLD_UNAVAILABLE`(종료 코드 `3`)로 실패 닫힘 처리하며 `simulation`으로 자동 전환하지 않는다.
- **실행 중 프로파일 전환 금지**: 프로파일은 서비스 기동 시점에 고정되며 `service status`에서 항상 `profile`, `llmMode`, `minecraftBridge`를 명시한다.
- **세계 격리**: `minecraft` 서비스에 `--world sim:local-house` 요청 시 `FORBIDDEN`(종료 코드 `4`)으로 거절한다.

---

## 3. Minecraft 설정 파일 및 권한 검증 (`apps/cli/src/minecraft/config.ts`)

- 필수 파일 보안 검사: 일반 파일(`!isSymbolicLink`), 정확한 권한 `0600`, 부모 디렉터리 그룹/타인 접근 차단(`0700`), 소유자 UID === 현재 OS 사용자 UID, `drvfs`/`9p` 거절(`FORBIDDEN`), 파일 크기 `<= 64 KiB`, `bridgeSocketPath` UTF-8 `<= 107 B`.
- 닫힌 스키마 및 우회 필드 차단:
  - 알 수 없는 필드 → `INVALID_INPUT`.
  - 금지된 우회·인라인 비밀 필드(`approved`, `autoApprove`, `skipApproval`, `bypassApproval`, `forceRelease`, `principalId`, `maxChanges`, `maxVolume`, `maxAxis`, `maxExecutionMs`, `maxCallMs`, `ownershipEvidence`, `bridgeToken`, `bridgeSecret`, `writeApprovalToken`) → `FORBIDDEN`.
  - `allowedBlocks`는 `INITIAL_SUPPORTED_BUILD_BLOCKS`(`minecraft:stone`, `minecraft:oak_planks`)의 부분집합만 허용(금지 블록 `UNSUPPORTED`).
  - `worldAliases`에 `sim:` 접두사 금지(`FORBIDDEN`).
- 비밀값 분리: `tokenFilePath`, `secretFilePath`, 선택적 `writeApprovalTokenFilePath`는 각각 별도 `0600` 파일 경로로만 참조하며 CLI 인자(`--bridge-token` 등) 전달은 `FORBIDDEN`으로 차단한다.
- Git 제외: `.gitignore`에 `minecraft-config.local.json`, `*.mc-config.json`, `write-approval.token` 추가. 비밀값 없는 예시 템플릿만 [docs/examples/minecraft-config.example.json](examples/minecraft-config.example.json)으로 제공한다.

---

## 4. 잠금-선행-핸드셰이크(Lock-Before-Handshake) 및 서비스 조립

`LocalTaskServiceHost.start()`의 `onAfterCoreStarted` 훅을 통해 다음 순서를 강제한다.

1. `0600` 설정 파일 및 비밀 파일 경로·파일시스템 검증
2. `<runtimeDir>/service.lock` 배타 `flock` 획득
3. `AgentCoreService.start()` → `<dataDir>/worlds/<worldKey>/world.lock` 배타 `flock` 획득 → `FileJournal.open()` → `recoverWorldOnRestart()`(미완료 작업 `INTERRUPTED`, 격리 보존, 자동 재실행 `0회`)
4. **잠금 획득 완료 후에만** `MinecraftWorldAdapter.connect()` (`bridge.handshake`) 실행 및 `serverInstanceId`·`canonicalWorldId` 일치 확인
5. 실패 시 획득한 저널·잠금·소켓·어댑터를 역순으로 즉시 롤백
6. 성공 시 `session.token`·`confirm.secret`(`0600`) 기록 및 `UdsIpcServer` 개시

**검증 결과**: 동일 `dataDir`/`canonicalWorldId`를 노리는 중복 서비스(서로 다른 `runtimeDir`)는 3단계 `world.lock`에서 `BUSY`로 즉시 차단되며 **Paper 브리지 핸드셰이크 요청은 `0회`** 발생함을 모의 브리지 및 실서버 다중 프로세스 테스트 양측에서 확인했다.

---

## 5. 동적 `taskId`/`executionId`·사용자 승인과 `writeScope` 결합 및 `productWriteReady`

- **동적 실행 문맥 (`ActiveExecutionScope`)**: `ExecutionRunner`가 영속 `REVALIDATING -> EXECUTING` 커밋을 완료한 직후에만 `(principalId, taskId, executionId, canonicalWorldId, planHash, planKind, policyVersion, approvalId, sourceTaskId, allowedOperationIds)`를 활성화하고, `finally`에서 무조건 `undefined`로 해제한다.
- **엄격 차단 (`requireDynamicExecutionContext: true`)**: 제품 `--profile minecraft` 어댑터는 고정 테스트 `taskId`/`executionId`를 일절 갖지 않는다. 활성 승인 실행 문맥이 없거나(`prepare`/`get`/`approve`/`cancel`/`reconcile`/유휴/종료 후) `operationId`가 승인된 계획의 `allowedOperationIds`에 없으면 `MinecraftWorldAdapter.apply()`가 **`APPROVAL_REQUIRED` 및 `0바이트` 전송**으로 실패 닫힘한다.
- **복구 소유권 해결 (`ActiveRecoveryVerificationScope`)**: `prepareRecovery`가 `planRecoveryFromSourceTask` 수행 중 저널 원본 이벤트에서 추출한 `sourceTaskId`·`sourceOperationIds`를 바인딩하여 서비스 재시작 이후에도 정확한 `world.verifyOwnership`을 보장한다.
- **`productWriteReady` 정직 판정**:
  - 설정에 `authorizedPlanId`+`writeApprovalTokenFilePath`가 없으면 읽기 전용(`productWriteReady: false`, `writeBlockReason: "READ_ONLY_CONFIG"`).
  - 설정이 결합되어도 다음 6조건이 모두 참일 때만 `productWriteReady: true`: ① 브리지 연결(`CONNECTED`) ② 서버 Stage 06 원장/종결/소유권 준비 ③ `exclusiveEditingStatus === "INTACT"` ④ `ledgersHealthy === true` ⑤ `cliApprovalIntegrated === true` + `requireDynamicExecutionContext === true` ⑥ 로컬 `FileJournal` 세계 게이트가 `QUARANTINED`가 아님.
  - 세계 격리 시 `WORLD_QUARANTINED`, Paper 종료 시 `BRIDGE_DISCONNECTED`로 즉시 `productWriteReady: false`로 강등된다.
  - `productWriteReady: true`는 시스템 준비 상태일 뿐이며 개별 작업의 명시적 사용자 승인(`approve`)을 대체하지 않는다.

---

## 6. 검증 결과 요약

### 6.1 신규 단위·설정·모의 브리지 통합 테스트 (Vitest, 루트 `pnpm test` 포함)

| 테스트 파일                                                              |      건수 | 주요 검증 항목                                                                                                                                                                                                                                                       | 결과       |
| ------------------------------------------------------------------------ | --------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `packages/minecraft-adapter/test/dispatch-and-faults.test.ts` (추가 1건) | +1 (총 6) | `requireDynamicExecutionContext=true` 유휴/미포함 op `APPROVAL_REQUIRED` 0B 차단, `cliApprovalIntegrated` 준비 전이                                                                                                                                                  | PASS       |
| `apps/cli/test/minecraft-profile-config.test.ts`                         |         4 | `0600`/`0700`/UID/symlink/`drvfs`/`9p`/`107B` UDS, 금지 우회·인라인 비밀 필드, CLI 비밀 플래그 차단, `mc*-v2` 마스킹, 전 10개 제품 패키지 `@voxelmind/test-support` 런타임 의존 0건                                                                                  | PASS (4/4) |
| `apps/cli/test/minecraft-service-integration.test.ts`                    |         2 | Paper 미기동 실패 닫힘(시뮬레이션 대체 0), 중복 서비스 잠금-선행-핸드셰이크(핸드셰이크 0회), 읽기 전용 `READ_ONLY_CONFIG`, 직접 `apply` `APPROVAL_REQUIRED`, 연속 2건 동적 `BUILD`→`RECOVERY`→`UNKNOWN` 격리(`WORLD_QUARANTINED`)→`reconcile` 해제→비밀정보 노출 0건 | PASS (2/2) |

### 6.2 실제 4프로세스 격리 Paper `1.21.11` Build `133` + CLI 통합 검증

- 스크립트: `tests/minecraft-cli-integration.integration.mjs` (`.local-mc-test/cli-08/`, `127.0.0.1:25572`, `cli08_world`, 4개 독립 OS 프로세스: Paper + `voxelmind service start --profile minecraft` + CLI A + CLI B)
- 실행 결과: **`verdict: "PASS"`** (2회 연속 검증)
  - Phase 1: Paper 미기동 `WORLD_UNAVAILABLE`(종료 코드 `3`, 시뮬레이션 대체 0) → Paper 기동 후 `--profile minecraft` 정상 시작(`productWriteReady: true`) → 중복 세계 서비스 `BUSY`(종료 코드 `5`) → `service status` 텍스트/JSON 확인.
  - Phase 2: 80블록 기준 집 `prepare`(중복 `--request-id` 멱등 동일 `taskId`) → CLI B `get` 미리보기(`100셀`, `명시 공기 20셀`, `이미 일치 20셀`, `예정 변경 80건`, `실행 프로파일: minecraft`) → 다중 CLI 신규 `prepare` `BUSY` → `--world sim:local-house` `FORBIDDEN` → 빈 입력 `approve` 기본 거부(`APPROVAL_REQUIRED`) → `cancel` **`CANCELLED` (블록 변경 0회, 80블록 실제 건축은 M3 09단계 보존)**.
  - Phase 3: 제한된 2블록 고정 표식 계획(`(10,3,10) minecraft:stone`, `(11,3,10) minecraft:oak_planks`) → 명시적 승인 → CLI B `execute` `COMPLETED`(`confirmedApplied: 2`, `targetMismatches: 0`, 동적 `taskId`/`executionId`) → 동일 `approvalId` 중복 `execute` 멱등(중복 쓰기 0) → `recover` → 별도 승인 → `execute` `COMPLETED`(`confirmedApplied: 2`, `minecraft:air` 원복).
  - Phase 4: `reconcile` 읽기 전용 실행, 원래 `COMPLETED` 보존.
  - Phase 5: `service stop`(종료 코드 `0`) → Paper 재기동(`bridge.token` 회전) → 서비스 재기동·기존 작업 조회 보존 → Paper 종료 중 `service status` `BRIDGE_DISCONNECTED`·`productWriteReady: false` → Paper 재기동(`bridge.token` 재회전) 후 라이브 재접속 복구(`connected: true`, `productWriteReady: true`) → 양측 정상 종료.
  - Phase 6: Paper 완전 종료 상태에서 `service start --profile simulation`·`prepare`(80블록 집)·`cancel`·`service stop` 독립 회귀 통과.
  - Phase 7: 비밀값 8종 × CLI/서비스 스트림 68건 + Paper 로그 전수 감사 → **비밀정보 노출 `0건`**.

### 6.3 전체 회귀 및 품질 검증 결과

- Java 플러그인 (`./gradlew clean build --offline --no-daemon`): `BUILD SUCCESSFUL` (13 스위트 · **48건** 통과).
- TypeScript 루트 무캐시 2회 연속 (`TURBO_FORCE=true pnpm build && typecheck && lint && test && format:check`): **11개 패키지 · 89개 테스트 파일 · 411개 테스트** (기존 404건 + 신규 7건) **2회 연속 전원 통과**, 실패 0, skip 0.
- Stage 07 실서버 어댑터 회귀 (`tests/minecraft-adapter.integration.mjs`) 및 Stage 08 실서버 4프로세스 통합 (`tests/minecraft-cli-integration.integration.mjs`): 전원 `PASS`.

---

## 7. 3터미널 사용자 실행 가이드 (실제 구현 명령 기준)

### 터미널 1 — Java 플러그인 빌드 및 격리 Paper 서버 기동

```bash
cd integrations/minecraft-paper-plugin
./gradlew clean build --offline --no-daemon
cd ../..

# 격리 서버 디렉터리(.local-mc-test/cli-08/server 등)에 플러그인 복사 및 bridge-bootstrap.properties(mode=bridge-v1) 설정 후:
cd .local-mc-test/cli-08/server
java -Xms512M -Xmx1G -jar paper-1.21.11-133.jar --nogui
```

서버 로그에서 `[VoxelMindBridge] ENABLED ... mode=bridge-v1 ... ipc=uds-bridge-v1`와 `Done (...)! For help, type "help"`를 확인합니다.

### 터미널 2 — `0600` 설정 파일 준비 및 로컬 작업 서비스 기동 (`--profile minecraft`)

```bash
mkdir -p -m 700 .local-mc-test/cli-08/cfg
cp docs/examples/minecraft-config.example.json .local-mc-test/cli-08/cfg/minecraft-config.local.json
# 실제 bridgeSocketPath, tokenFilePath, secretFilePath, expectedCanonicalWorldId, writeApprovalTokenFilePath 수정
chmod 600 .local-mc-test/cli-08/cfg/minecraft-config.local.json
ls -la .local-mc-test/cli-08/cfg/minecraft-config.local.json

pnpm voxelmind service start \
  --profile minecraft \
  --config .local-mc-test/cli-08/cfg/minecraft-config.local.json \
  --data-dir .local-mc-test/cli-08/sdata \
  --runtime-dir .local-mc-test/cli-08/srt
```

### 터미널 3 — 상태 확인·관찰·미리보기·승인·실행·취소·대조·복구·종료

```bash
export VOXELMIND_RUNTIME_DIR="$PWD/.local-mc-test/cli-08/srt"

# 1. 서비스·브리지·세계 식별 상태 조회
pnpm voxelmind service status

# 2. 제한된 2블록 시험 계획 준비 및 미리보기 확인 (승인 전 변경 0회)
pnpm voxelmind prepare --goal "돌 표식 블록" --region 10,3,10:11,3,10
pnpm voxelmind get <TASK_ID>

# 3. 명시적 사용자 승인 (프롬프트에서 'yes' 또는 planHash 앞 8자리 입력; 빈 입력은 기본 거부)
pnpm voxelmind approve <TASK_ID>

# 4. 승인된 계획 실행 및 결과 확인
pnpm voxelmind execute <TASK_ID> --approval <APPROVAL_ID>
pnpm voxelmind get <TASK_ID>

# 5. (선택) 진행 중/대기 중 작업 취소
pnpm voxelmind cancel <OTHER_TASK_ID>

# 6. 읽기 전용 사후 대조 (세계 격리 시 종결 증거 + 재관찰로 안전 해제)
pnpm voxelmind reconcile <TASK_ID>

# 7. 제한된 역순 복구 계획 준비 → 확인 → 별도 승인 → 실행
pnpm voxelmind recover <TASK_ID>
pnpm voxelmind get <RECOVERY_TASK_ID>
pnpm voxelmind approve <RECOVERY_TASK_ID>
pnpm voxelmind execute <RECOVERY_TASK_ID> --approval <RECOVERY_APPROVAL_ID>

# 8. 로컬 작업 서비스 안전 종료 (이후 터미널 1 Paper 콘솔에 stop 입력)
pnpm voxelmind service stop
```

---

## 8. 미검증 사항 및 M3 09단계 인계

- **M3 09단계 범위(미실행 유지)**: 실제 Paper 서버에서 5×4×5 기준 집 **80블록 전체 건축(`AT-01`)**, `AT-02`, `AT-03` 및 서버 재시작 후 100셀 영속 보존 E2E.
- **M3 10단계 범위**: 실제 Paper + 로컬 서비스 양측 종합 `SIGKILL`·지연 프레임·동일 `BlockId` 외부 편집 복구 E2E(`AT-04`, `AT-05`, `AT-10`).
- **M4/M5/M6~M12 범위**: 실제 외부 LLM API, MCP 서버, 대규모 분할 시공/자동 이어짓기는 미구현(현재 `llmMode: "simulation"` 명시).
- **최종 판정**: **M3 08/12 `PASS` · M3 09/12 진입 `GO`**.
