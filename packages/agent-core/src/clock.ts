export interface MonotonicWallClock {
  nowIso(): string;
  nowWallMs(): number;
  nowMonoMs(): number;
}

export type TimerHandle = Readonly<{
  cancel(): void;
}>;

export interface TimerScheduler {
  schedule(delayMs: number, callback: () => void): TimerHandle;
}

export function createSystemMonotonicWallClock(nowIsoOverride?: () => string): MonotonicWallClock {
  if (nowIsoOverride !== undefined) {
    return {
      nowIso(): string {
        return nowIsoOverride();
      },
      nowWallMs(): number {
        return Date.parse(nowIsoOverride());
      },
      nowMonoMs(): number {
        return Number(process.hrtime.bigint() / 1_000_000n);
      },
    };
  }
  return {
    nowIso(): string {
      return new Date().toISOString();
    },
    nowWallMs(): number {
      return Date.now();
    },
    nowMonoMs(): number {
      return Number(process.hrtime.bigint() / 1_000_000n);
    },
  };
}

export function createNodeTimerScheduler(): TimerScheduler {
  return {
    schedule(delayMs: number, callback: () => void): TimerHandle {
      const clampedDelay = Math.max(0, Math.floor(delayMs));
      const timer = setTimeout(callback, clampedDelay);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      let cancelled = false;
      return {
        cancel(): void {
          if (!cancelled) {
            cancelled = true;
            clearTimeout(timer);
          }
        },
      };
    },
  };
}

export type ScheduledCallSignal = Readonly<{
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}>;

export function createScopedCallSignalWithScheduler(
  parentSignal: AbortSignal,
  timeoutMs: number | undefined,
  scheduler: TimerScheduler,
): ScheduledCallSignal {
  const controller = new AbortController();
  let didTimeout = false;

  const onParentAbort = (): void => {
    controller.abort(parentSignal.reason);
  };

  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  let handle: TimerHandle | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    handle = scheduler.schedule(timeoutMs, () => {
      if (controller.signal.aborted) return;
      didTimeout = true;
      controller.abort(new Error("CALL_TIMEOUT"));
    });
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      if (handle !== undefined) {
        handle.cancel();
        handle = undefined;
      }
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}
