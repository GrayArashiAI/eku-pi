import type { TriggerKind } from '@eku-pi/shared';
import type { MessageRow } from '../db/messages.js';
import type { Clock, TimerHandle } from '../util/clock.js';

export interface QueuedMessage {
  row: MessageRow;
  /** The explicit signal sent with the request; a duplicate push may raise it while queued. */
  signal: TriggerKind | null;
  /** Explicit raise (QQ duplicate) that came after the request was sent; applyOnMessage forces 'called'. */
  raisedInFlight: TriggerKind | null;
  /** Gateway arrival time. */
  arrivedAt: number;
  /** Queued by recovery after a restart, so it is judged without a chime question. */
  recovered: boolean;
}

export interface EntityJudgmentQueueOptions {
  clock: Clock;
  mergeWindowMs: () => number;
  maxPerRequest: () => number;
  /**
   * Runs one request (engine call, then applyOnMessage unless the signal was aborted); never two
   * at once. Must not reject: the gateway reports its own failures.
   */
  run: (batch: readonly QueuedMessage[], signal: AbortSignal) => Promise<void>;
  /** Nothing queued, no window open, nothing in flight. */
  onIdle: () => void;
}

interface Entry {
  msg: QueuedMessage;
  /** Its merge window has closed (or flushNow sent it early). */
  ready: boolean;
}

/**
 * One entity's on_message requests. A message opens a merge window when none is open, and the
 * window is sent when it closes (fixed, not sliding). At most one request is in flight; a window
 * that closes meanwhile is sent when that request ends, and a window larger than the per-request
 * cap goes out as consecutive requests of its oldest messages.
 */
export class EntityJudgmentQueue {
  private readonly waiting: Entry[] = [];
  private windowTimer: TimerHandle | null = null;
  private inFlight: { entries: Entry[]; abort: AbortController } | null = null;
  private readonly idleWaiters: Array<() => void> = [];
  private cancelled = false;

  constructor(private readonly opts: EntityJudgmentQueueOptions) {}

  /** Window open, messages waiting, or a request in flight. */
  get busy(): boolean {
    return this.waiting.length > 0 || this.inFlight !== null || this.windowTimer !== null;
  }

  add(msg: QueuedMessage): void {
    if (this.cancelled) throw new Error('The judgment queue was cancelled');
    if (this.find(msg.row.id)) throw new Error(`Message ${msg.row.id} is already queued`);
    this.waiting.push({ msg, ready: false });
    if (this.windowTimer === null) {
      this.windowTimer = this.opts.clock.setTimeout(
        () => this.closeWindow(),
        this.opts.mergeWindowMs(),
      );
    }
  }

  /** Queued: sets `signal`; in flight: sets `raisedInFlight`. False when the queue does not hold the message. */
  raiseSignal(messageId: string, signal: TriggerKind): boolean {
    const waiting = this.waiting.find((e) => e.msg.row.id === messageId);
    if (waiting) {
      waiting.msg.signal = signal;
      return true;
    }
    const flying = this.inFlight?.entries.find((e) => e.msg.row.id === messageId);
    if (flying) {
      flying.msg.raisedInFlight = signal;
      return true;
    }
    return false;
  }

  /** The message is waiting or in flight. */
  has(messageId: string): boolean {
    return this.find(messageId) !== undefined;
  }

  /** True while a message that arrived at or before `at` has not had its request settled. */
  pendingAtOrBefore(at: number): boolean {
    const before = (e: Entry) => e.msg.arrivedAt <= at;
    return this.waiting.some(before) || (this.inFlight?.entries.some(before) ?? false);
  }

  /** The newest unsettled message from the user above `afterSeq` (in flight or waiting). */
  latestPendingFrom(userId: string, afterSeq: number): QueuedMessage | null {
    let latest: QueuedMessage | null = null;
    for (const e of [...(this.inFlight?.entries ?? []), ...this.waiting]) {
      const { row } = e.msg;
      if (row.userId !== userId || row.seq <= afterSeq) continue;
      if (latest === null || row.seq > latest.row.seq) latest = e.msg;
    }
    return latest;
  }

  /** Sends the open window now. */
  flushNow(): void {
    this.windowTimer?.cancel();
    this.closeWindow();
  }

  whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Drops the window and the waiting messages and aborts the request in flight. */
  cancel(): void {
    this.cancelled = true;
    if (this.windowTimer !== null) {
      this.windowTimer.cancel();
      this.windowTimer = null;
    }
    this.waiting.length = 0;
    this.inFlight?.abort.abort();
    if (!this.inFlight) this.checkIdle();
  }

  private find(messageId: string): Entry | undefined {
    return (
      this.waiting.find((e) => e.msg.row.id === messageId) ??
      this.inFlight?.entries.find((e) => e.msg.row.id === messageId)
    );
  }

  private closeWindow(): void {
    this.windowTimer = null;
    for (const e of this.waiting) e.ready = true;
    this.pump();
  }

  private pump(): void {
    if (this.inFlight !== null) return;
    if (!this.cancelled) {
      const max = this.opts.maxPerRequest();
      const entries: Entry[] = [];
      while (entries.length < max) {
        const head = this.waiting[0];
        if (!head?.ready) break;
        this.waiting.shift();
        entries.push(head);
      }
      if (entries.length > 0) {
        const abort = new AbortController();
        this.inFlight = { entries, abort };
        void this.send(entries, abort.signal);
        return;
      }
    }
    this.checkIdle();
  }

  private async send(entries: readonly Entry[], signal: AbortSignal): Promise<void> {
    try {
      await this.opts.run(
        entries.map((e) => e.msg),
        signal,
      );
    } finally {
      this.inFlight = null;
      this.pump();
    }
  }

  private checkIdle(): void {
    if (this.busy) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
    this.opts.onIdle();
  }
}
