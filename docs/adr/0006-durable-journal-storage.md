# ADR-0006: 영속 저널 저장소 및 데이터 관리

- 상태: 제안
- 작성일: 2026-12-15
- 검토일: 미정 (사용자·설계 검토 대기)
- 적용 범위: M2 로컬 작업 서비스의 영속 `JournalPort`, 데이터 저장 위치, 보존·삭제 정책 및 `Q-04` 해소 후보
- 연결: [ADR-0003](0003-single-process-execution.md), [ADR-0005](0005-durable-start-world-quarantine.md), [REQUIREMENTS.md](../REQUIREMENTS.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md)

## 상태

**제안 (Proposed)** — `docs/REQUIREMENTS.md`의 `Q-04`를 해소하기 위한 설계 초안이다. 채택 전까지 `Q-04`는 미결정 상태로 유지하며, 실제 제품 구현과 저장 파일 생성은 M2 02단계 이후에 진행한다.

## 맥락

[ADR-0005](0005-durable-start-world-quarantine.md)와 [INTERFACES.md](../INTERFACES.md)는 다음 영속성 조건을 강제한다.

- `register`의 `principalId + requestId + kind + inputDigest` 결합 저장 및 응답 유실 후 재조회
- 단일 저장 조정자에 의한 작업별 `sequence`·`revision` 단조 발급 및 `expectedRevision` 검증
- `startExecution`의 승인 소비·`executionId`·`EXECUTION_STARTED`·`REVALIDATING` 단일 원자 영속 커밋
- `WRITE_INTENT`의 쓰기 전 영속 저장과 결과 누락·`UNKNOWN` 쓰기의 작업 종결/재시작 이후 세계 격리 유지
- `releaseQuarantine`의 전체 종결 증거·재관찰·격리 해제 단일 영속 커밋
- 크래시 시 불완전 레코드 배제, 손상 감지 시 읽기 전용 전환, 미완료·격리 기록의 자동 삭제 제외

또한 [ROADMAP.md](../ROADMAP.md) M2는 “`Q-04`를 해소하고 파일 저널의 쓰기 전 기록·재시작 처리를 검증한다”고 명시하고 있으며, 현재 개발 런타임은 Linux(WSL2 Ubuntu, `ext4`) 위 Node.js `v24.13.1`, TypeScript `6.0.3`, pnpm `12.21.0`이다. 실측 결과 Node.js `v24.13.1` 내장 `node:sqlite`는 존재하나 실행 시 `ExperimentalWarning: SQLite is an experimental feature and might change at any time` 경고를 출력한다.

## 결정 제안

### 1. 저장 방식: 세계별 단일 append-only 프레이밍 파일 저널

1. **유일한 권위 원본(Source of Truth)**: 정규화된 세계마다 단일 append-only 파일 `world.journal`을 둔다. 메모리 인덱스와 선택적 인덱스 캐시 파일은 전적으로 파생 상태이며, 불일치 시 언제든 `world.journal`을 처음부터 재생해 재구축한다.
2. **단일 레코드 원자 커밋**: `register`, `append`, `startExecution`, `releaseQuarantine` 각각을 **단일 프레이밍 레코드 1개**로 직렬화해 `world.journal` 끝에 순차 기록하고 `fsync`(또는 `fdatasync`)가 성공한 뒤에만 메모리 상태를 갱신하고 성공을 반환한다. 두 개의 독립 파일을 차례로 갱신하는 방식은 금지한다.
3. **외부 의존성 0개**: Node.js 24 내장 `node:fs`와 `node:crypto`만 사용한다.

### 2. 저장 위치 및 디렉터리 구조 (권장 기본값 — 제안)

- **기본 데이터 루트**: `VOXELMIND_DATA_DIR` > `${XDG_DATA_HOME}/voxelmind` > `~/.local/share/voxelmind` (권한 `0700`).
- **개발·테스트 분리**: 테스트는 `os.tmpdir()` 아래 테스트별 격리 임시 디렉터리(`mkdtemp`) 또는 `InMemoryJournal`을 사용하며 기본 사용자 데이터 경로를 읽거나 쓰지 않는다.
- **WSL 파일시스템 제약**: Windows 마운트(`/mnt/c/...`, `drvfs`/`9p`)는 POSIX `fsync` 내구성·`0700`/`0600` 권한·커널 잠금 보장이 불완전하므로, Linux 네이티브 파일시스템(`ext4`, 홈 디렉터리)을 기본으로 강제 권장한다. `drvfs` 경로가 감지되면 경고를 출력하거나 안전 설정에서 거절하는 정책을 M2 02단계에서 확정한다.
- **경로 이탈 방지(`worldKey`)**: `worldId` 문자열을 경로에 직접 쓰지 않는다. 신뢰된 설정으로 정규화된 `canonicalWorldId`의 SHA-256 해시 접두어(`w-<sha256(utf8(canonicalWorldId)).slice(0, 32)>`)를 디렉터리 이름으로 사용한다. `taskId`도 파일명이나 경로 조각으로 직접 사용하지 않는다.

```text
<dataDir>/                          # mode 0700 (사용자 전용)
  store.meta.json                   # mode 0600 (포맷 버전, 생성 시각)
  worlds/                           # mode 0700
    <worldKey>/                     # mode 0700 (w-<32 hex>)
      world.meta.json               # mode 0600 (canonicalWorldId, formatVersion)
      world.journal                 # mode 0600 (유일한 권위 원본 append-only 로그)
      world.index.cache.json        # mode 0600 (선택적 파생 캐시; 손상/불일치 시 폐기·재구축)
```

### 3. 바이너리 프레이밍 및 체크섬 규약

- **파일 헤더 (16바이트)**:
  - `fileMagic` (4B): ASCII `VMJ1` (`0x56 0x4D 0x4A 0x31`)
  - `formatVersion` (2B, `uint16 BE`): `1`
  - `flags` (2B, `uint16 BE`): `0`
  - `reserved` (8B): `0x00` 채움
- **커밋 레코드 프레임**:
  - `recordMagic` (4B): ASCII `REC1` (`0x52 0x45 0x43 0x31`)
  - `recordVersion` (2B, `uint16 BE`): `1`
  - `recordType` (2B, `uint16 BE`): `1=REGISTER`, `2=APPEND`, `3=START_EXECUTION`, `4=RELEASE_QUARANTINE`
  - `payloadLength` (4B, `uint32 BE`): UTF-8 JSON 페이로드 바이트 길이. 상한 `MAX_RECORD_BYTES = 4 * 1024 * 1024` (4 MiB)
  - `payload` (`payloadLength` B): UTF-8 JSON 커밋 객체 (`commitSeq`, `recordedAt`, `worldId`, `taskId?`, `executionId?`, `expectedRevision?`, `resultingRevision?`, `events[]` 등)
  - `checksum` (32B): `SHA-256(recordMagic || recordVersion || recordType || payloadLength || payload)`
  - `trailer` (4B): ASCII `END1` (`0x45 0x4E 0x44 0x31`)
- **동기화(fsync) 규칙**:
  - 신규 파일/디렉터리 생성 시: 파일 쓰기 → `fsync(fileFd)` → 부모 디렉터리 `fsync(dirFd)`.
  - 일반 커밋 시: 단일 버퍼 `write` → `fdatasync(journalFd)`(또는 `fsync`) 완료 후 메모리 인덱스 갱신 및 성공 반환.

### 4. 단일 저장 조정자 및 등록 입력 다이제스트

- 세계별 단일 저장 조정자(직렬화 큐)만 `commitSeq`, 작업별 `sequence`, `revision`을 단조 발급한다.
- `register`는 자연어 목표 원문을 추가 저장하지 않고, 아래 명시적 필드 순서의 정규화 UTF-8 JSON SHA-256 `inputDigest`를 기록한다.
  - `BUILD`: `{ v: 1, kind: "BUILD", worldId: canonicalWorldId, region, goal, ...(sourceTaskId ? { sourceTaskId } : {}) }`
  - `RECOVERY`: `{ v: 1, kind: "RECOVERY", sourceTaskId }`
- `append`의 `eventId` 멱등성은 `{ schemaVersion, at, kind, payload }` 정규화 JSON SHA-256으로 비교한다.

### 5. 보존·조회·삭제 정책 (권장 기본값 — 제안)

- **보존 기간 기본값(제안)**: 격리 원인·미확인 쓰기가 없는 정상 종결 작업(`COMPLETED`, `CANCELLED`, `REJECTED`, `EXPIRED`, `NEEDS_INPUT`)은 **30일** 이후 명시적 정리 명령(`voxelmind journal prune`) 대상 후보로 분류한다. 자동 백그라운드 영구 삭제는 초기 비활성한다.
- **삭제 영구 제외 대상 (필수)**:
  - 미완료 작업(`CREATED`~`CANCELLING`)
  - 결과가 누락된 `WRITE_INTENT`
  - `UNKNOWN` 쓰기 및 관련 `WRITE_RESULT`
  - 활성 세계 격리 원인(`QUARANTINED`)
  - 격리 해제에 필요한 `CLOSED` 종결 증거 및 재관찰 기록
  - 진행 중인 복구·대조에 필요한 원본 작업 및 `ownershipEvidence`
- **민감정보 제외**: API 키·토큰·자격정보·공급자 원문 응답·자연어 목표 원문은 저널과 로그에 저장하지 않는다.
- **조회 및 백업**: 조회는 로컬 서비스 API(`get`, 향후 저널 진단 명령)를 통해서만 수행하며 클라이언트가 저널 파일을 직접 수정하지 않는다. `world.journal`은 단일 파일 복사(서비스 중지 또는 유효 오프셋 스냅샷)로 백업 가능하며, `world.meta.json`의 `formatVersion`으로 향후 마이그레이션 경로를 구분한다.

## 근거

1. [ROADMAP.md](../ROADMAP.md) M2의 “파일 저널” 요구와 [ARCHITECTURE.md](../ARCHITECTURE.md) §5의 “프레이밍·체크섬·동기화” 설계를 그대로 충족한다.
2. 단일 커밋이 단일 레코드 쓰기 + `fsync`로 완결되므로, 승인 소비와 `EXECUTION_STARTED` 사이 또는 격리 해제와 증거 기록 사이의 부분 커밋이 구조적으로 발생하지 않는다.
3. Node.js 24 표준 모듈(`node:fs`, `node:crypto`)만 사용해 네이티브 컴파일러(`node-gyp`)나 `node:sqlite`의 실험적 API 변경 위험을 피한다.
4. 크래시 주입(레코드 끝 절단, 중간 바이트 변조, `fsync` 실패)을 테스트에서 결정론적으로 재현할 수 있다.

## 검토한 대안

| 평가 기준                    | A. append-only 프레이밍 파일 저널 (권장)                                         | B. 로컬 SQLite (`node:sqlite` / `better-sqlite3`)                                           | C. 작업별 분할 JSON + rename                        |
| ---------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 원자적 실행 시작 커밋        | 단일 레코드 + `fsync`로 충족                                                     | 트랜잭션(`BEGIN IMMEDIATE`)으로 충족                                                        | **미충족** (다중 파일 rename 간 부분 커밋 가능)     |
| `fsync` / 내구성             | 레코드별 `fsync` + 디렉터리 `fsync` 명시 제어                                    | `PRAGMA synchronous=FULL` + WAL 제어                                                        | 파일별 rename+dir fsync 필요, 교차 파일 원자성 불가 |
| 프로세스 종료·전원 장애      | 커밋 전 미반영, 끝부분 불완전 레코드 배제 (하드웨어 쓰기 캐시·`drvfs` 제약 명시) | WAL 기반 복구 우수 (동일 하드웨어·`drvfs` 제약)                                             | 두 파일 사이 종료 시 승인/실행 불일치               |
| 불완전 레코드 검출           | 길이·`REC1`/`END1`·SHA-256으로 결정론 검출                                       | 내부 페이지 체크섬/WAL (블랙박스)                                                           | JSON 파싱 실패로만 검출, 교차 파일 누락 미검출      |
| 손상 기록 처리               | 끝부분 미커밋 절단 / 중간 손상 시 즉시 읽기 전용                                 | `PRAGMA integrity_check` 필요                                                               | 일부 파일만 손상돼도 교차 일관성 붕괴               |
| `sequence`·`revision`·멱등성 | 단일 저장 조정자 + 재생 인덱스로 정확 제어                                       | UNIQUE 제약 + 트랜잭션                                                                      | 파일 분산으로 조정 복잡                             |
| 세계별 미완료·격리 조회      | 세계 단일 파일 재생으로 `O(E)` 복원                                              | SQL 인덱스 `O(log N)`                                                                       | 디렉터리 전체 스캔 필요                             |
| 보존·삭제(Compaction)        | 새 파일 작성 → `fsync` → 원자 `rename`으로 필터링 압축                           | `DELETE` + `VACUUM`                                                                         | 파일 단위 삭제는 쉬우나 참조 무결성 취약            |
| 테스트 가능성                | 바이트 단위 장애 주입 매우 용이                                                  | WAL 내부 상태 주입 어려움                                                                   | 다중 파일 경합 복잡                                 |
| Node 24·TS·WSL 호환성        | 표준 API, 경고 없음, ext4 완벽 호환                                              | `node:sqlite`는 `ExperimentalWarning`(Stability 1.1); `better-sqlite3`는 네이티브 빌드 필요 | 표준 API                                            |
| 외부 의존성 / 유지보수       | **0개** / 포맷 단순·명확                                                         | 0개(실험적) 또는 네이티브 1개 / 스키마·마이그레이션 관리                                    | 0개 / 다중 파일 정합성 유지 비용 큼                 |

## 장점

- 채택된 ADR-0005 및 로드맵의 파일 저널 방향과 완전히 일치한다.
- 외부 의존성과 실험적 런타임 경고 없이 Node.js 24에서 즉시 구현·검증할 수 있다.
- 커밋 경계, 체크섬 범위, 끝부분 불완전 레코드, 중간 손상 처리가 투명해 AT-09~11 장애 주입 테스트가 명확하다.

## 비용 및 단점

- SQLite 대비 복합 쿼리나 대규모(수만 건 이상) 이력 조회 성능이 떨어지며, 주기적 압축(compaction) 구현이 필요하다.
- 저널 프레이밍·파서·인덱스 재구축 로직을 직접 구현하고 철저히 테스트해야 한다.

## 실패 시 동작

- **커밋 전 쓰기/`fsync` 실패**: 메모리 인덱스를 갱신하지 않고 `JOURNAL_ERROR` 반환. 파일 끝에 부분 바이트가 남았다면 마지막 유효 오프셋으로 복구하거나 재시작 시 배제한다.
- **커밋 후 응답 유실**: `world.journal`에는 커밋 완료. 클라이언트가 동일 `requestId`, `eventId`, 또는 `execute(taskId, approvalId)`로 재요청하면 저장된 결과를 그대로 반환한다.
- **파일 끝(EOF) 불완전 레코드**: 재시작 재생 시 `REC1`·길이·`SHA-256`·`END1` 불일치가 파일 마지막 미완성 꼬리(tail)에서만 발생하면 미커밋 크래시 잔여물로 판정하고 재생에서 배제한다(안전 백업 후 마지막 유효 오프셋으로 `ftruncate` + `fsync`).
- **파일 중간 손상**: 유효 레코드 뒤가 아닌 파일 중간의 체크섬 불일치, `commitSeq`/`sequence`/`revision` 불연속, 스키마 검증 실패 시 자동 절단·수정을 금지하고 해당 세계를 즉시 **읽기 전용(`JOURNAL_ERROR`)**으로 격리해 모든 신규 작업과 실행을 차단한다.

## 보안 및 내구성 영향

- **체크섬의 한계 명시**: 레코드 SHA-256 체크섬은 **우발적 파일 손상과 부분 쓰기 검출**에만 사용하며, 데이터 출처 증명이나 동일 호스트 관리자 권한의 악의적 변조 방지를 보장하지 않는다.
- **전원 장애 한계 명시**: POSIX `fsync`/`fdatasync`는 OS 페이지 캐시 플러시를 요청하지만, 가상 디스크/호스트 쓰기 캐시(예: WSL2 VHDX, Windows 호스트 캐시) 정책에 따라 실제 물리 디스크 내구성은 호스트 저장소 설정에 종속된다.
- 디렉터리 `0700`·파일 `0600` 권한과 `worldKey` 해시 매핑으로 타 사용자 접근과 경로 이탈(`../`)을 차단한다.

## 기존 ADR과의 관계

- [ADR-0001](0001-monorepo-typescript.md): TypeScript·Node 24 모노레포 기준선 유지, 외부 네이티브 의존성 없음.
- [ADR-0003](0003-single-process-execution.md): 단일 로컬 작업 서비스가 세계별 단일 저장 조정자를 소유.
- [ADR-0005](0005-durable-start-world-quarantine.md): 단일 영속 시작 커밋, `WRITE_INTENT` 선행 저장, 종결 후 세계 격리 유지, 로그 기반 인덱스 재구축을 구체화.

## 재검토 조건

1. 단일 세계 이력이 수만 건을 넘어 재시작 로그 재생 시간이 유의미한 병목으로 측정될 때.
2. Node.js LTS에서 `node:sqlite`가 Stable(비실험)로 승격되고 복합 조회·압축 요구가 커질 때(`JournalPort` 구현 교체로 대응 가능).
3. Windows 네이티브(비-WSL) 환경의 직접 실행을 정식 지원할 때 저장 경로(`%LOCALAPPDATA%`)와 파일 동기화 의미를 재검증한다.

## 검증 방법

- M2 02단계에서 `@voxelmind/test-support`의 기존 `JOURNAL_PORT_CONFORMANCE_CASES`를 파일 기반 `JournalPort`에 동일하게 적용한다.
- 추가 내구성 테스트: ① 레코드 끝 부분 쓰기(1B~N-1B 절단) 후 재시작 배제 ② 중간 바이트 1비트 변조 시 읽기 전용(`JOURNAL_ERROR`) 전환 ③ 커밋 전/후 강제 중단 시 승인 소비·실행 기록 원자성(`AT-09`) ④ `WRITE_INTENT` 후 `WRITE_RESULT` 누락·`UNKNOWN` 쓰기의 재시작 격리 복원(`AT-10`) ⑤ `worldId` 경로 이탈 문자열 주입 차단 ⑥ 보존 정리 시 미완료·격리·복구 관련 레코드 삭제 거부.
