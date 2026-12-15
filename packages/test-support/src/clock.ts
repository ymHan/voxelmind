import { isUtcIsoTimestamp } from "@voxelmind/shared";

export interface TestClock {
  now(): string;
  nowMs(): number;
  advanceMs(deltaMs: number): string;
  setIso(iso: string): void;
}

export function createTestClock(initialIso = "2026-12-15T00:00:00.000Z"): TestClock {
  if (!isUtcIsoTimestamp(initialIso)) {
    throw new Error(`Invalid initial UTC ISO 8601 timestamp: "${initialIso}"`);
  }
  let currentMs = Date.parse(initialIso);

  return {
    now(): string {
      return new Date(currentMs).toISOString();
    },
    nowMs(): number {
      return currentMs;
    },
    advanceMs(deltaMs: number): string {
      if (!Number.isSafeInteger(deltaMs) || deltaMs < 0) {
        throw new Error(`deltaMs must be a non-negative safe integer (got ${deltaMs})`);
      }
      currentMs += deltaMs;
      return new Date(currentMs).toISOString();
    },
    setIso(iso: string): void {
      if (!isUtcIsoTimestamp(iso)) {
        throw new Error(`Invalid UTC ISO 8601 timestamp: "${iso}"`);
      }
      currentMs = Date.parse(iso);
    },
  };
}

export type SignalGate = Readonly<{
  promise: Promise<undefined>;
  resolve: () => void;
}>;

export function createDeferred(): SignalGate {
  let resolveFn: (() => void) | undefined;

  const promise = new Promise<undefined>((resolve) => {
    resolveFn = () => {
      resolve(undefined);
    };
  });

  if (resolveFn === undefined) {
    throw new Error("SignalGate initialization failed");
  }

  return {
    promise,
    resolve: resolveFn,
  };
}
