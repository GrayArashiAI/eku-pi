import type { Logger } from 'pino';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock, TimerHandle } from '../util/clock.js';
import { type MemoryExtractor, productionLimits, type RunReport } from './extractor.js';
import type { MemoryRepository } from './repository.js';
import { bookId, type MemoryBookKey } from './types.js';

export interface MemorySchedulerOptions {
  extractor: MemoryExtractor;
  repo: MemoryRepository;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
}

interface ActiveRun {
  key: MemoryBookKey;
  controller: AbortController;
  done: Promise<void>;
  rerun: boolean;
}

/**
 * Runs extraction book by book: one FIFO, at most runConcurrency runs at once and one per book.
 * A book that used up its batches goes to the back, so a long backfill takes turns with the
 * others; a book whose spans wait for a retry gets one timer at the earliest of them.
 */
export class MemoryScheduler {
  private readonly queue: MemoryBookKey[] = [];
  private readonly queued = new Set<string>();
  private readonly running = new Map<string, ActiveRun>();
  private readonly timers = new Map<string, TimerHandle>();
  /** Groups whose books start no run, with the number of holds on each. */
  private readonly held = new Map<string, number>();
  private stopped = false;

  constructor(private readonly opts: MemorySchedulerOptions) {}

  /** Queued once at the back; during the book's run it marks a rerun. Ignored after stop(). */
  request(key: MemoryBookKey): void {
    if (this.stopped) return;
    const id = bookId(key);
    const active = this.running.get(id);
    if (active) {
      active.rerun = true;
      return;
    }
    if (this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push(key);
    this.pump();
  }

  isRunning(key: MemoryBookKey): boolean {
    return this.running.has(bookId(key));
  }

  /**
   * Requests every book with rows released but not extracted, or times it for the earliest
   * retry of its spans; a book whose persona has memory off ends its run at once. A book over
   * its cap is requested whatever its spans wait for, since the run compacts it after them.
   */
  recoverOnStart(): void {
    const now = this.opts.clock.now();
    for (const key of this.opts.repo.listBooks()) {
      const pending = this.opts.repo
        .listSpans(key)
        .filter((s) => s.extractedToSeq < s.releaseToSeq);
      if (
        pending.some((s) => s.nextAttemptAt === null || s.nextAttemptAt <= now) ||
        this.opts.extractor.isOverCap(key)
      ) {
        this.request(key);
      } else if (pending.length > 0) {
        this.armRetry(key);
      }
    }
  }

  /**
   * Requests the book when one of its spans has released rows left and waits for no retry time,
   * unless it is running. A span a run left idle (no entity on its view, no usable
   * memory_extract step) has no retry time, and once closed it gets no further release, so
   * without this nothing would ask for it again before a restart.
   */
  requestIfReleased(key: MemoryBookKey): void {
    if (this.running.has(bookId(key))) return;
    const now = this.opts.clock.now();
    const released = this.opts.repo
      .listSpans(key)
      .some(
        (s) =>
          s.extractedToSeq < s.releaseToSeq && (s.nextAttemptAt === null || s.nextAttemptAt <= now),
      );
    if (released) this.request(key);
  }

  /**
   * Runs `fn` while no run of the group's books is in progress: their runs are aborted (an
   * in-flight batch is not written) and awaited first, and the group's books start no run until
   * `fn` settles; each aborted book is requested again after it.
   */
  async quiesceGroup<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    this.held.set(groupId, (this.held.get(groupId) ?? 0) + 1);
    try {
      const runs = [...this.running.values()].filter((r) => r.key.groupId === groupId);
      for (const run of runs) {
        run.rerun = true;
        run.controller.abort(new Error('Memory runs of the group are on hold'));
      }
      await Promise.all(runs.map((r) => r.done));
      return await fn();
    } finally {
      const holds = (this.held.get(groupId) ?? 1) - 1;
      if (holds > 0) this.held.set(groupId, holds);
      else this.held.delete(groupId);
      this.pump();
    }
  }

  /** Resolves once no run is queued or running. */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.all([...this.running.values()].map((r) => r.done));
    }
  }

  /** Aborts the runs (an in-flight batch is not written), clears the timers and waits. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) timer.cancel();
    this.timers.clear();
    this.queue.length = 0;
    this.queued.clear();
    const runs = [...this.running.values()];
    for (const run of runs) run.controller.abort(new Error('Memory scheduler stopped'));
    await Promise.all(runs.map((r) => r.done));
  }

  /** Starts queued books in order up to runConcurrency; a held group's books keep their place. */
  private pump(): void {
    const limit = this.opts.settings.get().memory.runConcurrency;
    let i = 0;
    while (!this.stopped && this.running.size < limit && i < this.queue.length) {
      const key = this.queue[i];
      if (!key) throw new Error(`Memory queue has no book at ${i}`);
      if (this.held.has(key.groupId)) {
        i += 1;
        continue;
      }
      this.queue.splice(i, 1);
      const id = bookId(key);
      this.queued.delete(id);
      this.start(id, key);
    }
  }

  private start(id: string, key: MemoryBookKey): void {
    this.timers.get(id)?.cancel();
    this.timers.delete(id);
    const controller = new AbortController();
    const active: ActiveRun = { key, controller, done: Promise.resolve(), rerun: false };
    this.running.set(id, active);
    active.done = (async () => {
      // The caller (a hook in a turn's path or a gateway ingest) returns before the run starts.
      await null;
      let report: RunReport | null = null;
      try {
        report = await this.opts.extractor.run(
          key,
          productionLimits(this.opts.settings.get()),
          controller.signal,
        );
      } catch (err) {
        this.opts.logger.error({ err, ...key }, 'Memory extraction run failed');
      } finally {
        this.running.delete(id);
      }
      this.finished(key, report, active.rerun);
    })();
  }

  private finished(key: MemoryBookKey, report: RunReport | null, rerun: boolean): void {
    if (this.stopped) return;
    if (report?.stoppedBy === 'limit' || rerun) this.request(key);
    else this.armRetry(key);
    this.pump();
  }

  /** One timer per book, at the earliest future retry of a span with rows left. */
  private armRetry(key: MemoryBookKey): void {
    const id = bookId(key);
    this.timers.get(id)?.cancel();
    this.timers.delete(id);
    const now = this.opts.clock.now();
    let earliest: number | null = null;
    for (const span of this.opts.repo.listSpans(key)) {
      if (span.extractedToSeq >= span.releaseToSeq || span.nextAttemptAt === null) continue;
      if (span.nextAttemptAt <= now) continue;
      if (earliest === null || span.nextAttemptAt < earliest) earliest = span.nextAttemptAt;
    }
    if (earliest === null) return;
    this.timers.set(
      id,
      this.opts.clock.setTimeout(() => {
        this.timers.delete(id);
        this.request(key);
      }, earliest - now),
    );
  }
}
