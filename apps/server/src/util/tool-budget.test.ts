import { describe, expect, it } from 'vitest';
import { stageTimeoutMs } from './tool-budget.js';

describe('stageTimeoutMs', () => {
  const now = 1_000_000;

  it('gives a stage its own timeout while the budget lasts longer', () => {
    expect(stageTimeoutMs(20_000, now + 600_000, now)).toBe(20_000);
  });

  it('caps a stage at what is left of the budget', () => {
    expect(stageTimeoutMs(20_000, now + 5_000, now)).toBe(5_000);
  });

  it('leaves nothing once the deadline has passed', () => {
    expect(stageTimeoutMs(20_000, now, now)).toBe(0);
    expect(stageTimeoutMs(20_000, now - 1_000, now)).toBe(-1_000);
  });
});
