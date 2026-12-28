import { describe, expect, it } from 'vitest';
import { VirtualClock } from './virtual-clock.js';

describe('VirtualClock', () => {
  it('fires timers on whole milliseconds, never early', async () => {
    const clock = new VirtualClock(1000);
    const fired: number[] = [];
    clock.setTimeout(() => fired.push(clock.now()), 2.2);
    await clock.advanceTo(1002);
    expect(fired).toEqual([]);
    await clock.advanceTo(1003);
    expect(fired).toEqual([1003]);
  });

  it('reports the next pending timer, skipping cancelled ones', async () => {
    const clock = new VirtualClock(0);
    expect(clock.nextTimerAt()).toBeNull();
    const early = clock.setTimeout(() => {}, 10);
    clock.setTimeout(() => {}, 30);
    expect(clock.nextTimerAt()).toBe(10);
    early.cancel();
    expect(clock.nextTimerAt()).toBe(30);
    await clock.advanceTo(30);
    expect(clock.nextTimerAt()).toBeNull();
  });
});
