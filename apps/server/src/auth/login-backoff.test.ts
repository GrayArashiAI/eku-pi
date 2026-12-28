import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../util/virtual-clock.js';
import { LoginBackoff } from './login-backoff.js';

describe('LoginBackoff', () => {
  it('doubles the wait from the fifth failure on, up to a minute', async () => {
    const clock = new VirtualClock();
    const backoff = new LoginBackoff(clock);
    const waits: number[] = [];
    for (let i = 0; i < 13; i++) {
      backoff.recordFailure('10.0.0.1');
      const wait = backoff.retryAfterSeconds('10.0.0.1');
      waits.push(wait);
      await clock.advanceBy(wait * 1000);
      expect(backoff.retryAfterSeconds('10.0.0.1')).toBe(0);
    }
    expect(waits).toEqual([0, 0, 0, 0, 1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(backoff.retryAfterSeconds('10.0.0.2')).toBe(0);
  });

  it('starts over after a success or 15 quiet minutes', async () => {
    const clock = new VirtualClock();
    const backoff = new LoginBackoff(clock);
    for (let i = 0; i < 4; i++) backoff.recordFailure('a');
    backoff.reset('a');
    expect(backoff.recordFailure('a')).toBe(1);

    await clock.advanceBy(15 * 60 * 1000 - 1);
    expect(backoff.recordFailure('a')).toBe(2);
    await clock.advanceBy(15 * 60 * 1000);
    expect(backoff.recordFailure('a')).toBe(1);
  });

  it('remembers a bounded number of addresses, dropping the one quiet for longest', () => {
    const backoff = new LoginBackoff(new VirtualClock());
    for (let i = 0; i < 1000; i++) backoff.recordFailure(`h${i}`);
    // Failing again makes h0 the most recent one, so h1 is dropped for the new address.
    expect(backoff.recordFailure('h0')).toBe(2);
    backoff.recordFailure('new');
    expect(backoff.recordFailure('h0')).toBe(3);
    expect(backoff.recordFailure('h1')).toBe(1);
  });
});
