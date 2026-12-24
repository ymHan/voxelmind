# VoxelMind 모듈 인터페이스

- 상태: 제안 — 계약 구현 전 / 버전: 0.1.0 / 작성일: 2026-11-19
- 연결: [요구사항](REQUIREMENTS.md), [아키텍처](ARCHITECTURE.md), [보안](SECURITY.md)

## 1. 계약 규칙

아래 TypeScript는 공개 계약의 설계 표기다. 현재 구현이나 생성된 스키마가 아니다.
필드는 전달 경계에서 런타임 검증하며 타입 선언만으로 외부 입력을 신뢰하지 않는다.
ID는 비어 있지 않은 문자열, 좌표·한도·사용량은 유한한 정수로 검증한다.
날짜는 UTC ISO 8601 문자열, 실행 한도는 경과 시간을 측정하는 단조 시계를 사용한다.

```typescript
type Vec3 = Readonly<{ x: number; y: number; z: number }>;
type Region = Readonly<{ min: Vec3; max: Vec3 }>; // 양 끝 포함
type BlockId = string; // 어댑터가 정규화한 namespaced ID; 허용 목록 검사
type ErrorCode =
  | "INVALID_INPUT"
  | "NEEDS_INPUT"
  | "UNSUPPORTED"
  | "OUT_OF_BOUNDS"
  | "FORBIDDEN"
  | "LIMIT_EXCEEDED"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_TIMEOUT"
  | "POLICY_CHANGED"
  | "REVISION_CONFLICT"
  | "WORLD_QUARANTINED"
  | "STALE_PLAN"
  | "WORLD_CONFLICT"
  | "BUSY"
  | "CANCELLED"
  | "TIMEOUT"
  | "PROVIDER_ERROR"
  | "WORLD_UNAVAILABLE"
  | "WRITE_UNKNOWN"
  | "JOURNAL_ERROR"
  | "VERIFICATION_FAILED"
  | "RECOVERY_UNAVAILABLE"
  | "OWNERSHIP_UNPROVEN"
  | "INTERNAL_ERROR";
type DomainError = Readonly<{
  code: ErrorCode;
  message: string;
  retryable: boolean; // 참고 정보; 예산·재시도 정책을 우회하지 않음
}>;
type Result<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: DomainError }>;

type Policy = Readonly<{
  version: string;
  worldId: string;
  region: Region;
  allowedBlocks: readonly BlockId[];
  maxAxis: number;
  maxVolume: number;
  maxChanges: number;
  maxExecutionMs: number;
  maxCallMs: number;
  maxModelCalls: number;
  maxTokens: number;
}>;
type TaskRequest = Readonly<{
  goal: string;
  worldId: string;
  region: Region;
  sourceTaskId?: string; // NEEDS_INPUT 보완·새 계획의 원본; 접근 권한 검사
}>;
```

사용자가 보낸 한도나 권한은 권한의 근거가 아니다. 신뢰된 앱 설정에서 Policy를 로드하며,
요청 영역이 정책 영역의 부분집합인지 확인한다. 초기 CLI는 정책 기본 한도를 적용하며
TaskRequest에 요청별 한도를 받지 않는다. 이를 추가하려면 정책 상한 이하 검증과 승인 결합을
계약에 먼저 반영한다. 자동 숫자 변환, 알 수 없는 필드·블록·연산은
거절한다. 초기 블록은 상태·엔티티·중력·유체 효과가 없는 고체 블록으로 제한한다.

## 2. 세계와 계획

```typescript
type Cell = Readonly<{ position: Vec3; block: BlockId }>;
type Snapshot = Readonly<{
  worldId: string;
  region: Region;
  cells: readonly Cell[];
  hash: string;
  observedAt: string;
}>;
type Design = Readonly<{
  schemaVersion: "1";
  region: Region;
  target: readonly Cell[];
}>;
type Operation = Readonly<{
  operationId: string;
  position: Vec3;
  before: BlockId;
  after: BlockId;
  sourceOperationId?: string; // 복구 계획의 원본 배치
}>;
type BuildPlan = Readonly<{
  schemaVersion: "1";
  kind: "BUILD" | "RECOVERY";
  taskId: string;
  sourceTaskId?: string; // RECOVERY의 원본 작업
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  target: readonly Cell[]; // 공기를 포함한 전체 목표 조건; 배치에서 생략된 셀도 유지
  operations: readonly Operation[];
  hash: string;
}>;
```

Snapshot은 요청 영역의 모든 셀을 누락·중복 없이 보유한다. Design.target은 비어 있어야 하는
공기 좌표를 포함한 명시적 최종 상태 조건이다. 목록에 없는 좌표를 공기로 바꾸라는 지시로
해석하지 않는다. BuildPlan.target은 승인된 조건 전체를 보존하며 최종 평가의 기준이다.
완료는 마감 전에 target 전체를 새로 읽어 일치하고 미확인 쓰기가 없을 때 허용한다.
fixture는 전체 100셀을 명시한다.

계획의 before는 스냅샷에서만 얻고 LLM 출력은 사용하지 않는다.
초기 버전은 before=공기, after=허용된 고체 블록인 배치만 허용한다.
동일 상태의 셀은 operations에서만 제외하고 target에는 유지한다. 좌표 중복은 거절한다.
목표가 공기인데 현재 고체인 경우 초기 건축 범위 밖으로 거절하고 자동 파괴하지 않는다.
모의 배치 허용 목록은 minecraft:stone, minecraft:oak_planks이며 공기는 목표 검사·읽기·복구용이다.
건축의 작업 순서는 y, 다음 x, 다음 z 오름차순이다. 비활성 고체 블록의 지지 없는 배치를 허용하며
어댑터가 이 기능을 지원하지 않으면 거절한다. 중력 블록과 물리 효과는 지원하지 않는다.

해시는 schemaVersion을 포함한 내용을 명시적 필드 순서로 정규화한 UTF-8 JSON의
SHA-256이다. 자신의 hash 필드와 시각은 제외한다. 셀은 y,x,z 순으로 정렬하고 실행 작업의
배열 순서는 유지한다. 계획 해시에는 target 전체, snapshotHash, policyVersion, taskId를 포함한다.
operationId는 같은 작업을 재컴파일해도 같고 정규화된 세계 안의 다른 작업에서는 재사용하지 않는다.
계획의 kind와 복구의 원본 작업·배치 참조도 해시에 포함한다. BUILD에는 복구 참조를 허용하지 않는다.
스냅샷 해시에는 세계·영역·전체 셀과 해시 규약 버전 1을 포함한다. 내용이 바뀌면 재승인한다.
같은 taskId의 재컴파일은 해시를 비교하고 독립 작업은 ID·해시를 제외한 내용과 최종 상태를 비교한다.

## 3. 읽기·쓰기 포트

```typescript
type WorldCapabilities = Readonly<{
  conditionalWrite: boolean;
  exclusiveEditing: boolean;
  placementWithoutSupport: boolean;
  readableBlocks: readonly BlockId[];
  writableBlocks: readonly BlockId[];
}>;
type WriteReceipt = Readonly<{
  operationId: string;
  outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
  ownershipEvidence?: string; // 어댑터가 검증·보관하는 불투명 증거 참조
}>;
type ClosedWrite = Readonly<{
  operationId: string;
  processing: "CLOSED";
  outcome: WriteReceipt["outcome"];
  closureEvidence: string;
  ownershipEvidence?: string;
}>;
type WriteResolution =
  | ClosedWrite
  | Readonly<{
      operationId: string;
      processing: "PENDING" | "UNKNOWN";
      outcome: "UNKNOWN";
    }>;
type WriteDispatch = (send: () => undefined) => Result<{ issued: true }>;
type RecoveryGuard = Readonly<{
  sourceTaskId: string;
  sourceOperationId: string;
  ownershipEvidence: string;
}>;
interface WorldPort {
  capabilities(): WorldCapabilities;
  read(worldId: string, region: Region, signal: AbortSignal): Promise<Result<Snapshot>>;
  apply(
    worldId: string,
    operation: Operation,
    dispatch: WriteDispatch,
    signal: AbortSignal,
    recovery?: RecoveryGuard,
  ): Promise<Result<WriteReceipt>>;
  resolve(
    worldId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Result<WriteResolution>>;
  verifyOwnership(
    worldId: string,
    operation: Operation,
    evidence: string,
    signal: AbortSignal,
  ): Promise<Result<{ owned: boolean }>>;
}
interface LlmPort {
  generateDesign(
    input: Readonly<{
      goal: string;
      worldState: ModelWorldState;
      allowedBlocks: readonly BlockId[];
      remainingTokens: number;
      remainingCalls: number;
      signal: AbortSignal;
    }>,
  ): Promise<
    Result<
      Readonly<{
        design: Design;
        usage: Readonly<{ inputTokens: number; outputTokens: number }>;
      }>
    >
  >;
}

type ModelWorldState = Readonly<{
  encoding: "default-exceptions-v1";
  worldId: string;
  region: Region;
  defaultBlock: BlockId;
  exceptions: readonly Cell[];
}>;
```

ModelWorldState는 영역의 기본 블록과 다른 셀만 예외 목록으로 표현한다. 누락 영역이나
중복 예외 없이 원래 스냅샷으로 복원 가능해야 한다. 내부 엔진은 전체 Snapshot을 유지한다.
모델 어댑터는 시스템 지시·도구 스키마·목표·압축 상태를 포함한 실제 요청의 입력 토큰과
출력 예약량을 호출 전에 합산한다. 남은 예산 안에 들어오지 않으면 호출하지 않는다.
8,000토큰 적합성은 실제 공급자 선정 후 검증한다. 호출 실패·재시도도 같은 예산을 소비한다.

M4 08에서는 신뢰된 서비스가 `AgentCoreServiceConfig.llmPort`에 기존 포트 또는 호출별 `LlmAttemptFactory`를 제공할 수 있다. 팩터리는 `taskId`, `policy`, `verifyDispatch`를 받아 한 시도용 포트와 감사 조회 함수를 반환한다. 작업 식별자와 권한 검사 함수는 모델 요청에 포함하지 않는다. [공통 타입](../packages/shared/src/llm-port.ts)

상세 실패 결과의 선택 필드 `callDispatched=false`는 `usageUncertain=false`와 입력·출력 0이 함께 확인된 미발행에만 적용한다. 기존 포트에서 발행 여부를 생략하면 포트 호출을 1회로 집계한다. 사용량 누락 또는 `usageUncertain=true`이면 재시도를 차단한다. 확정된 토큰 합계와 비용 불명은 동시에 기록할 수 있다. `MODEL_CALL_RECORDED`의 선택 필드는 발행 여부, 재시도 여부, 모델·비용, 입력·출력과 잔여 예산을 제공한다. [감사 타입](../packages/agent-core/src/observability.ts)

M4 09의 인증된 `service.status`는 빈 요청에 기존 응답을 반환한다. 선택 요청 `{"includeLlm":true}`의 응답에는 [llmProvider](../packages/shared/src/llm-status.ts)가 추가될 수 있다. 구형 서버가 해당 필드를 거절하면 빈 요청으로 조회한다. 프로필, 주체, 한도, 승인, 원장 항목은 요청할 수 없다. 금액은 정수 μUSD이고 OpenAI 상태에서 `budget: null`은 조회 불가다. `llmMode`는 기존 로컬 모델에서만 제공한다. [상태와 검증](M4_CLI_INTEGRATION.md)

WorldPort.apply는 before 일치를 확인하고 조건이 다르면 WORLD_CONFLICT를 반환한다.
신뢰된 서비스가 제공하는 dispatch는 전송 콜백을 최대 한 번 실행한다.
어댑터는 연결·직렬화 등 비동기 준비를 마친 뒤, 취소할 수 없는 송신 큐나 전송 계층에
명령을 넘기는 동기 동작을 콜백으로 전달한다. 모든 세계 변경은 이 경로를 거친다.
전송 인수 여부가 불명인 오류나 종결이 보장되지 않은 응답은 UNKNOWN으로 기록한다.
APPLIED·NOT_APPLIED 확정 응답은 동일 세계와 operationId의 처리 종결 및 지연 적용 불가를 보장한다.
원자적 비교·변경이 없는 어댑터는 exclusiveEditing이 구성상 보장될 때만 사용한다.
전송 후 시간 초과·연결 끊김에서 확정 응답을 얻지 못하면 UNKNOWN으로 남기며 자동 재발행하지 않는다.
AbortSignal은 어댑터의 협조적 중단에 사용한다. 전송한 요청의 종결은 확정 응답이나 resolve로 확인한다.

resolve는 블록 쓰기 없이 서버 처리 종결만 확인한다. CLOSED의 증거는 정규화된 세계와
operationId에 결합하며, 서버가 나중에 그 쓰기를 적용할 수 없다는 사실을 입증해야 한다.
지원 여부나 증거를 확인할 수 없으면 UNKNOWN을 반환한다. CLOSED 이후에도 과거 적용 여부는
UNKNOWN일 수 있다. 현재 블록을 읽은 결과와 작업 소유권은 각각 별도로 기록한다.

verifyOwnership은 복구 후보의 소유 증거를 확인한다. 실제 복구에서는 RecoveryGuard로
원본과 증거를 전달하고, 어댑터가 소유권과 현재 before 값의 일치를 변경과 같은 원자적 연산에서
확인한다. 검증된 단독 편집 이력으로 보호되는 세계에서는 그 격리가 유지되는 동안 검사와 변경을
수행할 수 있다. 같은 블록 값이 외부에서 다시 쓰인 좌표도 소유 증거가 유효할 때만 복구한다.

실패한 모델 호출도 호출 수와 확인된 사용량을 소비한다. 사용량 불명으로 예산 잔량을
보장할 수 없으면 후속 모델 호출을 중단한다.

## 4. 승인과 공개 작업 서비스

```typescript
type Approval = Readonly<{
  taskId: string;
  planHash: string;
  worldId: string;
  region: Region;
  snapshotHash: string;
  policyVersion: string;
  principalId: string;
  expiresAt: string;
}>;
type RecoveryExclusion = Readonly<{
  sourceOperationId: string;
  position: Vec3;
  reason: "UNRESOLVED_WRITE" | "OWNERSHIP_UNPROVEN" | "WORLD_CONFLICT" | "WORLD_UNAVAILABLE";
}>;
type ExecutionSummary = Readonly<{
  taskId: string;
  executionId?: string; // 시작 전에 종결된 작업은 생략
  status: "COMPLETED" | "CANCELLED" | "PARTIAL" | "FAILED" | "INTERRUPTED";
  confirmedApplied: readonly string[];
  confirmedNotApplied: readonly string[];
  notIssued: readonly string[];
  unknown: readonly string[];
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  recoveryExcluded: readonly RecoveryExclusion[];
  errors: readonly DomainError[];
}>;
type Reconciliation = Readonly<{
  checkedAt: string;
  writes: readonly Pick<WriteResolution, "operationId" | "processing" | "outcome">[];
  targetMismatches: readonly Vec3[];
  targetUnverified: readonly Vec3[];
  recoveryExcluded: readonly RecoveryExclusion[];
  errors: readonly DomainError[];
}>;
type TaskPhase =
  | "CREATED"
  | "OBSERVING"
  | "PLANNING"
  | "VALIDATING"
  | "AWAITING_APPROVAL"
  | "REVALIDATING"
  | "EXECUTING"
  | "EVALUATING"
  | "CANCELLING"
  | "NEEDS_INPUT"
  | "REJECTED"
  | "EXPIRED"
  | "COMPLETED"
  | "CANCELLED"
  | "PARTIAL"
  | "FAILED"
  | "INTERRUPTED";
type TaskError = Readonly<{
  phase: TaskPhase;
  code: ErrorCode;
  message: string;
  operationId?: string;
}>;
type WorldGate = Readonly<{
  status: "AVAILABLE" | "BUSY" | "QUARANTINED";
  unresolvedOperationIds: readonly string[];
  closureEvidence: readonly Readonly<{ operationId: string; reference: string }>[];
}>;
type TaskReceipt = Readonly<{ taskId: string; phase: "CREATED" }>;
interface TaskService {
  prepare(
    request: TaskRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>>;
  execute(
    taskId: string,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<Result<ExecutionSummary | TaskView>>;
  cancel(taskId: string): Promise<Result<{ accepted: boolean }>>;
  get(taskId: string): Promise<Result<TaskView>>;
  prepareRecovery(
    taskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>>;
}
type TaskView = Readonly<{
  taskId: string;
  phase: TaskPhase;
  revision: number;
  executionId?: string;
  planHash?: string;
  plan?: BuildPlan; // 미리보기; 실행 시에는 이 반환값이 아닌 저장된 계획 사용
  progress: Readonly<{ planned: number; confirmedApplied: number; unknown: number }>;
  latestError?: TaskError;
  worldGate: WorldGate;
  recoveryExcluded?: readonly RecoveryExclusion[]; // 준비 단계에서도 조회
  result?: ExecutionSummary;
  reconciliation?: Reconciliation;
}>;
```

모든 메서드는 연결에서 확인된 호출 주체를 사용해 소유·접근 권한을 검사한다. principalId를
요청 본문에서 임의 지정할 수 없다. prepare와 prepareRecovery는 기본 요청 검사, 접근 권한,
세계 입장 조건 확인과 영속 등록이 끝나면 ID를 반환한다. 관찰·계획은 백그라운드에서 진행하며
get은 등록 직후부터 상태와 준비된 미리보기를 반환한다. planned는 계획 전까지 0이다.

클라이언트는 논리적으로 같은 등록을 재요청할 때 requestId를 유지한다. 같은 호출 주체와
requestId에 같은 종류·정규화된 입력이 기록돼 있으면 BUSY나 격리 여부에 앞서 원래 등록 응답을
반환하며, 현재 상태는 get으로 읽는다. 같은 키를 다른 입력에 사용하면 INVALID_INPUT으로 거절한다.
NEEDS_INPUT 이후 보완이나 재계획은 새 requestId로 등록하며 원본 작업은 sourceTaskId로 연결한다.

등록·시작 커밋 전에 관찰된 신호 취소는 해당 커밋을 중단한다. 커밋 이후 요청 연결이 끊기면
클라이언트는 재요청하거나 명시적으로 cancel한다. cancel은 현재 revision에서 CANCELLING 전이를
영속 기록한 뒤 accepted를 반환한다. 준비 중에도 호출할 수 있으며, 늦게 끝난 준비가 상태를
AWAITING_APPROVAL로 되돌릴 수 없다. 반복 취소는 진행 중이면 accepted, 종결됐으면 false를 반환한다.

승인은 신뢰된 앱 경계가 좌표별 before/after와 전체 target의 미리보기를 제시하고, 주체가
그 taskId와 planHash를 명시적으로 확인한 뒤 서비스에 영속 저장한다. 승인 발급은 신뢰된
사용자 확인 경로에서만 가능하며 추측 불가능한 approvalId로 참조한다.

execute는 저장된 불변 계획의 해시를 검증하고 저장된 승인만 사용한다. 저장 조정자는 현재 revision,
AWAITING_APPROVAL 상태, 호출 주체·작업 소유자·승인 주체의 일치, 계획·세계·영역·스냅샷·정책
결합, 세계 입장 및 취소·만료 여부를 확인한다. 승인 소비, executionId, 시작 시각·정책 버전,
REVALIDATING 전이는 단일 영속 startExecution 커밋에 포함한다. 영속 확정 후에만 작업을 실행한다.

동시 요청은 같은 승인으로 하나의 실행만 등록한다. 커밋 응답을 잃었거나 같은 작업을
재요청하면 접근 권한과 실제 소비된 approvalId의 일치를 확인한 뒤 같은 executionId 및 상태·결과를
반환한다. 다른 승인으로 기존 실행을 이어가거나 다시 시작할 수 없다. 시작 커밋을 소유한 실행기만
게임 작업을 발행하며, 재시작 시 미완료 작업은 INTERRUPTED로 대조한다.
REVALIDATING에서는 전체 요청 영역을 다시 읽고 snapshotHash·정책·쓰기 권한을 확인한다.
스냅샷이나 정책이 달라졌으면 새 계획·승인이 필요하고, 권한이 없으면 실행을 중단한다.

승인 대기는 계획 생성 완료 후 최대 5분이고 승인 유효기간은 발급 후 5분과 대기 마감 중 빠른
시점까지다. 만료 시 발급된 유효 대상 승인이 있었으면 APPROVAL_EXPIRED, 승인 발급 없이 대기
마감에 도달했으면 APPROVAL_TIMEOUT으로 EXPIRED를 기록한다. 시작 커밋과 취소·만료는 같은 작업
revision에서 순서를 결정한다. 소비 확정 후에는 실행 예산과 취소 규칙을 적용한다.

복구 준비는 접근 가능한 종결 작업의 저널에서 원본 좌표와 배치를 찾는다. 소유 증거와 현재
값을 확인한 좌표만 원래 공기로 되돌리는 역순 계획을 만들고, 제외된 좌표와 사유를 get으로
보여 준다. 복구 계획의 원본 참조는 서비스가 기록하며 일반 계획과 같은 검증·승인을 거친다.
후보가 없으면 REJECTED와 RECOVERY_UNAVAILABLE을 기록한다. 실행 중 개별 좌표의 기대 값이나
소유 조건이 불일치하면 쓰지 않고 사유를 남긴 뒤 나머지 승인 좌표를 처리할 수 있다.
결과 불명·취소·시간 초과에는 공통 중단 규칙을 적용한다.

ExecutionSummary에서 계획된 배치는 operationId당 한 결과 목록에만 포함한다. notIssued는 전송하지
않은 배치, confirmedNotApplied는 전송 후 미적용이 확정된 배치, unknown은 적용 여부가 불명인 배치다.
복구 제외가 있으면 적용된 좌표가 있을 때 PARTIAL, 적용 없이 실패하면 FAILED로 보고한다.
재확인한 현재 블록, 처리 종결, 과거 적용 여부와 소유권을 구분해 보고하며, reconciliation은
원래 실행의 상태·결과와 별도로 저장한다.

MCP는 prepare, execute, cancel, get, prepareRecovery에 해당하는 도구를 노출하는 제안이다.
승인은 MCP 호스트의 사용자 확인과 연계해 발행하며 모델의 execute 호출 자체로 성립하지 않는다.
호스트에서 신뢰할 수 있는 사용자 확인을 받을 수 있을 때까지 MCP 실행 기능은 노출하지 않는다.
최소 한 호스트와 이 승인 전달 경로를 검증하는 것이 MCP 단계의 진입 조건이다.

## 5. 실행 시간과 세계 잠금

maxExecutionMs는 승인 후 REVALIDATING 진입부터 최종 읽기·평가까지의 공통 예산이다.
각 외부 호출은 maxCallMs와 남은 공통 예산 중 작은 값으로 제한한다. 마감 후 실행 단계의
세계 호출은 중단한다. 이미 보냈으나 확정 응답을 얻지 못한 쓰기는 UNKNOWN으로 저장한다.
별도 읽기 대조는 호출별 10초·총 30초 예산으로 수행하고 결과를 reconciliation에 기록한다.
취소·연결 실패·재시작 대조에도 같은 읽기 예산을 적용하며 실패 좌표는 미확인으로 유지한다.
기한이 지난 작업을 사후 대조만으로 COMPLETED로 바꾸지 않는다.

쓰기 의도가 영속 확정된 뒤에만 dispatch를 허용한다. 취소 접수·정책 갱신·dispatch는 같은
직렬화 경계를 사용한다. dispatch는 현재 executionId와 세계 입장 상태, 취소, 남은 시간,
계획에 결합된 정책 버전을 확인하고 같은 동기 구간에서 전송 콜백을 실행한다.
정책 내용이 바뀌면 서비스는 고유한 새 버전을 발급한다. 의도 저장 뒤라도 취소·마감·정책 변경이
먼저 확정되면 발행을 건너뛰고 NOT_ISSUED와 CANCELLED·TIMEOUT·POLICY_CHANGED 중 원인을 기록한다.
정책 변경 후 실행은 새 작업과 승인을 요구한다. 전송을 끝낸 호출의 처리 종결은 별도로 확인한다.

로컬 작업 서비스 하나가 세계 잠금과 저널을 소유한다. CLI는 서비스에 명령을 전달하는
클라이언트로 동작하며 두 CLI 프로세스도 같은 잠금 소유자에 연결한다. 서비스 자체의 중복
기동은 정규화된 세계 식별자 기반의 OS 배타 잠금으로 막는다. 주소 별칭은 같은 세계로 매핑한다.
OS 배타 잠금은 서비스 수명, 작업 잠금은 최초 관찰부터 안전한 종결까지 유지한다.
승인 대기 만료·변경 없는 취소는 작업 잠금만 해제한다. 미확인 쓰기는 작업 종결과 별도로
QUARANTINED를 영속 유지한다. BUSY는 활성 작업, WORLD_QUARANTINED는 격리 상태에서
새 prepare·prepareRecovery를 거절하는 코드다. 소유 작업의 get·cancel·execute 재요청은 허용한다.
재시작 시 OS 잠금 획득 → 미완료·격리 목록 복원 → INTERRUPTED 영속 등록 → 대조 순서로
초기화하고 입장 조건이 확인된 세계만 새 작업을 받는다. 연결되지 않은 외부 클라이언트의 편집은
이 잠금으로 막을 수 없으므로 조건부 쓰기 또는 검증된 단독 편집 조건이 여전히 필요하다.

활성 실행기가 처리 중인 의도는 작업 잠금으로 보호한다. 쓰기가 UNKNOWN으로 끝나거나 실행기 장애로
발행 가능성이 있는 의도의 결과를 잃으면 세계를 격리한다.
격리 중에는 조회와 읽기 대조만 허용한다. 모든 원인 배치의 CLOSED 증거를 확보한 뒤 해당
좌표를 다시 읽고, 증거·재관찰·격리 해제를 releaseQuarantine의 한 영속 커밋으로 확정한다.
종결을 입증할 수 없는 경우에는 서버 큐·세션 차단 등 어댑터가 검증할 수 있는 절차를 거칠
때까지 격리를 유지한다. 현재 블록 값, 연결 종료·재시작·대조 예산 소진은 종결 증거에 포함하지 않는다.
CLOSED여도 적용 여부가 불명이거나 소유를 입증할 수 없는 좌표는 복구에서 제외한다.

## 6. 저널과 이벤트

```typescript
type JournalEvent = Readonly<{
  schemaVersion: "1";
  eventId: string;
  taskId: string;
  sequence: number;
  at: string;
  kind:
    | "TASK"
    | "PLAN"
    | "APPROVAL"
    | "EXECUTION_STARTED"
    | "WRITE_INTENT"
    | "WRITE_RESULT"
    | "SUMMARY"
    | "RECONCILIATION"
    | "WORLD_GATE";
  payload: unknown; // 구현 시 kind별 닫힌 스키마로 구체화
}>;
type TaskRegistration =
  | Readonly<{ kind: "BUILD"; request: TaskRequest }>
  | Readonly<{ kind: "RECOVERY"; sourceTaskId: string }>;
type JournalAppend = Omit<JournalEvent, "taskId" | "sequence" | "kind"> &
  Readonly<{ kind: Exclude<JournalEvent["kind"], "EXECUTION_STARTED" | "WORLD_GATE"> }>;
interface JournalPort {
  register(
    input: TaskRegistration,
    principalId: string,
    requestId: string,
  ): Promise<Result<{ taskId: string; revision: number }>>;
  append(
    taskId: string,
    expectedRevision: number,
    event: JournalAppend,
  ): Promise<Result<{ revision: number; sequence: number }>>;
  startExecution(
    input: Readonly<{
      taskId: string;
      approvalId: string;
      principalId: string;
      expectedRevision: number;
    }>,
  ): Promise<Result<{ executionId: string; revision: number }>>;
  listUnfinished(worldId: string): Promise<Result<readonly string[]>>;
  listQuarantined(
    worldId: string,
  ): Promise<Result<readonly Readonly<{ taskId: string; operationId: string }>[]>>;
  releaseQuarantine(
    input: Readonly<{
      worldId: string;
      closed: readonly ClosedWrite[];
      observations: readonly Snapshot[];
    }>,
  ): Promise<Result<{ released: true }>>;
  read(taskId: string): Promise<Result<readonly JournalEvent[]>>;
}
```

register는 taskId·호출 주체·정규화된 세계 ID·작업 종류·원본 참조와 함께 CREATED를 저장한다.
같은 커밋에 requestId와 정규화된 입력의 다이제스트를 저장해 등록을 재조회할 수 있게 한다.
중복 확인을 위해 자연어 목표 원문을 영속 기록할 필요는 없다.
신규 등록은 세계 입장 확인과 자리 확보를 직렬화한다. 작업을 복원하는 동안에도 기존 등록이
확인되면 해당 ID를 반환할 수 있다.

sequence와 revision은 단일 저장 조정자가 작업별로 단조 증가하도록 발급한다.
새 eventId는 현재 revision에서만 추가할 수 있다. 응답 유실 후 같은 taskId·eventId와
동일한 내용을 제출하면 원래 번호를 반환한다.
같은 eventId에 다른 내용은 JOURNAL_ERROR, 새 eventId에 이전 revision은 REVISION_CONFLICT다.
등록·시작·이벤트 추가·격리 해제는 동기화된 커밋이 확인된 뒤 성공으로 반환한다.

startExecution은 현재 revision과 승인 조건을 확인하고 승인 소비, EXECUTION_STARTED 이벤트,
executionId·상태·revision·시작 시각을 한 트랜잭션 또는 하나의 완전한 커밋 레코드에 저장한다.
일반 append로 시작 이벤트나 세계 격리 해제를 만들 수 없다.

WRITE_INTENT는 세계·executionId·operationId·좌표·before·after·planHash에 결합한다.
같은 operationId의 의도를 다시 읽어 발행 권한으로 사용할 수 없다. WRITE_RESULT는 같은
operationId와 APPLIED·NOT_APPLIED·NOT_ISSUED·UNKNOWN 중 결과, 원인 및 해당 증거 참조를 기록한다.
WRITE_RESULT 저장이 실패하면 다음 쓰기를 중단하고 종결을 영속 확인할 때까지 해당 의도로 격리한다.
사후 증거와 읽기 대조는 RECONCILIATION에 기록한다.

재시작은 OS 잠금을 획득한 뒤 커밋 로그에서 미완료·격리 인덱스를 복원한다.
결과가 없는 WRITE_INTENT나 UNKNOWN은 작업이 이미 종결됐어도 격리 원인에 포함한다.
불완전 레코드는 재생 대상에서 제외하고, 커밋 이력을 신뢰할 수 없는 세계는 읽기 전용으로 둔다.
미완료 작업을 INTERRUPTED로 영속 기록하고 대조를 진행하며 이전 의도를 자동 재발행하지 않는다.

releaseQuarantine은 현재 격리 원인 전체에 해당하는 종결 증거와 그 이후 모든 영향 좌표의 재관찰을
검증한 뒤 세계 단위로 원자적 저장한다. 일부 증거만 있거나 재관찰이 실패하면 격리를 유지한다.
미완료 작업과 격리 원인을 복원하는 기록은 보존 기간이 지나도 삭제 대상에서 제외한다.
메모리 구현은 테스트 전용이다. 내부 진행 이벤트의 구독 상태와 영속 결과 저장은 독립적으로 처리한다.

> **M2 계약 보완 채택 메모 (2026-12-15)**: 위 본문은 M1 구현 기준선(`@voxelmind/shared`, `SCHEMA_VERSION = "1"`)을 보존한다. [ADR-0008](adr/0008-observation-and-closure-evidence.md)(채택)에 따라 M2 02~03단계에서 `Design`·`BuildPlan`·`Snapshot` 해시·`operationId` 규약 버전(`"1"`)은 변경하지 않고, 증거 계약(`EVIDENCE_CONTRACT_VERSION = "2"`, `ClosedWrite`에 `worldId`·`closedAt`·`causalSeq?`, `ObservationReceipt`, `VerifiedObservation`)과 저널 이벤트 계약(`JOURNAL_EVENT_SCHEMA_VERSION = "2"`, `CLOSURE_VERIFIED`, `WORLD_GATE`)을 독립 버전으로 확장한다. 제품 코드 반영은 M2 02~03단계에서 수행한다.
>
> **M2 06/12 승인·실행 시작 계약 반영 메모 (2026-12-20)**: `TaskService`·`JournalPort.startExecution()`·`Approval` 공개 계약을 불변으로 유지한 채, `@voxelmind/shared`에 신뢰된 사용자 확인 경계 계약(`UserConfirmationProof`, `IssueApprovalInput`, `IssuedApprovalResult`, `computePlanPreviewDigest`, `reassembleBuildPlanFromPages`, IPC `task.approve`/`task.execute`)을, `@voxelmind/build-engine`에 실행 직전 독립 재검증 계약(`revalidateStoredBuildPlan`)을 추가했다. 상세 검증은 [M2_APPROVAL_EXECUTION_VERIFICATION.md](M2_APPROVAL_EXECUTION_VERIFICATION.md)에 기록한다.
>
> **M2 07/12 순차 블록 실행 경계 반영 메모 (2026-12-20)**: `WorldPort.apply`, `WriteDispatch`, `WriteReceipt`, `WriteIntentJournalPayload`, `WriteResultJournalPayload` 공개 계약을 불변으로 유지한 채, `@voxelmind/build-engine`에 순차 실행기(`executeSequentialBuildPlan`), 비직렬화 단일 사용 허가(`SingleUseWritePermit`), 동기 `ExecutionSyncGate`/`createOperationWriteDispatch`, 4분류 결과 처리(`classifyWriteOutcome`/`persistWriteResult`), `EvaluationHandoffPayload`를 추가하고, `@voxelmind/agent-core`에 `ExecutionOwnershipGrant`·`ExecutionRuntimeContext`·`ExecutionRunner`를 연결했다. 상세 검증은 [M2_SEQUENTIAL_EXECUTION_VERIFICATION.md](M2_SEQUENTIAL_EXECUTION_VERIFICATION.md)에 기록한다.
>
> **M2 08/12 취소·예산·정책 감시·추적 로그 반영 메모 (2026-12-20)**: 기존 `TaskService`·`JournalPort`·`WorldPort` 공개 계약을 불변으로 유지한 채, `@voxelmind/agent-core`에 30초/10초 읽기 전용 사후 대조 예산(`ReconciliationBudgetContext`, `createReconciliationBudgetContext`), `ExecutionBudgetContext.elapsedMs()`/`snapshot()`, 제품 런타임 정책 감시(`WorldPolicyCoordinator`, `AgentCoreService.updateWorldPolicy()`), NFR-07 구조화 감사 로그 및 비밀정보 마스킹(`TaskAuditLogger`, `createSecretRedactor`)을 추가했다. 상세 검증은 [M2_CANCELLATION_BUDGET_VERIFICATION.md](M2_CANCELLATION_BUDGET_VERIFICATION.md)에 기록한다.
>
> **M2 09/12 최종 평가 및 사후 대조 반영 메모 (2026-12-20)**: 기존 `ExecutionSummary`·`Reconciliation`·`WorldGate`·`TaskView`·`JournalPort.releaseQuarantine()` 공개 계약을 불변으로 유지한 채, `@voxelmind/build-engine`에 전체 목표 평가기(`compareTargetAgainstSnapshot`, `evaluateBuildPlanAfterExecution`)와 읽기 전용 사후 대조·ADR-0008 격리 해제 오케스트레이터(`reconcileTaskState`, `reconcileAndReleaseWorldQuarantine`)를 추가하고, `@voxelmind/agent-core`에 `ReconciliationCoordinator`·`AgentCoreService.reconcileTask()`/`reconcileWorldQuarantine()` 및 `enableFinalEvaluation` 경로를 연결했다. 상세 검증은 [M2_EVALUATION_RECONCILIATION_VERIFICATION.md](M2_EVALUATION_RECONCILIATION_VERIFICATION.md)에 기록한다.

## 7. 계약 검증

공유 스키마와 포트 적합성 테스트를 만들고 모의 구현과 실제 어댑터에 같은 사례를 적용한다.
경계 좌표, 중복, 미지 필드, 해시 변경 사례와 다음 경쟁·장애 사례를 포함한다.
호환되지 않는 변경은 schemaVersion을 올리고 ADR에 이유를 기록한다.

| 계약           | 재현할 사례와 기대 결과                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 등록·조회      | 등록 응답 유실 뒤 같은 requestId로 재요청하면 같은 ID를 반환한다. 준비 도중 조회·취소할 수 있고 늦게 도착한 준비 결과가 취소를 되돌리지 못한다.             |
| 승인·실행 시작 | 동시 execute와 커밋 전후 종료를 재현한다. 승인 소비·실행 기록이 둘 다 없거나 둘 다 있고, 성공한 executionId는 하나다. 재시작 후 자동 발행은 0회다.          |
| 개별 쓰기      | WRITE_INTENT 저장 대기와 어댑터의 비동기 준비 중 각각 취소·마감·정책 변경을 발생시킨다. 발행 전 확정된 경우 전송 횟수 0과 NOT_ISSUED를 확인한다.            |
| 결과 불명·격리 | 대조에서 빈 좌표를 읽은 뒤 이전 쓰기가 늦게 적용된다. 원인 일부만 종결되거나 종결 후 재관찰이 실패하면 새 건축·복구 쓰기는 차단된다.                        |
| 저널·재시작    | 기록자 경쟁, 동일 eventId 재제출, 쓰기 후 결과 저장 전 종료를 재현한다. 번호 재발급이나 자동 발행 없이 미완료 목록과 종결 작업의 격리 원인을 복원한다.      |
| 복구·결과      | 소유권 확인 후 같은 블록 값으로 외부 편집이 발생하면 해당 좌표의 복구가 제외된다. 나머지 승인 좌표와 제외 사유를 보고하며 사후 대조는 원래 결과를 보존한다. |
