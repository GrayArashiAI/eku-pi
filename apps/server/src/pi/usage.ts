import type { Usage } from '@earendil-works/pi-ai';

export interface TokenUsage {
  /** The whole prompt, whatever part of it the provider's cache served. */
  inputTokens: number;
  /** The part of inputTokens read from the cache. */
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** What model calls used. pi's `input` leaves out what was read from the cache or written to it. */
export function sumUsage(usages: readonly Usage[]): TokenUsage {
  const sum: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
  for (const u of usages) {
    sum.inputTokens += u.input + u.cacheRead + u.cacheWrite;
    sum.cachedInputTokens += u.cacheRead;
    sum.outputTokens += u.output;
    sum.costUsd += u.cost.total;
  }
  return sum;
}
