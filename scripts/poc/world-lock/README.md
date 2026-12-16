# VoxelMind M2 04-A PoC — In-Process Linux `flock(2)` World Lock

이 디렉터리는 [ADR-0007](../../../docs/adr/0007-world-lock-and-service-ownership.md) 및 [M2_PLAN.md](../../../docs/M2_PLAN.md)에서 M2 04단계 진입 전 필수 기술 검증으로 요구하는 **Linux/WSL 프로세스 내 직접 `flock(2)` 커널 잠금 PoC**입니다.

> 제품 패키지의 런타임 의존성이나 기존 제품 코드·저널 데이터를 변경하지 않으며, 모든 검증은 `os.tmpdir()` 아래 격리된 임시 디렉터리에서만 실행되고 종료 시 정리됩니다.

## 구성 파일

- `native/world_lock.c` — 외부 npm 의존성 없는 최소 Node-API(v8) C 바인딩 (`open(O_RDWR|O_CREAT|O_NOFOLLOW|O_CLOEXEC)`, `fstat`, `flock(LOCK_EX|LOCK_NB / LOCK_UN)`, opaque `napi_external` 핸들, inode/FD 재사용 보호)
- `build.mjs` — 로컬 Node.js 헤더(`include/node/node_api.h`)와 시스템 C 컴파일러(`gcc`/`cc`)로 `build/world_lock.node`를 빌드하는 재현 가능한 스크립트 (`build/`는 루트 `.gitignore`로 Git 추적 제외)
- `lock.mjs` — `@voxelmind/journal-store` 공개 API(`computeWorldKey`, `detectLinuxFilesystemType`, `isUnsupportedFilesystemType`)와 결합한 PoC 잠금 래퍼 및 `WorldOwnershipLease` 어댑터
- `worker.mjs` — 실제 다중 OS 프로세스 경합, `SIGKILL`, 자식 프로세스 FD 비선속, IPC 단절, `FileJournal` 및 `recoverWorldOnRestart` 재시작 복원 검증용 워커
- `verify.mjs` — 전체 검증 스위트 실행기 (120회 동시 경합, ADR-0007 9종 시나리오, 경로/권한/심볼릭 링크/`drvfs`·`9p`, `FileJournal` 및 격리 보존 검증 포함)

## 실행 방법

사전에 저장소 워크스페이스 패키지가 빌드되어 있어야 합니다 (`pnpm build`).

```bash
# 1. 네이티브 Node-API 애드온 클린 빌드
node scripts/poc/world-lock/build.mjs --clean

# 2. 전체 PoC 검증 실행 (기본 120회 동시 경합)
node scripts/poc/world-lock/verify.mjs

# (선택) 이미 빌드된 바이너리로 경합 횟수 지정 실행
node scripts/poc/world-lock/verify.mjs --no-build --race-rounds=150
```

상세 분석과 검증 결과는 [docs/M2_WORLD_LOCK_POC.md](../../../docs/M2_WORLD_LOCK_POC.md)를 참고하세요.
