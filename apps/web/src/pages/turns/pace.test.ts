import { describe, expect, it } from 'vitest';
import { advance, cutAt, type Flow, flowOn, lagFor, type Pace, spring } from './pace.js';

const FRAME_MS = 16;

/** Shows a text that grows by `lump` characters every `everyMs`; returns the length per frame. */
function play({ lump, everyMs, lumps }: { lump: number; everyMs: number; lumps: number }) {
  const lengths: number[] = [];
  let pace: Pace = { shown: 0, speed: 0 };
  const writtenMs = everyMs * lumps;
  for (let t = 0; t <= writtenMs + 2000; t += FRAME_MS) {
    const length = lump * Math.min(lumps, Math.floor(t / everyMs) + 1);
    pace = advance(pace, length, FRAME_MS, lagFor(everyMs, t < writtenMs));
    expect(pace.shown).toBeLessThanOrEqual(length);
    lengths.push(pace.shown);
  }
  return { lengths, total: lump * lumps, writtenFrames: Math.floor(writtenMs / FRAME_MS) };
}

describe('advance', () => {
  it.each([
    { lump: 12, everyMs: 250, lumps: 20 },
    { lump: 150, everyMs: 1500, lumps: 5 },
  ])('turns lumps of $lump characters into an even flow', (lumps) => {
    const { lengths, writtenFrames } = play(lumps);
    const perFrame = lengths.slice(1).map((shown, i) => shown - (lengths[i] ?? 0));
    const average = (lumps.lump / lumps.everyMs) * FRAME_MS;
    // After the first lumps it neither stops nor leaps.
    const steady = perFrame.slice(Math.ceil((2 * lumps.everyMs) / FRAME_MS) + 40, writtenFrames);
    expect(Math.min(...steady)).toBeGreaterThan(average * 0.4);
    expect(Math.max(...steady)).toBeLessThan(average * 1.8);
  });

  it('shows the rest soon after the end', () => {
    const { lengths, total, writtenFrames } = play({ lump: 12, everyMs: 250, lumps: 20 });
    expect(lengths[writtenFrames + Math.ceil(1000 / FRAME_MS)]).toBe(total);
  });

  it('shows everything after a long pause of the page', () => {
    const pace = { shown: 10, speed: 40 };
    expect(advance(pace, 5000, 60_000, lagFor(250, true)).shown).toBe(5000);
  });

  it('shows the rest at once without a lag', () => {
    expect(advance({ shown: 10, speed: 40 }, 90, FRAME_MS, 0).shown).toBe(90);
  });

  it('goes back with a text that got shorter', () => {
    expect(advance({ shown: 50, speed: 40 }, 20, FRAME_MS, 600)).toEqual({ shown: 20, speed: 0 });
  });
});

describe('spring', () => {
  it('sets off gently and arrives without going past', () => {
    let at = { offset: -300, speed: 0 };
    const steps: number[] = [];
    for (let t = 0; t < 600; t += FRAME_MS) {
      const next = spring(at, FRAME_MS);
      steps.push(next.offset - at.offset);
      at = next;
    }
    expect(steps[0]).toBeLessThan(Math.max(...steps) / 2);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(at.offset).toBeGreaterThan(-3);
    expect(at.offset).toBeLessThanOrEqual(0);
  });
});

describe('cutAt', () => {
  it('keeps characters of several units whole', () => {
    expect(cutAt('水族馆', 1)).toBe(1);
    expect(cutAt('去👨‍👩‍👧吧', 2)).toBe('去👨‍👩‍👧'.length);
    expect(cutAt('水族馆', 9)).toBe(3);
  });
});

describe('flowOn', () => {
  const text = '去👨‍👩‍👧的水族馆吧';

  it('fades each new piece in once, and shows no less of a text that grows', () => {
    let flow: Flow = { shown: 0, fading: [] };
    for (let i = 1; i <= text.length; i++) {
      const next = flowOn(flow, text.slice(0, i), i - 0.5, i * 40);
      expect(next.shown).toBeGreaterThanOrEqual(flow.shown);
      expect(new Set(next.fading.map((f) => f.from)).size).toBe(next.fading.length);
      flow = next;
    }
    const end = flowOn(flow, text, text.length, 1000);
    expect(end.shown).toBe(text.length);
    expect(flowOn(end, text, text.length, 1320).fading).toEqual([]);
  });

  it('goes back with a text that got shorter', () => {
    const flow = { shown: text.length, fading: [{ from: 9, at: 0 }] };
    expect(flowOn(flow, '去', 1, 40)).toEqual({ shown: 1, fading: [] });
  });
});
