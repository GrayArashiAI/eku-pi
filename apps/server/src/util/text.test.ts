import { describe, expect, it } from 'vitest';
import { formatCount, oneLine } from './text.js';

describe('oneLine', () => {
  it('collapses whitespace and line breaks and trims the ends', () => {
    expect(oneLine(' 一 \n\t 二\u3000三 ')).toBe('一 二 三');
  });
});

describe('formatCount', () => {
  it('counts in 万 from ten thousand on', () => {
    expect([0, 9999, 10_000, 12_345, 1_234_567].map(formatCount)).toEqual([
      '0',
      '9999',
      '1万',
      '1.2万',
      '123.5万',
    ]);
  });
});
