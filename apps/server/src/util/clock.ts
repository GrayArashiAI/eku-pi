export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, delayMs: number): TimerHandle;
  sleep(ms: number): Promise<void>;
}

/**
 * Runs a wait that a clock timer ends at the latest. Work that a settle hook counts passes one
 * that leaves the count while the wait runs: a virtual clock advanced with that hook would
 * otherwise wait for the work while the work waits for the clock.
 */
export type ClockWait = <T>(wait: () => Promise<T>) => Promise<T>;

export class RealClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    const timer = setTimeout(fn, delayMs);
    return {
      cancel: () => clearTimeout(timer),
    };
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
