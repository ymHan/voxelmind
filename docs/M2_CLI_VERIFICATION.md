# M2 11/12 검증 보고서 — CLI 및 로컬 작업 서비스 통합

- **검증 일자**: 2026-12-20
- **대상 단계**: M2 11/12 — CLI 및 로컬 작업 서비스 통합 (`apps/cli`)
- **최종 판정**: **PASS**
- **기준 커밋(HEAD)**: `48f828a` (`M2 10 소유권 검증과 별도 승인을 거치는 제한된 역순 복구 엔진 구현`)
- **완료 조건**: 모의(경량 시뮬레이션) 환경 CLI 전체 사용자 시나리오 통과, 제품 패키지 `@voxelmind/test-support` 의존 0건, 기존 374개 테스트 100% 보존

---

## 1. 구현 구성 요약

1. **공용 IPC 계약 확장 (`@voxelmind/shared`)**:
   - `service.stop` (`IpcServiceStopResult`): 인증된 로컬 세션의 정상 서비스 종료 요청
   - `task.reconcile` (`IpcTaskReconcilePayload`, `IpcTaskReconcileResult`): 읽기 전용 사후 대조 및 조건 충족 시 ADR-0008 격리 해제 연계(클라이언트 임의 `principalId`/`ownershipEvidence`/`closureEvidence`/`forceRelease` 주입 `FORBIDDEN` 차단)
2. **제품용 경량 로컬 시뮬레이션 프로파일 (`apps/cli/src/simulation/`)**:
   - `SimulationWorldAdapter` (`sim-world.ts`): `@voxelmind/test-support` 비의존, 테스트용 장애 주입 `control` API 0건, 저널과 완전히 분리된 `<dataDir>/simulation-world.json` 원자 저장, 음수 좌표·`RecoveryGuard` 원자 경계·HMAC 관찰 출처/종결 증명·재시작 시 미존재 증거 비위조 보장
   - `SimulationLlmAdapter` (`sim-llm.ts`): 결정론적 5×4×5 기준 집(80 고체 + 20 명시 공기 = 100셀), NFR-03 호출·토큰 예산 준수, 파괴/동적 블록·과소 영역 거절, 외부 LLM 미연동 명시
   - `createSimulationServiceHost()` (`profile.ts`): `LocalTaskServiceHost` + `FileJournal` + `LinuxFlockWorldLockPort` + UDS `0600` + `0600` `confirm.secret` 조립
3. **실행형 CLI 및 포매터 (`apps/cli/src/`)**:
   - 진입점: `apps/cli/src/cli.ts` (`bin.voxelmind`, 루트 `pnpm voxelmind`), `apps/cli/src/service.ts` (루트 `pnpm voxelmind:service`)
   - 핵심 명령: `service start|status|stop`, `prepare`, `get`, `approve`, `execute`, `cancel`, `recover`, `reconcile`, `--help`/`--version`/`--json`
   - 포매터 및 보안: 한국어 + 영문 코드 병기([text.ts](file:///home/onyxsard/workspace/voxelmind/apps/cli/src/formatters/text.ts)), 결정론적 종료 코드 0/2/3/4/5/6/7/8([exit-codes.ts](file:///home/onyxsard/workspace/voxelmind/apps/cli/src/formatters/exit-codes.ts)), ANSI/OSC 제어문자 제거 및 API 키·JWT·Bearer·URL 비밀번호·`session.token`·`confirm.secret`·`simown-v1-*` 마스킹

---

## 2. 제품 `@voxelmind/test-support` 비의존 검증

`apps/cli/test/simulation-profile-and-boundary.test.ts`에서 자동 검증했다.

- 전체 9개 제품 패키지(`packages/{shared,world-lock,world-engine,design-engine,voxel-engine,build-engine,journal-store,agent-core}`, `apps/cli`)의 `package.json` `dependencies`·`optionalDependencies`·`peerDependencies` 내 `@voxelmind/test-support` **0건**
- 모든 제품 패키지 및 `apps/cli`의 `src/` 및 빌드 산출물 `dist/` 파일 전체에서 `@voxelmind/test-support` 참조/임포트 **0건**
- `SimulationWorldAdapter` 인스턴스의 테스트 전용 제어 API(`control`, `injectWriteFault`, `externalEdit`) 노출 **0건**

---

## 3. 실제 프로세스 통합 및 장애 주입 테스트 결과

`apps/cli/test/cli-integration-e2e.test.ts`에서 실제 빌드된 `node apps/cli/dist/service.js` 프로세스와 별도 `node apps/cli/dist/cli.js` 클라이언트 프로세스를 구동하여 다음을 모두 통과시켰다.

| 시나리오 영역      | 검증 항목                                                                                                                                                                                                                                                    | 결과 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 12 A (건축)        | `service start` → `status` → `prepare` → `get`(승인 전 쓰기 0건) → 대화형 `approve`(빈 입력/오타 기본 거부 → `yes` 승인) → `execute`(80블록·100셀 `COMPLETED`) → `get`                                                                                       | PASS |
| 12 B (복구)        | `recover` → `get`(`RECOVERY` 80역순 배치) → `BUILD` 승인 재사용 차단(`APPROVAL_REQUIRED`, exit 6) → 별도 `approve` → `execute` (`COMPLETED`) → 원본 `BUILD` 불변                                                                                             | PASS |
| 12 C (취소)        | `AWAITING_APPROVAL` 취소(`accepted=true`, `CANCELLED`), 반복 취소(`accepted=false`), 취소 작업 `reconcile`                                                                                                                                                   | PASS |
| 12 D (오류/보안)   | `--help`/`--version`, 미지 명령·옵션 누락·잘못된 `--region`(exit 2), 금지 플래그 `--auto-approve`(exit 4), 서비스 미실행(exit 3), 계획 해시 불일치(exit 6), ANSI·비밀정보·`session.token`·`confirm.secret` 비노출                                            | PASS |
| 12 E (동시성/장애) | 중복 `service start` 차단(`BUSY`, exit 5), 이중 CLI `BUSY` 경쟁 vs `get`/`cancel` 허용, `requestId` 및 소비 `approvalId` 멱등 재요청, 실제 서비스 `SIGKILL` 후 재기동 → `INTERRUPTED` 조회(exit 0) + `reconcile` + `service stop` 정리                       | PASS |
| 12 F (격리/대조)   | 테스트 전용 `UNKNOWN` 주입 → `execute` exit 8(`QUARANTINED`), 신규 `prepare`/`recover` 차단(exit 8), 종결 전 `reconcile` 격리 유지(`quarantineReleased=false`), 종결 후 `reconcile` 격리 해제(`quarantineReleased=true`, `AVAILABLE`) 및 원본 `PARTIAL` 보존 | PASS |

---

## 4. 실제 터미널 수동 실행 검증 (Section 13)

전용 임시 경로(`/tmp/vm-manual-d-*`, `/tmp/vm-manual-r-*`)에서 저장소 루트 `pnpm voxelmind ...`로 전체 흐름을 1회 완주했다.

1. `pnpm voxelmind service start --profile simulation` → `sim:local-house` 기동 (`READY`, `local-uid-1000`)
2. `pnpm voxelmind service status` → 세계 게이트 `AVAILABLE`, `commitSeq: 0`
3. `pnpm voxelmind prepare --goal "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘." --request-id manual-build-1` → 즉시 `task-a1f94a4a-1` (`CREATED`) 반환
4. `pnpm voxelmind get task-a1f94a4a-1` → `AWAITING_APPROVAL`, 100셀(명시 공기 20셀), 80건, `planHash: 56db0a14...`
5. `printf "yes\n" | pnpm voxelmind approve task-a1f94a4a-1` → 미리보기 출력 후 `appr_...` 발급
6. `pnpm voxelmind execute task-a1f94a4a-1 --approval <BUILD_APPR>` → `COMPLETED`, 적용 80건, 불일치 0셀, 미확인 0셀
7. `pnpm voxelmind get task-a1f94a4a-1` → `COMPLETED` 영속 확인
8. `pnpm voxelmind recover task-a1f94a4a-1 --request-id manual-rec-1` → `task-a1f94a4a-173` (`RECOVERY`) 생성
9. `pnpm voxelmind get task-a1f94a4a-173` → `AWAITING_APPROVAL`, 80셀 공기 복원 계획
10. `printf "yes\n" | pnpm voxelmind approve task-a1f94a4a-173` → 별도 복구 `approvalId` 발급
11. `pnpm voxelmind execute task-a1f94a4a-173 --approval <REC_APPR>` → `COMPLETED`, 80건 복원
12. `pnpm voxelmind get task-a1f94a4a-173` → `COMPLETED` 확인
13. `pnpm voxelmind service stop` → `SERVICE_EXITED_CLEANLY=0`, `service.sock`·`session.token`·`confirm.secret` 제거, `service.lock` 해제 및 잔존 프로세스/임시 디렉터리 0건 확인

---

## 5. 전체 검증 결과 (무캐시 2회 연속)

| 검증 명령                         | 결과 | 캐시 여부           | 상세                               |
| --------------------------------- | ---- | ------------------- | ---------------------------------- |
| `TURBO_FORCE=true pnpm build`     | PASS | 0 cached / 10 total | 10개 패키지 전체 빌드 성공         |
| `TURBO_FORCE=true pnpm typecheck` | PASS | 0 cached / 19 total | 10개 패키지 타입 검사 통과         |
| `pnpm lint`                       | PASS | N/A                 | ESLint 오류 0건, 경고 0건          |
| `pnpm format:check`               | PASS | N/A                 | Prettier 위반 0건                  |
| `TURBO_FORCE=true pnpm test` #1   | PASS | 0 cached / 20 total | 10개 패키지 81파일 380건 통과      |
| `TURBO_FORCE=true pnpm test` #2   | PASS | 0 cached / 20 total | 10개 패키지 81파일 380건 연속 통과 |
| `git diff --check`                | PASS | N/A                 | 공백/충돌 오류 0건                 |

- 기존 374건 100% 보존 + 신규 6건(2개 테스트 파일) = **총 81파일 380건**
- 미처리 Promise rejection 0건, 잔존 서비스 프로세스/워커/임시 디렉터리/OS 잠금 0건

---

## 6. M2 12단계 인계 조건

M2 12단계(M2 전체 통합 검증, 품질 감사 및 CLI 데모 기록) 진입 준비가 완료되었다. 실제 Minecraft 서버(M3), 실제 LLM API(M4), MCP(M5)는 계속 미구현 범위로 유지한다.
