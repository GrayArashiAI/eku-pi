import { describe, expect, it } from 'vitest';
import { cutText, headOf, sliceEnd } from './text.js';

describe('sliceEnd', () => {
  it('moves back only from the middle of a surrogate pair', () => {
    expect([1, 2, 3, 4, 9].map((end) => sliceEnd('甲😀乙', end))).toEqual([1, 1, 3, 4, 9]);
    expect(sliceEnd('甲😀乙', 0)).toBe(0);
  });
});

describe('headOf', () => {
  it('leaves half an emoji out', () => {
    expect([-1, 0, 1, 2, 3, 9].map((n) => headOf('甲😀乙', n))).toEqual([
      '',
      '',
      '甲',
      '甲',
      '甲😀',
      '甲😀乙',
    ]);
  });
});

describe('cutText', () => {
  it('counts the ellipsis and never leaves half an emoji', () => {
    expect(cutText('一二三', 3)).toBe('一二三');
    expect(cutText('一二三四', 3)).toBe('一二…');
    expect(cutText('一😀三四', 3)).toBe('一…');
    expect(cutText('一二', 0)).toBe('…');
  });
});
