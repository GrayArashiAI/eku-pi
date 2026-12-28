import { describe, expect, it } from 'vitest';
import { sumUsage } from './usage.js';

const usage = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
});

describe('sumUsage', () => {
  it('counts the cached part of a prompt as input too, so a hit ratio never passes 1', () => {
    expect(sumUsage([])).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    expect(sumUsage([usage(100, 900, 0, 10), usage(50, 0, 30, 5)])).toEqual({
      inputTokens: 1080,
      cachedInputTokens: 900,
      outputTokens: 15,
      costUsd: 1,
    });
  });
});
