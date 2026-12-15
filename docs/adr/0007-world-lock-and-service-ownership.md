# ADR-0007: 세계별 OS 배타 잠금과 로컬 작업 서비스 소유권

- 상태: 제안
- 작성일: 2026-12-15
- 검토일: 미정 (사용자·설계 검토 대기)
- 적용 범위: M2~M5 로컬 단일 작업 서비스, 세계별 OS 배타 잠금, 다중 CLI·MCP 클라이언트 로컬 IPC 경계
- 연결: [ADR-0003](0003-single-process-execution.md), [ADR-0004](0004-cli-before-mcp.md), [ADR-0005](0005-durable-start-world-quarantine.md), [ADR-0006](0006-durable-journal-storage.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [SECURITY.md](../SECURITY.md)

## 상태

**제안 (Proposed)** — 로컬 단일 작업 서비스와 세계별 OS 배타 잠금 구현 기준을 제안한다. 이번 단계에서는 잠금 라이브러리 설치나 서비스 구현을 수행하지 않는다.

## 맥락

[ADR-0003](0003-single-process-execution.md)과 [ADR-0004](0004-cli-before-mcp.md)는 다음을 요구한다.

- 여러 CLI 프로세스(및 향후 MCP 서버)가 각각 독립 실행기를 만들지 않고 **하나의 로컬 작업 서비스**에 연결한다.
- 같은 세계를 대상으로 중복 기동된 서비스는 **정규화된 세계 식별자 기반 OS 배타 잠금**으로 차단한다.
- 서비스 수명 동안 유지되는 **OS 배타 잠금**, 활성 작업 수명의 **작업 잠금(`BUSY`)**, 저널에 영속 저장되는 **세계 격리(`WORLD_QUARANTINED`)** 를 명확히 분리한다.
- PID 파일 존재 여부나 파일 수정 시각(오래된 파일 삭제)에 의존하는 잠금은 금지한다.

실측 환경(Node.js `v24.13.1`, WSL2 Ubuntu `6.18.58.1-microsoft-standard-WSL2`, `ext4`)에서는 `node:fs` 표준 라이브러리가 `flock(2)`/`fcntl(F_SETLK)`을 직접 노출하지 않으며, `/usr/bin/flock`과 `node:net` Unix Domain Socket이 사용 가능하고, `XDG_RUNTIME_DIR`는 셸 환경에 따라 미설정될 수 있음을 확인했다.

## 결정 제안

### 1. 세계 식별자 정규화

- 클라이언트가 전달한 `worldId` 문자열을 그대로 잠금 키로 쓰지 않는다.
- 서비스의 신뢰된 세계 설정 레지스트리가 별칭(예: `localhost:25565`, `127.0.0.1:25565`, 공백·대소문자 변형 등)을 단일 `canonicalWorldId`로 정규화한다. 미등록 별칭은 `FORBIDDEN` 또는 `INVALID_INPUT`으로 거절한다.
- 잠금 및 저장소 키는 `worldKey = "w-" + sha256(utf8(canonicalWorldId)).slice(0, 32)`를 사용한다.

### 2. OS 배타 잠금: 커널 관리 프로세스 결합 잠금 (`WorldLockPort` 추상화)

`WorldLockPort` 인터페이스를 두고, Linux/WSL Ubuntu 환경에서 **커널이 프로세스 생명주기에 직접 결합해 관리하는 배타 잠금**을 적용한다.

- **권장 1차 구현 (Linux/WSL, 외부 npm 의존성 0개)**:
  - **세계별 커널 `flock` 배타 잠금** (`<runtimeDir>/locks/<worldKey>.lock`, `0600`)을 서비스가 시작할 때 획득하고 서비스 수명 동안 유지한다.
  - Node.js 24 표준 환경에서 네이티브 애드온 없이 구현하는 경우, Linux/WSL 기본 유틸리티 `/usr/bin/flock -n`을 서비스의 전용 상주 헬퍼 자식 프로세스로 띄워 `stdin` EOF(부모 사망 시 커널이 즉시 파이프 닫음 → 헬퍼 종료 → 커널이 즉시 `flock` 해제)에 결합하거나, M2 04단계 검토 후 단일 목적의 경량 커널 잠금 바인딩(`flock` / Windows `LockFileEx`)을 채택한다.
  - **보조·대체 검증 수단(Linux)**: Linux Abstract Unix Domain Socket(`\0voxelmind:<uid>:lock:<worldKey>`) 바인딩은 `node:net`만으로 100% 커널 관리·파일시스템 무관·`SIGKILL` 즉시 해제를 보장한다. 다만 Linux 전용이므로 `WorldLockPort` 구현체 중 하나로 캡슐화한다.
- **절대 금지**:
  - PID 파일 존재 여부만으로 잠금 판정 금지.
  - `mtime`이나 "오래된 잠금 파일" 추정으로 타 프로세스의 잠금 파일 강제 `unlink` 금지.
- **WSL 파일시스템 제약**: 잠금 파일과 UDS 소켓은 반드시 Linux 네이티브 파일시스템(`ext4`/`tmpfs`)의 사용자 전용 디렉터리(`0700`)에만 생성하며, `/mnt/c/...`(`drvfs`) 경로는 금지한다.

### 3. 3계층 잠금·격리 구분

| 계층               | 소유자                    | 유지 기간                                             | 위반 시 오류                                                                             | 재시작 시 동작                                     |
| ------------------ | ------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **OS 배타 잠금**   | OS 커널 + 로컬 서비스     | 서비스 기동 ~ 종료 (`SIGKILL` 시 커널 자동 해제)      | 중복 서비스 기동 실패 (`BUSY` / 시작 거부)                                               | 새 서비스가 잠금 획득 후 재시작 복구 절차 수행     |
| **작업 잠금**      | 로컬 서비스(`agent-core`) | 최초 관찰 전 ~ 작업 안전 종결                         | 새 `prepare`/`prepareRecovery` → `BUSY` (기존 `get`/`cancel`/동일 `execute` 재요청 허용) | 미완료 작업은 `INTERRUPTED` 전환 후 작업 잠금 해제 |
| **영속 세계 격리** | 저널(`JournalPort`)       | 미확인/결과 누락 쓰기 발생 ~ `releaseQuarantine` 커밋 | 새 건축·복구 준비/실행 → `WORLD_QUARANTINED` (조회·읽기 대조 허용)                       | **영속 유지** (OS 잠금·작업 잠금 해제와 무관)      |

### 4. 로컬 작업 서비스와 다중 CLI·MCP IPC 경계

- **서비스·클라이언트 진입점 분리**:
  - `apps/cli` 내부에 **CLI 클라이언트 진입점**과 **로컬 서비스 진입점(`daemon`/`service`)**을 분리한다([ARCHITECTURE.md](../ARCHITECTURE.md) §1).
  - 서비스 진입점만 `agent-core`, `JournalPort`, `WorldPort`, `LlmPort`를 조립·소유한다. 클라이언트는 저널 파일을 직접 읽고 쓰거나 독립 실행기를 생성하지 않는다.
- **로컬 IPC 전송**:
  - 사용자 전용 런타임 디렉터리(`${VOXELMIND_RUNTIME_DIR}` > `${XDG_RUNTIME_DIR}/voxelmind` > `/tmp/voxelmind-<uid>`, 디렉터리 소유자 `uid` 일치 + `0700` 엄격 검증, 심볼릭 링크 `O_NOFOLLOW` 거부) 아래 Unix Domain Socket `service.sock` (`0600`)을 사용한다.
  - 프로토콜은 UDS 위 **NDJSON(요청 ID·메서드·페이로드 기반 길이 제한 메시지)** 를 사용한다.
- **서비스 발견 및 중복 기동 방지**:
  - 서비스 기동 시 먼저 서비스 인스턴스 커널 잠금(`service.lock`)을 획득 → 기존 stale `service.sock`이 있으면 **잠금 보유 상태에서** 안전하게 `unlink` 후 `bind` → 관리 대상 세계별 `WorldLock` 획득 → 재시작 복구 완료 후 소켓 리슨 시작.
  - CLI 클라이언트는 `service.sock`에 연결 시도한다. 연결 실패 시(서비스 미기동) 옵션에 따라 자동 기동하거나 명시적 서비스 시작 안내를 반환한다. 동시 다중 CLI가 자동 기동을 시도해도 서비스 커널 잠금으로 정확히 1개 서비스만 기동된다.
- **호출 주체(`principalId`) 및 인증 경계**:
  - UDS 파일 권한 `0600` + 디렉터리 `0700`으로 동일 OS 사용자로 접근을 제한하고, 서비스 기동 시 `0600` 권한의 런타임 세션 토큰(`service.token`, 32B CSPRNG)을 발급해 클라이언트 핸드셰이크에서 검증한다.
  - 서비스가 연결 컨텍스트에서 확인된 OS 사용자 기반으로 `principalId`(예: `local-user:<uid>:<username>`)를 직접 부여한다. 요청 본문의 `principalId` 지정은 허용하지 않는다.
  - 모든 `prepare`, `get`, `cancel`, `execute`, `prepareRecovery` 요청에 작업 소유 주체 일치 검사를 적용한다.
- **서로 다른 세계를 대상으로 하는 서비스**:
  - 기본 모드는 단일 로컬 서비스가 설정된 여러 세계를 관리하며 세계별 `WorldLock`을 획득한다. 별도 프로세스가 서로 다른 세계를 관리하더라도 세계별 `worldKey` 잠금이 독립적이므로 상호 차단하지 않고, 같은 `worldKey`에 대해서만 배타적으로 차단한다.

### 5. M2 CLI 데모의 모의 어댑터 조립 경계

- `@voxelmind/test-support`는 테스트 전용(`private`) 패키지이므로 `apps/cli`나 `packages/agent-core`의 제품 `dependencies`에 포함하지 않는다.
- M2 CLI 데모용 모의 세계·모의 모델 실행 경로는 다음 중 하나로 분리한다(M2 04/11단계 진입 전 확정):
  - **방안 1(권장)**: `packages/local-sim-adapter`(가칭) 등 테스트 장애 주입 `control` API가 없는 경량 시뮬레이션 어댑터 패키지를 별도로 두어 서비스 진입점의 `--mode=mock` 프로파일에서만 주입.
  - **방안 2**: M2 CLI 데모 스크립트를 루트/패키지 테스트 하네스(`devDependencies`)로 분리해 제품 번들에서 완전히 배제.

## 근거

1. OS 커널에 결합된 잠금(`flock` 또는 Linux Abstract Socket)만이 `SIGKILL`·전원 차단·예기치 않은 크래시 후에도 stale 잠금 삭제 경쟁 없이 안전한 재시작을 보장한다.
2. UDS `0700`/`0600` + 런타임 토큰은 외부 네트워크 포트를 열지 않고도 로컬 사용자 신원 경계([SECURITY.md](../SECURITY.md) §1)를 강제한다.
3. 향후 M5 MCP 서버도 동일한 `service.sock` 클라이언트로 연결하므로 CLI와 MCP가 하나의 `TaskService`·저널·잠금 소유자를 공유한다([ADR-0004](0004-cli-before-mcp.md)).

## 검토한 대안

| 후보                                                    | 커널 자동 해제(`SIGKILL`)                   | WSL `drvfs` 독립성                  | 외부 의존성                                 | 크로스 플랫폼                                   | 판정                                           |
| ------------------------------------------------------- | ------------------------------------------- | ----------------------------------- | ------------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| 커널 `flock` + `0700`/`0600` UDS (권장)                 | 예 (FD 종료 시 커널 해제)                   | Linux `ext4`/`tmpfs` 전용 강제 필요 | 0개(`/usr/bin/flock` 헬퍼) 또는 소형 바인딩 | POSIX(Linux/macOS); Windows는 `LockFileEx` 분리 | **채택 후보**                                  |
| Linux Abstract UDS 단독                                 | 예 (커널 즉시 해제)                         | 완전 독립                           | 0개(`node:net`)                             | Linux 전용 (macOS/Windows 불가)                 | 보조/Linux 전용 구현 후보                      |
| `proper-lockfile` (디렉터리 `mkdir` + `mtime` 하트비트) | 아니오 (하트비트 만료 대기·stale 강제 삭제) | 파일시스템 의존                     | 외부 npm 패키지                             | 높음                                            | **기각** (오래된 파일 추정 삭제 금지 위반)     |
| PID 파일 + `kill(pid, 0)`                               | 아니오 (PID 재사용 경쟁)                    | 파일시스템 의존                     | 0개                                         | 낮음                                            | **기각** (배타성 미보장)                       |
| localhost TCP 포트 바인딩                               | 예 (커널 해제)                              | 완전 독립                           | 0개                                         | 높음                                            | **기각** (타 로컬 사용자 접근 위험, 포트 충돌) |

## 장점

- `SIGKILL`·비정상 종료 후 수동 잠금 파일 삭제 없이 즉시 안전 재시작이 가능하다.
- 다중 CLI가 동일 서비스에 연결되므로 `BUSY`, 조회, 취소, 승인 대기 만료, `execute` 재요청이 단일 직렬화 지점에서 일관되게 처리된다.
- 외부 네트워크 포트를 노출하지 않아 로컬 공격 표면이 최소화된다.

## 비용 및 단점

- Node.js 표준 라이브러리에 `flock` 직접 호출이 없어 Linux/WSL 헬퍼 프로세스 관리 또는 플랫폼별 `WorldLockPort` 구현 분기가 필요하다.
- CLI가 직접 함수를 호출하는 구조보다 로컬 서비스 기동·종료·IPC 프레이밍·타임아웃 관리가 추가된다.

## 실패 시 동작

- **중복 서비스 기동(같은 세계)**: 두 번째 서비스가 `WorldLock` 획득에 실패하면 저널을 열거나 쓰지 않고 즉시 비정상 종료 코드 + 명확한 오류로 종료한다.
- **서비스 비정상 종료(`SIGKILL`)**: OS 커널이 `flock`과 UDS 바인딩을 자동 해제한다. 다음 기동 시 새 서비스가 잠금을 획득하고, 저널을 재생해 미완료 작업을 `INTERRUPTED`로 등록하고 격리 원인을 복원한 뒤에만 클라이언트 요청을 수락한다.
- **실행 중 클라이언트 연결 끊김**: 서비스의 작업은 계속 진행되며(등록/시작 커밋 후 연결 끊김 ≠ 취소), 클라이언트는 `requestId` 재요청 또는 `get`/`cancel`로 재연결한다.
- **런타임 디렉터리 소유권/권한 불일치**: `uid`가 다르거나 그룹/타인 쓰기 권한(`0700` 위반) 또는 심볼릭 링크가 감지되면 서비스 기동 및 클라이언트 연결을 즉시 거절한다.

## 보안 및 내구성 영향

- 요청 본문의 `principalId`, `taskId`, `approvalId` 인지만으로 권한을 얻지 못하도록 OS 사용자 경계(`0700`/`0600` + 세션 토큰)와 서비스 측 주체 바인딩을 결합한다.
- OS 잠금 해제는 세계 격리 해제와 무관하므로, 서비스 재시작이나 새 서비스 기동으로 `WORLD_QUARANTINED`를 우회할 수 없다.

## 기존 ADR과의 관계

- [ADR-0003](0003-single-process-execution.md): 단일 프로세스·세계별 OS 잠금·작업 잠금·영속 격리 3계층 구조를 구체화.
- [ADR-0004](0004-cli-before-mcp.md): CLI와 향후 MCP가 연결하는 단일 로컬 작업 서비스 경계 정의.
- [ADR-0006](0006-durable-journal-storage.md): `worldKey` 정규화 규칙과 단일 저장 조정자 소유권 공유.

## 재검토 조건

1. Windows 네이티브(비-WSL) 또는 macOS 지원 시 `WorldLockPort`와 로컬 IPC(Windows Named Pipe + `LockFileEx`) 구현체를 추가한다.
2. Node.js 향후 버전에서 `node:fs`가 표준 파일 잠금 API를 제공하면 헬퍼/바인딩을 표준 API로 대체한다.

## 검증 방법

- M2 04단계에서 ① 동일 `worldKey` 중복 서비스 기동 차단 ② 서로 다른 `worldKey` 독립 기동 허용 ③ `SIGKILL`로 서비스 강제 종료 후 stale 삭제 로직 없이 즉시 재획득 ④ 두 CLI 프로세스의 동시 `prepare` → 하나 `CREATED`, 하나 `BUSY` 및 동시 `get`/`cancel` 허용 ⑤ `0700` 위반 디렉터리·심볼릭 링크 거부 ⑥ 별칭 `worldId` 정규화로 우회 차단을 자동화 테스트로 검증한다.
