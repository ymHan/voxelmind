# VoxelMind M2 04-A 기술 검증 보고서: Linux/WSL 프로세스 내 직접 `flock(2)` 커널 잠금 PoC

- 상태: 검증 완료 (`PASS` — M2 04-B 진입 가능)
- 작성일: 2026-12-16
- 검증 단계: M2 04-A (M2 03/12 완료 기준선 보존, 제품 서비스 구현은 M2 04-B 범위)
- 기준 문서: [ROADMAP.md](ROADMAP.md), [M2_PLAN.md](M2_PLAN.md), [ADR-0003](adr/0003-single-process-execution.md), [ADR-0005](adr/0005-durable-start-world-quarantine.md), [ADR-0006](adr/0006-durable-journal-storage.md), [ADR-0007](adr/0007-world-lock-and-service-ownership.md), [ADR-0008](adr/0008-observation-and-closure-evidence.md)
- PoC 위치: [scripts/poc/world-lock/README.md](../scripts/poc/world-lock/README.md)

> 이 보고서는 M2 04단계(`@voxelmind/agent-core` 및 로컬 작업 서비스 기반 구현) 진입 전 [ADR-0007](adr/0007-world-lock-and-service-ownership.md)과 [M2_PLAN.md](M2_PLAN.md)가 요구한 필수 기술 검증 결과를 기록한다. 기존 6개 제품·테스트 패키지와 220건 테스트, 기존 저널 동작 및 제품 런타임 의존성은 변경하지 않았으며, 모든 실행 검증은 `os.tmpdir()` 아래 격리된 임시 디렉터리에서만 수행했다.

---

## 1. 검증 목적

[ADR-0007](adr/0007-world-lock-and-service-ownership.md)은 동일 정규화 세계(`worldKey`)에 대한 중복 작업 서비스 기동을 막기 위해 **서비스 프로세스 자신이 직접 커널 `flock(2)` 파일 디스크립터(FD)를 소유해 프로세스 수명과 잠금 수명을 1:1로 결합**하는 원칙을 채택했다. 외부 상주 헬퍼 프로세스(`/usr/bin/flock` 자식 프로세스) + 비동기 `exit` 통지 구조는 헬퍼 단독 사망 시 Split-Brain 경쟁 구간이 존재하므로 배제되었다.

그러나 Node.js `v24.13.1` 표준 `node:fs` 모듈은 `flock(2)`을 직접 노출하지 않는다(`fs.flock === undefined`, `fs.flockSync === undefined`). 따라서 본 04-A PoC는 다음을 실제 WSL Ubuntu 환경에서 실증한다.

1. 외부 npm 런타임 의존성 없이 로컬 Node-API 헤더와 시스템 C 컴파일러만으로 프로세스 내 직접 `flock(2)` 바인딩을 구성·빌드할 수 있는지 검증한다.
2. `LOCK_EX | LOCK_NB`, `LOCK_UN`, `EWOULDBLOCK`, `EBADF`, `O_CLOEXEC`, `O_NOFOLLOW`, `fstat(fd)` 소유자·권한·inode 검증 및 FD 수명·재사용 안전성을 실증한다.
3. [ADR-0007](adr/0007-world-lock-and-service-ownership.md)의 9종 잠금 장애 시나리오, 100회 이상 동시 기동 경쟁, `SIGKILL` 직후 stale 삭제 없는 재획득, 다중 세계 독립 잠금, `ext4`/`drvfs`/`9p` 파일시스템 정책을 검증한다.
4. 기존 `@voxelmind/journal-store`의 `FileJournal`, `WorldOwnershipLease`, `recoverWorldOnRestart` 및 영속 세계 격리(`WORLD_QUARANTINED`)와의 실제 연결 경계를 검증하고 04-B 제품 구현 과제를 도출한다.

---

## 2. 실제 검증 환경

실측 도구 실행으로 확인한 현재 WSL Ubuntu 개발 환경은 다음과 같다.

| 항목                                    | 실제 확인 값                                                                                                    | 구분                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 운영체제 / 배포판                       | Ubuntu 24.04.5 LTS (`Noble Numbat`)                                                                             | 기존 설치                    |
| WSL / Linux 커널                        | `Linux 6.18.58.1-microsoft-standard-WSL2 #1 SMP PREEMPT_DYNAMIC x86_64`                                         | 기존 설치                    |
| CPU 아키텍처                            | `x86_64` (`process.arch = "x64"`)                                                                               | 기존 설치                    |
| Node.js                                 | `v24.13.1` (`/home/onyxsard/.local/share/fnm/node-versions/v24.13.1/installation/bin/node`)                     | 기존 설치                    |
| pnpm                                    | `12.21.0` (`fnm` default bin via corepack)                                                                      | 기존 설치                    |
| Node-API 지원 버전                      | `process.versions.napi = "10"` (`v8 = 13.6.233.17-node.40`, `modules = 137`)                                    | 기존 설치                    |
| Node.js C 헤더 위치                     | `/home/onyxsard/.local/share/fnm/node-versions/v24.13.1/installation/include/node/{node_api.h,js_native_api.h}` | 기존 설치                    |
| C / C++ 컴파일러                        | `gcc 13.3.0`, `g++ 13.3.0`, `/usr/bin/cc` (`clang` 미설치)                                                      | 기존 설치                    |
| 빌드 도구                               | `GNU Make 4.3`, `Python 3.12.3`, npm 번들 `node-gyp v12.4.0` (전역 `PATH` 미등록)                               | 기존 설치                    |
| 저장소 파일시스템                       | `ext4` (`/dev/sdd`, `/home/onyxsard/workspace/voxelmind`)                                                       | 실측 (`df -T` / `mountinfo`) |
| 테스트 임시 디렉터리 파일시스템         | `ext4` (`/dev/sdd`, `/tmp`)                                                                                     | 실측 (`df -T` / `mountinfo`) |
| 추가 설치한 시스템 패키지 / `sudo` 변경 | **없음 (0건)**                                                                                                  | 규칙 준수                    |

- **기존 설치 도구만으로 충족 여부**: `gcc`, Node.js 내장 `include/node/node_api.h`, `node`만으로 외부 패키지 다운로드나 `sudo` 없이 네이티브 애드온 빌드 및 실행이 즉시 가능했다.
- **참고**: 현재 실행 환경의 `/proc/self/mountinfo`에는 `/usr/lib/wsl/drivers`가 실제 `9p` 파일시스템으로 마운트되어 있으며, Windows 드라이브(`/mnt/c`)는 현재 마운트 네임스페이스에 노출되어 있지 않다. 이에 따라 `9p` 거절은 실제 `/proc/self/mountinfo` 읽기 전용 조회와 fixture 양쪽에서 확인했고, `drvfs`·`/mnt/c` 거절은 `@voxelmind/journal-store`의 `parseMountInfoForPath`와 `detectFilesystemType` fixture로 구분 검증했다.

---

## 3. Node.js 및 Node-API 지원 현황

실제 `v24.13.1` 런타임 조회 결과:

- `fs.flock` / `fs.flockSync`: 모두 `undefined` (Node.js 24 표준 `node:fs` 미제공).
- `fs.constants.O_NOFOLLOW`: `131072` (제공).
- `fs.constants.O_CLOEXEC`: `undefined` (`node:fs` 상수 미노출; C 계층 `open(2)`에서 직접 `O_CLOEXEC = 524288` 전달 필요).
- Node-API(N-API): `process.versions.napi === "10"`. Node.js 공식 Node-API는 V8 내부 ABI와 독립적인 C ABI 안정성을 보장하며, PoC는 보수적으로 `NAPI_VERSION 8`(Node.js 16~24 전 LTS 호환)만 사용해 `napi_create_external`, `napi_get_value_external`, `napi_define_properties` 등 최소 C 심볼만 참조한다.

---

## 4. 후보 기술 비교표

[ADR-0007](adr/0007-world-lock-and-service-ownership.md) 기준과 동일한 13개 평가 기준으로 4개 후보를 비교했다.

| 비교 기준                        | A. 최소 Node-API 직접 `flock(2)` C 바인딩 (채택 PoC)             | B. 기존 유지보수 네이티브 패키지 (`fs-ext` 등)                                                   | C. Linux Abstract UDS (`\0...`, `node:net`)                                                     | D. 외부 `/usr/bin/flock` 헬퍼 프로세스 (**배제됨**) |
| -------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 서비스 프로세스와 잠금 수명 일치 | **1:1 직접 일치** (서비스 자체 FD)                               | **1:1 직접 일치** (서비스 자체 FD)                                                               | **1:1 직접 일치** (서비스 자체 소켓 FD)                                                         | **불일치** (별도 자식 프로세스 보유)                |
| `SIGKILL` 후 커널 자동 해제      | **즉시 해제** (실측 확인)                                        | 즉시 해제 (동일 커널 `flock`)                                                                    | 즉시 해제 (커널 소켓 정리)                                                                      | 파이프 EOF 지연 구간 존재                           |
| 동일 세계 중복 획득 차단         | **커널 원자 차단 (`EWOULDBLOCK`)**                               | 커널 원자 차단 (`EWOULDBLOCK`)                                                                   | 커널 원자 차단 (`EADDRINUSE`, 실측 확인)                                                        | 헬퍼 사망 시 Split-Brain 위험                       |
| 다른 세계 독립 잠금              | **세계별 `<worldKey>.lock` 완전 독립**                           | 세계별 파일 완전 독립                                                                            | 세계별 소켓 이름으로 독립                                                                       | 세계별 헬퍼 프로세스 추가 생성                      |
| FD 상속 및 누수 위험             | **낮음** (`O_CLOEXEC` + opaque `napi_external`, raw FD 미노출)   | 보통 (JS에 raw `fd` 직접 전달 필요, `O_CLOEXEC`·`fstat` 직접 관리)                               | 낮음 (libuv 소켓 `O_CLOEXEC`)                                                                   | 높음 (자식 프로세스·파이프 FD 관리)                 |
| 동기적 잠금 소유권 확인          | **가능** (`assertHeld()` → 동기 `fstat`+inode+`FD_CLOEXEC` 검증) | 부분 (별도 `fstat`/래퍼 직접 구현 필요)                                                          | 제한적 (`server.listening` 상태 확인, 파일 inode 무관)                                          | **불가능** (비동기 `exit` 통지 지연)                |
| 잠금 상실 처리                   | **`fstat`/inode 검증으로 즉시 감지 → `STORE_UNCERTAIN`**         | 직접 래퍼 구현 필요                                                                              | 소켓 `close`/`error` 이벤트 감지                                                                | **치명 결함** (감지 전 이중 쓰기)                   |
| WSL Ubuntu `ext4` 호환성         | **완전 호환 (실측 PASS)**                                        | `flock` 동작 자체는 호환                                                                         | 동작 확인 (실측 `EADDRINUSE`)                                                                   | 동작하나 설계 원칙 위배                             |
| `drvfs` 거절 가능성              | **자연 결합** (저장소 동일 `dataDir`에서 사전 `mountinfo` 검증)  | 별도 `mountinfo` 검증 결합 필요                                                                  | **분리됨** (네트워크 네임스페이스 소속, 파일시스템 경로와 무관해 별도 저장소 `drvfs` 검사 필수) | 별도 검사 필요                                      |
| Node.js 24 호환성                | **우수** (Node-API v8, V8 ABI 독립, Node 24.13.1 무경고 빌드)    | **취약/주의** (`fs-ext`는 레거시 NAN 기반이며 Node 22/24 빌드 오류·사전빌드 포크 의존 이슈 보고) | **우수** (표준 `node:net`만 사용)                                                               | 해당 없음 (배제)                                    |
| 외부 의존성 비용                 | **런타임 npm 의존성 0개**                                        | `fs-ext`(+`nan`/`node-gyp`, MIT 라이선스) 또는 비공식 포크 의존                                  | **외부 의존성 0개**                                                                             | OS `/usr/bin/flock` 바이너리 의존                   |
| 빌드 재현성                      | **높음** (`cc`/`gcc` + Node 내장 `node_api.h` 1개 파일, ~0.2초)  | 보통~낮음 (`node-gyp` + Python + NAN 호환성 의존)                                                | **최고** (네이티브 빌드 불필요)                                                                 | 빌드 불필요                                         |
| 향후 유지보수 비용               | **매우 낮음** (~340줄 자체 C 코드, 보안·오류 계약 완전 통제)     | 중간~높음 (서드파티 느린 유지보수 주기 및 Node 메이저 업그레이드 리스크)                         | 낮음 (단, Linux 전용·네트워크 네임스페이스 스코프 주의 필요)                                    | **배제** (ADR-0007 금지)                            |

- **후보 B(`fs-ext`) 검토 요약**: `fs-ext`(`baudehlo/node-fs-ext`, MIT 라이선스)는 Node-API가 아닌 레거시 NAN(V8 C++ API)을 사용하며, Node.js 22/24 업그레이드 시 `node-gyp`/NAN 컴파일 깨짐 및 비공식 prebuilt 포크 우회 사례가 보고되어 있다. 또한 `open(O_NOFOLLOW|O_CLOEXEC)`·`fstat(fd)` UID/권한/inode 검증을 제공하지 않으므로 결국 JS 래퍼가 별도로 필요해 채택 이점이 없다.
- **후보 C(Linux Abstract UDS) 검토 요약**: 현재 WSL2 커널(`6.18.58.1`)에서 `node:net`으로 `\0voxelmind-poc-probe-<pid>` 바인딩 시 2번째 바인딩이 `EADDRINUSE`로 거절됨을 실측 확인했다. 단, Abstract UDS는 **파일시스템이 아니라 Linux 네트워크 네임스페이스**에 속하므로 서로 다른 `dataDir` 간 충돌 방지를 위해 `realpath(dataDir)` 해시 결합이 필요하고, `0700`/`0600` 파일 권한 및 향후 macOS POSIX 이식성이 약해 **C 컴파일러가 차단된 환경의 보조 대안**으로만 유지한다.
- **후보 D(외부 `flock` 헬퍼 프로세스)**: [ADR-0007](adr/0007-world-lock-and-service-ownership.md) §2에서 Split-Brain 위험으로 이미 배제되었으며 제품 채택 후보로 재도입하지 않는다.

---

## 5. 선택한 PoC 구현 방식

**후보 A(최소 Node-API v8 C 바인딩 + `@voxelmind/journal-store` 공개 API 결합 래퍼)** 를 선택해 `scripts/poc/world-lock/`에 구현했다.

- `scripts/poc/world-lock/native/world_lock.c`:
  - `open(lockPath, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600)`로 원자적 열기(심볼릭 링크 차단 `ELOOP`, 자식 상속 차단 `FD_CLOEXEC`).
  - 열린 FD에 대해 즉시 `fstat(fd)`를 수행해 `S_ISREG`, `st_uid === expected_uid`, `(st_mode & 0077) === 0`, `fcntl(fd, F_GETFD) & FD_CLOEXEC`을 검증(TOCTOU 최소화).
  - `flock(fd, LOCK_EX | LOCK_NB)` 호출(`EINTR`만 재시도, `EWOULDBLOCK`/`EAGAIN`은 `LOCK_CONTENDED`로 구조화 반환, 실패 시 즉시 `close(fd)`).
  - 잠금 획득 직후 `lstat(lockPath)`로 `(st_dev, st_ino)` 일치를 재확인해 unlink/교체 경합 시 고아 잠금 거부.
  - 내부 C 구조체(`WorldLockNativeHandle`)를 `napi_external`로 감싸 반환하며 **raw FD 정수를 JS 객체에 노출하지 않는다**.
- `scripts/poc/world-lock/lock.mjs`:
  - `@voxelmind/journal-store` 공개 API(`computeWorldKey`, `detectLinuxFilesystemType`, `isUnsupportedFilesystemType`)를 직접 사용해 경로·파일시스템 정책을 기존 저장소와 100% 일치시킨다.
  - 잠금 파일 경로는 `<dataDir>/locks/<worldKey>.lock`(디렉터리 `0700`, 파일 `0600`)을 사용하며 정상 해제 시 **잠금 파일을 절대 `unlink`하지 않는다**.
  - 보유 중인 핸들은 모듈 내부 `ACTIVE_LOCK_HANDLES` 강참조 `Set`에 고정해 서비스 생존 중 GC로 잠금이 예기치 않게 해제되는 것을 방지하고, `release()`/`close()`로만 수명을 결정한다.
  - `toWorldOwnershipLease()`로 `kind: "OS_WORLD_LOCK"` `WorldOwnershipLease`를 생성해 `FileJournal`에 주입한다.

---

## 6. 네이티브 빌드 방법

외부 `node-gyp`나 npm 패키지 없이 `scripts/poc/world-lock/build.mjs`가 실행 중인 `process.execPath` 기준 `../../include/node/node_api.h`와 시스템 `gcc`/`cc`를 자동 탐색해 직접 컴파일한다.

실제 빌드 명령 및 컴파일 플래그:

```bash
gcc -shared -fPIC -O2 -std=c11 -Wall -Wextra -Werror \
  -I/home/onyxsard/.local/share/fnm/node-versions/v24.13.1/installation/include/node \
  scripts/poc/world-lock/native/world_lock.c \
  -o scripts/poc/world-lock/build/world_lock.node
```

실측 빌드 결과:

- 컴파일러: `gcc (Ubuntu 13.3.0-6ubuntu2~24.04.2) 13.3.0`
- 경고 / 오류: **0건** (`-Wall -Wextra -Werror -std=c11` 통과)
- 산출물: `scripts/poc/world-lock/build/world_lock.node` (**22,192 bytes**)
- 빌드 소요 시간 (환경 참고값): 약 **139~195ms**
- Git 추적 방지: 루트 `.gitignore` 7행(`build/`)에 의해 `scripts/poc/world-lock/build/world_lock.node` 자동 무시 확인 (`git check-ignore -v` 검증 완료).

---

## 7. 재현 가능한 실행 명령

```bash
# 0. 워크스페이스 패키지 빌드 (사전 조건)
pnpm build

# 1. 네이티브 Node-API 애드온 클린 빌드
node scripts/poc/world-lock/build.mjs --clean

# 2. 전체 PoC 검증 스위트 실행 (기본 120회 동시 기동 경쟁 포함)
node scripts/poc/world-lock/verify.mjs
```

모든 테스트는 `os.tmpdir()` 아래 `voxelmind-world-lock-poc-*` 임시 디렉터리에서 실행되며 종료 시 `finally`에서 생성한 자식 프로세스 및 임시 디렉터리를 전부 정리한다.

---

## 8. 프로세스 및 FD 수명 구조

```mermaid
flowchart LR
  Svc["로컬 작업 서비스 프로세스"] --> Handle["WorldLockHandle (ACTIVE_LOCK_HANDLES 강참조)"]
  Handle --> Ext["napi_external WorldLockNativeHandle"]
  Ext --> FD["커널 FD (O_NOFOLLOW | O_CLOEXEC, flock LOCK_EX)"]
  FD --> Inode["ext4 <dataDir>/locks/<worldKey>.lock (0600, unlink 금지)"]
  Svc -. "spawn/fork 자식 프로세스" .-> Child["일반 자식 프로세스 (O_CLOEXEC로 FD 상속 0건)"]
  FD -. "서비스 SIGKILL/정상 종료" .-> Kernel["커널 자동 close(FD) & flock 즉시 해제"]
```

실측 검증 결과(`CORE-01`, `CORE-02`, `ADR0007-03`, `ADR0007-05`, `EXTRA-02`):

- **보유 유지 & 동일 프로세스 중복 차단**: 첫 번째 획득 후 `isHeld()` / `assertHeld()` 통과. 동일 프로세스에서 두 번째 `acquireWorldLock()` 호출 시 커널 `flock(2)`의 open-file-description 단위 배타성에 의해 `LOCK_CONTENDED` (`EWOULDBLOCK`) 반환(POSIX `fcntl`과 달리 같은 프로세스 내 다른 FD 간 경쟁도 차단).
- **정상 해제·중복 해제·닫힘 후 검증**: `release()` 성공 → 재호출 시 `{ ok: true, alreadyReleased: true }` 멱등 처리 → `close()` 안전 처리 → `assertHeld()` 실패 반환 → 잠금 파일 `unlink` 없이 동일 inode 재획득 성공.
- **자식 프로세스 FD 비선속 (`O_CLOEXEC`)**: 서비스가 생성한 자식 프로세스의 `/proc/self/fd` 전수 검사에서 잠금 inode 상속 **0건** 확인.
- **FD 번호 재사용 보호**: 해제 후 새 파일(`sentinel.txt`)을 열어 FD 번호가 재사용될 수 있는 상태에서 이전 핸들의 중복 `release()`/`close()`를 호출해도 새 파일 FD가 닫히지 않음. 또한 `debugInjectFdLoss`로 내부 FD를 강제 닫은 뒤 다른 파일(`unrelated-reuse.txt`)을 연 상태에서 `assertHeld()` 호출 시 `(dev, ino)` 불일치를 즉시 탐지하고 타 파일 FD를 닫지 않고 보호함.
- **GC 비의존성**: 보유 중 핸들을 `ACTIVE_LOCK_HANDLES`에 강참조하고 `release()`/`close()`에서 동기 해제하므로 GC 타이밍에 잠금 수명이 좌우되지 않음.
- **200회 반복 획득/해제 FD 누수 검사**: `beforeFds = 22`, `afterFds = 22` (`delta = 0`), `remainingActiveHandles = 0`, `leakedPocFds = []`.
- **이벤트 루프/CPU 지연 중 잠금 유지**: 서비스 내부 180ms 동기 CPU 점유(이벤트 루프 완전 정지) 중 외부 프로세스의 3회 연속 획득 시도 모두 `LOCK_CONTENDED` 차단, 단순 시간 초과 기반 탈취 없음.

---

## 9. 파일시스템 호환성

`@voxelmind/journal-store` 공개 API(`detectLinuxFilesystemType`, `validateFilesystemSupport`, `isUnsupportedFilesystemType`, `parseMountInfoForPath`)와 동일한 정책으로 검증했다(`FS-01`).

| 검증 항목                                                  | 검증 방법                                                                                      | 결과                                 | 비고                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------- |
| 저장소 경로(`.`) 실제 FS                                   | `detectLinuxFilesystemType` (`/proc/self/mountinfo`)                                           | **PASS** (`ext4`)                    | `/home/onyxsard/workspace/voxelmind`                     |
| 임시 디렉터리(`/tmp`) 실제 FS                              | `detectLinuxFilesystemType` (`/proc/self/mountinfo`)                                           | **PASS** (`ext4`)                    | 실제 `flock`·`FileJournal` 테스트 수행 경로              |
| 실제 마운트 `9p` 경로 거절                                 | `/usr/lib/wsl/drivers` 읽기 전용 `mountinfo` 판별 (쓰기 0회)                                   | **PASS** (`UNSUPPORTED_FILESYSTEM`)  | 실제 커널 `mountinfo`에서 `9p` 감지 후 생성 전 거절      |
| `drvfs`/`9p`/`v9fs`/`fuse.drvfs`/`drvfs2` 및 `/mnt/c` 거절 | `parseMountInfoForPath` + `detectFilesystemType` fixture                                       | **PASS**                             | 잠금 디렉터리·파일 생성 전 거절 (`existsSync === false`) |
| 경로 문자열 비의존 검증                                    | 실제 `ext4` 위의 `<tmp>/mnt/c/actually-ext4` 경로 허용 + 비-`/mnt` 경로의 `drvfs` fixture 거절 | **PASS**                             | 경로 접두 문자열이 아닌 `mountinfo` 기준 판별            |
| 파일시스템 판별 실패 시 Fail-Closed                        | `detectFilesystemType` 오류 반환 fixture                                                       | **PASS** (`FILESYSTEM_CHECK_FAILED`) | 디렉터리·잠금 파일 생성 0건                              |

- 실제 Windows 사용자 데이터 경로(`/mnt/c/...`)에는 테스트 파일을 생성하거나 수정하지 않았다.

---

## 10. ADR-0007 9종 시나리오 결과

| 번호 | 시나리오                      | 판정                           | PoC 실증 내용                                                                                                                                                                                                     | 04-B 서비스 통합 확인 범위                                                                        |
| ---- | ----------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 01   | 서비스 `SIGKILL`              | **PASS**                       | Worker A 직접 `flock` 보유 → Worker B `EWOULDBLOCK` → 부모가 A에 `SIGKILL` → stale 파일 삭제 없이(동일 inode) B 즉시 재획득 (`flock` 2.80ms, 전체 46.73ms)                                                        | 실제 로컬 작업 서비스 데몬 `SIGKILL` 후 UDS 소켓 재바인딩 및 10단계 부트스트랩 통합               |
| 02   | 잠금 헬퍼 비정상 종료         | **NOT_APPLICABLE**             | **구조적 제거 입증**: `/proc/<pidA>/fd` 외부 감사에서 서비스 자체 프로세스에 잠금 FD 1건 보유, `/proc/<pidA>/task/<pidA>/children` 자식 헬퍼 0건 확인 (별도 헬퍼가 없으므로 헬퍼 단독 종료 테스트는 해당 없음)    | 제품 패키지에 외부 헬퍼 프로세스 미도입 회귀 점검 유지                                            |
| 03   | 자식 프로세스만 종료          | **PASS**                       | Worker A가 일반 자식 프로세스 생성 → 자식 `/proc/self/fd` 잠금 FD 상속 **0건** 확인 → 자식 `SIGKILL` 종료 후에도 Worker A `assertHeld()` 유지 및 Worker B `EWOULDBLOCK` 차단                                      | 서비스가 향후 서브프로세스/도구 실행 시 `O_CLOEXEC` 불변 유지                                     |
| 04   | 부모-자식 IPC 단절            | **PASS**                       | Worker A 잠금 획득 후 부모가 `workerA.disconnect()`로 제어 IPC 종료 → Worker A 생존 중 Worker B `EWOULDBLOCK` 유지 → A `SIGTERM` 종료 후 B 재획득                                                                 | CLI 클라이언트 연결 끊김이 서비스 잠금 수명에 무영향임 확인                                       |
| 05   | 잠금 소유권 상실              | **PASS**                       | ① 강제 `release({ force: true })` ② `debugInjectFdLoss` + 타 파일 FD 재사용 주입 양쪽에서 `assertHeld()` 즉시 실패, 후속 `FileJournal.append()` 차단(`JOURNAL_ERROR`) 및 `status === "STORE_UNCERTAIN"` 전이 확인 | `STORE_UNCERTAIN` / `assertHeld()` 실패 시 서비스 신규 요청 거부 및 안전 종료(safe shutdown) 연결 |
| 06   | 두 서비스 동시 기동           | **PASS**                       | IPC 동기화 배리어 기반 **120회** 동시 경합(초기 10회는 실제 `FileJournal` 오픈·등록 포함): 매 회 정확히 1개 승자, 패자 저널 오픈 **0회**, 중복 소유 **0건**                                                       | 실제 서비스 부트스트랩 2개 동시 기동 시 패자 오류 종료 및 UDS 소켓 미침범 확인                    |
| 07   | 잠금 획득 직후 종료           | **PASS**                       | Worker A가 `acquire` 직후 즉시 자가 `SIGKILL` → 잠금 파일 보존, 다음 프로세스가 stale 삭제 없이 동일 inode 재획득                                                                                                 | 잠금 획득 후 저널 오픈 전 크래시 시 다음 기동 정상 복원                                           |
| 08   | 잠금 획득 전 저널 복원 시도   | **PASS** (경계 보완 과제 도출) | 해제된 `OS_WORLD_LOCK` 리스(`JOURNAL_ERROR`)·타 세계 리스(`FORBIDDEN`)로 `FileJournal.open()` 차단 확인. 단, `FileJournal` 내부의 `ISOLATED_TEST_LEASE`/위조 객체 차단 미비는 04-B 과제로 기록                    | `FileJournal` 제품 모드에서 비위조 `OS_WORLD_LOCK` 브랜드 필수 검증 추가                          |
| 09   | 기존 서비스 생존 중 신규 기동 | **PASS**                       | Worker A가 잠금 + `FileJournal` 오픈·등록 상태 유지 중 Worker B 기동 시도 → 즉시 `LOCK_CONTENDED` 실패(`journalOpened=false`), Worker A 후속 `append`(`commitSeq=2`, `READY`) 무영향                              | 실행 중인 서비스에 신규 서비스 기동 시도 시 기존 CLI 세션·저널 무영향 확인                        |

---

## 11. 100회 이상 동시 잠금 경쟁 결과

`ADR0007-06`에서 IPC `READY` / `GO` 배리어(임의의 `sleep` 미사용)로 두 독립 OS 프로세스를 **120회** 동시 경합시킨 실측 결과:

| 지표                                   | 실측 결과                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| 총 경합 회수                           | **120회** (초기 10회 실제 `FileJournal` 개방·커밋 결합, 전체 120회 실제 커널 `flock`) |
| 매 회 승자 수 = 1 충족                 | **120 / 120**                                                                         |
| 승자 분포 (`worker0` / `worker1`)      | **69회 / 51회** (순서 편향 없음)                                                      |
| 중복 소유 발생 건수                    | **0건**                                                                               |
| 패자 저널 개방 건수                    | **0회**                                                                               |
| 패자 오류 코드                         | 전 회 `LOCK_CONTENDED` (`EWOULDBLOCK`)                                                |
| 총 소요 시간 / 회당 평균 (환경 참고값) | 6,017.04ms / 50.14ms (회당 2개 Node 프로세스 spawn+IPC 포함)                          |
| 종료 후 잔존 PoC 자식 프로세스         | **0개**                                                                               |
| 종료 후 잔존 PoC 파일/잠금 FD          | **0개** (`leakedPocFds: []`, `remainingActiveHandles: 0`)                             |

- **경합 테스트 중 실발견한 결함 및 수정**: 최초 실행 Round 0에서 두 프로세스가 아직 존재하지 않던 `<dataDir>/locks` 디렉터리를 동시에 `mkdir(0700)`하다가 패자가 `EEXIST`를 만나 `INSECURE_DIRECTORY`를 반환하는 실제 동시 기동 경합을 발견했다. `EEXIST` 시 기존 디렉터리의 심볼릭 링크 여부·디렉터리 여부·UID·`0700` 권한을 재검증하도록 수정한 뒤 120/120 전 회 통과했다. 이 발견은 04-B 제품 `WorldLockPort` 구현에도 필수 반영해야 한다.

---

## 12. `SIGKILL` 이후 재획득 결과

- **`ADR0007-01` (보유 중 외부 `SIGKILL`)**:
  - Service A(`SIGKILL`) 종료 확인 직후 잠금 파일(`0600`)을 삭제하지 않은 상태에서 Service B가 동일 inode로 즉시 재획득 성공.
  - 측정 시간(환경 참고값): Worker B 내부 `acquireWorldLock` 호출 **2.80ms**, 부모의 `kill("SIGKILL")` 전송부터 새 Node 프로세스 기동·획득 완료까지 총 **46.73ms**.
- **`ADR0007-07` (획득 직후 자가 `SIGKILL`)**:
  - 획득 직후 정리 코드 없이 `SIGKILL`로 종료해도 커널이 즉시 잠금을 해제하며, 다음 프로세스가 stale 삭제 없이 동일 inode로 재획득 성공.

---

## 13. `FileJournal` 연결 검증

실제 `OS_WORLD_LOCK` 핸들을 `WorldOwnershipLease`로 변환해 기존 `@voxelmind/journal-store`의 `FileJournal`과 연결 검증했다(`JOURNAL-01`, `ADR0007-05`, `ADR0007-08`).

- **정상 흐름 (`PASS`)**: `acquireWorldLock()` → `toWorldOwnershipLease()` (`kind: "OS_WORLD_LOCK"`) → `new FileJournal(...)` → `journal.open()` → `register()` → `append()` → (열린 동안 `lock.release()` 차단 확인) → `journal.close()` → `lock.detachJournal()` → `lock.release()`.
- **경계 조건 검증**:
  - 해제된 OS 잠금 리스 → `FileJournal.open()` 거절(`JOURNAL_ERROR`).
  - 다른 세계의 OS 잠금 리스 → `FileJournal.open()` 거절(`FORBIDDEN`).
  - 보유 중 잠금 상실(강제 해제 및 커널 FD 손실 주입) → `ensureReadyForWrite()`의 `ownership.assertHeld()` 실패 → 후속 쓰기 차단(`JOURNAL_ERROR`) 및 `status === "STORE_UNCERTAIN"` 전이.
- **04-B에서 반드시 보완해야 할 기존 `FileJournal` 제품 경계 문제 (실측 도출)**:
  1. **`kind` 및 위조 리스 미검증**: 현재 `FileJournal.openInternal()`은 `canonicalWorldId`, `worldKey`, `assertHeld()`만 검사하며 `ownership.kind === "OS_WORLD_LOCK"` 강제나 비위조 런타임 브랜드(예: 비공개 심볼/팩토리 검증)를 확인하지 않는다. 따라서 단순 JS 객체나 `ISOLATED_TEST_LEASE`도 전달될 수 있다.
  2. **읽기 경로 `assertHeld()` 미호출**: `ensureReadyForRead()`는 `this.status === "READY"`만 확인하므로, 잠금 상실 직후 쓰기가 아직 발생하지 않은 상태에서 `read()`/`listUnfinished()`/`listQuarantined()`/`getCommitSeq()`가 호출되면 상실 사실을 즉시 탐지하지 못한다.
  3. **저널-잠금 해제 순서 결합 부재**: `WorldOwnershipLease` 계약 자체에는 저널이 열려 있는 동안 외부에서 `lock.release()`를 호출하는 것을 막는 detach/refcount 경계가 없다(PoC에서는 `attachJournal`/`detachJournal`로 보강).
  4. **디렉터리/파일 `uid` 소유권 미검사**: `packages/journal-store/src/paths.ts`의 `ensureSecureDirectory()`·`validateExistingRegularFile()`은 `(mode & 0o077) === 0`과 심볼릭 링크만 확인하고 `st.uid === process.geteuid()`는 확인하지 않는다.

---

## 14. 재시작 및 격리 보존 검증

실제 다중 OS 프로세스 경계에서 M2 03단계의 `FileJournal` 및 `recoverWorldOnRestart`와 직접 연결 검증했다(`RESTART-01`, `RESTART-02`).

1. **`RESTART-01` (`PASS` — 미완료 `WRITE_INTENT` 중 `SIGKILL` 재시작)**:
   - Service A: OS `flock` 획득 → `FileJournal.open()` → 작업 등록 → `startExecution` → `EXECUTING` → `WRITE_INTENT` 영속 커밋 → 부모가 `SIGKILL`.
   - Service B: 동일 세계 OS `flock` 재획득(stale 삭제 없음) → `FileJournal.open()` → `recoverWorldOnRestart()`.
   - 결과: `interruptedTaskIds = [taskId]`, `remainingUnfinishedTaskIds = []`, 마지막 이벤트 `toPhase = "INTERRUPTED"`, 자동 재실행(`EXECUTION_STARTED` 증가) **0회**, 자동 의도 재발행(`WRITE_INTENT` 증가) **0회**, `worldQuarantined = true`, 신규 `register()` 호출 **`WORLD_QUARANTINED` 거절**.
2. **`RESTART-02` (`PASS` — `UNKNOWN` 쓰기 후 정상 종결·OS 잠금 정상 해제 뒤 재기동)**:
   - Service A: `WRITE_INTENT` + `WRITE_RESULT(UNKNOWN)` + `PARTIAL` 종결 기록 → `journal.close()` → **OS `flock` 정상 해제** 후 종료.
   - Service B: 신규 OS `flock` 획득 → `FileJournal.open()` → `recoverWorldOnRestart()`.
   - 결과: `interruptedTaskIds = []`(작업 잠금 없음), OS 잠금 정상 재획득 완료에도 불구하고 `worldQuarantined = true` 유지 및 신규 `register()` **`WORLD_QUARANTINED` 거절**.

이로써 3계층 상태의 독립성이 실증되었다:

- **OS 배타 잠금** (커널 FD, 서비스 프로세스 수명) ≠ **작업 생명주기 잠금** (`BUSY`, 비종결 작업 존재 여부) ≠ **영속 세계 격리** (`WORLD_QUARANTINED`, 종결 증거 + 후속 재관찰 커밋 전까지 영구 유지).

---

## 15. 발견된 문제와 한계

1. **초기 `locks/` 디렉터리 동시 생성 `EEXIST` 경합 (PoC에서 발견·수정 완료)**: 두 서비스가 최초 기동 시 `locks/` 디렉터리를 동시에 `mkdir`하면 한쪽이 `EEXIST`를 받는다. `EEXIST` 시 심볼릭 링크·디렉터리·UID·`0700` 재검증 경로가 필수다.
2. **외부 `unlink` + 새 파일 교체에 대한 커널 `flock(2)`의 본질적 한계 (`EXTRA-03` 실측)**: `flock(2)`은 경로가 아니라 열린 inode에 걸린다. 외부 프로세스가 잠금 파일을 `unlink`하고 새 파일(새 inode)을 만들면, 기존 보유자는 `assertHeld({ verifyPathInode: true })`로 `PATH_INODE_REPLACED`를 탐지할 수 있으나 새 프로세스가 새 inode에 `flock`을 획득할 수 있다. 따라서 ① **정상 해제 시 잠금 파일 `unlink` 절대 금지** ② **`0700` 디렉터리·`0600` 파일 권한으로 동일 사용자 외 접근 차단** ③ **주기적/쓰기 전 path-inode 대조**가 필수 방어선이다.
3. **비-root 환경에서의 타 UID 파일 실측 제약 (`PATH-02`)**: 규칙상 `sudo`/시스템 변경을 금지하므로 실제 타 UID로 `chown`한 파일 생성 테스트는 수행하지 않았다. C 코드의 `fstat(fd).st_uid != expected_uid` 분기는 `debugAcquireWithExpectedUid`로 검증했으며, 실제 `acquire()`는 항상 `geteuid()`를 강제한다.
4. **현재 실행 환경의 `/mnt/c` 마운트 부재 (`FS-01`)**: 현재 환경 `/proc/self/mountinfo`에는 `9p`(`/usr/lib/wsl/drivers`)만 실존하고 `/mnt/c` `drvfs`는 마운트되어 있지 않다. `9p`는 실제 커널 `mountinfo` + fixture로, `drvfs`는 `parseMountInfoForPath` + `detectFilesystemType` fixture로 검증했다.
5. **빌드 도구 의존성**: 네이티브 C 바인딩 빌드에 C 컴파일러(`gcc`/`cc`)와 Node.js 헤더(`node_api.h`)가 필요하다(런타임 npm 의존성은 0개).
6. **기존 `FileJournal` 경계 보완 필요**: §13에 기록한 `OS_WORLD_LOCK` 브랜드 강제, 읽기 경로 `assertHeld()`, `uid` 검사 보완이 04-B에서 필요하다.
7. **실제 서비스 통합 미수행 (범위 외)**: 실제 `agent-core`, UDS IPC 서버/클라이언트, `STORE_UNCERTAIN` 시 서비스 안전 종료 오케스트레이션은 04-B 범위다.

---

## 16. 권장 제품 구현 방식 (M2 04-B 권고안)

1. **최종 권장 `flock` 바인딩 방식**: PoC에서 검증한 **최소 자체 Node-API v8 C 바인딩(외부 npm 런타임 의존성 0개)** 을 채택한다. `fs-ext` 등 레거시 NAN 패키지는 도입하지 않는다.
2. **네이티브 코드의 적절한 패키지 위치**:
   - 공개 계약(`WorldLockPort`, `WorldLockHandle`, `WorldOwnershipLease` 관련 공통 오류/타입)은 `@voxelmind/shared` 또는 `@voxelmind/journal-store` 공개 API 경계에 정합하게 둔다(기존 `WorldOwnershipLease`는 `@voxelmind/journal-store`에 위치).
   - 네이티브 Linux `flock` 구현체는 전용 어댑터 패키지 **`packages/world-lock`** (`@voxelmind/world-lock`, 내부 `native/world_lock.c` + `scripts/build-native.mjs` + `src/linux-flock.ts`)으로 분리하는 것을 권장한다.
   - 이유: `@voxelmind/journal-store`의 순수 JS 무의존성 특성을 유지하고, `@voxelmind/agent-core`는 `WorldLockPort` 추상 계약에만 의존하게 하며, 로컬 서비스 조립부(`apps/cli` 서비스 진입점)만 `@voxelmind/world-lock`을 주입하도록 깔끔하게 경계를 나눌 수 있다.
3. **Node.js 24 빌드 및 배포 방법**:
   - `NAPI_VERSION 8` 유지로 Node.js 24.x 전 마이너 버전 및 향후 Node LTS와 ABI 호환.
   - 모노레포 `pnpm build` 시 `@voxelmind/world-lock`의 `build` 스크립트가 `build/world_lock.node`를 생성하도록 구성(`tsconfig` + `build-native.mjs`, `turbo.json` `outputs: ["dist/**", "build/**"]`).
   - 향후 배포 시에는 플랫폼별 선택적 프리빌드(`linux-x64`, `linux-arm64`)와 소스 폴백 빌드 조합 검토.
4. **빌드 도구가 없는 환경의 처리**:
   - 제품 기동 시 프리빌드 바이너리가 없고 C 컴파일러/헤더도 없어 네이티브 애드온을 로드할 수 없는 경우, **절대 무잠금 또는 PID 파일·외부 헬퍼로 조용히 폴백하지 않고 명확한 오류로 기동을 중단(fail-closed)** 한다.
   - 보조적으로 Linux Abstract UDS 기반 `WorldLockPort` 구현을 실험/명시적 opt-in 어댑터로 검토할 수 있으나, 기본값은 반드시 커널 `flock(2)`이다.
5. **`WorldLockPort` 공개 계약 (권장 초안)**:
   - `acquire(input: { dataDir: string; canonicalWorldId: string }): Result<WorldLockHandle>`
   - `WorldLockHandle`: `canonicalWorldId`, `worldKey`, `lockPath`, `acquiredAt`, `isHeld()`, `assertHeld(opts?: { verifyPathInode?: boolean }): Result<true>`, `toOwnershipLease(): WorldOwnershipLease`, `release(): Result<true>` (raw `fd` 비노출).
6. **`WorldOwnershipLease`와의 결합**:
   - `@voxelmind/world-lock`이 발급한 `OS_WORLD_LOCK` 리스에 비공개 런타임 브랜드(예: `Symbol.for`가 아닌 검증 레지스트리 또는 `WeakSet`)를 부여하거나 `@voxelmind/journal-store`가 신뢰된 리스 팩토리/브랜드 검증을 수행하도록 결합한다.
7. **잠금 객체 수명 관리**:
   - 모듈 레벨 강참조 레지스트리(`ACTIVE_LOCK_HANDLES`)로 GC 조기 해제 원천 차단.
   - `FileJournal` 연결 수(refcount)가 0이 되기 전 `lock.release()` 호출을 거절해 저널 종료 전 잠금 해제를 방지.
   - 잠금 파일은 정상 해제 시에도 절대 `unlink`하지 않고 `<dataDir>/locks/<worldKey>.lock` inode를 유지.
8. **기존 `FileJournal`의 소유권 경계 보완 (04-B 필수 과제)**:
   - 기본(`production`) 모드에서 `ownership.kind === "OS_WORLD_LOCK"` 및 신뢰된 런타임 검증 통과를 필수화하고, `ISOLATED_TEST_LEASE`는 테스트 전용 옵션/엔트리포인트에서만 명시적 허용.
   - `ensureReadyForRead()`에도 `this.ownership.assertHeld()` 검사 추가(잠금 상실 시 즉시 `STORE_UNCERTAIN` 전환 및 stale 읽기 차단).
   - `ensureSecureDirectory()` / `validateExistingRegularFile()`에 `st.uid === process.geteuid()` 검사 및 동시 `mkdir` `EEXIST` 재검증 반영.
9. **서비스 초기화 순서 (ADR-0007 + M2_PLAN §4.2 정합)**:
   1. `worldId` 레지스트리 정규화 → `canonicalWorldId` / `worldKey` 확정
   2. 저장소 `dataDir` 및 런타임 디렉터리 파일시스템(`drvfs`/`9p` 거절)·권한(`0700`)·소유자(`euid`)·심볼릭 링크 검증
   3. **`WorldLockPort.acquire()`로 커널 `flock(2)` 배타 잠금 선행 획득**
   4. `FileJournal` 오픈·로그 재생·무결성 검사
   5. `recoverWorldOnRestart()` 실행(`INTERRUPTED` 영속 기록, 격리 원인 복원, 자동 재실행 0회)
   6. 사후 대조(`reconciliation`) 준비
   7. UDS IPC 서버(`service.sock`, `0600`) 바인딩 및 세션 토큰(`0600`) 발급 후 클라이언트 요청 수락 개시
10. **서비스 정상 종료 순서**:
    1. UDS 신규 요청 수락 중단 및 진행 중 작업 안전 정리/대기
    2. UDS 소켓 닫기 및 소켓/세션 토큰 파일 정리
    3. `FileJournal.close()` 완료 및 `detachJournal()`
    4. `WorldLockHandle.release()` (`flock(LOCK_UN)` + `close(fd)`, 잠금 파일은 `unlink` 금지)
11. **예기치 않은 잠금 상실 처리**:
    - 쓰기·읽기 직전 `assertHeld({ verifyPathInode: true })` 실패 시 즉시 `FileJournal`을 `STORE_UNCERTAIN`으로 전환해 추가 저널 쓰기 및 세계 쓰기 발행을 전면 차단하고, 서비스 프로세스는 진행 중 요청에 `JOURNAL_ERROR`를 반환한 뒤 안전 종료(safe exit)한다.
12. **UDS 서버와 잠금의 책임 분리**:
    - **세계 배타 소유권의 유일한 진실 원천(Source of Truth)은 `WorldLockPort` (`flock`)** 이다.
    - UDS 소켓 파일(`service.sock`)은 클라이언트 통신 채널일 뿐이며, 잠금을 획득한 서비스만 기존 stale 소켓 파일을 정리하고 새 UDS 서버를 바인딩한다. 잠금 획득에 실패한 프로세스는 기존 `service.sock`을 절대 삭제·덮어쓰기하지 않는다.
13. **향후 Windows 네이티브 지원 확장점**:
    - `WorldLockPort` 추상화 뒤에 플랫폼 어댑터를 분리한다. Linux/macOS는 POSIX `flock(2)` + `O_CLOEXEC`/`O_NOFOLLOW`, 향후 Windows 네이티브(비-WSL) 지원 시에는 `CreateFileW` + `LockFileEx(LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY)` 기반 Windows Node-API 구현을 동일 `WorldLockPort` 계약 뒤에 추가한다(기존 ADR-0007 §재검토 조건 2항과 일치).

---

## 17. M2 04-B 진입 가능 여부

**판정: 진입 가능 (`GO` — 조건 충족)**

- [ADR-0007](adr/0007-world-lock-and-service-ownership.md)이 채택한 **프로세스 수명 1:1 일치 직접 `flock(2)` 커널 잠금** 방식은 현재 WSL2 Ubuntu 24.04 (`ext4`) + Node.js `v24.13.1` 환경에서 외부 npm 런타임 의존성 없이 안정적으로 빌드·동작함이 실증되었다.
- 채택된 ADR-0001~0008의 설계를 대체하거나 폐기할 필요는 없다.
- M2 04-B 착수 시 §16의 권장 패키지 구조(`@voxelmind/world-lock`), `FileJournal` 소유권 경계 보완 4개 항목, 동시 `mkdir` `EEXIST` 재검증, UDS-잠금 책임 분리 원칙을 구현 범위에 그대로 반영하면 된다.
