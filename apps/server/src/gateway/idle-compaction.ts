import type { Logger } from 'pino';
import type { Clock, TimerHandle } from '../util/clock.js';
import type { TurnRunner } from './types.js';

/**
 * An entity's idle compaction: armed after a turn, it outlives the entity's gateway state, which
 * is released once the entity is idle.
 */
interface IdleCompaction {
  timer: TimerHandle | null;
  /** When the timer fires, or fired. */
  dueAt: number;
  /** The runner's compactIdle, until it settles; never rejects. */
  running: Promise<void> | null;
}

/** Compacts the session of a chat that has been quiet until its cache expired. */
export class IdleCompactions {
  private readonly entries = new Map<string, IdleCompaction>();

  constructor(
    private readonly opts: {
      runner: Pick<TurnRunner, 'compactIdle' | 'abortTurn'>;
      logger: Logger;
      clock: Clock;
      /** False while a turn is due or running, or the entity is halted or disabled. */
      mayRun: (entityId: string) => boolean;
    },
  ) {}

  /** The entities with one armed or running. */
  entityIds(): string[] {
    return [...this.entries.keys()];
  }

  /** Settles when the entity's compaction ends; null while none runs. */
  running(entityId: string): Promise<void> | null {
    return this.entries.get(entityId)?.running ?? null;
  }

  /** Replaces the entity's idle-compaction timer; it fires once the session's cache has expired. */
  arm(entityId: string, afterMs: number): void {
    const known = this.entries.get(entityId);
    known?.timer?.cancel();
    const dueAt = this.opts.clock.now() + afterMs;
    const entry: IdleCompaction = known ?? { timer: null, dueAt, running: null };
    entry.dueAt = dueAt;
    entry.timer = this.opts.clock.setTimeout(() => this.onTimer(entityId, entry), afterMs);
    this.entries.set(entityId, entry);
  }

  /**
   * Cancels the entity's idle-compaction timer and, when the compaction runs, aborts it through
   * the runner and waits for it to end. Returns when it was due, null without one. Never rejects.
   */
  async end(entityId: string): Promise<number | null> {
    const entry = this.entries.get(entityId);
    if (!entry) return null;
    const { dueAt } = entry;
    entry.timer?.cancel();
    entry.timer = null;
    const running = entry.running;
    if (!running) {
      this.entries.delete(entityId);
      return dueAt;
    }
    try {
      await this.opts.runner.abortTurn(entityId);
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'abortTurn failed for the idle compaction');
    }
    // Removes the entry once it settles.
    await running;
    return dueAt;
  }

  /**
   * Skips only for a turn that is due or running, which arms the timer again when it ends. A
   * chime wait or a busy judgment queue does not hold the compaction back: neither touches the
   * session, either can end with no turn after it, and a turn that does follow aborts the
   * compaction in startTurn.
   */
  private onTimer(entityId: string, entry: IdleCompaction): void {
    if (this.entries.get(entityId) !== entry) return;
    entry.timer = null;
    try {
      if (!this.opts.mayRun(entityId)) {
        this.entries.delete(entityId);
        return;
      }
      entry.running = this.run(entityId, entry);
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'Failed to start the idle compaction');
      this.entries.delete(entityId);
    }
  }

  /** The runner's compactIdle; settles when it does and never rejects. */
  private async run(entityId: string, entry: IdleCompaction): Promise<void> {
    try {
      const result = await this.opts.runner.compactIdle(entityId);
      this.opts.logger.info({ entityId, result }, 'Idle compaction finished');
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'Idle compaction threw');
    } finally {
      entry.running = null;
      if (this.entries.get(entityId) === entry && entry.timer === null) {
        this.entries.delete(entityId);
      }
    }
  }
}
