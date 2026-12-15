import { type TaskRequest } from "./contracts.js";
import { errFrom, ok, type Result } from "./errors.js";
import { validateObjectKeys } from "./primitives.js";
import { type ExecutionSummary, type TaskReceipt, type TaskView } from "./task.js";

export type CancelTaskResult = Readonly<{ accepted: boolean }>;

export interface TaskService {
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
  cancel(taskId: string): Promise<Result<CancelTaskResult>>;
  get(taskId: string): Promise<Result<TaskView>>;
  prepareRecovery(
    taskId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Result<TaskReceipt>>;
}

export function validateCancelTaskResult(
  value: unknown,
  label = "cancelTaskResult",
): Result<CancelTaskResult> {
  const objResult = validateObjectKeys(value, label, ["accepted"]);
  if (!objResult.ok) {
    return objResult;
  }
  if (typeof objResult.value["accepted"] !== "boolean") {
    return errFrom("INVALID_INPUT", `${label}.accepted must be a boolean`);
  }
  return ok({ accepted: objResult.value["accepted"] });
}

export function isCancelTaskResult(value: unknown): value is CancelTaskResult {
  return validateCancelTaskResult(value).ok;
}
