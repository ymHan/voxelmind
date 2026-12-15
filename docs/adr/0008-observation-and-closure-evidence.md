# ADR-0008: 관찰 출처 및 종결 인과 순서 증명

- 상태: 제안
- 작성일: 2026-12-15
- 검토일: 미정 (사용자·설계 검토 대기)
- 적용 범위: M2 영속 세계 격리 해제(`releaseQuarantine`), M2~M3 `WorldPort`·`JournalPort`·대조 조정자 계약 보완
- 연결: [ADR-0002](0002-provider-world-boundaries.md), [ADR-0005](0005-durable-start-world-quarantine.md), [ADR-0006](0006-durable-journal-storage.md), [INTERFACES.md](../INTERFACES.md), [M1_VERIFICATION.md](../M1_VERIFICATION.md)

## 상태

**제안 (Proposed)** — M1 04~06단계 검증에서 실증된 `ClosedWrite`·`Snapshot`·`releaseQuarantine` 계약 한계를 해소하기 위한 설계 초안이다. 이번 단계에서는 제품 계약 코드(`packages/shared`)나 기존 M1 해시 규약을 변경하지 않는다.

## 맥락

M1 검증([quarantine-ordering-regression.test.ts](../../packages/test-support/test/quarantine-ordering-regression.test.ts), [quarantine-boundary.test.ts](../../packages/world-engine/test/quarantine-boundary.test.ts), [ROADMAP.md](../ROADMAP.md))에서 다음 7가지 계약 한계가 구체적으로 확인되었다.

1. **`ClosedWrite`에 `worldId` 부재**: `ClosedWrite`만으로는 증거가 어느 정규화 세계에 결합되었는지 자족적으로 표현할 수 없다.
2. **`ClosedWrite`에 `closedAt` 부재**: 처리 종결 시점 메타데이터가 계약에 없다.
3. **`Snapshot`에 관찰 발급 출처 증명 부재**: `Snapshot`은 순수 상태 데이터이며, 호출자가 임의로 생성한 `Snapshot`도 정식 SHA-256을 계산해 넣으면 해시 무결성 검사를 통과한다.
4. **`WeakMap` 객체 동일성 검증의 한계**: M1 `MockWorldAdapter`는 `WeakMap<Snapshot, RecordedObservation>`으로 출처를 검증했으나, 이는 단일 프로세스 메모리 참조에만 의존한다.
5. **방어적 복사 이후 출처 소실**: `world-engine`의 `observeWorld()` → `verifySnapshotIntegrity()`가 새 방어적 복사본 `Snapshot`을 반환하면 `WeakMap` 조회가 실패함이 재현되었다.
6. **직렬화·프로세스 재시작 이후 검증 불가**: JSON 직렬화나 서비스 재시작을 거치면 `WeakMap`과 메모리 발급 레지스트리가 소멸한다.
7. **동일 밀리초 선후 모호성**: `observedAt >= closedAt` 비교는 같은 밀리초 안에서 종결 직전에 수행된 관찰을 종결 이후 재관찰로 오판한다.

## 결정 제안

**방식 D — 어댑터 발급 값 기반 증거(`ClosureEvidence`·`ObservationReceipt`) + 단일 서비스 조정자의 영속 인과 순서 기록 조합**을 제안한다.

### 1. 핵심 불변식

1. **신뢰 경계**: 클라이언트가 제출한 `Snapshot`이나 `ClosedWrite` 문자열만으로 격리를 해제하지 않는다. 오직 로컬 서비스의 신뢰된 대조 조정자(Reconciler)가 직접 `WorldPort.resolve()`와 `WorldPort.read()`를 호출해 획득한 검증 결과만 사용한다.
2. **기존 M1 해시 규약 불변**: `Snapshot`, `BuildPlan`의 정식 SHA-256 해시 규약(버전 1)과 `operationId` 생성 규약은 변경하지 않는다. 출처·인과 메타데이터는 `Snapshot` 해시 입력에 섞지 않고 별도 영수증(`ObservationReceipt`)으로 결합한다.
3. **인과 순서 이중 보장**:
   - **조정자 영속 순서(필수, 재시작 생존)**: 조정자가 `WorldPort.resolve(worldId, operationId)`로 `CLOSED`를 확인하고 어댑터 검증을 마친 **종결 확인 기록(`CLOSURE_VERIFIED` 또는 `RECONCILIATION`)을 저널에 먼저 영속 커밋(`commitSeq = C_i`)** 한다. 그 **이후에 시작된** `WorldPort.read()` 결과(`startedAfterCommitSeq >= max(C_i)`)만 해당 원인의 종결 이후 재관찰로 인정한다.
   - **어댑터 인과 순서(지원 시 추가 강제)**: 어댑터가 단조 `causalSeq`(또는 서버 인과 토큰)를 제공하는 경우 `receipt.causalSeq > closure.causalSeq`를 함께 강제한다.
   - **단순 시각 비교 금지**: `observedAt >= closedAt`는 인과 순서 증명으로 절대 사용하지 않는다. 시각 비교는 보조 이상 탐지(예: 명백한 역행 검사)로만 쓰고, 순서는 영속 커밋 순서와 어댑터 `causalSeq`로 확정한다.
4. **방어적 복사·직렬화·재시작 생존**:
   - `ObservationReceipt`는 객체 참조(`WeakMap`)가 아닌 **값 기반 불변 구조**(`worldId`, `region`, `snapshotHash`, `observedAt`, `startedAfterCommitSeq`, `causalSeq?`, `provenance`)로 `Snapshot`과 결합한다.
   - `world-engine`이 `Snapshot`을 방어적 복사·정규화하더라도 `snapshot.hash === receipt.snapshotHash` 및 `worldId`/`region`/`observedAt` 일치를 대조하므로 출처가 유지되며, 여전히 임의 위조 `Snapshot`은 유효한 `receipt`가 없어 거절된다.
   - 프로세스 재시작 시에도 종결 확인 커밋(`C_i`)은 저널에 영속 남아 있으므로, 재시작 후 조정자가 새로 수행한 `WorldPort.read()`는 `startedAfterCommitSeq >= C_i` 조건을 만족하며 안전하게 검증된다.

### 2. 제안 계약 확장안 (TypeScript 설계 예시 — 코드 미변경)

```typescript
/** 어댑터가 verify/resolve에서 반환하는 종결 증거 확장 후보 */
type ClosedWriteV2Candidate = Readonly<{
  worldId: string; // 정규화 세계 ID 결합 (추가 제안)
  operationId: string;
  processing: "CLOSED";
  outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
  closureEvidence: string; // 어댑터가 검증 가능한 불투명 증거 참조
  closedAt: string; // UTC ISO 8601 (추가 제안)
  causalSeq?: number; // 어댑터가 제공 가능한 단조 인과 순서 (선택)
  ownershipEvidence?: string; // NOT_APPLIED 시 금지
}>;

/** 어댑터 또는 신뢰된 관찰 경계가 발급하는 값 기반 관찰 영수증 (신규 제안) */
type ObservationReceipt = Readonly<{
  observationId: string; // 관찰 호출별 고유 ID
  worldId: string; // 정규화 세계 ID
  region: Region; // 관찰 영역
  snapshotHash: string; // Snapshot 정식 SHA-256과 일치 필수
  startedAt: string; // WorldPort.read() 시작 UTC 시각
  observedAt: string; // Snapshot.observedAt과 일치 필수
  startedAfterCommitSeq: number; // read() 시작 시점의 저널 commitSeq 하한
  causalSeq?: number; // 어댑터 단조 인과 순서 (선택)
  adapterProvenance: string; // 어댑터 검증 가능 출처 참조(단순 해시와 분리)
}>;

/** 방어적 복사·직렬화 이후에도 유지되는 검증된 재관찰 단위 (신규 제안) */
type VerifiedObservation = Readonly<{
  snapshot: Snapshot; // 기존 M1 Snapshot 계약 그대로 유지
  receipt: ObservationReceipt;
}>;

/** releaseQuarantine 입력 보완 후보 */
type ReleaseQuarantineInputV2Candidate = Readonly<{
  worldId: string;
  closed: readonly ClosedWriteV2Candidate[];
  observations: readonly VerifiedObservation[];
}>;
```

### 3. M1 공개 API 호환성 및 `schemaVersion` 영향 검토

- **`Snapshot`, `Design`, `BuildPlan` 및 해시 규약**: 변경 없음 (`schemaVersion: "1"`, `SNAPSHOT_HASH_VERSION = 1`, `OPERATION_ID_VERSION = 1` 100% 보존).
- **`ClosedWrite` / `ReleaseQuarantineInput` / `WORLD_GATE(RELEASED)` 반영 전략 (사용자 결정 필요)**:
  - **옵션 1 (권장 — M2 02단계 이전 계약 확정)**: 아직 배포된 영속 저널 파일이 없으므로, `INTERFACES.md`와 `@voxelmind/shared`의 `ClosedWrite`에 `worldId`·`closedAt`·`causalSeq?`를 추가하고 `ObservationReceipt`·`VerifiedObservation`을 정식 추가한다(`schemaVersion: "1"` 유지, M1 관련 테스트를 새 필드에 맞춰 갱신하되 검증 기준은 유지·강화).
  - **옵션 2 (선택 필드 하위 호환)**: `ClosedWrite`의 `worldId`·`closedAt`·`causalSeq`와 `ReleaseQuarantineInput`의 `observationReceipts`를 선택적(optional) 필드로 추가하되, **파일 영속 `JournalPort`에서는 필수로 강제**해 M1 메모리 테스트와 100% 소스 호환을 유지한다.

## 근거

1. **방어적 복사 문제 해소**: `Snapshot` 참조 동일성(`WeakMap`) 대신 `receipt.snapshotHash` + `adapterProvenance` + `startedAfterCommitSeq`로 값 기반 검증하므로 `world-engine`의 방어적 복사 경계와 충돌하지 않는다.
2. **동일 밀리초·시계 오차 면역**: `startedAfterCommitSeq > max(closureCommitSeq)`는 단일 저장 조정자의 단조 정수 순서이므로, 시스템 시계 역행이나 동일 밀리초 내 사건에도 선후가 깨지지 않는다.
3. **프로세스 재시작 생존**: 종결 확인과 격리 원인이 모두 `world.journal`에 영속 저장되므로, 재시작 후 이전 관찰을 재사용할 수 없고 오직 재시작 후 새로 수행한 재관찰로만 격리를 해제할 수 있다.
4. **실제 Minecraft 어댑터(M3) 호환**: Minecraft 서버가 자체 인과 시퀀스를 제공하지 않더라도, 서버가 “해당 `operationId`가 더 이상 적용될 수 없음(`CLOSED`)”을 보장한 **이후**에 조정자가 영속 커밋하고 새 `read()`를 시작하면 인과 조건이 성립한다.

## 검토한 대안

| 대안                                                   | 복사·직렬화 생존 | 재시작 생존                                  | 동일 ms 순서 증명                         | M3 실제 서버 실현성                                 | 판정          |
| ------------------------------------------------------ | ---------------- | -------------------------------------------- | ----------------------------------------- | --------------------------------------------------- | ------------- |
| A. 어댑터 `ObservationReceipt` 단독                    | 예               | 제한적 (어댑터 재기동 시 키/레지스트리 소실) | 어댑터 `causalSeq` 없으면 불가            | 보통                                                | 불충분        |
| B. 서버 인과 토큰 단독                                 | 예               | 서버 지원 시 예                              | 예                                        | 낮음 (실제 Minecraft 서버 기본 미제공 가능)         | 불충분        |
| C. 서비스 조정자 영속 기록 단독                        | 예               | 예                                           | 커밋 순서로 가능                          | 높음 (단, 어댑터의 실제 서버 종결 확인을 대체 불가) | 불충분        |
| **D. 어댑터 증거 + 조정자 영속 인과 순서 조합 (권장)** | **예**           | **예**                                       | **예** (`commitSeq` + 선택적 `causalSeq`) | **높음**                                            | **채택 후보** |

## 장점

- M1에서 확인된 7가지 한계를 모두 해소하면서도 기존 `Snapshot`/`BuildPlan` SHA-256과 `operationId` 규약을 단 한 바이트도 변경하지 않는다.
- 위조 스냅샷 거절, 다른 세계 증거 재사용 차단, 종결 이전 관찰 차단, 부분 증거 차단 규칙이 메모리·영속·재시작 전 구간에서 동일하게 유지된다.

## 비용 및 단점

- `WorldPort` 또는 신뢰된 관찰 경계에서 `ObservationReceipt`를 함께 전달해야 하며, 대조 조정자가 “종결 확인 영속 커밋 → 그 이후 재관찰 → `releaseQuarantine` 커밋”의 2단계 절차를 준수해야 한다.
- `ClosedWrite`와 `ReleaseQuarantineInput` 계약 보완에 대한 명시적 결정(옵션 1 vs 옵션 2)이 M2 02~03단계 전에 필요하다.

## 실패 시 동작

- 종결 확인 커밋 전에 수행된 관찰(`startedAfterCommitSeq < closureCommitSeq`): `INVALID_INPUT` 또는 `FORBIDDEN`으로 거절, 격리 유지.
- `receipt.snapshotHash !== computeSnapshotHash(snapshot)` 또는 `receipt.worldId !== worldId`: 변조/불일치로 거절, 격리 유지.
- `adapterProvenance` 검증 실패 또는 검증기 미주입: `FORBIDDEN`으로 거절, 격리 유지.
- 일부 격리 원인만 `CLOSED`이거나 영향 좌표 일부가 재관찰 영역에 미포함: 거절, 격리 유지.
- 재관찰 실패(`WORLD_UNAVAILABLE`) 또는 `releaseQuarantine` 커밋 실패: 격리 유지, 추가 쓰기 0회.

## 보안 및 내구성 영향

- 단순 `observedAt >= closedAt`와 단순 SHA-256 일치 기반 우회를 구조적으로 제거한다.
- 클라이언트가 외부에서 조립한 `Snapshot`·`ClosedWrite`를 `releaseQuarantine`에 직접 주입할 수 없도록 `JournalPort`는 로컬 서비스 내부 전용 경계로 유지한다([SECURITY.md](../SECURITY.md) §7).
- M3 실제 어댑터가 `CLOSED` 증거를 검증 가능하게 발급하지 못하는 장애는 여전히 `processing: "UNKNOWN"`으로 남겨 세계 격리를 유지한다([ADR-0005](0005-durable-start-world-quarantine.md)).

## 기존 ADR과의 관계

- [ADR-0002](0002-provider-world-boundaries.md): `WorldPort` 경계를 유지하면서 어댑터 출처·종결 증거를 구조화.
- [ADR-0005](0005-durable-start-world-quarantine.md): “원인 전체의 `worldId`·`operationId` 결합 `CLOSED` 증거 + 이후 재관찰 + 단일 영속 해제 커밋” 원칙의 구현 가능 계약을 완성.
- [ADR-0006](0006-durable-journal-storage.md): `commitSeq` 단조 순서가 영속 저널에서 제공되어 재시작 이후에도 인과 순서를 보장.

## 재검토 조건

1. M3 실제 Minecraft 서버 어댑터 선정(`Q-01`, `Q-03`) 시 서버가 자체 월드 틱/인과 토큰을 제공할 수 있으면 `causalSeq`를 필수 필드로 승격할지 재검토한다.
2. M2 02~03단계 진입 전 옵션 1(정식 확장)과 옵션 2(선택 필드 호환) 중 최종안을 확정한다.

## 검증 방법

- M2 03단계에서 ① `observeWorld()` 방어적 복사 경유 후 정상 격리 해제 ② 동일 밀리초 내 종결 이전 관찰 거절 ③ 서비스 재시작 후 종결 이전 관찰 재사용 거절 및 재시작 후 신규 재관찰로 정상 해제 ④ 위조 `Snapshot`(유효 SHA-256 포함) 거절 ⑤ 다른 `worldId` 증거 교차 사용 거절 ⑥ 다중 원인 중 1건 미충족 시 격리 유지 ⑦ 전 과정 추가 쓰기 발행 0회를 검증한다.
