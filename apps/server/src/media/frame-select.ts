/**
 * `k` frame indices spread evenly over `n` frames, first and last included:
 * round(i·(n−1)/(k−1)) with k = min(k, n).
 */
export function pickUniform(n: number, k: number): number[] {
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`Frame count must be a positive integer: ${n}`);
  if (!Number.isInteger(k) || k < 1) throw new Error(`Pick count must be a positive integer: ${k}`);
  const count = Math.min(k, n);
  if (count === 1) return [0];
  return Array.from({ length: count }, (_, i) => Math.round((i * (n - 1)) / (count - 1)));
}

/**
 * Drops frames so the animation plays at most `maxFps`: a frame is kept when the time since the
 * last kept frame started reaches 1000/maxFps. A dropped frame's delay is added to the kept frame
 * before it, so the animation keeps its total length.
 */
export function pickByFps(
  delaysMs: readonly number[],
  maxFps: number,
): Array<{ index: number; delayMs: number }> {
  if (delaysMs.length === 0) throw new Error('An animation needs at least one frame');
  if (!(maxFps > 0)) throw new Error(`maxFps must be positive: ${maxFps}`);
  const minGapMs = 1000 / maxFps;
  const kept: Array<{ index: number; delayMs: number }> = [];
  let sinceKept = 0;
  delaysMs.forEach((delay, index) => {
    if (!Number.isFinite(delay) || delay < 0) throw new Error(`Invalid frame delay: ${delay}`);
    const last = kept.at(-1);
    if (last === undefined || sinceKept >= minGapMs) {
      kept.push({ index, delayMs: delay });
      sinceKept = delay;
      return;
    }
    last.delayMs += delay;
    sinceKept += delay;
  });
  return kept;
}

/**
 * Browsers and QQ's players show a frame whose delay is 10 ms or less for 100 ms; a re-encoded
 * animation starts from the delays they play, so it keeps the speed the original is seen at.
 */
const PLAYER_SHORT_DELAY_MS = 10;
const PLAYER_STRETCHED_DELAY_MS = 100;

/** Frame delays as players show them: 10 ms or less becomes 100 ms. */
export function playerDelays(delaysMs: readonly number[]): number[] {
  return delaysMs.map((d) => {
    if (!Number.isFinite(d) || d < 0) throw new Error(`Invalid frame delay: ${d}`);
    return d <= PLAYER_SHORT_DELAY_MS ? PLAYER_STRETCHED_DELAY_MS : d;
  });
}

/** GIF stores delays in hundredths of a second, and players stretch very short ones. */
const GIF_MIN_DELAY_MS = 20;

/** GIF delays: rounded to 10 ms, at least 20 ms. */
export function roundGifDelays(delaysMs: readonly number[]): number[] {
  return delaysMs.map((d) => {
    if (!Number.isFinite(d) || d < 0) throw new Error(`Invalid frame delay: ${d}`);
    return Math.max(GIF_MIN_DELAY_MS, Math.round(d / 10) * 10);
  });
}
