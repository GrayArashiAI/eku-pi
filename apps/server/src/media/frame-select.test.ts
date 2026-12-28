import { describe, expect, it } from 'vitest';
import { pickByFps, pickUniform, playerDelays, roundGifDelays } from './frame-select.js';

describe('pickUniform', () => {
  it('takes every frame when there are fewer than asked for', () => {
    expect(pickUniform(1, 12)).toEqual([0]);
    expect(pickUniform(5, 12)).toEqual([0, 1, 2, 3, 4]);
  });

  it('takes every frame when there are exactly as many', () => {
    expect(pickUniform(12, 12)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('spreads the picks from the first frame to the last over many frames', () => {
    expect(pickUniform(100, 12)).toEqual([0, 9, 18, 27, 36, 45, 54, 63, 72, 81, 90, 99]);
    expect(pickUniform(13, 3)).toEqual([0, 6, 12]);
    expect(pickUniform(50, 1)).toEqual([0]);
  });

  it('refuses counts that are not positive integers', () => {
    expect(() => pickUniform(0, 3)).toThrow();
    expect(() => pickUniform(3, 0)).toThrow();
    expect(() => pickUniform(2.5, 2)).toThrow();
  });
});

describe('pickByFps', () => {
  it('keeps every frame of an animation already within the frame rate', () => {
    expect(pickByFps([100, 100, 100], 15)).toEqual([
      { index: 0, delayMs: 100 },
      { index: 1, delayMs: 100 },
      { index: 2, delayMs: 100 },
    ]);
  });

  it('merges the delays of dropped frames into the kept frame before them', () => {
    // 50 fps down to 15: a frame is kept once 66.7 ms have passed since the last kept one.
    const delays = Array.from({ length: 10 }, () => 20);
    const kept = pickByFps(delays, 15);
    expect(kept.map((k) => k.index)).toEqual([0, 4, 8]);
    expect(kept.map((k) => k.delayMs)).toEqual([80, 80, 40]);
    expect(kept.reduce((s, k) => s + k.delayMs, 0)).toBe(200);
  });

  it('handles uneven delays', () => {
    expect(pickByFps([10, 200, 10, 10, 10], 10)).toEqual([
      { index: 0, delayMs: 210 },
      { index: 2, delayMs: 30 },
    ]);
  });

  it('refuses an empty animation and bad delays', () => {
    expect(() => pickByFps([], 10)).toThrow();
    expect(() => pickByFps([100], 0)).toThrow();
    expect(() => pickByFps([100, -1], 10)).toThrow();
  });
});

describe('playerDelays', () => {
  it('shows delays of 10 ms or less for 100 ms, as players do', () => {
    expect(playerDelays([0, 10, 20])).toEqual([100, 100, 20]);
    expect(playerDelays([11, 100, 1000])).toEqual([11, 100, 1000]);
  });

  it('refuses bad delays', () => {
    expect(() => playerDelays([100, -1])).toThrow();
    expect(() => playerDelays([Number.NaN])).toThrow();
  });
});

describe('roundGifDelays', () => {
  it('rounds to 10 ms with a 20 ms floor', () => {
    expect(roundGifDelays([0, 10, 14, 15, 24, 25, 155, 203, 1000])).toEqual([
      20, 20, 20, 20, 20, 30, 160, 200, 1000,
    ]);
  });
});
