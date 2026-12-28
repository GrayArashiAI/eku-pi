import type { Clock } from '../util/clock.js';

interface TrackedMessage {
  remaining: number;
  waiters: Array<() => void>;
}

/** Counts the unfinished jobs of each message, so a caller can wait for some messages. */
export class MessageJobTracker {
  private readonly tracked = new Map<string, TrackedMessage>();

  constructor(private readonly clock: Clock) {}

  add(messageId: string): void {
    const message = this.tracked.get(messageId);
    if (message) message.remaining += 1;
    else this.tracked.set(messageId, { remaining: 1, waiters: [] });
  }

  /** One of the message's jobs ended; the last one lets its waiters go. */
  done(messageId: string): void {
    const message = this.tracked.get(messageId);
    if (!message) return;
    message.remaining -= 1;
    if (message.remaining > 0) return;
    this.tracked.delete(messageId);
    for (const waiter of message.waiters) waiter();
  }

  /** Resolves once every job of these messages has ended, or after timeoutMs. */
  waitFor(messageIds: readonly string[], timeoutMs: number): Promise<void> {
    const messages = [...new Set(messageIds)]
      .map((id) => this.tracked.get(id))
      .filter((m): m is TrackedMessage => m !== undefined);
    if (messages.length === 0 || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let left = messages.length;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        timer.cancel();
        resolve();
      };
      const timer = this.clock.setTimeout(finish, timeoutMs);
      for (const message of messages) {
        message.waiters.push(() => {
          left -= 1;
          if (left === 0) finish();
        });
      }
    });
  }
}
