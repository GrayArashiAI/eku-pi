import type { Clock } from '../util/clock.js';

const FREE_FAILURES = 5;
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 60_000;
const FORGET_AFTER_MS = 15 * 60 * 1000;
const MAX_SOURCES = 1000;

interface Failures {
  count: number;
  lastAt: number;
  blockedUntil: number;
}

/**
 * Slows down password guessing per source, an address or a known browser: from the fifth failure on,
 * each one doubles the wait before the next attempt. The wait is short because behind a reverse proxy
 * everyone shares one address, so a stranger who keeps guessing also blocks the owner's new browsers.
 */
export class LoginBackoff {
  /** In order of the last failure, so the first entry is the one to drop when the map is full. */
  private readonly bySource = new Map<string, Failures>();

  constructor(private readonly clock: Clock) {}

  /** 0 when the source may try now. */
  retryAfterSeconds(source: string): number {
    const entry = this.current(source);
    return entry ? Math.max(0, Math.ceil((entry.blockedUntil - this.clock.now()) / 1000)) : 0;
  }

  /** Returns the source's failures so far, this one included. */
  recordFailure(source: string): number {
    const now = this.clock.now();
    const count = (this.current(source)?.count ?? 0) + 1;
    const wait =
      count < FREE_FAILURES
        ? 0
        : Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (count - FREE_FAILURES));
    this.bySource.delete(source);
    const oldest = this.bySource.keys().next();
    if (this.bySource.size >= MAX_SOURCES && !oldest.done) this.bySource.delete(oldest.value);
    this.bySource.set(source, { count, lastAt: now, blockedUntil: now + wait });
    return count;
  }

  reset(source: string): void {
    this.bySource.delete(source);
  }

  private current(source: string): Failures | undefined {
    const entry = this.bySource.get(source);
    return entry && this.clock.now() - entry.lastAt < FORGET_AFTER_MS ? entry : undefined;
  }
}
