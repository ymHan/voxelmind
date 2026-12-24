import { formatModel } from "../llm/status.js";
import { type VerifiedPlanPreview } from "@voxelmind/agent-core";
import {
  AIR_BLOCK_ID,
  getRegionSize,
  type BlockId,
  type BuildPlan,
  type DomainError,
  type ExecutionSummary,
  type IpcServiceStatusResult,
  type IpcTaskReconcileResult,
  type RecoveryExclusion,
  type Region,
  type TaskPhase,
  type TaskReceipt,
  type TaskView,
  type Vec3,
  type WorldGate,
} from "@voxelmind/shared";
import { sanitizeCliError, sanitizeTerminalText } from "./exit-codes.js";

const PHASE_LABELS: Readonly<Record<TaskPhase, string>> = {
  CREATED: "생성됨 (CREATED)",
  OBSERVING: "준비 중 · 세계 관찰 (OBSERVING)",
  PLANNING: "준비 중 · 계획 생성 (PLANNING)",
  VALIDATING: "준비 중 · 계획 검증 (VALIDATING)",
  AWAITING_APPROVAL: "승인 대기 (AWAITING_APPROVAL)",
  REVALIDATING: "재검증 중 (REVALIDATING)",
  EXECUTING: "실행 중 (EXECUTING)",
  EVALUATING: "최종 평가 중 (EVALUATING)",
  CANCELLING: "취소 중 (CANCELLING)",
  NEEDS_INPUT: "추가 입력 필요 (NEEDS_INPUT)",
  REJECTED: "거절됨 (REJECTED)",
  EXPIRED: "만료됨 (EXPIRED)",
  COMPLETED: "완료 (COMPLETED)",
  CANCELLED: "취소됨 (CANCELLED)",
  PARTIAL: "부분 완료 (PARTIAL)",
  FAILED: "실패 (FAILED)",
  INTERRUPTED: "재시작으로 중단 (INTERRUPTED)",
};

const GATE_LABELS: Readonly<Record<WorldGate["status"], string>> = {
  AVAILABLE: "사용 가능 (AVAILABLE)",
  BUSY: "작업 진행 중 (BUSY)",
  QUARANTINED: "세계 격리됨 (QUARANTINED)",
};

export function formatPhaseLabel(phase: TaskPhase): string {
  return PHASE_LABELS[phase];
}

export function formatRegion(region: Region): string {
  const s = getRegionSize(region);
  return `(${region.min.x},${region.min.y},${region.min.z}) ~ (${region.max.x},${region.max.y},${region.max.z}) [${s.x}x${s.y}x${s.z}]`;
}

export function formatVec3(v: Vec3): string {
  return `(${v.x},${v.y},${v.z})`;
}

export function summarizeBlockCounts(plan: BuildPlan): readonly Readonly<{
  block: BlockId;
  count: number;
}>[] {
  const counts = new Map<BlockId, number>();
  for (const op of plan.operations) {
    const blk = plan.kind === "RECOVERY" ? op.before : op.after;
    counts.set(blk, (counts.get(blk) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([block, count]) => ({ block, count }));
}

function formatBlockSummaryLine(plan: BuildPlan): string {
  const items = summarizeBlockCounts(plan);
  if (items.length === 0) {
    return "없음 (변경 0건)";
  }
  return items.map((i) => `${i.block} x${i.count}`).join(", ");
}

function formatExclusionsBlock(exclusions: readonly RecoveryExclusion[]): string[] {
  if (exclusions.length === 0) {
    return [];
  }
  const lines = [`복구 제외 좌표 (${exclusions.length}건):`];
  const limit = Math.min(exclusions.length, 15);
  for (let i = 0; i < limit; i += 1) {
    const e = exclusions[i];
    if (e !== undefined) {
      lines.push(
        `  - ${formatVec3(e.position)} | 사유: ${e.reason} | 원본op: ${e.sourceOperationId}`,
      );
    }
  }
  if (exclusions.length > limit) {
    lines.push(`  ... 외 ${exclusions.length - limit}건`);
  }
  return lines;
}

export function formatServiceStatus(status: IpcServiceStatusResult): string {
  const lines: string[] = [
    "[VoxelMind 로컬 작업 서비스 상태]",
    `서비스 상태: ${status.state}`,
    ...(status.profile !== undefined
      ? [
          `실행 프로파일: ${status.profile === "minecraft" ? "minecraft (실제 Minecraft Paper 서버)" : "simulation (로컬 결정론 시뮬레이션)"}`,
        ]
      : []),
    ...(status.llmMode !== undefined
      ? [`설계 모델: ${status.llmMode} (모의 설계 모델 — 외부 LLM 미연동)`]
      : []),
    `인증 주체: ${sanitizeTerminalText(status.principalId)}`,
    `프로토콜 버전: v${status.protocolVersion}`,
    `시작 시각: ${status.startedAt}`,
  ];
  if (status.llmProvider) lines.push(formatModel(status.llmProvider));
  if (status.minecraftBridge !== undefined) {
    const b = status.minecraftBridge;
    lines.push("--- Minecraft 브리지 상태 ---");
    lines.push(`서버 연결: ${b.connected ? "연결됨 (CONNECTED)" : "연결 끊김 (DISCONNECTED)"}`);
    lines.push(`브리지 모드: ${b.mode}`);
    lines.push(`대상 세계 (canonicalWorldId): ${b.canonicalWorldId}`);
    if (b.worldName !== undefined || b.dimensionKey !== undefined) {
      lines.push(
        `세계 정보: 이름=${sanitizeTerminalText(b.worldName ?? "미확인")} | 차원=${sanitizeTerminalText(b.dimensionKey ?? "미확인")}`,
      );
    }
    lines.push(
      `단독 편집 상태: ${b.exclusiveEditingStatus} | 원장 상태: ${b.ledgersHealthy ? "정상 (HEALTHY)" : "비정상 (UNHEALTHY)"}`,
    );
    lines.push(
      `읽기 가능: ${b.readable ? "예" : "아니오"} | 제품 쓰기 준비(productWriteReady): ${b.productWriteReady ? "예 (개별 작업 승인 필수)" : "아니오"}`,
    );
    if (b.writeBlockReason !== undefined) {
      lines.push(`쓰기 차단 사유: ${b.writeBlockReason}`);
    }
  }
  lines.push(`등록 세계 (${status.worlds.length}개):`);
  for (const w of status.worlds) {
    lines.push(
      `  - ${w.canonicalWorldId} | 상태: ${w.state} | 게이트: ${GATE_LABELS[w.gate.status]} | 미완료: ${w.unfinishedTaskCount}건 | 격리 쓰기: ${w.quarantinedWriteCount}건 | commitSeq: ${w.commitSeq}`,
    );
  }
  return lines.join("\n");
}

export function formatPrepareReceipt(params: {
  receipt: TaskReceipt;
  kind: "BUILD" | "RECOVERY";
  requestId: string;
  worldId?: string;
  region?: Region;
  goal?: string;
  sourceTaskId?: string;
  simulationNotice?: boolean;
  minecraftNotice?: boolean;
}): string {
  const lines: string[] = [
    params.kind === "RECOVERY"
      ? "[복구 작업 등록 완료 (RECOVERY)]"
      : "[건축 작업 등록 완료 (BUILD)]",
    `작업 ID (taskId): ${params.receipt.taskId}`,
    `요청 ID (requestId): ${sanitizeTerminalText(params.requestId)}`,
    `현재 단계: ${formatPhaseLabel(params.receipt.phase)}`,
  ];
  if (params.worldId !== undefined) {
    lines.push(`대상 세계 (worldId): ${sanitizeTerminalText(params.worldId)}`);
  }
  if (params.sourceTaskId !== undefined) {
    lines.push(`원본 작업 (sourceTaskId): ${params.sourceTaskId}`);
  }
  if (params.region !== undefined) {
    lines.push(`요청 영역: ${formatRegion(params.region)}`);
  }
  if (params.goal !== undefined) {
    lines.push(`목표: ${sanitizeTerminalText(params.goal)}`);
  }
  if (params.minecraftNotice === true) {
    lines.push(
      "참고: 실제 Minecraft 프로파일(minecraft)로 동작 중입니다(설계 모델: 모의 모델 / 명시적 승인 전 블록 변경 0회).",
    );
  } else if (params.simulationNotice === true) {
    lines.push(
      "참고: 로컬 결정론 시뮬레이션 프로파일로 동작 중입니다(실제 Minecraft/외부 LLM 미연동).",
    );
  }
  lines.push(`다음 명령: voxelmind get ${params.receipt.taskId}`);
  return lines.join("\n");
}

export function formatTaskView(view: TaskView): string {
  const kind = view.plan?.kind ?? "BUILD";
  const lines: string[] = [
    `[작업 조회 — ${view.taskId}]`,
    `작업 ID: ${view.taskId}`,
    `작업 종류: ${kind}`,
    `현재 단계: ${formatPhaseLabel(view.phase)} (revision ${view.revision})`,
    `세계 게이트: ${GATE_LABELS[view.worldGate.status]}`,
  ];

  if (view.plan !== undefined) {
    const isMinecraft = view.plan.worldId.startsWith("mc-paper:");
    lines.push(
      `실행 프로파일: ${isMinecraft ? "minecraft (실제 Minecraft Paper 서버 · 모의 설계 모델)" : "simulation (로컬 시뮬레이션)"}`,
    );
    lines.push(`대상 세계: ${view.plan.worldId}`);
    if (view.plan.sourceTaskId !== undefined) {
      lines.push(`원본 작업 (sourceTaskId): ${view.plan.sourceTaskId}`);
    }
    lines.push(`요청 영역: ${formatRegion(view.plan.region)}`);
    lines.push(`정책 버전: ${view.plan.policyVersion}`);
    lines.push(`계획 해시 (planHash): ${view.plan.hash}`);
    const airCount = view.plan.target.filter((c) => c.block === AIR_BLOCK_ID).length;
    const alreadyMatched = Math.max(0, view.plan.target.length - view.plan.operations.length);
    lines.push(
      `목표 좌표 수: ${view.plan.target.length}셀 (명시 공기 ${airCount}셀, 이미 일치 ${alreadyMatched}셀) | 예정 변경 수: ${view.plan.operations.length}건`,
    );
    lines.push(`사용 블록: ${formatBlockSummaryLine(view.plan)}`);
  } else if (view.planHash !== undefined) {
    lines.push(`계획 해시 (planHash): ${view.planHash}`);
  }

  if (view.executionId !== undefined) {
    lines.push(`실행 ID (executionId): ${view.executionId}`);
  }

  lines.push(
    `진행 현황: 예정 ${view.progress.planned} | 확인 적용 ${view.progress.confirmedApplied} | 미확인 ${view.progress.unknown}`,
  );

  if (view.phase === "AWAITING_APPROVAL") {
    lines.push("승인 상태: 명시적 사용자 승인 대기 중 (대기 만료: 계획 생성 후 최대 5분)");
  }

  if (view.result !== undefined) {
    lines.push("--- 실행 결과 (ExecutionSummary) ---");
    lines.push(`최종 상태: ${view.result.status}`);
    lines.push(
      `적용 ${view.result.confirmedApplied.length} | 미적용 ${view.result.confirmedNotApplied.length} | 미발행 ${view.result.notIssued.length} | 미확인 ${view.result.unknown.length}`,
    );
    lines.push(
      `목표 불일치: ${view.result.targetMismatches.length}셀 | 목표 미확인: ${view.result.targetUnverified.length}셀 | 복구 제외: ${view.result.recoveryExcluded.length}건`,
    );
    if (view.result.targetMismatches.length > 0) {
      lines.push(
        `  불일치 좌표(최대 10): ${view.result.targetMismatches.slice(0, 10).map(formatVec3).join(", ")}`,
      );
    }
    if (view.result.targetUnverified.length > 0) {
      lines.push(
        `  미확인 좌표(최대 10): ${view.result.targetUnverified.slice(0, 10).map(formatVec3).join(", ")}`,
      );
    }
    if (view.result.errors.length > 0) {
      lines.push("실행 오류:");
      for (const e of view.result.errors.slice(0, 5)) {
        const safe = sanitizeCliError(e);
        lines.push(`  - [${safe.code}] ${safe.message}`);
      }
    }
  }

  if (view.latestError !== undefined) {
    lines.push(
      `최근 오류: [${view.latestError.code}] (단계: ${view.latestError.phase}) ${sanitizeTerminalText(view.latestError.message)}`,
    );
  }

  if (view.worldGate.unresolvedOperationIds.length > 0) {
    lines.push(
      `격리 원인 미확인 쓰기 (${view.worldGate.unresolvedOperationIds.length}건): ${view.worldGate.unresolvedOperationIds.join(", ")}`,
    );
  }

  if (view.recoveryExcluded !== undefined && view.recoveryExcluded.length > 0) {
    lines.push(...formatExclusionsBlock(view.recoveryExcluded));
  }

  if (view.reconciliation !== undefined) {
    lines.push("--- 사후 대조 (Reconciliation) ---");
    lines.push(`대조 시각: ${view.reconciliation.checkedAt}`);
    lines.push(
      `쓰기 대조: ${view.reconciliation.writes.length}건 | 불일치: ${view.reconciliation.targetMismatches.length}셀 | 미확인: ${view.reconciliation.targetUnverified.length}셀 | 복구 제외: ${view.reconciliation.recoveryExcluded.length}건`,
    );
  }

  // Next command guidance
  if (view.phase === "AWAITING_APPROVAL") {
    lines.push(`다음 명령: voxelmind approve ${view.taskId}`);
  } else if (view.phase === "COMPLETED" && kind === "BUILD") {
    lines.push(`다음 명령(복구 필요 시): voxelmind recover ${view.taskId}`);
  } else if (
    view.phase === "PARTIAL" ||
    view.phase === "FAILED" ||
    view.phase === "INTERRUPTED" ||
    view.worldGate.status === "QUARANTINED"
  ) {
    lines.push(`다음 명령: voxelmind reconcile ${view.taskId}`);
  }

  return lines.join("\n");
}

export function formatApprovalPreview(preview: VerifiedPlanPreview, view: TaskView): string {
  const kind = preview.kind ?? "BUILD";
  const plan = view.plan;
  const isMinecraft = preview.worldId.startsWith("mc-paper:");
  const airCount = preview.target.filter((c) => c.block === AIR_BLOCK_ID).length;
  const alreadyMatched = Math.max(0, preview.target.length - preview.changeCount);
  const lines: string[] = [
    "============================================================",
    `[승인 미리보기 — ${kind}]`,
    `실행 프로파일: ${isMinecraft ? "minecraft (실제 Minecraft Paper 서버 · 모의 설계 모델)" : "simulation (로컬 시뮬레이션)"}`,
    `작업 ID: ${preview.taskId}`,
    `대상 세계: ${preview.worldId}`,
  ];
  if (preview.sourceTaskId !== undefined) {
    lines.push(`원본 작업 (sourceTaskId): ${preview.sourceTaskId}`);
  }
  lines.push(`변경 영역: ${formatRegion(preview.region)}`);
  lines.push(
    `목표 좌표 수: ${preview.target.length}셀 (명시 공기 ${airCount}셀, 이미 일치 ${alreadyMatched}셀) | 예정 변경 수: ${preview.changeCount}건`,
  );
  if (plan !== undefined) {
    lines.push(`사용 블록: ${formatBlockSummaryLine(plan)}`);
  }
  lines.push(`정책 버전: ${preview.policyVersion}`);
  lines.push(`계획 해시 (planHash): ${preview.planHash}`);
  lines.push(`리비전 (revision): ${preview.revision}`);
  lines.push("승인 필요 여부: 예 (명시적 사용자 확인 없이는 실행되지 않습니다)");
  lines.push("실행 제한: 실행 예산 최대 120초(호출당 최대 10초), 승인 유효기간 최대 5분");
  if (kind === "RECOVERY") {
    lines.push(
      "복구 범위: 원본 작업이 공기에서 설치했고 소유 증거가 검증된 좌표만 공기로 복원합니다.",
    );
  } else {
    lines.push("복구 가능 범위: 실제 적용되고 소유 증거가 기록된 배치에 한해 사후 제한 복구 가능.");
  }
  if (preview.recoveryExcluded !== undefined && preview.recoveryExcluded.length > 0) {
    lines.push(...formatExclusionsBlock(preview.recoveryExcluded));
  }
  lines.push("============================================================");
  return lines.join("\n");
}

export function formatExecutionSummary(
  summary: ExecutionSummary,
  kind?: "BUILD" | "RECOVERY",
): string {
  const lines: string[] = [
    `[실행 완료 보고${kind !== undefined ? ` (${kind})` : ""}]`,
    `작업 ID: ${summary.taskId}`,
    ...(summary.executionId !== undefined ? [`실행 ID (executionId): ${summary.executionId}`] : []),
    `최종 상태: ${summary.status}`,
    `실제 적용: ${summary.confirmedApplied.length}건 | 미적용: ${summary.confirmedNotApplied.length}건 | 미발행: ${summary.notIssued.length}건 | 미확인: ${summary.unknown.length}건`,
    `목표 불일치: ${summary.targetMismatches.length}셀 | 목표 미확인: ${summary.targetUnverified.length}셀 | 복구 제외: ${summary.recoveryExcluded.length}건`,
  ];
  if (summary.errors.length > 0) {
    lines.push("실행 오류:");
    for (const e of summary.errors.slice(0, 5)) {
      const safe = sanitizeCliError(e);
      lines.push(`  - [${safe.code}] ${safe.message}`);
    }
  }
  if (summary.recoveryExcluded.length > 0) {
    lines.push(...formatExclusionsBlock(summary.recoveryExcluded));
  }
  if (summary.unknown.length > 0) {
    lines.push("세계 격리: 격리됨 (QUARANTINED) — 종결 증거 및 재관찰 전까지 신규 쓰기 차단");
    lines.push(`다음 명령: voxelmind reconcile ${summary.taskId}`);
  } else if (summary.status === "COMPLETED") {
    lines.push(`다음 명령: voxelmind get ${summary.taskId}`);
  } else {
    lines.push(`다음 명령: voxelmind reconcile ${summary.taskId}`);
  }
  return lines.join("\n");
}

export function formatCancelOutput(taskId: string, accepted: boolean, view?: TaskView): string {
  const lines: string[] = [
    "[작업 취소 결과]",
    `작업 ID: ${taskId}`,
    accepted
      ? "취소 요청 접수: 예 (accepted=true)"
      : "취소 요청 접수: 아니오 — 이미 종결된 작업입니다 (accepted=false)",
  ];
  if (view !== undefined) {
    lines.push(`현재 상태: ${formatPhaseLabel(view.phase)}`);
    lines.push(
      `진행 현황: 예정 ${view.progress.planned} | 확인 적용 ${view.progress.confirmedApplied} | 미확인 ${view.progress.unknown}`,
    );
  }
  return lines.join("\n");
}

export function formatReconcileOutput(
  result: IpcTaskReconcileResult,
  originalView?: TaskView,
): string {
  const lines: string[] = [
    `[사후 대조 결과 (읽기 전용) — ${result.taskId}]`,
    `대상 세계: ${result.worldId}`,
    `대조 시각: ${result.reconciliation.checkedAt}`,
  ];
  if (originalView !== undefined) {
    lines.push(
      `원래 실행 상태: ${formatPhaseLabel(originalView.phase)}${originalView.result !== undefined ? ` (ExecutionSummary: ${originalView.result.status})` : ""}`,
    );
  }
  const closedCount = result.reconciliation.writes.filter((w) => w.processing === "CLOSED").length;
  const unresolvedCount = result.reconciliation.writes.filter(
    (w) => w.processing !== "CLOSED",
  ).length;
  lines.push(
    `쓰기 대조: 총 ${result.reconciliation.writes.length}건 (종결 확인 ${closedCount}건, 미확인/진행 중 ${unresolvedCount}건)`,
  );
  lines.push(
    `목표 불일치: ${result.reconciliation.targetMismatches.length}셀 | 목표 미확인: ${result.reconciliation.targetUnverified.length}셀 | 복구 제외: ${result.reconciliation.recoveryExcluded.length}건`,
  );
  lines.push(`세계 격리 상태: ${GATE_LABELS[result.worldGate.status]}`);
  if (result.quarantineChecked) {
    lines.push(
      result.quarantineReleased
        ? "격리 해제 여부: 해제됨 (종결 증거 및 재관찰 영속 확정 완료)"
        : `격리 해제 여부: 유지됨 (잔여 격리 원인 ${result.remainingQuarantinedCount}건)`,
    );
  }
  if (result.reconciliation.recoveryExcluded.length > 0) {
    lines.push(...formatExclusionsBlock(result.reconciliation.recoveryExcluded));
  }
  if (result.reconciliation.errors.length > 0) {
    lines.push("대조 오류:");
    for (const e of result.reconciliation.errors.slice(0, 5)) {
      const safe = sanitizeCliError(e);
      lines.push(`  - [${safe.code}] ${safe.message}`);
    }
  }
  return lines.join("\n");
}

export function formatDomainErrorOutput(
  error: DomainError,
  extraSecrets: readonly string[] = [],
): string {
  const safe = sanitizeCliError(error, extraSecrets);
  return `오류 [${safe.code}]: ${safe.message}`;
}
