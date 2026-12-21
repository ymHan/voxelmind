# ADR-0011: Minecraft 브리지 로컬 통신 프로토콜, 인증 및 종결 펜싱 규약

- 상태: **채택** (M3 03단계 실제 Paper `1.21.11` ↔ Node.js 24 `AF_UNIX` NDJSON 통신·권한·토큰·경계 실증 통과 — 채택일: 2026-12-21; `WriteDispatch` 동기 어댑터·세션 펜싱·HMAC 검증기는 M3 04~07단계 구현·실증 대상)
- 작성일: 2026-12-21 / 채택일: 2026-12-21
- 적용 범위: `packages/minecraft-adapter` (TypeScript) ↔ `integrations/minecraft-paper-plugin` (`VoxelMindBridge`, Java 21) 간 로컬 통신 전송 계층, 인증, 메시지 검증, `WriteDispatch` 동기 경계, 서버 원장 툼스톤/펜싱 프로토콜
- 연결: [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md), [M3_TECHNICAL_REVIEW.md](../M3_TECHNICAL_REVIEW.md), [ADR-0007](0007-world-lock-and-service-ownership.md), [ADR-0008](0008-observation-and-closure-evidence.md), [ADR-0009](0009-minecraft-platform-and-adapter.md), [ADR-0010](0010-minecraft-write-safety-and-ownership.md)

## 맥락

[ADR-0009](0009-minecraft-platform-and-adapter.md)(제안)는 Paper 서버 측 전용 Java 플러그인과 TypeScript `WorldPort` 어댑터의 분리형 구조를 제안한다. 두 프로세스 사이의 통신 경계는 다음 조건을 모두 충족해야 한다.

1. 외부 네트워크 포트 미노출 및 최소 권한 ([SECURITY.md](../SECURITY.md) §1, §4).
2. 기존 M2 `build-engine`의 동기 `WriteDispatch` 경계(`dispatch(send)` 내부 `await` 0회, 차단 시 전송 0바이트) 보존.
3. 전송 후 응답 유실(`UNKNOWN`) 시 자동 재발행 0회 및 `resolve()`를 통한 지연 적용 원천 차단(펜싱·툼스톤).
4. Java 21 및 Node.js 24 양측에서 외부 런타임 의존성 최소화(0개 목표).

## 제안하는 선택

### 1. 전송 계층: 1순위 로컬 UDS (`AF_UNIX`) + NDJSON / 2순위 대안 Loopback HTTP (`127.0.0.1`)

- **1순위 권장 (Linux/WSL2 기본)**:
  - 사용자 전용 `0700` 런타임 디렉터리 내 `0600` Unix Domain Socket (`bridge.sock`, `sun_path <= 107B` 검증, `drvfs`/9p 경로 거절).
  - Java 21 표준 `ServerSocketChannel.open(StandardProtocolFamily.UNIX)` + `UnixDomainSocketAddress`와 Node.js 24 표준 `node:net`을 사용해 양측 모두 **외부 네트워크 의존성 0개**로 구현한다.
  - M2 `apps/cli` UDS NDJSON IPC([ADR-0007](0007-world-lock-and-service-ownership.md))와 동일한 OS 파일 권한 격리·프레이밍 모델을 공유하며 TCP 포트를 일절 열지 않는다.
- **2순위 대안 (개발자 선택 시)**:
  - JDK 21 내장 `com.sun.net.httpserver.HttpServer`를 반드시 `127.0.0.1` 루프백 전용으로 바인딩(`0.0.0.0` 설정 시 기동 거부)하고, Node.js 24 내장 `node:http`와 JSON POST/GET으로 통신한다.
  - 단, 동일 호스트의 타 OS 사용자가 로컬 포트에 연결 시도할 수 있으므로 32바이트 CSPRNG `Authorization: Bearer` 토큰 및 `0600` 토큰 파일 검증이 필수다.

### 2. 프로토콜 버전, 인증 및 메시지 검증 (`mc-bridge-v1`)

- **프로토콜 버전**: 모든 요청/응답 봉투에 `protocolVersion: "mc-bridge-v1"`을 명시한다. 불일치 시 즉시 거절한다.
- **비밀정보 분리 (`0600` 파일)**:
  - `bridge.token` (32바이트 CSPRNG, 서버 기동 시 회전): 클라이언트 세션 인증(`bridge.handshake`) 전용.
  - `bridge.secret` (32바이트 CSPRNG, 서버 인스턴스 영속): `ClosedWrite.closureEvidence` 및 `ObservationReceipt.adapterProvenance` HMAC-SHA256 서명·검증 전용(재시작 후에도 기존 저널의 종결 증거 검증 가능).
  - 두 파일의 값은 `TaskAuditLogger`의 `secretValuesToRedact`에 등록해 로그·오류·저널 노출을 차단한다.
- **프레임 및 입력 제한**:
  - 단일 메시지 최대 크기: **`256 KiB`** (`IPC_MAX_MESSAGE_BYTES`와 균형; 4,096셀 스냅샷 JSON 수용 가능, 초과 시 즉시 연결 종료).
  - 닫힌 스키마 검증: 알 수 없는 필드, 부동소수점 좌표, 비정규 `BlockId`, 제어문자 ID를 양측에서 즉시 거절한다.
- **허용 메서드 6종 (임의 명령 메서드 0개)**:

| 메서드                  | 쓰기 여부                                   | 주요 입력                                                                                                           | 주요 출력                                                                                                                                    |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bridge.handshake`      | 읽기 전용                                   | `protocolVersion`, `token`, `clientSessionId`, `expectedCanonicalWorldId`                                           | `serverInstanceId`, `worldUid`, `dimensionKey`, `canonicalWorldId`, `sessionEpoch`, `capabilities`, `exclusiveEditingStatus`, `minY`, `maxY` |
| `bridge.health`         | 읽기 전용                                   | `sessionEpoch`                                                                                                      | `ready`, `exclusiveEditing`, `causalSeq`, `pluginCount`, `worldLoaded`                                                                       |
| `world.readRegion`      | 읽기 전용                                   | `worldUid`, `region`, `observationId`, `startedAt`                                                                  | `cells[]` (`(y,x,z)` 정렬), `observedAt`, `causalSeq`, `adapterProvenance`(HMAC)                                                             |
| `world.applyBlock`      | **단일 블록 조건부 쓰기**                   | `worldUid`, `sessionEpoch`, `taskId`, `executionId`, `operationId`, `position`, `before`, `after`, `recoveryGuard?` | `outcome` (`APPLIED`\|`NOT_APPLIED`), `errorCode?`, `causalSeq`, `closedAt`, `ownershipEvidence?`, `closureEvidence`(HMAC)                   |
| `world.resolveWrite`    | **읽기 + 원장 펜싱/툼스톤** (블록 변경 0회) | `worldUid`, `operationId`, `fencePriorSessions: true`                                                               | `processing` (`CLOSED`\|`PENDING`\|`UNKNOWN`), `outcome`, `causalSeq?`, `closedAt?`, `closureEvidence?`(HMAC), `ownershipEvidence?`          |
| `world.verifyOwnership` | 읽기 전용                                   | `worldUid`, `sourceOperationId`, `position`, `block`, `evidence`                                                    | `owned: boolean`, `reason?`                                                                                                                  |

### 3. `WriteDispatch` 동기 전송 경계 매핑

1. `MinecraftWorldAdapter.apply()`는 `dispatch()` 호출 **이전**에 입력 검증, `world.applyBlock` JSON 직렬화 및 `\n` 포함 `Buffer` 인코딩, 인증된 활성 소켓 준비를 모두 완료한다.
2. `dispatch(() => { socket.write(frameBuffer); return undefined; })`를 호출한다.
   - `dispatch` 내부 11개 동기 검사(취소·마감·정책·잠금·격리·`RecoveryGuard`) 중 하나라도 실패하면 `send()`가 호출되지 않으므로 소켓에 0바이트가 기록되고 `NOT_ISSUED`가 확정된다.
   - `send()`가 실행된 직후에는 소켓 단절·타임아웃·예외·응답 파싱 오류 등 어떤 장애가 발생해도 절대 `NOT_ISSUED`로 분류하지 않고 `WriteReceipt { outcome: "UNKNOWN" }`을 반환하며 자동 재전송하지 않는다.

### 4. 세션 Epoch 펜싱 및 툼스톤 규칙

- 브리지 플러그인은 영속 단조 카운터 `minAcceptedSessionEpoch`를 관리한다.
- `bridge.handshake`마다 새 `sessionEpoch`를 발급하며, 구 연결이 끊어지거나 `world.resolveWrite(fencePriorSessions: true)`가 호출되면 메인 스레드에서 ① 이전 세션 소켓을 종료하고 ② `minAcceptedSessionEpoch`를 상향·영속화하며 ③ 미실행 `operationId`에 대해 `bridge-ledger.log`에 `TOMBSTONED(NOT_APPLIED, causalSeq)`를 `fsync` 기록한다.
- 메인 스레드 `world.applyBlock` 핸들러는 진입 직후 `request.sessionEpoch < minAcceptedSessionEpoch` 또는 원장에 `TOMBSTONED` 존재 여부를 검사하므로, 구 연결이나 OS 버퍼에 남아 있던 지연 요청이 블록을 변경할 수 없다.

### 5. HMAC 증거 서명 규약 (`ClosureProofVerifier` / `ObservationProvenanceVerifier`)

- **`ClosedWrite.closureEvidence`**:
  `mccls-v2-<hex(HMAC-SHA256(bridgeSecret, ["mc-closure-v2", serverInstanceId, canonicalWorldId, operationId, outcome, closedAt, causalSeq, ownershipEvidence ?? null]))>`
- **`ObservationReceipt.adapterProvenance`**:
  `mcobs-v2-<hex(HMAC-SHA256(bridgeSecret, ["mc-obs-v2", serverInstanceId, canonicalWorldId, observationId, region, snapshotHash, startedAt, observedAt, causalSeq]))>`
- 검증기(`createMinecraftClosureProofVerifier`, `createMinecraftObservationProvenanceVerifier`)는 상수 시간 비교(`timingSafeEqual`)와 `canonicalWorldId` 일치를 검증한다.

## 검토한 대안

- **WebSocket (`127.0.0.1`)**: Java 표준 라이브러리에 서버 WebSocket 구현이 없어 Netty/Jetty 등 외부 의존성이 추가되며, 순차 RPC 대비 연결 상태 관리만 복잡해짐 → **기각**.
- **직접 Raw TCP (`127.0.0.1`)**: UDS 대비 로컬 OS 권한 격리가 약하고 HTTP 대비 디버깅 편의도 없음 → **기각**.
- **RCON / Minecraft 게임 프로토콜**: [ADR-0009](0009-minecraft-platform-and-adapter.md)에서 기술·보안상 불가로 **기각**.

## 결과 및 기술 실증 현황 (2026-12-21 업데이트)

- **장점**: 외부 의존성 0개, 외부 포트 0개, M2 UDS IPC 패턴과 일관성 유지, `WriteDispatch` 동기 경계와 `ADR-0008` 증거 계약을 1:1로 만족.
- **비용**: Java 측에서 `ServerSocketChannel(UNIX)` + NDJSON 프레이밍과 파일 권한(`PosixFilePermissions` `rw-------`) 처리를 직접 관리해야 한다.
- **M3 03단계 PoC 실증 완료 ([M3_BRIDGE_POC.md](../M3_BRIDGE_POC.md))**: Linux/WSL2 `ext4`에서 Java 21 `ServerSocketChannel(UNIX)` `0600` 소켓·`0700` 런타임 디렉터리·`107B` UTF-8·`drvfs`/`9p` 거절·32B CSPRNG 회전 토큰·`256 KiB` 경계·분할/다중 프레임·`SIGKILL` 잔존 소켓 복구·Node.js 24 `node:net` 양방향 통신을 2회 연속 실증 통과했다(1순위 `AF_UNIX` NDJSON 확정).
- **후속 구현·실증 대상 (M3 04~07단계, 아직 미검증)**: `WriteDispatch` 동기 전송 취소 0바이트 검증, `world.resolveWrite` 구 세션 epoch 펜싱·툼스톤 지연 프레임 차단, `bridge.secret` HMAC `ClosureProofVerifier`·`ObservationProvenanceVerifier`.

## 재검토 조건

1. Windows 네이티브(비-WSL) 또는 원격/컨테이너 호스트 간 통신 지원이 요구될 때 → mTLS 기반 HTTP/2 또는 gRPC로 전송 계층 재검토.
