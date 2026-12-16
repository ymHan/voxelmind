# VoxelMind M2 04-B 검증 보고서: 제품용 World Lock, Agent Core 기반 및 로컬 작업 서비스

- 상태: 검증 완료 (`PASS` — M2 05/12 진입 가능)
- 작성일: 2026-12-16
- 검증 단계: M2 04-B (M2 04/12 완료)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M2_PLAN.md](M2_PLAN.md), [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md), [ARCHITECTURE.md](ARCHITECTURE.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md), 채택 [ADR-0001](adr/0001-monorepo-typescript.md)~[0008](adr/0008-observation-and-closure-evidence.md)

> 이 문서는 M2 04-A PoC([M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md)) 결과를 정식 제품 패키지로 승격해 구현·검증한 M2 04-B 결과를 기록한다. 기존 6개 패키지와 220건 테스트 기준선, 과거 검증 보고서([M1_VERIFICATION.md](M1_VERIFICATION.md), [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md)), PoC 디렉터리(`scripts/poc/world-lock/`), 채택된 ADR-0001~0008을 보존했다.

---

## 1. 구현 목적과 범위

[ADR-0003](adr/0003-single-process-execution.md), [ADR-0004](adr/0004-cli-before-mcp.md), [ADR-0007](adr/0007-world-lock-and-service-ownership.md) 및 [M2_WORLD_LOCK_POC.md](M2_WORLD_LOCK_POC.md) §16~17에 따라 다음 제품 기반을 구축하고 다중 프로세스·장애 주입으로 검증했다.

- **포함 범위**:
  - `@voxelmind/shared`: `computeWorldKey`, `WorldLockPort`, `WorldLockHandle`, 런타임 브랜드 검증 기반 `WorldOwnershipLease`, NDJSON 로컬 IPC 프로토콜 v1 계약.
  - `@voxelmind/world-lock`: 자체 최소 Node-API v8 C 바인딩(`native/world_lock.c`), 플랫폼·아키텍처별 네이티브 빌드(`build/<platform>-<arch>/world_lock.node`), `LinuxFlockWorldLockPort`, `acquireServiceEndpointLock`.
  - `@voxelmind/journal-store`: 제품 모드 `OS_WORLD_LOCK` 브랜드 강제(위조 객체·`ISOLATED_TEST_LEASE`·타 `dataDir` 거절), 읽기/쓰기 경계 `verifyPathInode` 소유권 검증, `FileJournal`↔`WorldLockHandle` 소비자 수명 결합, `uid` 소유권 검사 및 동시 `mkdir` `EEXIST` 재검증.
  - `@voxelmind/agent-core`: 신뢰된 `WorldRegistry`(별칭·대소문자·공백 정규화 및 충돌 거절), `AgentCoreService` 생명주기·초기화·역순 롤백·동적 세계 연결·재시작 복원 오케스트레이션·안전 종료.
  - `@voxelmind/cli` (`apps/cli`): 로컬 서비스 조립부(`LocalTaskServiceHost`), `service.lock` 기반 엔드포인트 보호, 0700/0600 UDS NDJSON IPC 서버(`UdsIpcServer`), 32B CSPRNG 세션 토큰 인증 및 OS UID `principalId` 바인딩, IPC 클라이언트(`LocalServiceIpcClient`).
- **제외 범위 (M2 05~11단계 유지)**: `prepare`/`design-engine`, 승인 저장/소비, `execute` 블록 실행 루프, `RECOVERY` 실행, 전체 CLI 명령 UI, MCP 서버, 실제 Minecraft/LLM 연동. 미구현 `TaskService` 메서드는 성공을 가장하지 않고 명시적으로 `UNSUPPORTED`를 반환한다.

---

## 2. 실제 구현 패키지 및 의존성 구조

총 **9개 워크스페이스 패키지**(`packages/*` 8개 + `apps/cli` 1개)로 구성된다.

| 패키지                                                                                                     | 경로                     | 런타임 `dependencies`                                 | 역할                                                                                                 |
| ---------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`                                                                                        | `packages/shared`        | 없음                                                  | 공통 계약, `computeWorldKey`, 런타임 브랜드 `WorldOwnershipLease`, `WorldLockPort`, NDJSON IPC 계약  |
| `@voxelmind/world-lock`                                                                                    | `packages/world-lock`    | `@voxelmind/shared`                                   | Node-API v8 Linux 직접 `flock(2)` C 바인딩, `LinuxFlockWorldLockPort`, `acquireServiceEndpointLock`  |
| `@voxelmind/journal-store`                                                                                 | `packages/journal-store` | `@voxelmind/shared`                                   | append-only `FileJournal`, `recoverWorldOnRestart`, 제품 소유권·읽기·UID 경계 검증 (네이티브 비의존) |
| `@voxelmind/agent-core`                                                                                    | `packages/agent-core`    | `@voxelmind/shared`                                   | `WorldRegistry`, `AgentCoreService` 부트스트랩·생명주기·종료 (구체 저널/잠금 비의존)                 |
| `@voxelmind/cli`                                                                                           | `apps/cli`               | `shared`, `agent-core`, `journal-store`, `world-lock` | 서비스 조립부(`service/`), UDS IPC 서버·세션 인증, 클라이언트(`client/` — 저널·잠금 비접근)          |
| `@voxelmind/world-engine`, `@voxelmind/voxel-engine`, `@voxelmind/build-engine`, `@voxelmind/test-support` | 기존 4개                 | 기존 기준선 유지                                      | M1 기준선 완전 보존                                                                                  |

```mermaid
flowchart TD
  Client["apps/cli/src/client (UDS IPC 클라이언트)"] -->|NDJSON UDS 0600 + 세션 토큰| Server["apps/cli/src/service/server (UDS IPC 서버)"]
  Host["apps/cli/src/service/bootstrap (서비스 조립부)"] --> Server
  Host --> Core["@voxelmind/agent-core (추상 포트 의존)"]
  Host -. WorldLockPort 주입 .-> Lock["@voxelmind/world-lock (Node-API v8 flock)"]
  Host -. ManagedWorldJournal 주입 .-> Journal["@voxelmind/journal-store (FileJournal)"]
  Core --> Shared["@voxelmind/shared"]
  Lock --> Shared
  Journal --> Shared
  Client --> Shared
```

- **경계 감사 결과**: 제품 `dependencies`의 `@voxelmind/test-support` 의존 **0건**, `scripts/poc` import **0건**, 신규 외부 npm 런타임 의존성 **0건**, `agent-core/src` 및 `apps/cli/src/client`의 `journal-store`/`world-lock` import **0건**, 순환 의존성 **0건**.

---

## 3. 네이티브 빌드 방법

- **통합 빌드**: 저장소 루트 `pnpm build` 실행 시 `@voxelmind/world-lock`의 `node scripts/build-native.mjs && tsc`가 자동 실행된다.
- **헤더·컴파일러 자동 탐색**: `VOXELMIND_NODE_INCLUDE_DIR` → `path.resolve(process.execPath, "../../include/node")` (`fnm` 포함) → `/usr/include/node` → `/usr/local/include/node`, 컴파일러 `CC` → `gcc` → `cc` → `clang`. 사용자 홈 절대 경로를 하드코딩하지 않는다.
- **플랫폼·아키텍처 캐시 격리**: 산출물은 `packages/world-lock/build/<platform>-<arch>/world_lock.node` (현재 환경 `build/linux-x64/world_lock.node`, **21,368 bytes**)와 `build-meta.json`(`sourceSha256`, `platform`, `arch`, `napiVersion: 8`)에 저장된다.
- **Turbo 설정**: [turbo.json](../turbo.json)의 `build.outputs`에 `"build/**"`와 `build.env`에 `["CC", "VOXELMIND_NODE_INCLUDE_DIR"]`를 반영해 네이티브 소스 변경 시 자동 재빌드되고, 루트 [.gitignore](../.gitignore) `build/`로 바이너리는 Git 추적에서 제외된다.
- **Fail-Closed**: 미지원 플랫폼(`win32` 등)이나 `.node` 바이너리 누락 시 조용히 무잠금 폴백하지 않고 `UNSUPPORTED`/`JOURNAL_ERROR`로 기동을 즉시 거절한다.

---

## 4. OS 잠금 수명 및 `FileJournal` 소유권 경계

- **프로세스 내 직접 `flock(2)`**: `native/world_lock.c`는 `open(O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600)` → `fstat(fd)`(`S_ISREG`, `st_uid === geteuid()`, `(st_mode & 0077) === 0`) → `fcntl(F_GETFD) & FD_CLOEXEC` → `flock(LOCK_EX | LOCK_NB)` → `lstat(lockPath)` inode 대조를 원자적으로 수행한다. 디버그 UID 주입·임의 FD 조작·raw FD 정수는 제품 API에 포함하지 않았다.
- **강참조 핀닝 & inode 유지**: 보유 핸들은 모듈 `ACTIVE_LOCK_HANDLES`에 강참조해 GC 조기 해제를 차단하며, 정상 `release()` 시에도 잠금 파일을 절대 `unlink`하지 않는다.
- **런타임 브랜드 소유권 (`@voxelmind/shared`)**: `createBrandedWorldOwnershipLease()`가 모듈 비공개 `WeakMap`에 소유권 레코드를 등록한다. `FileJournal` 기본 제품 경로는 `verifyWorldOwnershipLease(..., { allowIsolatedTestLease: false, verifyPathInode: true })`를 적용해:
  1. 단순 JS 객체 위조(`{ kind: "OS_WORLD_LOCK", ... }`) 거절(`FORBIDDEN`)
  2. `ISOLATED_TEST_LEASE` 전달 거절(`FORBIDDEN`, `@voxelmind/journal-store/testing`의 `createIsolatedTestFileJournal` 경로에서만 격리 테스트 허용)
  3. 다른 `dataDir`·다른 세계·잘못된 `worldKey`·해제된 잠금·경로 inode 교체 거절
- **읽기/쓰기 전 경계 검증 및 소비자 수명 결합**: `FileJournal.open()`이 `attachWorldLeaseConsumer()`로 자신을 등록해 저널이 열려 있는 동안 `WorldLockHandle.release()`를 차단하며, `ensureReadyForRead()`·`ensureReadyForWrite()`·`persistRecordAndApply()` 모두에서 `verifyPathInode: true`로 소유권을 검사해 상실 시 즉시 `STORE_UNCERTAIN` 전환 및 `onOwnershipLost` 안전 종료를 촉발한다.

---

## 5. 서비스 소유권, UDS 통신 및 인증 신뢰 경계

### 5.1 단일 서비스와 `service.lock` 엔드포인트 보호

- [ADR-0003](adr/0003-single-process-execution.md) 및 [ADR-0007](adr/0007-world-lock-and-service-ownership.md)에 따라 하나의 `LocalTaskServiceHost`가 `WorldRegistry`에 등록된 여러 세계를 동시에 관리하고(`attachWorld()` 동적 확장 포함), 각 세계는 `<dataDir>/locks/<worldKey>.lock`으로 독립 잠금을 획득한다.
- 공용 `<runtimeDir>/service.sock` 및 `<runtimeDir>/session.token` 보호를 위해 서비스 기동 시 **가장 먼저 `<runtimeDir>/service.lock` 직접 `flock(2)`을 획득**한다.
  - 동일 `runtimeDir`에 다른 서비스가 이미 생존 중이면, 다른 세계의 잠금을 얻을 수 있더라도 `service.lock` 경합(`BUSY`)에서 즉시 중단되어 기존 활성 서비스의 `service.sock`과 `session.token`을 절대 삭제·덮어쓰기하지 않는다.
  - `service.lock`을 획득한 경우에만 이전 크래시의 provably-stale `service.sock`을 안전 검증(`!isSymbolicLink()`, `isSocket()`, `uid === euid`) 후 정리하고 새 `0600` 소켓을 바인딩한다.

### 5.2 런타임 경로, NDJSON 프로토콜 및 인증

- **런타임 디렉터리 우선순위**: `VOXELMIND_RUNTIME_DIR` > `${XDG_RUNTIME_DIR}/voxelmind` > `/tmp/voxelmind-<uid>` (`0700`, `euid` 소유, 심볼릭 링크 거절, Linux `sun_path` **107바이트** 초과 거절).
- **세션 인증 및 `principalId` 바인딩**: 기동마다 32바이트 CSPRNG 토큰(`64 hex`)을 `O_CREAT|O_EXCL|O_NOFOLLOW` + `0600` + `fsync` + 원자 `rename`으로 `session.token`에 저장하고, `timingSafeEqual(sha256)`으로 검증한다. 재시작 시 신규 토큰이 발급되어 이전 토큰은 즉시 무효화된다. `principalId`(`local-uid-<euid>`)는 서비스가 OS 사용자 경계에서 직접 부여하며 클라이언트가 요청 본문에 `principalId`를 주입하면 `FORBIDDEN`으로 거절한다.
- **신뢰 범위 명시**: 세션 토큰과 `0700`/`0600` 권한은 **동일 OS 사용자 경계** 내에서 로컬 프로세스 접근을 보호하며, 동일 UID를 공유하는 로컬 프로세스 간 개별 클라이언트 신원을 암호학적으로 분리하지는 않는다([SECURITY.md](SECURITY.md) §1 정합).
- **구현 결정 (메시지·연결 상한)**: 문서에 미확정이던 IPC 버퍼·연결 상한은 현재 상태/핸드셰이크 페이로드 규모를 근거로 `IPC_MAX_MESSAGE_BYTES = 64 KiB`, `DEFAULT_MAX_IPC_CONNECTIONS = 64`, `DEFAULT_IDLE_CONNECTION_TIMEOUT_MS = 60,000ms`로 설정했다. 엄격 UTF-8(`TextDecoder("utf-8", { fatal: true })`)로 무효 바이트를 거절하며 임의 저널 `append`/파일 읽기/실행 시작/격리 해제 메서드는 IPC에 노출하지 않았다.

---

## 6. 서비스 초기화 및 종료 순서

- **초기화 순서**: ① `WorldRegistry` 및 `runtimeDir`/`sun_path` 검증 → ② `<runtimeDir>/service.lock` 획득 → ③ 저장소 파일시스템(`drvfs`/`9p` 거절) 검증 → ④ 세계별 `<dataDir>/locks/<worldKey>.lock` 선행 획득 → ⑤ `FileJournal.open()`(로그 재생·인덱스 복원) → ⑥ `recoverWorldOnRestart()`(`INTERRUPTED` 기록, 격리 보존, 자동 재실행 0회) → ⑦ 32B CSPRNG `session.token` 원자 작성 → ⑧ stale `service.sock` 정리 및 `0600` UDS 서버 바인딩. 도중 실패 시 획득한 저널·잠금을 **역순 롤백**한다.
- **정상 종료 순서 (10단계, 멱등)**: 신규 요청 거부 → 진행 중 요청 정리 → UDS 클라이언트/서버 종료 → 소유 `service.sock` 정리 → 소유 `session.token` 정리(자신이 `service.lock`을 보유할 때만) → `FileJournal.close()` → 소비자 연결 해제 → 세계별 OS 잠금 해제(역순, 잠금 파일 `unlink` 금지) → `service.lock` 해제 → `SIGTERM` 리스너 해제.

---

## 7. ADR-0007 9종 시나리오 검증표 (제품 경로)

| #   | 시나리오                      | 판정               | 제품 경로 검증 증거 (`apps/cli/test/multiprocess-adr0007.test.ts` 등)                                                                                                                                                |
| --- | ----------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | 서비스 `SIGKILL`              | **PASS**           | 별도 OS 프로세스 `LocalTaskServiceHost` A `SIGKILL` → stale `service.sock`·잠금 파일 잔존 상태에서 서비스 D가 동일 inode로 잠금 재획득, stale 소켓 정리 및 UDS 복구 확인                                             |
| 02  | 잠금 헬퍼 비정상 종료         | **NOT_APPLICABLE** | **구조적 제거 확인**: `/proc/<pidA>/fd`에 서비스 자체 잠금 FD 1건 보유, `/proc/<pidA>/task/<pidA>/children` 자식 헬퍼 0건                                                                                            |
| 03  | 자식 프로세스만 종료          | **PASS**           | 서비스 A가 일반 자식 프로세스 생성 → 자식 `/proc/self/fd` 잠금 FD 상속 **0건**(`O_CLOEXEC`) → 자식 `SIGKILL` 후에도 서비스 A 잠금·응답 정상 유지                                                                     |
| 04  | 부모-자식 IPC 단절            | **PASS**           | 부모가 제어 IPC `disconnect()` 후 서비스 A 생존 중 서비스 C 기동 시도 → `BUSY` 차단 유지                                                                                                                             |
| 05  | 잠금 소유권 상실              | **PASS**           | 실행 중 서비스의 잠금 파일 외부 inode 교체 시 `world.status` 조회 즉시 `PATH_INODE_REPLACED` 탐지(`JOURNAL_ERROR`) 및 `onEmergencyShutdown` 안전 종료 촉발; `FileJournal` 읽기·쓰기 경계 `STORE_UNCERTAIN` 전이 확인 |
| 06  | 두 서비스 동시 기동           | **PASS**           | IPC `READY`/`GO` 동기화 배리어 **20회** 동시 기동 경쟁(신규 `store` 디렉터리 `mkdir` `EEXIST` 경합 포함): 매 회 정확히 승자 1개·패자 1개, 승자 UDS 소켓·세션 토큰 정상 동작                                          |
| 07  | 잠금 획득 직후 강제 종료      | **PASS**           | `LinuxFlockWorldLockPort.acquire()` 직후 자가 `SIGKILL` → 잠금 파일 보존, 후속 `LocalTaskServiceHost` 동일 inode 재획득 성공                                                                                         |
| 08  | 잠금 획득 전 저널 복원 차단   | **PASS**           | 위조 평문 객체, `ISOLATED_TEST_LEASE`, 타 `dataDir`, 해제된 잠금, 타 세계 잠금으로 `new FileJournal().open()` 전부 `FORBIDDEN`/`JOURNAL_ERROR` 거절; `AgentCoreService` 잠금 실패 시 저널 오픈 0회                   |
| 09  | 기존 서비스 생존 중 신규 기동 | **PASS**           | 서비스 A 생존 중 별칭(`127.0.0.1:25565`)으로 서비스 B 기동(타 `runtimeDir`) → `BUSY` 거절, 동일 `runtimeDir` 타 세계 기동 → `service.lock` `BUSY` 거절 및 기존 소켓·토큰·클라이언트 무영향                           |

---

## 8. 재시작·영속 격리 및 다중 클라이언트 검증

- **재시작 복원 (`apps/cli/test/restart-and-quarantine-e2e.test.ts`, PASS)**:
  - 별도 OS 프로세스가 이미 종결된 작업(`CANCELLED`) + 미완료 `WRITE_INTENT` 작업(`PLAN`, `APPROVAL`, `EXECUTION_STARTED`, `WRITE_INTENT`)을 영속 기록한 뒤 `SIGKILL`.
  - 새 `LocalTaskServiceHost` 기동 → 직접 `flock(2)` 재획득 → `FileJournal.open()` → `recoverWorldOnRestart()` 실행.
  - 검증 결과: `taskId`·`sequence`/`revision`·저장 `PLAN`/`APPROVAL` 보존, 종결 작업(`CANCELLED`) 불변, 미완료 작업만 `INTERRUPTED` 전환, 자동 재실행(`EXECUTION_STARTED`) **0회**, 자동 쓰기 재발행(`WRITE_INTENT`) **0회**, `world.status` `QUARANTINED` 및 신규 `register()` `WORLD_QUARANTINED` 차단.
- **`UNKNOWN` 쓰기 후 정상 OS 잠금 해제 뒤 격리 유지 (PASS)**:
  - `WRITE_RESULT(UNKNOWN)` + `PARTIAL` 종결 + `FileJournal.close()` + **OS 잠금 정상 해제** 후 새 서비스가 OS 잠금을 정상 획득해도 `world.status`는 `QUARANTINED`를 유지(OS 잠금 해제 ≠ 세계 격리 해제).
- **다중 클라이언트 및 프로토콜 검증 (`ipc-framing-and-protocol.test.ts`, `local-service-and-client.test.ts`, PASS)**:
  - 4개 동시 CLI 클라이언트 접속, 동시 요청 `requestId` 상관관계, 2바이트 분할 청크/단일 청크 다중 메시지, 잘못된 JSON/UTF-8/빈 줄/버전/미지 필드/미지원 메서드/`principalId` 주입/미인증/과대 메시지(`LIMIT_EXCEEDED`)/느린 클라이언트·강제 단절, 재시작 시 토큰 재발급 및 이전 토큰 무효화 전부 통과.

---

## 9. 기존 및 신규 테스트 통계

Turbo 캐시 우회(`TURBO_FORCE=true pnpm test`) **2회 연속 실행** 기준:

| 패키지                     | 테스트 파일         | 테스트 수             | 비고                                                            |
| -------------------------- | ------------------- | --------------------- | --------------------------------------------------------------- |
| `@voxelmind/shared`        | 5 (기존 4 + 신규 1) | 92 (기존 89 + 신규 3) | `world-lock-and-ipc.test.ts` 추가                               |
| `@voxelmind/test-support`  | 6                   | 31                    | 기존 기준선 유지                                                |
| `@voxelmind/world-engine`  | 4                   | 13                    | 기존 기준선 유지                                                |
| `@voxelmind/voxel-engine`  | 5                   | 14                    | 기존 기준선 유지                                                |
| `@voxelmind/build-engine`  | 7                   | 31                    | 기존 기준선 유지                                                |
| `@voxelmind/journal-store` | 10                  | 43 (기존 42 + 신규 1) | 제품 소유권·읽기 경계 검증 추가                                 |
| `@voxelmind/world-lock`    | 1 (신규)            | 5 (신규)              | Node-API v8 `flock`, `O_CLOEXEC`, `drvfs`, fail-closed          |
| `@voxelmind/agent-core`    | 2 (신규)            | 4 (신규)              | `WorldRegistry`, `AgentCoreService` 부트스트랩·롤백·종료        |
| `@voxelmind/cli`           | 4 (신규)            | 12 (신규)             | NDJSON/UDS/인증, 다중 클라이언트, ADR-0007 9종, 재시작·격리 E2E |
| **합계 (9개 패키지)**      | **44개 파일**       | **245건**             | **기존 220건 보존 + 신규 25건, 2회 반복 100% 통과**             |

- **자원 누수 감사**: 테스트 종료 후 활성 OS 잠금 핸들 `0`, 테스트 디렉터리 관련 잔존 FD `0`, 잔존 UDS 소켓/토큰 `0`, 잔존 자식 프로세스 `0`, 오류 응답 내 세션 토큰 노출 `0건`.

---

## 10. 확인된 보장 범위와 미해결·후속 작업

- **확인된 보장 범위**: Linux/WSL2 `ext4` 환경에서 단일 호스트 다중 OS 프로세스 간 직접 `flock(2)` 배타 소유권, `service.lock` 기반 UDS 엔드포인트 보호, 0700/0600 UDS + 32B CSPRNG 세션 인증 + OS UID `principalId` 바인딩, `FileJournal` 비위조 `OS_WORLD_LOCK` 강제 및 읽기/쓰기 `verifyPathInode` 검증, `SIGKILL` 재시작 `INTERRUPTED` 복원 및 영속 `WORLD_QUARANTINED` 유지.
- **미검증·제약 사항**:
  - 비-root WSL 환경 제약으로 실제 타 UID `chown` 파일 실측은 생략(C `fstat(fd).st_uid !== geteuid()` 및 JS `lstat.uid !== geteuid()` 코드 경로로 강제).
  - 현재 실행 환경 `/proc/self/mountinfo`에 `/mnt/c` `drvfs` 미노출(실제 `9p` 및 `drvfs` fixture로 검증).
  - 04-A PoC의 평문 객체 리스(`scripts/poc/world-lock/lock.mjs`)는 04-B에서 제품 `FileJournal`이 런타임 브랜드 `OS_WORLD_LOCK`만 허용하도록 강화됨에 따라 의도대로 거절된다(04-A PoC 기록은 과거 검증 산출물로 보존).
  - Windows 네이티브(비-WSL) 및 macOS 빌드는 `WorldLockPort` 뒤에 별도 어댑터로 확장 예정.
- **후속 작업 (M2 05/12~)**: `@voxelmind/design-engine` 및 `TaskService.prepare`/`get`/`cancel` 준비 생명주기 구현(05단계), 승인 저장·만료 및 원자적 실행 시작(06단계), 순차 실행 엔진(07단계) 순으로 진행한다.
