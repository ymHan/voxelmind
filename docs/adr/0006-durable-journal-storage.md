# ADR-0006: 영속 저널 저장소 및 데이터 관리 (`Q-04`)

- 상태: 채택
- 작성일: 2026-12-15
- 검토일: 2026-12-15
- 채택 범위: M2 `@voxelmind/journal-store` 영속 `JournalPort` 파일 저널 포맷, 저장 위치, `drvfs` 거절, 손상·`fsync` 불명 처리, 보존·정리 정책 (`Q-04` 설계 기준선 확정; 제품 구현·검증은 M2 02~03·12단계)
- 연결: [ADR-0001](0001-monorepo-typescript.md), [ADR-0003](0003-single-process-execution.md), [ADR-0005](0005-durable-start-world-quarantine.md), [ADR-0007](0007-world-lock-and-service-ownership.md), [ADR-0008](0008-observation-and-closure-evidence.md), [REQUIREMENTS.md](../REQUIREMENTS.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md)

## 맥락

[ADR-0005](0005-durable-start-world-quarantine.md)와 [INTERFACES.md](../INTERFACES.md)는 `register` 멱등성, 단일 저장 조정자의 `sequence`·`revision` 발급, `startExecution`의 단일 원자 영속 커밋, `WRITE_INTENT` 선행 저장, 결과 누락·`UNKNOWN` 쓰기의 작업 종결·재시작 이후 세계 격리 유지, `releaseQuarantine`의 단일 원자 커밋을 요구한다.

실측 환경(Node.js `v24.13.1`, WSL2 Ubuntu `ext4`)에서 `node:sqlite`는 `ExperimentalWarning`을 출력하는 실험 기능이며, [ROADMAP.md](../ROADMAP.md) M2는 파일 기반 영속 저널과 `Q-04`(저장 위치·보존 기간·조회·삭제) 해소를 요구한다. M2 01-B 최종 검토에서 EOF 부분 기록과 완전한 마지막 레코드 손상의 엄밀한 분리, `fsync` 실패 시 커밋 결과 불명 처리, 향후 compaction 안전 절차를 보완해 채택한다.

## 채택된 결정

### 1. 패키지 경계 및 저장소 구조

- **신규 제품 패키지**: `packages/journal-store` (`@voxelmind/journal-store`, M2 02단계에서 생성).
  - 책임: 파일 기반 `JournalPort` 구현(`FileJournal`), 바이너리 레코드 인코딩/디코딩, `fsync`/디렉터리 동기화, 커밋 로그 재생, 영속 인덱스 재구축, 무결성 검증, 저장소 장애 상태 관리.
  - 제품 의존성: `@voxelmind/shared`만 허용 (Node.js 24 내장 `node:fs`, `node:crypto`만 사용, 외부 의존성 0개).
  - 테스트 개발 의존성: `@voxelmind/test-support`.
  - `@voxelmind/agent-core`는 `@voxelmind/shared`의 `JournalPort`에만 의존하며 구체 `FileJournal`을 직접 참조하지 않는다. 서비스 조립부만 `FileJournal`을 생성해 주입한다.
- **권위 있는 원본과 파생 인덱스**:
  - 정규화된 세계별 단일 append-only 파일 `world.journal`이 유일한 권위 있는 원본(Source of Truth)이다.
  - 메모리 인덱스(및 선택적 `world.index.cache.json`)는 전적으로 파생 데이터이며, 불일치 시 폐기하고 `world.journal`을 처음부터 재생해 재구축한다.

### 2. 저장 위치, 권한 및 `drvfs` 거절

- **기본 데이터 경로**: `VOXELMIND_DATA_DIR` > `${XDG_DATA_HOME}/voxelmind` > `~/.local/share/voxelmind` (디렉터리 `0700`, 파일 `0600`).
- **테스트 저장소 분리**: 자동 테스트는 반드시 `os.tmpdir()` 아래 테스트별 격리 임시 디렉터리(`mkdtemp`) 또는 `InMemoryJournal`을 사용한다.
- **WSL Ubuntu 우선 지원 및 `drvfs` 거절**: Linux 네이티브 파일시스템(`ext4` 등)을 우선 지원한다. 내구성과 POSIX `flock`·권한(`0700`/`0600`)이 검증되지 않은 Windows 마운트 파일시스템(`drvfs`/`9p`, 예: `/mnt/c/...`) 경로는 기동 시 파일시스템 유형을 검사해 **거절(`JOURNAL_ERROR`)** 한다.
- **경로 이탈 차단(`worldKey`)**: `worldId`·`taskId` 문자열을 파일 경로에 직접 쓰지 않고, 신뢰된 레지스트리가 정규화한 `canonicalWorldId`의 해시 `worldKey = "w-" + sha256(utf8(canonicalWorldId)).slice(0, 32)`만 디렉터리명으로 사용한다.

```text
<dataDir>/                          # mode 0700
  store.meta.json                   # mode 0600 (storeFormatVersion: 1)
  worlds/                           # mode 0700
    <worldKey>/                     # mode 0700 (w-<32 hex>)
      world.meta.json               # mode 0600 (canonicalWorldId, journalFormatVersion: 1, highWaterCommitSeq)
      world.journal                 # mode 0600 (유일한 권위 원본 append-only 로그)
      world.journal.tail-*.bak      # mode 0600 (물리적 미완료 꼬리 복구 시 원본 증거 보존)
      world.index.cache.json        # mode 0600 (선택적 파생 캐시; 불일치 시 폐기·재구축)
```

### 3. 바이너리 프레이밍 및 단일 커밋 규약

- **파일 헤더 (16B)**: `VMJ1` (4B) | `formatVersion = 1` (`uint16 BE`, 2B) | `flags = 0` (`uint16 BE`, 2B) | `reserved` (8B, `0x00`).
- **커밋 레코드 프레임**:
  - `recordMagic` (4B): `REC1` (`0x52 0x45 0x43 0x31`)
  - `recordVersion` (2B, `uint16 BE`): `1`
  - `recordType` (2B, `uint16 BE`): `1=REGISTER`, `2=APPEND`, `3=START_EXECUTION`, `4=RELEASE_QUARANTINE`, `5=CLOSURE_VERIFIED`
  - `payloadLength` (4B, `uint32 BE`): `1 <= payloadLength <= MAX_RECORD_BYTES (4 MiB)`
  - `payload` (`payloadLength` B): UTF-8 JSON 커밋 객체 (`commitSeq`, `recordedAt`, `worldId`, `taskId?`, `executionId?`, `expectedRevision?`, `resultingRevision?`, `eventSchemaVersion`, `events[]`)
  - `checksum` (32B): `SHA-256(recordMagic || recordVersion || recordType || payloadLength || payload)`
  - `trailer` (4B): `END1` (`0x45 0x4E 0x44 0x31`)
- **원자성**: `register`, `append`, `startExecution`, `releaseQuarantine`, `recordClosureVerified`는 각각 **단일 프레이밍 레코드 1개**로 기록하고 `fsync`가 성공한 뒤에만 메모리 인덱스를 갱신하고 성공을 반환한다. 두 파일을 차례로 저장하는 방식은 금지한다.
- **등록 입력 다이제스트**: 자연어 목표 원문은 저장하지 않고 정규화 UTF-8 JSON SHA-256 `inputDigest`만 저장한다.
- **재생 시 도메인 검증**: 로그 재생 시에도 `commitSeq` 단조 연속성(`1, 2, ...`), 작업별 `sequence`·`revision` 단조 증가, 허용 `TaskPhase` 전이, 일반 `append` 우회 금지를 모두 재검증한다.

### 4. 저널 손상 유형별 처리 규칙 (A~H)

복구·절단은 **배타적 세계 소유권(`WorldLock`, [ADR-0007](0007-world-lock-and-service-ownership.md))을 먼저 획득한 뒤**에만 수행한다. 명확히 물리적 미완료 꼬리임이 입증된 **A 유형만** 안전한 꼬리 복구를 허용하며, 손상과 미완료를 구분할 수 없는 모든 경우(B~G)는 **원본 파일을 수정·절단하지 않고 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`)로 전환**해 모든 신규 쓰기·작업을 차단한다.

| 유형                                                   | 현상                                                                                 | 판별 기준                                                                                                                                                                                                     | 기대 동작                                                                                                                                                                                                                                                 | 자동 절단 허용                         | M2 02~03단계 필수 테스트                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **A. 마지막 레코드 물리적 부분 기록**                  | 크래시로 파일 끝(EOF)에 레코드 일부만 기록됨                                         | `lastValidOffset` 이후 잔여 바이트가 유효 접두(`REC1` 부분/전체, 유효 `recordVersion=1`, 유효 `recordType`, `1 <= payloadLength <= 4MiB`)이며 전체 프레임 길이(`12 + payloadLength + 36`)보다 **엄격히 짧음** | ① 배타 소유권 확인 ② 원본 꼬리 바이트를 `world.journal.tail-<utc>.bak`(0600)으로 저장+`fsync`+디렉터리 `fsync` ③ `ftruncate(lastValidOffset)` + `fsync` + 디렉터리 `fsync` ④ 감사 로그 기록. **②~③ 중 어느 하나라도 실패하면 즉시 `READ_ONLY_CORRUPTED`** | **예** (증거 백업·배타 잠금 선행 필수) | 1B~헤더 중간·페이로드 중간·체크섬 중간·`END1` 직전 절단 각각 테스트 + 백업 파일 보존 확인        |
| **B. 완전한 마지막 레코드 체크섬 불일치**              | 파일 끝이지만 전체 프레임 길이 이상 존재하며 `SHA-256` 불일치                        | `remaining >= fullFrameSize`이고 `SHA-256` 불일치 (이미 커밋된 `WRITE_INTENT`/`UNKNOWN`의 디스크 비트 손상 가능)                                                                                              | **자동 제거 절대 금지.** 원본 보존, 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`) 전환, 신규 작업·실행·격리 해제 전면 차단                                                                                                                                  | **아니오**                             | 마지막 `WRITE_INTENT`·`UNKNOWN` 레코드 1비트 변조 후 재오픈 시 격리 미해제·`JOURNAL_ERROR` 확인  |
| **C. 파일 중간 레코드 손상**                           | 유효 레코드 뒤 또 다른 바이트가 이어지는 중간 구간 손상                              | EOF가 아닌 오프셋에서 체크섬·JSON·구조 불일치                                                                                                                                                                 | **자동 수정 금지.** 원본 보존, 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`)                                                                                                                                                                                | **아니오**                             | 3개 레코드 중 2번째 레코드 1비트 변조 시 `JOURNAL_ERROR` 및 쓰기 차단                            |
| **D. 비정상 레코드 길이**                              | `payloadLength === 0` 또는 `payloadLength > 4 MiB`                                   | 헤더 파싱 시 길이 범위 위반                                                                                                                                                                                   | 손상과 미완료 구분 불가 → 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`)                                                                                                                                                                                     | **아니오**                             | `payloadLength = 0` 및 `4 MiB + 1` 주입 시 거절                                                  |
| **E. 잘못된 시작(`REC1`) 또는 종료(`END1`) 마커**      | 시작 매직 불일치 또는 전체 길이 도달 후 `END1` 불일치                                | `lastValidOffset`에서 `REC1` 접두와 불일치하거나, `remaining >= fullFrameSize`인데 `trailer !== END1`                                                                                                         | 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`), 원본 보존                                                                                                                                                                                                    | **아니오**                             | 매직 `BAD1`, 트레일러 `BAD1` 주입 시 자동 절단 없이 `JOURNAL_ERROR`                              |
| **F. `commitSeq`·`sequence`·`revision` 불연속**        | 체크섬은 맞으나 번호 건너뜀·중복·역전·불법 상태 전이                                 | 재생 중 상태 머신·단조 증가 불변식 위반                                                                                                                                                                       | 논리적 로그 손상 → 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`)                                                                                                                                                                                            | **아니오**                             | `commitSeq` 누락, `revision` 역전, 불법 `TaskPhase` 전이 레코드 주입 시 `JOURNAL_ERROR`          |
| **G. 알 수 없는 파일·레코드·스키마 버전**              | `formatVersion !== 1`, `recordVersion !== 1`, 미지 `recordType`/`eventSchemaVersion` | 버전 필드 미지원 값                                                                                                                                                                                           | 상위 버전 데이터 파괴 방지 → 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`)                                                                                                                                                                                  | **아니오**                             | `formatVersion=2`, `recordVersion=2`, 미지 `recordType=99` 주입 시 거절                          |
| **H. 이전 유효 커밋 경계로 잘려나간 파일 (외부 롤백)** | 외부 도구·스냅샷 복원·쓰기 캐시 소실로 마지막 유효 레코드 전체가 사라짐              | **단일 파일 자체만으로는 탐지 불가(보장 한계).** 단, `world.meta.json`의 `highWaterCommitSeq` 또는 파생 캐시가 현재 EOF `commitSeq`보다 크면 회귀 탐지                                                        | 회귀 탐지 시 즉시 `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`). 누락·빈 파일을 근거 없이 안전한 초기 상태로 간주하지 않음                                                                                                                                       | **아니오**                             | `world.meta.json`의 `highWaterCommitSeq`보다 짧은 저널 파일 오픈 시 회귀 탐지 및 `JOURNAL_ERROR` |

> **단일 파일 보장 한계 명시**: 외부 주체가 `world.journal`과 `world.meta.json`을 동시에 이전 시점으로 되돌리거나 호스트 가상 디스크 쓰기 캐시(예: WSL2 VHDX / 호스트 OS 캐시)가 `fsync` 이후에도 플러시를 유실한 경우, 단일 로컬 파일만으로 완전 소실된 마지막 커밋을 100% 탐지할 수는 없다. 이 한계를 문서에 명시하고, 조금이라도 메타데이터 회귀가 보이면 안전한 초기 상태가 아니라 손상으로 판정한다.

### 5. `fsync` 실패 및 커밋 결과 불명 처리 정책

POSIX/Linux 커널에서 `fsync`/`fdatasync` 실패는 데이터가 디스크에 기록되지 않았음을 보장하지 않는다. 따라서 7개 장애 지점을 엄격히 구분한다.

| 장애 지점                                                | 디스크 상태                                          | 메모리 인덱스 | 저장소 상태 전이 및 필수 조치                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ---------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 쓰기 시작 전 실패 (검증·직렬화·FD 미오픈)             | 확정 미기록                                          | 변경 없음     | 정상 유지, 해당 오류 반환                                                                                                                                                                                                                                                                                                  |
| 2. 일부 바이트 기록 후 `write` 실패 (`EIO`, short write) | 부분 꼬리 잔존 가능                                  | **갱신 금지** | **`STORE_UNCERTAIN` 전환**: 신규 쓰기·실행 발행 즉시 중단, `JOURNAL_ERROR` 반환, 동일 `sequence`/`revision` 재발급 금지 → 안전 재개방·로그 재생으로 확정                                                                                                                                                                   |
| 3. 레코드 전체 기록 후 `fsync`/`fdatasync` 실패          | **커밋 여부 불명** (기록됐을 수도/안 됐을 수도 있음) | **갱신 금지** | **절대 미커밋으로 단정 금지.** **`STORE_UNCERTAIN` 전환**: 신규 쓰기·실행 발행 중단, 성공 응답 금지(`JOURNAL_ERROR`), 무조건적 레코드 재추가 금지(동일 `sequence`/`revision` 재발급 금지) → FD 재오픈·로그 전체 재생·멱등성 키(`requestId`/`eventId`/`approvalId`) 대조. 재생 불가·손상 시 `READ_ONLY_CORRUPTED` 격리 유지 |
| 4. `fsync` 성공 후 메모리 반영 전 프로세스 종료          | 커밋 완료                                            | 프로세스 종료 | 재시작 시 로그 재생으로 정상 복원; 클라이언트 멱등 재요청으로 결과 복구                                                                                                                                                                                                                                                    |
| 5. 메모리 반영 후 응답 유실                              | 커밋 완료                                            | 반영 완료     | 클라이언트 동일 `requestId`/`eventId`/`execute(taskId, approvalId)` 재요청으로 기존 결과 반환                                                                                                                                                                                                                              |
| 6. 디스크 공간 부족 (`ENOSPC`)                           | 부분 기록 또는 미기록 가능                           | **갱신 금지** | **`STORE_UNCERTAIN` 전환**: 신규 쓰기·실행 발행 즉시 중단, `JOURNAL_ERROR` 반환, 공간 확보 후 안전 재개방·재생                                                                                                                                                                                                             |
| 7. 신규 파일·디렉터리 `dirFd` `fsync` 실패               | 엔트리 내구성 미확보                                 | **갱신 금지** | 성공 응답 금지, **`STORE_UNCERTAIN` 전환**, 재개방·메타데이터 무결성 재확인                                                                                                                                                                                                                                                |

### 6. 보존·조회·삭제 정책 및 향후 Compaction 원칙 (`Q-04` 확정)

- **조회 방식**: 클라이언트는 로컬 작업 서비스 API(`get`, 향후 저널 진단 조회 명령)로만 조회하며 저널 파일을 직접 열거나 수정하지 않는다.
- **보존 기간 기본값**: 격리 원인·미확인 쓰기가 없는 정상 종결 작업(`COMPLETED`, `CANCELLED`, `REJECTED`, `EXPIRED`, `NEEDS_INPUT`)은 **30일** 경과 후 명시적 정리 명령(`voxelmind journal prune`)의 정리 후보로 분류한다. 자동 백그라운드 영구 삭제는 금지한다.
- **영구 보존 제외 대상 (필수)**:
  - 미완료 작업(`CREATED`~`CANCELLING`)
  - 결과 누락 `WRITE_INTENT`
  - `UNKNOWN` 쓰기 및 관련 `WRITE_RESULT`
  - 활성 세계 격리 원인(`QUARANTINED`)
  - 격리 해제에 필요한 `CLOSED` 종결 증거 및 재관찰 기록
  - 복구·대조에 필요한 원본 작업 및 `ownershipEvidence`
- **향후 Compaction 안전 절차 (이번 단계 미구현)**:
  - append-only 단일 파일의 중간 레코드를 인플레이스 삭제하는 방식은 **절대 금지**한다.
  - 명시적 정리(Compaction)를 구현할 때는 반드시 배타 `WorldLock` 보유 상태에서 ① 새 파일 `world.journal.compact.tmp` 생성 ② 영구 제외 대상 + 보존 기간(30일) 내 작업 + 유지 대상 멱등성 키의 전체 이벤트와 연속 `commitSeq`/`sequence`/`revision` 무결성 검증 기록 ③ `fsync(tmpFd)` ④ 구 파일 백업 또는 원자적 `rename(tmp, world.journal)` ⑤ 부모 디렉터리 `fsync(dirFd)` 순서를 따른다.
  - 교체 중 크래시 시 `rename` 전이면 구 `world.journal`이 무손상 유지되고 `.compact.tmp`는 폐기; `rename` 후이면 신 `world.journal`이 완전한 권위 원본이 된다.
- **민감정보 제외**: API 키·토큰·자격정보·공급자 원문·자연어 목표 원문은 저널·로그에 기록하지 않는다.

## 결정 근거

1. [ROADMAP.md](../ROADMAP.md) M2의 파일 저널·`Q-04` 요구와 [ADR-0005](0005-durable-start-world-quarantine.md)의 단일 영속 커밋·로그 재생 원칙에 정확히 부합한다.
2. `node:sqlite`의 실험 경고 및 네이티브 컴파일러 의존성 없이 Node.js 24 표준 모듈만으로 0 의존성 구현이 가능하다.
3. 손상 유형 A~H와 `fsync` 불명 7개 지점을 명시적으로 분리해, 장애 시 기존 `WRITE_INTENT`/`UNKNOWN` 격리 원인이 실수로 삭제되거나 `sequence`/`revision`이 중복 발급되는 치명 결함을 구조적으로 차단한다.

## 검토한 대안

- **로컬 SQLite (`node:sqlite` / `better-sqlite3`)**: `node:sqlite`는 Node 24.13.1에서 `ExperimentalWarning`(Stability 1.1)이며, `better-sqlite3`는 네이티브 빌드를 추가한다. 대규모 이력 병목이 실제로 측정되고 `node:sqlite`가 LTS Stable로 승격되면 `JournalPort` 뒤에서 재검토한다.
- **작업별 분할 JSON + rename**: 승인 소비·실행 시작·격리 해제의 교차 파일 원자성을 충족할 수 없어 기각.

## 주요 불변조건

1. `world.journal`이 유일한 권위 원본이며 모든 커밋은 단일 프레이밍 레코드 + `fsync` 성공 후에만 반환한다.
2. 완전한 마지막 레코드의 체크섬 불일치(B)와 중간 손상(C)은 절대 자동 절단·수정하지 않으며 즉시 `READ_ONLY_CORRUPTED`로 격리한다.
3. `fsync` 실패는 무조건 미커밋이 아니라 `STORE_UNCERTAIN`으로 처리하며, 재개방·재생 확정 전까지 쓰기·발행·번호 재발급을 금지한다.
4. `drvfs` 경로 저장 및 `worldId`/`taskId`의 경로 직접 삽입을 금지한다.
5. 미완료·격리·복구 증거 기록은 보존 기간이 지나도 정리 대상에서 영구 제외한다.

## 장점 / 비용 및 단점

- **장점**: 외부 의존성 0개, 단일 레코드 원자성, 바이트 단위 장애 주입 테스트 용이, `Q-04` 전 항목 명확화.
- **비용 및 단점**: 바이너리 프레이밍·재생·`STORE_UNCERTAIN` 복구 및 향후 compaction을 직접 구현·테스트해야 하며, 수만 건 이상 대규모 조회는 SQLite 대비 불리하다.

## 실패 시 처리

- 손상 유형 B~H 및 꼬리 복구 자체 실패: `READ_ONLY_CORRUPTED`(`JOURNAL_ERROR`), 원본 보존, 모든 신규 작업·실행 차단.
- `write` 부분 실패·`fsync` 실패·`ENOSPC`·디렉터리 `fsync` 실패: `STORE_UNCERTAIN`, 쓰기/발행 중단, 안전 재개방·재생·멱등성 키 대조.
- 체크섬은 우발적 손상 검출용이며 암호학적 출처 증명이나 로컬 관리자 변조 방지를 보장하지 않는다.

## 기존 ADR과의 관계

- [ADR-0001](0001-monorepo-typescript.md) 모노레포·공개 API 경계 준수(`@voxelmind/journal-store` → `@voxelmind/shared`).
- [ADR-0003](0003-single-process-execution.md) 단일 서비스의 단일 저장 조정자 소유권 구체화.
- [ADR-0005](0005-durable-start-world-quarantine.md) 단일 영속 시작 커밋·`WRITE_INTENT`·종결 후 격리 유지 구현 기준 확정.

## 후속 구현 단계 및 필수 검증 증거

- **M2 02단계**: `@voxelmind/journal-store` 패키지 구현 — 기존 `JOURNAL_PORT_CONFORMANCE_CASES` 전원 통과 + 손상 유형 A~H 표의 모든 테스트 + `fsync` 실패/`STORE_UNCERTAIN` 재개방·재생 테스트 + `drvfs`·경로 이탈 차단 테스트.
- **M2 03단계**: 재시작 대조, 종결 작업 격리 복원, [ADR-0008](0008-observation-and-closure-evidence.md) 종결·관찰 증거 결합 `releaseQuarantine`, 보존 제외 검증.
- **M2 12단계**: 모의 환경 `AT-01~11` 전체 통과 및 `docs/M2_VERIFICATION.md` 기록으로 `Q-04` 구현 검증 완료.

## 재검토 조건

1. 단일 세계 저널 재생 시간이 운영 병목으로 측정되고 Node.js LTS에서 `node:sqlite`가 Stable로 승격될 때.
2. Windows 네이티브(비-WSL) 직접 지원이 필요해질 때 저장 경로(`%LOCALAPPDATA%`) 및 동기화 의미 재검토.
