import { describe, expect, it } from 'vitest';
import { dhashFromGrey9x8, hammingHex, maxChannelDelta } from './dhash.js';

/** 9×8 greyscale bytes from a function of (row, column). */
function grey(f: (row: number, col: number) => number): Uint8Array {
  const out = new Uint8Array(72);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 9; col++) out[row * 9 + col] = f(row, col);
  }
  return out;
}

describe('dhash', () => {
  it('turns known 9×8 vectors into hex, most significant bit first', () => {
    expect(dhashFromGrey9x8(grey(() => 128))).toBe('0000000000000000');
    // Every pixel brighter than its right neighbour.
    expect(dhashFromGrey9x8(grey((_r, c) => 255 - c * 20))).toBe('ffffffffffffffff');
    // Brightening to the right never sets a bit.
    expect(dhashFromGrey9x8(grey((_r, c) => c * 20))).toBe('0000000000000000');
    expect(dhashFromGrey9x8(grey((r, c) => (r === 0 ? 255 - c * 20 : 0)))).toBe('ff00000000000000');
    expect(dhashFromGrey9x8(grey((r, c) => (r === 0 && c === 0 ? 9 : 0)))).toBe('8000000000000000');
    expect(dhashFromGrey9x8(grey((r, c) => (r === 7 && c === 7 ? 9 : 0)))).toBe('0000000000000001');
    // Row 2, columns 3 and 4: bits 2·8+3 and 2·8+4 from the top.
    expect(dhashFromGrey9x8(grey((r, c) => (r === 2 && (c === 3 || c === 4) ? 9 - c : 0)))).toBe(
      '0000180000000000',
    );
    expect(() => dhashFromGrey9x8(new Uint8Array(71))).toThrow(/9×8/);
  });

  it('counts differing bits symmetrically and refuses malformed hashes', () => {
    const a = '8000000000000001';
    const b = 'ffffffffffffffff';
    expect(hammingHex(a, '0000000000000000')).toBe(2);
    expect(hammingHex(a, b)).toBe(62);
    expect(hammingHex(b, a)).toBe(62);
    expect(hammingHex(b, b)).toBe(0);
    expect(hammingHex('0123456789abcdef', 'fedcba9876543210')).toBe(
      hammingHex('fedcba9876543210', '0123456789abcdef'),
    );
    for (const bad of [
      'FFFFFFFFFFFFFFFF',
      'fffffffffffffff',
      'fffffffffffffffff',
      'gggggggggggggggg',
    ]) {
      expect(() => hammingHex(bad, b), bad).toThrow(/Invalid dHash/);
      expect(() => hammingHex(b, bad), bad).toThrow(/Invalid dHash/);
    }
  });

  it('takes the largest channel difference', () => {
    expect(maxChannelDelta([10, 20, 30], [15, 5, 30])).toBe(15);
    expect(maxChannelDelta([0, 0, 0], [0, 0, 0])).toBe(0);
    expect(maxChannelDelta([255, 0, 9], [0, 0, 0])).toBe(255);
  });
});
