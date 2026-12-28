import { describe, expect, it } from 'vitest';
import { enteredPricing, formatPrices } from './model-draft.js';

const prices = (input: string, cached = '', output = '') => ({
  inputPerMillionUsd: input,
  cachedInputPerMillionUsd: cached,
  outputPerMillionUsd: output,
});

describe('enteredPricing', () => {
  it('leaves an empty field to the public price and keeps a zero', () => {
    expect(enteredPricing(prices('0', ' ', '2.5'))).toEqual({
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 2.5,
    });
  });

  it('refuses anything that is not a plain number', () => {
    for (const raw of ['-1', '1e3', '$2', '1,5']) expect(enteredPricing(prices(raw))).toBeNull();
  });
});

describe('formatPrices', () => {
  it('shows the entered price over the public one', () => {
    const listedPricing = { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 };
    expect(formatPrices({ pricing: {}, listedPricing })).toBe('$0.3 / $2.5');
    expect(formatPrices({ pricing: { inputPerMillionUsd: 0 }, listedPricing })).toBe('$0 / $2.5');
    expect(formatPrices({ pricing: { inputPerMillionUsd: 1 }, listedPricing: {} })).toBe('$1 / —');
    expect(formatPrices({ pricing: {}, listedPricing: {} })).toBe('—');
  });
});
