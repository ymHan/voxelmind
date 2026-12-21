# VoxelMind M3 07단계 검증 보고서 — TypeScript Minecraft `WorldPort` 어댑터 (`@voxelmind/minecraft-adapter`)

- 상태: **M3 07/12 완료 (`PASS`) · M3 08/12 (`apps/cli --profile minecraft` 통합) 진입 가능 (`GO`)**
- 작성일: 2026-12-21
- 기준선 커밋(HEAD): `64c5dc2` (`M3 06 Paper 브리지 쓰기 종결과 세션 펜싱 및 변경 소유권 기반 복구 구현`)
- 상위 문서: [ROADMAP.md](ROADMAP.md), [M3_PLAN.md](M3_PLAN.md), [INTERFACES.md](INTERFACES.md), [SECURITY.md](SECURITY.md), [ADR-0008](adr/0008-observation-and-closure-evidence.md), [ADR-0009](adr/0009-minecraft-platform-and-adapter.md), [ADR-0010](adr/0010-minecraft-write-safety-and-ownership.md), [ADR-0011](adr/0011-minecraft-bridge-protocol.md)
- 관련 검증 서버: Minecraft Java Edition `1.21.11` · Paper Build `133` · OpenJDK `21.0.13.1` · Gradle Wrapper `8.14.3` · `VoxelMindBridge` v0.1.0 (`mode=bridge-v1`) · Node.js `v24.13.1` · pnpm `12.21.0`

---

## 1. 구현 범위와 패키지 구조

기존 M2 핵심 계약(`@voxelmind/shared`, `@voxelmind/world-engine`, `@voxelmind/build-engine`, `@voxelmind/agent-core`, `@voxelmind/journal-store`)을 **단 1줄도 수정하지 않고** 독립 제품 패키지 `packages/minecraft-adapter/` (`@voxelmind/minecraft-adapter`)를 추가했다.

| 파일                                             | 역할                                                                                                                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/minecraft-adapter/package.json`        | 공개 ESM 패키지 매니페스트 (`dependencies`: `@voxelmind/shared` 단독; `devDependencies`: `@voxelmind/journal-store`, `@voxelmind/test-support`)       |
| `packages/minecraft-adapter/src/index.ts`        | 공개 API 배럴 (`MinecraftWorldAdapter`, 증거 검증기 팩토리, 설정·프로토콜·준비 상태 유틸리티)                                                         |
| `packages/minecraft-adapter/src/adapter.ts`      | `MinecraftWorldAdapter implements WorldPort` 및 연결·상태 생명주기                                                                                    |
| `packages/minecraft-adapter/src/config.ts`       | `0700`/`0600`·심볼릭 링크·`107B` UTF-8 UDS 경로·`drvfs`/`9p` 거절·`<= 10,000 ms` 타임아웃·`expectedCanonicalWorldId` 필수 검증                        |
| `packages/minecraft-adapter/src/connection.ts`   | `node:net` `AF_UNIX` NDJSON 클라이언트, 세션 토큰 로드·회전 재접속, `serverInstanceId`/`canonicalWorldId` 정체성 고정, 동기 `WriteDispatch` 전송 경계 |
| `packages/minecraft-adapter/src/protocol.ts`     | `mc-bridge-v1` 닫힌 프레임 직렬화·역직렬화, 엄격 UTF-8(`TextDecoder(fatal: true)`), `256 KiB` UTF-8 바이트 상한                                       |
| `packages/minecraft-adapter/src/capabilities.ts` | `bridge.handshake` 파싱, 보수적 `WorldCapabilities` 도출, 3단계 준비 플래그(`MinecraftBridgeReadiness`) 분리                                          |
| `packages/minecraft-adapter/src/observation.ts`  | `world.readRegion` 응답 검증, `Snapshot` 정식 SHA-256 검증, `mcobs-v2` 출처 검증 연동                                                                 |
| `packages/minecraft-adapter/src/dispatch.ts`     | 전송 전/후 4분류(`APPLIED`/`NOT_APPLIED`/`NOT_ISSUED`/`UNKNOWN`) 매핑, `mccls-v2` 즉시 검증, 자동 재발행 0회                                          |
| `packages/minecraft-adapter/src/resolution.ts`   | `world.resolveWrite` 응답 파싱 (`CLOSED`/`PENDING`/`UNKNOWN`) 및 `mccls-v2` HMAC 검증                                                                 |
| `packages/minecraft-adapter/src/ownership.ts`    | `world.verifyOwnership` 응답 파싱 (`owned: boolean`, `reason`)                                                                                        |
| `packages/minecraft-adapter/src/evidence.ts`     | `mcobs-v2` / `mccls-v2` 표준 `node:crypto` HMAC-SHA256 정식 직렬화 및 `timingSafeEqual` 검증기 팩토리                                                 |
| `packages/minecraft-adapter/src/errors.ts`       | 안전한 `ErrnoException` 코드 정규화 및 민감정보 비노출 오류 도우미                                                                                    |

**의존성 경계 감사 결과**:

- `@voxelmind/minecraft-adapter` 런타임 `dependencies`: `@voxelmind/shared` **1개만** 존재.
- `@voxelmind/test-support` 제품 런타임 의존: **0건** (`devDependencies`에만 한정).
- 내부 `src/` 직접 import: **0건**.
- 핵심 엔진(`shared`, `world-engine`, `voxel-engine`, `build-engine`, `design-engine`, `journal-store`, `world-lock`, `agent-core`)에 Minecraft 프로토콜·Java 의존 유입: **0건**.

---

## 2. `WorldPort` 메서드 및 연결 생명주기 매핑표

| 공개 계약 메서드                                        | 브리지 RPC (`mc-bridge-v1`) | 핵심 동작 및 보장                                                                                                                                           |
| ------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities()`                                        | `bridge.handshake` 캐시     | 매 호출 방어적 복사 반환. `writeScope` 미제공 또는 서버 미준비·오염 시 `conditionalWrite=false`, `writableBlocks=[]`                                        |
| `read(worldId, region, signal)`                         | `world.readRegion`          | `readWithEvidence()` 위임 후 `Snapshot` 반환. `canonicalWorldId`/별칭·영역·높이·정식 SHA-256·누락/중복 0건 검증                                             |
| `readWithEvidence(worldId, region, signal)`             | `world.readRegion`          | `Snapshot`, `observationId`, `startedAt`, `causalSeq`, `mcobs-v2` `adapterProvenance` 반환 (`bridge.secret` 설정 시 즉시 HMAC 검증)                         |
| `apply(worldId, op, dispatch, signal, recoveryGuard?)`  | `world.applyBlock`          | `writeScope` 없으면 `APPROVAL_REQUIRED`(0B). 사전 연결·프레임 직렬화 완료 후 **동기 `WriteDispatch` 콜백 내부에서 `await` 공백 없이 `socket.write()` 호출** |
| `resolve(worldId, operationId, signal)`                 | `world.resolveWrite`        | 기본 `fencePriorSessions: true`. `CLOSED`/`PENDING`/`UNKNOWN` 구분. `CLOSED`는 `mccls-v2` 검증 및 `validateClosedWrite` 통과 시에만 수용. 블록 변경 0회     |
| `verifyOwnership(worldId, operation, evidence, signal)` | `world.verifyOwnership`     | `sourceTaskId`·`sourceOperationId`·좌표·블록·`mcown-v2` 검증 (`owned: true/false`). 추가 보조 메서드 `verifyOwnershipForTask()` 제공                        |
| `connect(signal?)` / `reconnect(signal?)`               | `bridge.handshake`          | `0700`/`0600`·`107B`·`drvfs` 검사, 매 연결 `bridge.token` 재독입(회전 대응), 최초 핀닝된 `serverInstanceId`·`canonicalWorldId` 불일치 시 `FORBIDDEN`        |
| `health(signal?)`                                       | `bridge.health`             | 서버 준비 상태·`exclusiveEditingStatus`·`ledgersHealthy`·`causalSeq`·`productWriteReady` 조회                                                               |
| `disconnect()` / `close()`                              | 로컬 소켓 종료              | 대기 중 요청 정리·타이머·리스너 완전 해제 (`inFlightCount === 0`, 미처리 Promise rejection 0건)                                                             |
| `getBridgeReadiness()`                                  | 로컬 + 핸드셰이크 결합      | 3계층 준비 상태(`serverStage06Ready`, `adapterConformanceReady`, `cliApprovalIntegrationReady`, `productWriteReady`) 정직 보고                              |

---

## 3. `WorldCapabilities`와 3단계 준비 플래그 분리 정책

Paper 06단계 서버가 보고하는 `stage07WorldPortAdapterReady: false`, `stage08CliIntegrationReady: false`, `productWriteReady: false`와의 순환 의존을 해소하기 위해 책임을 3계층으로 분리했다.

1. **서버 능력 사실 계층 (`BridgeServerReadinessFlags`)**: Paper 플러그인의 `stage06DurableLedgerReady`, `stage06ClosureEvidenceReady`, `stage06OwnershipLedgerReady`, `exclusiveEditingStatus === "INTACT"`, `ledgersHealthy === true`만 서버 측 준비 사실로 판정한다. 서버의 `stage07`/`stage08`/`productWriteReady` 플래그는 **강제로 `true`로 변경하지 않고 원본 그대로 보존**한다.
2. **로컬 어댑터 적합성 계층 (`WorldCapabilities` + `adapterConformanceReady`)**:
   - `writeScope`가 없는 기본 생성 어댑터는 항상 **읽기 전용**(`conditionalWrite: false`, `placementWithoutSupport: false`, `writableBlocks: []`)이다.
   - 신뢰된 `writeScope`(승인된 계획 ID·토큰·작업/실행 ID)가 바인딩되고 서버 Stage 06 원장·단독 편집이 정상(`INTACT`)인 경우에만 `WorldCapabilities.conditionalWrite = true`, `placementWithoutSupport = true`, `writableBlocks = ["minecraft:stone", "minecraft:oak_planks"]`를 노출한다.
3. **최종 사용자 제품 활성화 계층 (`cliApprovalIntegrationReady: false`, `productWriteReady: false`)**: M3 08단계의 `apps/cli --profile minecraft` + `LocalTaskService` 승인 경계 통합 전까지 `getBridgeReadiness().productWriteReady`는 **항상 `false`**를 유지한다.

---

## 4. UDS 연결·파일시스템 보안 및 재접속 정체성 고정

`packages/minecraft-adapter/src/config.ts`와 `connection.ts`에서 ADR-0011의 모든 파일시스템·인증 불변 조건을 연결 시점에 강제한다.

- **디렉터리/소켓/비밀 파일 권한**: 런타임 디렉터리 `0700`, `bridge.sock` `0600` 소켓 파일, `bridge.token`·`bridge.secret` `0600` 일반 파일. 심볼릭 링크(`lstat`) 전면 거절.
- **UDS 경로 길이**: `Buffer.byteLength(socketPath, "utf8") <= 107` (UTF-8 바이트 기준; 107B 허용, 108B 거절).
- **WSL2 파일시스템 방어**: `/proc/self/mountinfo` 파싱으로 `drvfs`, `9p`, `v9fs`, `fuse.drvfs`, `drvfs2` 경로 즉시 거절(`UNSUPPORTED`).
- **토큰 회전 및 분리**: `bridge.token`(세션 인증)과 `bridge.secret`(HMAC 증거 검증), `writeApprovalToken`(승인 계획 바인딩), 기존 로컬 `TaskService` 세션 토큰을 모두 분리. `reconnect()` 시 `bridge.token`을 디스크에서 재독입하므로 서버 재시작 후 회전된 새 토큰으로 자동 인증하고 구 세션 토큰은 서버에서 `FORBIDDEN` 거절된다.
- **서버/세계 정체성 핀닝**: 최초 `connect()`에서 `expectedCanonicalWorldId`와 서버의 `canonicalWorldId` 일치를 검증하고 `(serverInstanceId, worldUid, dimensionKey, canonicalWorldId)`를 고정한다. `reconnect()` 중 다른 `serverInstanceId` 또는 다른 세계로 교체된 서버에 연결되면 즉시 `FORBIDDEN`으로 실패 닫힘 처리한다.

---

## 5. NDJSON 프레이밍 및 프로토콜 경계

- **프로토콜 버전**: `mc-bridge-v1` 고정. 불일치 시 즉시 연결 거절.
- **256 KiB 상한**: `MC_BRIDGE_MAX_MESSAGE_BYTES = 262_144` (UTF-8 바이트 기준). 송신·수신 양측 모두 정확히 `262,144 B`까지 허용하고 `262,145 B` 이상은 무제한 버퍼링 없이 즉시 연결을 종료하며 대기 중 쓰기 요청은 `UNKNOWN`으로, 읽기 요청은 `LIMIT_EXCEEDED`로 안전 종료한다.
- **프레임 무결성**: 분할 수신(byte/chunk split), 결합 수신(coalesced multi-frame), 중복 응답 ID, 알 수 없는 요청 ID, 잘못된 UTF-8 시퀀스(`TextDecoder("utf-8", { fatal: true })`), 손상 JSON, 미선언 필드 포함 응답을 모두 단위/장애 테스트로 검증했다.
- **타임아웃 및 동시성**: 요청별 타임아웃 `callTimeoutMs <= 10,000 ms`(NFR-02), 동시 in-flight 요청 상한(`default 32`), `close()`/`disconnect()` 시 모든 타이머·소켓 리스너·Map 엔트리를 정리해 미처리 Promise rejection 0건을 보장한다.

---

## 6. 실제 세계 읽기·스냅샷 검증 및 `mcobs-v2` 출처 검증

- **정식 검증**: 응답 `canonicalWorldId`, `worldUid`, 요청/응답 `region` 일치, 양 끝 포함 셀 수 정확성, 중복·누락·범위 밖 좌표 0건, `BlockId` 정규화(`cave_air`·`void_air` 비치환 보존), `computeSnapshotHash()` 재계산 일치, 유효한 ISO-8601 `observedAt` 및 단조 `causalSeq`를 검증한다.
- **실제 Paper `1.21.11` Build `133` 실증 결과 (`tests/minecraft-adapter.integration.mjs`)**:

| 관찰 시나리오           | 영역                           | 셀 수 | 실측 RTT (ms) | `causalSeq` | `mcobs-v2` 검증            |
| ----------------------- | ------------------------------ | ----: | ------------: | ----------: | -------------------------- |
| 1셀 공기                | `(0,3,0)..(0,3,0)`             |     1 |         59.57 |           1 | PASS (변조 해시 거절 확인) |
| 기준 집 100셀 영역      | `(0,0,0)..(4,3,4)`             |   100 |         47.25 |           2 | PASS                       |
| 음수 좌표 영역          | `(-17,-64,-17)..(-15,-60,-15)` |    45 |         65.26 |           3 | PASS                       |
| 2청크 교차              | `(-1,-64,0)..(0,-60,0)`        |    10 |         28.56 |           4 | PASS                       |
| 4청크 교차              | `(-1,-64,-1)..(0,-60,0)`       |    20 |         49.87 |           5 | PASS                       |
| 4,096셀 원점·4청크 교차 | `(-8,-64,-8)..(7,-49,7)`       | 4,096 |         76.78 |           6 | PASS                       |

- **경계 거절 확인**: 미생성 청크 `(500,3,500)` → `WORLD_UNAVAILABLE`, 최소 높이 이탈 `y=-65` → `OUT_OF_BOUNDS`, 최대 높이 이탈 `y=320` → `OUT_OF_BOUNDS`, 미등록 `worldId` → `FORBIDDEN`.

---

## 7. `WriteDispatch` 동기 발행 경계 및 4가지 쓰기 결과 분류표

`MinecraftWorldAdapter.apply()`는 `WriteDispatch` 호출 전에 모든 입력 검증·인증 연결·NDJSON 프레임 인코딩을 완료한 뒤, 동기 `dispatch(send)` 콜백 내부에서 `await` 공백 없이 직접 `socket.write(frameBuffer)`를 실행한다.

| 시점 및 상황                                                         | 전송 바이트 | `apply()` 반환                                               | M2 4분류      | 자동 재발행 |
| -------------------------------------------------------------------- | ----------: | ------------------------------------------------------------ | ------------- | ----------: |
| `writeScope` 미제공(읽기 전용)                                       |         0 B | `Err(APPROVAL_REQUIRED)`                                     | `NOT_ISSUED`  |         0회 |
| `AbortSignal` 사전 취소 / `WriteDispatch` 거절                       |         0 B | `Err(CANCELLED / ...)`                                       | `NOT_ISSUED`  |         0회 |
| 미등록 세계 / 허용 범위 외 / 잘못된 입력                             |         0 B | `Err(FORBIDDEN / OUT_OF_BOUNDS / INVALID_INPUT)`             | `NOT_ISSUED`  |         0회 |
| 전송 직후 소켓 `ECONNRESET`/EOF/Paper `SIGKILL`                      |       > 0 B | `Ok({ operationId, outcome: "UNKNOWN" })`                    | `UNKNOWN`     |     **0회** |
| 전송 후 타임아웃 / 중도 `AbortSignal` / 프레임 손상 / `256 KiB` 초과 |       > 0 B | `Ok({ operationId, outcome: "UNKNOWN" })`                    | `UNKNOWN`     |     **0회** |
| 전송 후 응답 `mccls-v2` HMAC 위조 또는 모호한 서버 내부 오류         |       > 0 B | `Ok({ operationId, outcome: "UNKNOWN" })`                    | `UNKNOWN`     |     **0회** |
| 서버 사전 검사 확정 거절(`WORLD_CONFLICT`, `OWNERSHIP_UNPROVEN`)     |       > 0 B | `Err(WORLD_CONFLICT / OWNERSHIP_UNPROVEN)`                   | `NOT_APPLIED` |         0회 |
| 서버 정상 변경 확정(`APPLIED` + `mcown-v2` + 유효 `mccls-v2`)        |       > 0 B | `Ok({ operationId, outcome: "APPLIED", ownershipEvidence })` | `APPLIED`     |         0회 |

---

## 8. `WorldPort.resolve`·`mccls-v2` 종결 증거·`FileJournal` 격리 해제 통합

- `createMinecraftClosureProofVerifier()`와 `createMinecraftObservationProvenanceVerifier()`를 `FileJournal` (`@voxelmind/journal-store`)에 직접 주입하여 모의 브리지(`test/conformance.test.ts`)와 **실제 Paper `1.21.11` Build `133` (`tests/minecraft-adapter.integration.mjs`)** 양측에서 전체 격리 해제 흐름을 검증했다.
- **실제 Paper `SIGKILL` 통합 흐름 실증 결과**:
  1. `WRITE_INTENT` 영속 기록 후 동기 `send()` 직후 Paper 프로세스 `SIGKILL` 주입 → `apply()`가 **`UNKNOWN`** 반환 (자동 재발행 **0회**), `FileJournal` 세계 격리 진입 (`listQuarantined.length === 1`).
  2. Paper 재기동 → `bridge.token` 회전 확인, 구 세션 토큰 `FORBIDDEN` 거절 확인.
  3. `writeAdapter.reconnect()` → 동일 `serverInstanceId`/`canonicalWorldId` 확인, `sessionEpoch` 상승(`2 -> 5`).
  4. `writeAdapter.resolve(worldId, opId, signal)` (`fencePriorSessions: true`) → `CLOSED(NOT_APPLIED)`, `causalSeq = 53`, `mccls-v2` HMAC 검증 통과 → `FileJournal.recordClosureVerified()` 성공.
  5. 종결 이전 관찰(`preClosureObs`)으로 `FileJournal.releaseQuarantine()` 시도 → **거절 확인**.
  6. 종결 이후 `writeAdapter.readWithEvidence()` (`causalSeq = 54 > 53`, `mcobs-v2` 검증 통과) → `FileJournal.releaseQuarantine()` **원자 해제 성공** (`listQuarantined === []`).
- 단위 테스트에서 `PENDING` / `UNKNOWN` 응답과 위조 `mccls-v2` 서명이 절대 `CLOSED`로 승격되지 않음을 별도 검증했다.

---

## 9. `WorldPort.verifyOwnership`·`RecoveryGuard` 및 동일 `BlockId` 외부 편집 보호

실제 Paper `1.21.11` Build `133`에서 `MinecraftWorldAdapter`를 통해 다음을 모두 실증했다.

- `minecraft:stone` 배치 → `verifyOwnership` `owned: true`, 위조 `mcown-v2` `owned: false`.
- `RecoveryGuard`(5번째 인자)를 전달한 `apply()` → `(10,3,10)` `stone -> air` 원자적 복원 `APPLIED`.
- 복구 소비된 소유권 재검증 → `owned: false`, 동일 `RecoveryGuard` 재사용 `apply()` → **`OWNERSHIP_UNPROVEN`** 거절(쓰기 0회).
- **비정상 크래시(`SIGKILL`) 소유권 무효화**: `SIGKILL` 이전에 배치한 `(11,3,10) minecraft:oak_planks`는 재기동 후 `verifyOwnership`이 **`owned: false`**로 무효화됨(ADR-0010 연속성 보호).
- **동일 `BlockId` 외부 편집 보호**: 정상 체크포인트 재기동(`INTACT`) 후 `(14,3,10)`에 `minecraft:oak_planks` 배치(`owned: true`) → Paper 콘솔 `setblock 14 3 10 minecraft:oak_planks`(동일 블록 값 덮어쓰기) 주입 → 현재 블록 값은 여전히 `minecraft:oak_planks`이나 `verifyOwnership`은 **`owned: false`**, `RecoveryGuard` 복구는 **`FORBIDDEN`**으로 차단되고 외부 블록이 무변경 보존됨.

---

## 10. `WORLD_PORT_CONFORMANCE_CASES` (5/5) 매핑 및 양측 실행 결과

`@voxelmind/test-support`의 기존 `WORLD_PORT_CONFORMANCE_CASES` 5건을 **단 1줄도 수정하지 않고** 모의 브리지(`packages/minecraft-adapter/test/conformance.test.ts`)와 **실제 Paper `1.21.11` Build `133`**(`tests/minecraft-adapter.integration.mjs`) 양측에서 모두 통과했다.

|   # | `WORLD_PORT_CONFORMANCE_CASES` 항목                                                               | 모의 브리지 (Vitest) | 실제 Paper `1.21.11` Build `133` |
| --: | ------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------- |
|   1 | `exposes valid WorldCapabilities and defensive copy`                                              | PASS                 | PASS (`0.09 ms`)                 |
|   2 | `reads inclusive region with negative coordinates and returns valid Snapshot`                     | PASS                 | PASS (`54.00 ms`)                |
|   3 | `applies conditional write through WriteDispatch and rejects before mismatch with WORLD_CONFLICT` | PASS                 | PASS (`200.88 ms`)               |
|   4 | `does not mutate world when WriteDispatch rejects issuance`                                       | PASS                 | PASS (`48.46 ms`)                |
|   5 | `returns valid WriteResolution without mutating blocks`                                           | PASS                 | PASS (`102.14 ms`)               |

---

## 11. 단위·적합성·장애 주입 테스트 결과 요약 (Vitest)

`packages/minecraft-adapter/test/`는 루트 `pnpm test`에 자동 포함되며 실제 Paper 서버 없이도 매 커밋 검증된다.

| 테스트 파일                        | 테스트 수 | 주요 검증 범위                                                                                                                                                                                                                                                        | 결과             |
| ---------------------------------- | --------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `test/config-and-protocol.test.ts` |         5 | `107B`/`108B` UTF-8 UDS 경로, `drvfs`/`9p`, `0700`/`0600`/symlink, `256 KiB` 경계, 엄격 UTF-8/JSON, `poc-03` 거절, `<= 10s` 타임아웃                                                                                                                                  | PASS (5/5)       |
| `test/evidence.test.ts`            |         2 | `mcobs-v2`·`mccls-v2` HMAC 서명 검증, 필드 변조·타 세계/타 작업 거절, `bridge.secret` 비노출                                                                                                                                                                          | PASS (2/2)       |
| `test/dispatch-and-faults.test.ts` |         5 | 읽기 전용 `APPROVAL_REQUIRED`, 동기 `WriteDispatch` 0B 차단/발행, 전송 후 단절·타임아웃 `UNKNOWN`(재발행 0회), 분할/결합/중복/미지 ID 프레임, 위조 HMAC, `PENDING`, 초과 프레임, `verifyOwnership`·`RecoveryGuard`·동일 값 외부 편집 차단, 재접속 타 서버 `FORBIDDEN` | PASS (5/5)       |
| `test/conformance.test.ts`         |         7 | `WORLD_PORT_CONFORMANCE_CASES` 5건 전체 + 미등록 세계 `FORBIDDEN` + `FileJournal` 격리·`mccls-v2`·`mcobs-v2` 인과 해제 전체 흐름                                                                                                                                      | PASS (7/7)       |
| **소계**                           |    **19** | **4개 파일 전체 통과, 실패 0, skip 0**                                                                                                                                                                                                                                | **PASS (19/19)** |

---

## 12. 실제 격리 Paper `1.21.11` Build `133` 통합·장애 실증 결과

- 실행 스크립트: `tests/minecraft-adapter.integration.mjs`
- 격리 디렉터리: `.local-mc-test/adapter-07/` (`127.0.0.1:25571`, `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=0`, `enable-rcon=false`, `enable-query=false`, `gamemode=creative`, `level-type=minecraft:flat`, 기존 `server/`·`poc-03/`·`obs-04/`·`write-05/`·`ledger-06/` 및 사용자 월드 무접촉)
- 파일시스템 권한 실측: `rt/` `0700`, `bridge.sock` `0600`, `bridge.token` `0600`, `bridge.secret` `0600`, UDS 경로 길이 `75 B / 107 B`
- 검증된 9개 페이즈 전체 결과:
  - Phase 0~1: 슈퍼플랫 월드 초기화, 잘못된 토큰 `FORBIDDEN`, 잘못된 `expectedCanonicalWorldId` `FORBIDDEN`, 읽기 전용 `capabilities()`/`getBridgeReadiness()`/`health()` 및 쓰기 `APPROVAL_REQUIRED` 거절.
  - Phase 2: 1/100/45/10/20/4,096셀 관찰 + `mcobs-v2` 검증 + 변조 해시 거절 + 미생성 청크/높이 이탈/미등록 세계 거절.
  - Phase 3: `WORLD_PORT_CONFORMANCE_CASES` 5/5 전원 통과.
  - Phase 4: `stone`/`oak_planks` 배치, 동일 ID 멱등, 상이 페이로드 `INVALID_INPUT`, `WORLD_CONFLICT`, `verifyOwnership`, 위조 증거 거절, `RecoveryGuard` 복원, 소비 소유권 `OWNERSHIP_UNPROVEN`, 사전 취소 `CANCELLED`.
  - Phase 5: 20회 100셀 관찰·10회 쓰기·1/100/4,096셀 바이트 및 힙 메모리 실측.
  - Phase 6: `SIGKILL` → `UNKNOWN`(재발행 0회) → 재기동·토큰 회전·구 토큰 `FORBIDDEN` → `reconnect()` → `resolve()` `CLOSED(NOT_APPLIED)` → `FileJournal` 선행 관찰 거절 및 종결 후 재관찰 원자 해제 → 비정상 크래시 전 소유권 무효화(`owned: false`).
  - Phase 7: 정상 재기동(`INTACT`) → 콘솔 `setblock` 동일 `BlockId` 외부 편집 → `owned: false` + `RecoveryGuard` `FORBIDDEN` 차단 + 외부 블록 무변경 보존.
  - Phase 8: 신규 `serverInstanceId` 서버로 교체 후 `reconnect()` → `FORBIDDEN` 거절, `inFlightCount === 0`.
  - Phase 9: 비밀정보 노출 0건 감사 완료 → **`verdict: "PASS"`**.

---

## 13. 오류 코드 변환표 및 실패 닫힘(Fail-Closed) 정책

| 상황                                              | 어댑터 반환          | 재시도 가능 | 안전 의미                         |
| ------------------------------------------------- | -------------------- | ----------- | --------------------------------- |
| 권한/소켓/토큰/세계/서버 정체성 불일치            | `FORBIDDEN`          | `false`     | 잘못된 대상 연결·쓰기 원천 차단   |
| `writeScope` 미제공 쓰기 시도                     | `APPROVAL_REQUIRED`  | `false`     | 읽기 전용 기본 안전 경계          |
| `drvfs`/`9p` 또는 비지원 모드(`poc-03`)·금지 블록 | `UNSUPPORTED`        | `false`     | 비지원 환경·기능 거절             |
| 높이 범위(`minY..maxY-1`) 이탈                    | `OUT_OF_BOUNDS`      | `false`     | 월드 수직 한계 초과 차단          |
| 미생성 청크·서버 미기동·읽기 중 단절              | `WORLD_UNAVAILABLE`  | `true`      | 임의 청크 생성 금지               |
| `256 KiB` 초과·동시 요청 한도 초과                | `LIMIT_EXCEEDED`     | `false`     | 무제한 버퍼링·응답 잘림 금지      |
| `before` 불일치                                   | `WORLD_CONFLICT`     | `false`     | 확정 `NOT_APPLIED`, 변경 0회      |
| 소유권 미입증·소비·무효화                         | `OWNERSHIP_UNPROVEN` | `false`     | 타인/외부 블록 파괴 0회           |
| 전송 전 `AbortSignal` 취소                        | `CANCELLED`          | `false`     | `NOT_ISSUED`, 0바이트 전송        |
| 전송 후 단절·타임아웃·손상·위조 `mccls-v2`        | `Ok(UNKNOWN)`        | `false`     | 자동 재발행 0회, 영속 격리 트리거 |

---

## 14. 비밀정보 마스킹 및 비노출 감사 결과

- 감사 대상: `bridge.token`(세션 1·2·3 회전 토큰), `bridge.secret`, `writeApprovalToken`, `ownershipEvidence`(`mcown-v2-...`).
- 실제 Paper 통합 실행에서 수집된 오류 메시지 `15건`, Paper 서버 로그 `128,467자`, 통합 보고서 JSON 전수 검사 결과 **비밀정보 노출 0건**.
- 단위 테스트에서도 잘못된 토큰/위조 HMAC 오류 문자열에 `bridge.token`·`bridge.secret` 원문이 포함되지 않음을 검증했다.

---

## 15. 실제 성능·메모리·`256 KiB` 응답 한도 실측치 및 대규모 확장 검토

실제 Paper `1.21.11` Build `133` + Node.js `v24.13.1` (`tests/minecraft-adapter.integration.mjs`) 실측 결과:

| 측정 항목                                                                 | 표본   | 실측치                                             | 비고                                         |
| ------------------------------------------------------------------------- | ------ | -------------------------------------------------- | -------------------------------------------- |
| 100셀 기준 집 관찰 RTT (`readWithEvidence` + SHA-256 + `mcobs-v2`)        | 20회   | 평균 `49.96 ms` · p95 `51.90 ms` · 최대 `51.90 ms` | Paper 20 TPS 1틱(50 ms) 정렬                 |
| 단일 조건부 쓰기 RTT (`apply` + `bridge-ledger.log` `fsync` + `mccls-v2`) | 10회   | 평균 `50.41 ms` · p95 `55.01 ms` · 최대 `55.01 ms` | 10초 호출 예산 대비 0.55%                    |
| 4,096셀 원점·4청크 관찰 RTT                                               | 1회    | `76.78 ms`                                         | 단일 틱 스캔 + SHA-256 + `mcobs-v2`          |
| 셀 배열 JSON 크기 (1 / 100 / 4,096셀 슈퍼플랫 혼합)                       | 각 1회 | `45 B` / `4,403 B` / `196,097 B`                   | `262,144 B` 대비 여유 **`66,047 B`**         |
| 30회 연속 호출 전후 Node.js `heapUsed` 변화                               | 30회   | `+2,693,760 B` (~`+2.57 MiB`)                      | 종료 후 `inFlightCount = 0`, 리스너 누수 0건 |

**`256 KiB` 확장성 분석 및 후속 제안 (현행 정책 한도 무변경)**:

- 현재 슈퍼플랫 4,096셀 혼합 영역(`minecraft:air`/`dirt`/`grass_block`/`bedrock`)은 셀 배열 `196,097 B`로 `256 KiB` 한도 안에 `66,047 B` 여유를 두고 안전하게 수용된다.
- 그러나 M6~M12에서 블록 ID가 긴 블록(예: 평균 40자 이상의 변형 블록·`BlockState`)이 4,096셀 전체에 밀집하면 셀당 `~75 B` × 4,096 ≈ `307 KiB`로 `256 KiB` 단일 프레임 상한을 초과해 `LIMIT_EXCEEDED`가 발생한다(잘라서 성공 처리하지 않음이 현재 불변 보장).
- **후속 개선 방향(M6/M7 전 별도 ADR 검토 대상)**: 현행 `256 KiB` 프레임 상한과 4,096셀 정책 한도를 유지한 채, `mc-bridge-v2`에서 **무손실 팔레트 인덱스 압축(`palette: string[]` + `indices: number[]`, 좌표는 `(y,x,z)` 정규 순서로 암묵화)**을 도입하면 4,096셀 밀집 구역도 `~10~15 KiB` 이내로 무손실 표현 가능하다. 본 07단계에서는 채택된 `ADR-0011`의 `mc-bridge-v1`과 기존 정책 한도(512 변경, 4,096셀 관찰, 120초/10초 예산)를 변경하지 않는다.

---

## 16. M6~M12 대규모 건축 확장성 고려 사항

- **절대 좌표 및 청크 독립성**: `MinecraftWorldAdapter`는 기준 집 크기(`5×4×5`)나 원점에 전혀 의존하지 않으며 임의의 절대 좌표(음수·다중 청크·전체 `minY..maxY-1`)를 그대로 전달·검증한다.
- **구역별 작업·소유권 분리**: `MinecraftAdapterWriteScope.getExecutionContext()` 콜백과 `resolveSourceTaskId`·`verifyOwnershipForTask()`로 향후 M7 분할 시공 시 다중 구역·다중 `taskId`/`executionId`를 어댑터 재생성 없이 전환·추적할 수 있다.
- **향후 `BlockState` 확장성**: 프로토콜 검증과 스냅샷 정규화 계층이 `BlockId` 단위로 분리되어 있어 향후 M6 방향성/상태 블록 도입 시 상위 `WorldPort` 계약과 동조해 확장할 수 있다(현재는 비활성 고체 `BlockId`만 허용).
- **장시간 연결 자원 정리**: 동시 요청 상한, 요청별 타이머 해제, 재접속 시 미완료 요청 즉시 정리로 장시간 프로젝트 세션에서도 메모리·핸들 누수를 방지한다.

---

## 17. `productWriteReady: false` 유지 근거

- 본 07단계는 `WorldPort` 어댑터 구현과 적합성·실서버 검증 단계이며, 최종 사용자 CLI(`apps/cli --profile minecraft`)와 `LocalTaskService`의 승인·격리·감사 로그·설정 `0600` 로더 통합은 **M3 08단계** 범위다.
- 따라서 Java 플러그인의 `stage07WorldPortAdapterReady`/`stage08CliIntegrationReady`/`productWriteReady`를 임의로 `true`로 수정하지 않았으며, `MinecraftWorldAdapter.getBridgeReadiness().productWriteReady`도 계속 `false`로 보고한다.

---

## 18. 미해결 제한 사항 및 알려진 한계

1. **오프라인 root/파일 직접 변조 및 타 플러그인 직접 Bukkit API 호출**: 서버 외부에서 `.mca`를 동일 값으로 직접 변조하거나 승인되지 않은 플러그인이 이벤트를 우회해 직접 `Block#setType`을 호출하는 경로는 Paper 이벤트만으로 100% 탐지할 수 없다(격리 테스트 환경 및 허용 플러그인 단독 구성 전제 — `ADR-0010`).
2. **`SIGKILL` 미확정 크래시(`IN_PROGRESS` WAL) 소유권 제외**: `SIGKILL` 직전 쓰기 적용 여부를 확정할 수 없는 경우 `CLOSED(UNKNOWN)`으로 종결되며 소유권 증거가 발급되지 않아 복구 후보에서 보수적으로 제외된다.
3. **단일 `BlockId` 표현 한계**: 방향성·계단·반블록·물리/엔티티 상태(`BlockState`/NBT)는 M3 범위 밖이며 향후 M6에서 별도 설계한다.
4. **CLI 통합 전 상태**: `voxelmind service start --profile minecraft`는 M3 08단계에서 구현한다.

---

## 19. M3 08단계(`apps/cli --profile minecraft`) 인계 공개 API

M3 08단계의 `LocalTaskServiceHost` 조립부는 `@voxelmind/minecraft-adapter` 공개 API만 import하여 즉시 통합할 수 있다.

```ts
import {
  MinecraftWorldAdapter,
  createMinecraftClosureProofVerifier,
  createMinecraftObservationProvenanceVerifier,
} from "@voxelmind/minecraft-adapter";
```

- **조립 계약**:
  1. `0600` 설정 파일에서 `socketPath`, `tokenFilePath`, `secretFilePath`, `expectedCanonicalWorldId`, `allowedRegion`, `allowedBlocks` 로드.
  2. `MinecraftWorldAdapter.create({ socketPath, tokenFilePath, secretFilePath, expectedCanonicalWorldId, writeScope: { ... }, resolveSourceTaskId })` 생성 및 `await adapter.connect()` 호출(미기동 또는 세계 불일치 시 Fail-Closed).
  3. `adapter.getClosureProofVerifier()`와 `adapter.getObservationProvenanceVerifier()`를 `FileJournal` 옵션에 주입.
  4. `bridge.token`, `bridge.secret`, `writeApprovalToken` 값을 `TaskAuditLogger`의 `secretValuesToRedact`에 등록.

---

## 20. 최종 판정

- **판정**: **M3 07/12 `PASS` · M3 08/12 (`apps/cli --profile minecraft`) 진입 `GO`**
- 근거: `@voxelmind/minecraft-adapter` 제품 패키지 구현, 런타임 `@voxelmind/test-support` 의존 0건, 단위·적합성·장애 주입 19/19 통과, 실제 Paper `1.21.11` Build `133`에서 `WORLD_PORT_CONFORMANCE_CASES` 5/5·`mcobs-v2`/`mccls-v2`·`SIGKILL` `FileJournal` 격리 해제·동일 `BlockId` 외부 편집 보호·성능/256 KiB 실측 통과, 기존 Java 48건·04~06단계 Paper 통합 및 TypeScript 11개 패키지 전체 무캐시 2회 연속 회귀 통과 확인.
