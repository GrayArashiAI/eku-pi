import type { TypingResult } from '../adapters/platform.js';
import type { Clock, TimerHandle } from '../util/clock.js';

/** The longest QQ shows it for one request. */
const SHOW_SEC = 60;
const RENEW_MS = 50_000;

/**
 * "Typing" on the other side of a direct chat while a turn works on a message. The platform takes
 * it away with each message she sends, so it stays off after one until show() is called again.
 */
export class TypingIndicator {
  private renewal: TimerHandle | null = null;
  /** The other side may be seeing it. */
  private up = false;
  private pending = 0;
  /** One request at a time, so none overtakes an earlier one. */
  private queue: Promise<void> = Promise.resolve();
  private over = false;

  constructor(
    private readonly opts: {
      /** 0 seconds takes it back. */
      show: (seconds: number) => Promise<TypingResult>;
      clock: Clock;
      onFailure: (detail: { code?: number; error: string }) => void;
    },
  ) {}

  show(): void {
    if (this.over || this.renewal) return;
    this.request(SHOW_SEC);
    this.renewal = this.opts.clock.setTimeout(() => {
      this.renewal = null;
      this.show();
    }, RENEW_MS);
  }

  /** A message of hers has arrived. */
  sent(): void {
    this.stopRenewing();
    // A request still on its way may show it again after the message.
    this.up = this.pending > 0;
  }

  end(): void {
    this.stopRenewing();
    this.over = true;
    if (this.up) this.request(0);
  }

  private stopRenewing(): void {
    this.renewal?.cancel();
    this.renewal = null;
  }

  private request(seconds: number): void {
    this.up = seconds > 0;
    this.pending += 1;
    this.queue = this.queue.then(async () => {
      const result = await this.opts.show(seconds);
      this.pending -= 1;
      if (result.ok) return;
      // Whatever QQ minds about this message, it minds the next time too.
      this.stopRenewing();
      this.over = true;
      this.up = false;
      this.opts.onFailure({
        ...(result.code !== undefined ? { code: result.code } : {}),
        error: result.error,
      });
    });
  }
}
