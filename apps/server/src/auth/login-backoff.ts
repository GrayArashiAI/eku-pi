import type { Clock } from '../util/clock.js';

const FREE_FAILURES = 5;
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 60_000;
const FORGET_AFTER_MS = 15 * 60 * 1000;
const MAX_ADDRESSES = 1000;

interface Failures {
  count: number;
  lastAt: number;
  blockedUntil: number;
}

/**
 * Slows down password guessing per address: from the fifth failure on, each one doubles the wait
 * before the next attempt. The wait is short because behind a reverse proxy everyone shares one
 * address: a stranger who keeps guessing keeps the owner out too, but only until they stop.
 */
export class LoginBackoff {
  /** In order of the last failure, so the first entry is the one to drop when the map is full. */
  private readonly byAddress = new Map<string, Failures>();

  constructor(private readonly clock: Clock) {}

  /** 0 when the address may try now. */
  retryAfterSeconds(address: string): number {
    const entry = this.current(address);
    return entry ? Math.max(0, Math.ceil((entry.blockedUntil - this.clock.now()) / 1000)) : 0;
  }

  /** Returns the address's failures so far, this one included. */
  recordFailure(address: string): number {
    const now = this.clock.now();
    const count = (this.current(address)?.count ?? 0) + 1;
    const wait =
      count < FREE_FAILURES
        ? 0
        : Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (count - FREE_FAILURES));
    this.byAddress.delete(address);
    const oldest = this.byAddress.keys().next();
    if (this.byAddress.size >= MAX_ADDRESSES && !oldest.done) this.byAddress.delete(oldest.value);
    this.byAddress.set(address, { count, lastAt: now, blockedUntil: now + wait });
    return count;
  }

  reset(address: string): void {
    this.byAddress.delete(address);
  }

  private current(address: string): Failures | undefined {
    const entry = this.byAddress.get(address);
    return entry && this.clock.now() - entry.lastAt < FORGET_AFTER_MS ? entry : undefined;
  }
}
