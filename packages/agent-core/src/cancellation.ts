export interface ActivePreparationTask {
  readonly taskId: string;
  readonly canonicalWorldId: string;
  readonly principalId: string;
  readonly abortController: AbortController;
  cancelRequested: boolean;
  donePromise: Promise<void>;
}

/**
 * Tracks active in-process preparation runners per taskId so:
 * - Duplicate background preparation pipelines are NEVER launched for the same taskId
 * - Explicit cancel() can immediately abort in-flight WorldPort/LlmPort operations
 * - Service shutdown awaits every active background runner cleanly with zero dangling promises
 */
export class PreparationTaskRegistry {
  private readonly active = new Map<string, ActivePreparationTask>();
  private readonly launchedOnce = new Set<string>();

  hasLaunched(taskId: string): boolean {
    return this.launchedOnce.has(taskId);
  }

  markLaunched(taskId: string): boolean {
    if (this.launchedOnce.has(taskId)) {
      return false;
    }
    this.launchedOnce.add(taskId);
    return true;
  }

  setActive(task: ActivePreparationTask): void {
    this.active.set(task.taskId, task);
  }

  getActive(taskId: string): ActivePreparationTask | undefined {
    return this.active.get(taskId);
  }

  deleteActive(taskId: string): void {
    this.active.delete(taskId);
  }

  getActiveCount(): number {
    return this.active.size;
  }

  abortTask(taskId: string): boolean {
    const entry = this.active.get(taskId);
    if (entry === undefined) {
      return false;
    }
    entry.cancelRequested = true;
    if (!entry.abortController.signal.aborted) {
      entry.abortController.abort(new Error("TASK_CANCELLED"));
    }
    return true;
  }

  async waitForTask(taskId: string): Promise<void> {
    const entry = this.active.get(taskId);
    if (entry !== undefined) {
      await entry.donePromise;
    }
  }

  async abortAllAndDrain(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const entry of this.active.values()) {
      entry.cancelRequested = true;
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(new Error("SERVICE_SHUTDOWN"));
      }
      promises.push(entry.donePromise);
    }
    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
  }
}
