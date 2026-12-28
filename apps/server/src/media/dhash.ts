import type { Rgb } from './types.js';

const DHASH_RE = /^[0-9a-f]{16}$/;

/** Set bits of each value of a hex digit. */
const NIBBLE_BITS = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/**
 * 9×8 greyscale bytes (row-major) → 64-bit dHash as 16 lowercase hex digits. Each bit says whether
 * a pixel is brighter than its right neighbour, most significant bit first.
 */
export function dhashFromGrey9x8(grey: Uint8Array): string {
  if (grey.length !== 72) throw new Error(`dHash needs 9×8 greyscale bytes, got ${grey.length}`);
  let hex = '';
  for (let row = 0; row < 8; row++) {
    for (let half = 0; half < 2; half++) {
      let byte = 0;
      for (let i = 0; i < 4; i++) {
        const at = row * 9 + half * 4 + i;
        byte = (byte << 1) | ((grey[at] ?? 0) > (grey[at + 1] ?? 0) ? 1 : 0);
      }
      hex += byte.toString(16);
    }
  }
  return hex;
}

/** Number of differing bits between two dHashes. */
export function hammingHex(a: string, b: string): number {
  if (!DHASH_RE.test(a) || !DHASH_RE.test(b)) {
    throw new Error(`Invalid dHash: ${JSON.stringify(DHASH_RE.test(a) ? b : a)}`);
  }
  let bits = 0;
  for (let i = 0; i < 16; i++) {
    bits += NIBBLE_BITS[Number.parseInt(a[i] ?? '', 16) ^ Number.parseInt(b[i] ?? '', 16)] ?? 0;
  }
  return bits;
}

/** Largest difference of one channel between two average colours. */
export function maxChannelDelta(a: Rgb, b: Rgb): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}
