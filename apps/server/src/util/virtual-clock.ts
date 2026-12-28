import type { Clock, TimerHandle } from './clock.js';

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface ScheduledTask {
  id: number;
  fireAt: number;
  fn: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual clock for the tests and the judgment replay.
 */
export class VirtualClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private tasks: ScheduledTask[] = [];
  private readonly autoAdvanceSleep: boolean;

  constructor(
    initialMs = Date.parse('2026-12-18T08:00:00Z'),
    options?: { autoAdvanceSleep?: boolean },
  ) {
    this.currentMs = initialMs;
    this.autoAdvanceSleep = options?.autoAdvanceSleep ?? false;
  }

  now(): number {
    return this.currentMs;
  }

  setNow(ms: number): void {
    this.currentMs = ms;
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    const task: ScheduledTask = {
      id: this.nextId++,
      // Whole milliseconds, as Date.now() reads after a real timer: a computed delay such as a
      // chime pause would otherwise store fractional times in integer columns.
      fireAt: this.currentMs + Math.max(0, Math.ceil(delayMs)),
      fn,
      cancelled: false,
    };
    this.tasks.push(task);
    this.tasks.sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
    return {
      cancel: () => {
        task.cancelled = true;
      },
    };
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    if (this.autoAdvanceSleep) {
      return this.advanceBy(ms);
    }
    return new Promise((resolve) => {
      this.setTimeout(resolve, ms);
    });
  }

  async advanceBy(ms: number, settle?: () => Promise<void>): Promise<void> {
    const target = this.currentMs + Math.max(0, ms);
    await this.advanceTo(target, settle);
  }

  /**
   * Fires the due timers in order and awaits `settle` after each one, so whatever a timer starts
   * has run before time moves on. The default settle is one macrotask, which drains promise
   * chains that do no real I/O; callers with real I/O pass a stronger hook (Gateway.settled).
   */
  async advanceTo(targetMs: number, settle: () => Promise<void> = nextMacrotask): Promise<void> {
    while (true) {
      this.tasks = this.tasks.filter((t) => !t.cancelled);
      const next = this.tasks[0];
      if (!next || next.fireAt > targetMs) break;
      this.tasks.shift();
      this.currentMs = next.fireAt;
      next.fn();
      await settle();
    }
    if (targetMs > this.currentMs) {
      this.currentMs = targetMs;
    }
  }

  pendingCount(): number {
    return this.tasks.filter((t) => !t.cancelled).length;
  }

  /** When the earliest pending timer fires; null when none is pending. */
  nextTimerAt(): number | null {
    return this.tasks.find((t) => !t.cancelled)?.fireAt ?? null;
  }
}
