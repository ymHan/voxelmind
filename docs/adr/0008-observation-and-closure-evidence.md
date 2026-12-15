# ADR-0008: 관찰 출처, 종결 인과 순서 증명 및 계약 버전 정책

- 상태: 채택
- 작성일: 2026-12-15
- 검토일: 2026-12-15
- 채택 범위: M2~M3 `ClosedWrite`·`ObservationReceipt`·`VerifiedObservation`·`ReleaseQuarantineInput`의 정식 필수 계약 확장(옵션 1), 6계층 독립 버전 정책, 방어적 복사·직렬화·재시작 이후 검증 가능한 종결·재관찰 인과 순서 규칙 (실제 TypeScript 계약 반영은 M2 02~03단계)
- 연결: [ADR-0002](0002-provider-world-boundaries.md), [ADR-0005](0005-durable-start-world-quarantine.md), [ADR-0006](0006-durable-journal-storage.md), [INTERFACES.md](../INTERFACES.md), [M1_VERIFICATION.md](../M1_VERIFICATION.md)

## 맥락

M1 검증([quarantine-ordering-regression.test.ts](../../packages/test-support/test/quarantine-ordering-regression.test.ts), [quarantine-boundary.test.ts](../../packages/world-engine/test/quarantine-boundary.test.ts))에서 확인된 7가지 한계(`ClosedWrite`의 `worldId`·`closedAt` 부재, `Snapshot` 출처 증명 부재, `WeakMap` 객체 참조 의존, 방어적 복사 시 참조 소실, 직렬화·재시작 후 검증 불가, 동일 밀리초 선후 모호성)를 제품 계약 수준에서 해소해야 한다.

또한 현재 `@voxelmind/shared`의 `SCHEMA_VERSION = "1"`이 `Design`, `BuildPlan`, `JournalEvent`에 공유되어 있어, 공통 상수를 무작정 `"2"`로 올리면 M1에서 확정된 `BuildPlan` 정식 SHA-256 해시가 전부 바뀌는 부작용이 생긴다. 따라서 M2 01-B에서 **옵션 1(정식 필수 계약 확장)** 과 **계약별 독립 버전 정책**, 그리고 **종결 이전 시작 → 종결 이후 완료된 읽기의 거절 규칙**을 함께 확정한다.

## 채택된 결정

### 1. 옵션 1 채택: 정식 필수 증거 계약 확장 (`WeakMap` 제거)

- 제품 계약에서 `WeakMap` 기반 객체 동일성 검증을 제거하고, 방어적 복사·JSON 직렬화·프로세스 재시작 이후에도 검증 가능한 **값 기반 필수 증거 계약**을 채택한다.
- **종결 증거 (`ClosedWrite`)**:
  - 발급 주체: 신뢰된 `WorldPort.resolve(worldId, operationId, signal)` 어댑터.
  - 필수 필드: `evidenceVersion: "2"`, 정규화 `worldId`, `operationId`, `processing: "CLOSED"`, `outcome` (`APPLIED` | `NOT_APPLIED` | `UNKNOWN`), `closureEvidence`(어댑터 검증 가능 불투명 참조), `closedAt`(UTC ISO 8601), 선택적 `causalSeq?: number`, 선택적 `ownershipEvidence?: string`(`NOT_APPLIED` 시 금지).
- **관찰 영수증 (`ObservationReceipt`) 및 `VerifiedObservation`**:
  - 발급 주체: 신뢰된 `WorldPort.read()` 경계 + 로컬 작업 서비스의 대조 조정자(Reconciler). **클라이언트가 임의로 구성해 제출한 영수증이나 `Snapshot`은 전면 거절**한다.
  - 필수 필드 (`ObservationReceipt`):
    - `evidenceVersion: "2"`
    - `observationId: string` (관찰 호출별 고유 ID)
    - `worldId: string` (정규화 세계 ID)
    - `region: Region` (관찰 영역)
    - `snapshotHash: string` (`Snapshot` 정식 SHA-256 해시와 일치 필수)
    - `startedAt: string` (`WorldPort.read()` 호출 시작 UTC 시각)
    - `observedAt: string` (`Snapshot.observedAt`과 일치 필수)
    - `startedAfterCommitSeq: number` (**`read()` 호출을 시작하기 직전** 저널에서 확인된 영속 `commitSeq` 하한)
    - `adapterProvenance: string` (어댑터가 검증할 수 있는 출처 참조; 단순 `snapshotHash`와 분리)
    - `causalSeq?: number` (어댑터가 제공 가능한 읽기 시작/선형화 시점의 단조 인과 순서)
  - `VerifiedObservation`: `{ snapshot: Snapshot; receipt: ObservationReceipt }` — `world-engine`의 `observeWorld()` → `verifySnapshotIntegrity()`가 `Snapshot`을 방어적 복사·정규화해도 `snapshot.hash === receipt.snapshotHash`, `worldId`, `region`, `observedAt` 값 대조로 출처와 무결성이 그대로 유지된다.

### 2. 종결 이후 재관찰 인과 순서 및 세계 격리 해제 9대 필수 조건

단순 시각 비교(`observedAt >= closedAt`)와 단순 SHA-256 일치는 인과·출처 증명으로 **절대 사용하지 않는다**. 다음 **9개 조건을 모두 충족**할 때만 단일 영속 커밋으로 세계 격리를 해제한다.

1. **현재 격리 원인 전체 열거**: 해당 `canonicalWorldId`의 미해결 `WRITE_INTENT` 및 `UNKNOWN` `WRITE_RESULT` 원인 전체를 저널에서 열거한다.
2. **모든 `operationId`의 신뢰된 종결 증거 확보**: 각 원인에 대해 신뢰된 어댑터의 `WorldPort.resolve()`와 검증기를 통해 `worldId`·`operationId`가 결합된 `CLOSED` 증거를 확인한다.
3. **종결 증거의 선행 영속 기록 (`closureCommitSeq`)**: 확인된 각 `ClosedWrite`를 저널에 **`CLOSURE_VERIFIED` 커밋 레코드(`commitSeq = C_i`)로 먼저 영속 기록(`fsync`)** 한다. (프로세스 재시작 후에도 `C_i`가 저널에서 복원된다.)
4. **모든 종결 이후에 시작된 재관찰**: 각 격리 원인의 영향 좌표를 덮는 `VerifiedObservation`의 **`receipt.startedAfterCommitSeq >= C_i`**(다중 원인 전체를 하나의 관찰로 덮는 경우 `>= max(C_i)`)가 성립해야 하며, 어댑터가 `causalSeq`를 제공하는 경우 **`receipt.causalSeq > closure.causalSeq`** 를 함께 충족해야 한다.
   - **종결 이전 시작 → 종결 이후 완료된 읽기 처리 기준 (필수 거절)**: `WorldPort.read()`가 종결 커밋 전에 시작되어(`startedAfterCommitSeq < C_i`) 스캔 도중 쓰기가 늦게 적용·종결되고 `observedAt > closedAt` 시점에 끝난 읽기는 **종결 이전 상태를 포함할 수 있으므로 반드시 거절**한다.
5. **영향 좌표 전체 포함**: 모든 격리 원인 `operationId`의 대상 좌표가 재관찰 `region` 및 검증된 `cells`에 누락 없이 포함되어야 한다.
6. **관찰 출처 및 해시 무결성 검증**: `computeSnapshotHash(snapshot) === snapshot.hash === receipt.snapshotHash`, `worldId`/`region`/`observedAt` 일치, 그리고 신뢰된 어댑터/조정자의 `adapterProvenance` 검증을 모두 통과해야 한다.
7. **증거와 재관찰 결과의 결합**: `releaseQuarantine` 입력에서 `worldId`, 모든 `ClosedWrite`, 모든 `VerifiedObservation`이 서로 모순 없이 결합되어야 한다.
8. **격리 원인 변화 여부 재검증**: 단일 저장 조정자의 직렬화 경계 안에서 커밋 직전 현재 격리 원인 집합에 새로 추가된 미확인 쓰기가 없는지 다시 확인한다.
9. **단일 영속 격리 해제 커밋**: [ADR-0006](0006-durable-journal-storage.md)의 단일 `RELEASE_QUARANTINE` 레코드 + `fsync`로 모든 종결 증거·재관찰 영수증·영향 작업별 `WORLD_GATE(RELEASED)`를 원자 확정한다.

### 3. 계약별 독립 버전 정책 (6계층 분리)

[INTERFACES.md](../INTERFACES.md) §7(“호환되지 않는 변경은 스키마 버전을 올리고 ADR에 기록한다”)을 준수하면서도 M1의 `BuildPlan`·`Snapshot` 해시와 `operationId`를 단 1비트도 바꾸지 않기 위해 6개 버전을 명시적으로 분리한다.

| 계약 계층                   | 상수 / 필드                                                                                                    | 확정 버전           | M1 대비 변경 여부             | 영향 범위                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. `Design` 스키마          | `DESIGN_SCHEMA_VERSION` (`SCHEMA_VERSION` 호환 별칭 유지)                                                      | `"1"`               | **변경 없음**                 | M1 설계 계약 100% 보존                                                                                                                                               |
| 2. `BuildPlan` 스키마       | `BUILD_PLAN_SCHEMA_VERSION` (`SCHEMA_VERSION` 호환 별칭 유지)                                                  | `"1"`               | **변경 없음**                 | M1 정식 `BuildPlan` SHA-256 (`e20a01cd...`, 기준 집 `a544faf5...`) 100% 보존                                                                                         |
| 3. `Snapshot` 해시 규약     | `SNAPSHOT_HASH_VERSION`                                                                                        | `"1"`               | **변경 없음**                 | M1 정식 `Snapshot` SHA-256 (`b06f2f69...`) 100% 보존                                                                                                                 |
| 4. `operationId` 규약       | `OPERATION_ID_VERSION`                                                                                         | `"1"` (`op-v1-...`) | **변경 없음**                 | M1 고정 벡터 (`op-v1-e95c03fb...`) 100% 보존                                                                                                                         |
| 5. 증거 및 저널 이벤트 계약 | `EVIDENCE_CONTRACT_VERSION` (`evidenceVersion`), `JOURNAL_EVENT_SCHEMA_VERSION` (`JournalEvent.schemaVersion`) | **`"2"`**           | **명시적 상향 (`"1" → "2"`)** | `ClosedWrite`, `ObservationReceipt`, `VerifiedObservation`, `ReleaseQuarantineInput`, `JournalEvent`(`WORLD_GATE`/`CLOSURE_VERIFIED`) — 아직 배포된 영속 데이터 없음 |
| 6. 영속 저널 파일 포맷      | `JOURNAL_FORMAT_VERSION` / `JOURNAL_RECORD_VERSION`                                                            | `1` / `1`           | 신규 (M2 02단계)              | `@voxelmind/journal-store` 바이너리 프레임 헤더·레코드                                                                                                               |

### 4. M2 02~03단계에서 영향을 받는 타입·함수·검증기·테스트 목록 (이번 단계 미수정)

- **`@voxelmind/shared`**:
  - 상수·타입: `EVIDENCE_CONTRACT_VERSION = "2"`, `JOURNAL_EVENT_SCHEMA_VERSION = "2"`, `ClosedWrite`, `ObservationReceipt`, `VerifiedObservation`, `ReleaseQuarantineInput`, `WorldGateJournalPayload`, `ClosureVerifiedJournalPayload`, `JournalEvent`
  - 검증기: `validateClosedWrite`, `validateWriteResolution`, `validateObservationReceipt`, `validateVerifiedObservation`, `validateReleaseQuarantineInput`, `validateJournalEvent`, `validateJournalAppend`
  - 테스트: `packages/shared/test/ports-and-lifecycle.test.mjs`, `packages/shared/test/ports-types.test.ts`
- **`@voxelmind/world-engine`**:
  - 관찰 경계: `observeWorld()`가 `Snapshot`과 함께 어댑터 출처 메타데이터를 손실 없이 전달할 수 있는 영수증 연계 보조 API(기존 `observeWorld` 반환 `Snapshot` 해시·구조는 유지)
  - 테스트: `packages/world-engine/test/quarantine-boundary.test.ts` (임시 테스트 캡처 브리지 없이 값 기반 `ObservationReceipt` 정식 경로로 검증)
- **`@voxelmind/test-support`**:
  - 구현: `MockWorldAdapter`(값 기반 `ClosedWrite` v2 및 `adapterProvenance` 발급, `WeakMap` 의존 제거), `InMemoryJournal`(`CLOSURE_VERIFIED` 및 `startedAfterCommitSeq >= C_i` 검증), `conformance.ts`
  - 테스트: `mock-world.test.ts`, `in-memory-journal.test.ts`, `quarantine-integration.test.ts`, `quarantine-ordering-regression.test.ts`
- **`@voxelmind/journal-store`** (M2 02~03단계 신규): 영속 `CLOSURE_VERIFIED`·`RELEASE_QUARANTINE` 커밋, 재시작 이후 `C_i` 복원 및 재관찰 검증 테스트.

## 결정 근거

1. 공통 `SCHEMA_VERSION`을 건드리지 않고 증거·저널 이벤트 버전만 `"2"`로 분리함으로써, M1의 모든 계획·스냅샷·`operationId` 회귀 벡터를 100% 보존하면서 [INTERFACES.md](../INTERFACES.md) §7의 버전 규율을 준수한다.
2. `startedAfterCommitSeq >= C_i` 조건은 종결 이전에 시작되어 종결 이후에 완료된 읽기(지연 반영 전 상태를 읽었을 수 있는 stale read)까지 결정론적으로 차단한다.
3. 종결 확인(`C_i`)이 저널에 영속 저장되므로 서비스 재시작 후에도 인과 순서 검증이 끊기지 않는다.

## 검토한 대안

- **옵션 2 (선택 필드 하위 호환)**: `ClosedWrite`의 `worldId`·`closedAt`을 선택 필드로 두면 계약 타입 수준에서 불완전 증거를 허용하는 틈이 남고, 아직 배포된 영속 데이터가 없어 하위 호환 부담이 없으므로 **옵션 1 채택**.
- **공통 `SCHEMA_VERSION` 일괄 `"2"` 상향**: `BuildPlan` 해시가 불필요하게 전면 변경되므로 **기각**.
- **`WeakMap` 유지 또는 단순 `observedAt >= closedAt`**: 방어적 복사·직렬화·재시작·동일 밀리초·선행 시작 읽기를 방어할 수 없어 **기각**.

## 주요 불변조건

1. `Design`/`BuildPlan`/`Snapshot` 해시 및 `operationId` 규약 버전 `"1"`은 변경하지 않는다.
2. 클라이언트가 임의로 구성한 `ObservationReceipt`·`Snapshot`·`ClosedWrite`는 격리 해제에 사용할 수 없다.
3. 종결 이전에 시작한 읽기(`startedAfterCommitSeq < C_i`)는 완료 시각이 종결 이후여도 거절한다.
4. 단순 시각 비교와 단순 SHA-256 일치를 출처·인과 증명으로 사용하지 않는다.
5. 9개 격리 해제 조건 중 하나라도 미충족이면 세계 격리를 유지하고 추가 쓰기를 0회로 유지한다.

## 장점 / 비용 및 단점

- **장점**: M1에서 발견된 7가지 한계와 선행 시작 읽기 경합까지 일괄 해소, M1 해시 벡터 100% 불변, 재시작·복사·직렬화 생존.
- **비용 및 단점**: M2 03단계에서 `shared`·`test-support`·`world-engine`의 격리 관련 테스트와 계약 타입을 일괄 갱신해야 하며, 대조 조정자가 “종결 영속 기록 → 이후 재관찰 → 해제 커밋”의 2단계 절차를 지켜야 한다.

## 실패 시 처리

- 종결 확인 미기록 또는 `startedAfterCommitSeq < C_i`: `INVALID_INPUT` / `FORBIDDEN`, 격리 유지.
- `snapshotHash`·`worldId`·`region`·`observedAt` 불일치 또는 `adapterProvenance` 미검증: `FORBIDDEN`, 격리 유지.
- 격리 원인 일부 누락, 커밋 직전 신규 격리 원인 유입, 재관찰 실패(`WORLD_UNAVAILABLE`), 해제 커밋 `fsync` 실패: 격리 유지, 추가 쓰기 0회.

## 기존 ADR과의 관계

- [ADR-0002](0002-provider-world-boundaries.md) `WorldPort` 경계 내 증거 계약 정교화.
- [ADR-0005](0005-durable-start-world-quarantine.md) 종결 증거·재관찰·단일 영속 해제 커밋 원칙의 완전한 계약화.
- [ADR-0006](0006-durable-journal-storage.md) `commitSeq` 단조 순서 및 `CLOSURE_VERIFIED`/`RELEASE_QUARANTINE` 레코드 공유.

## 후속 구현 단계 및 필수 검증 증거

- **M2 03단계**: `@voxelmind/shared` v2 증거·저널 계약 구현, `MockWorldAdapter`/`InMemoryJournal`/`FileJournal` 반영, ① 방어적 복사 경유 정상 해제 ② JSON 직렬화·프로세스 재시작 후 종결 이전 관찰 차단 및 신규 재관찰 해제 ③ 종결 이전 시작 → 종결 이후 완료된 읽기 거절 ④ 위조 `ObservationReceipt`/유효 SHA-256 `Snapshot` 거절 ⑤ 타 세계 증거 교차 사용 거절 ⑥ 다중 원인 중 1건 미충족 시 격리 유지 ⑦ 기존 M1 `BuildPlan`/`Snapshot`/`operationId` 고정 벡터 무변경 확인.
- **M3 실제 Minecraft 연동**: 실제 어댑터의 `CLOSED` 증거 및 `adapterProvenance` 발급 가능 범위 적합성 검증.

## 재검토 조건

1. M3 실제 Minecraft 서버 어댑터 선정 시 서버 측 단조 월드 틱/인과 토큰을 항상 확보할 수 있으면 `causalSeq`의 필수 승격 여부를 재검토한다.
2. 향후 외부 장기 영속 데이터와의 호환이 필요해진 시점에는 v2→v3 마이그레이션 리더를 별도 ADR로 정의한다.
