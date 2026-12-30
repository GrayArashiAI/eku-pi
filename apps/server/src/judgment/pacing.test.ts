import { DEFAULT_PERSONA_JUDGMENT_CONFIG } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  allowedShare,
  cadences,
  chimeExcess,
  chimePauseMs,
  computePace,
  decayWeight,
  effectiveMergeWindowMs,
  effectiveThreshold,
  elapsedSteps,
  HUBER_BETA,
  HUBER_K,
  HUBER_MAX_ITERATIONS,
  huberJointLocationScale,
  inverseSimpson,
  isInConversation,
  LOG_SCALE_FLOOR,
  logit,
  normalPause,
  type StepRow,
  shareOffset,
  sigmoid,
  speakerOffset,
  turnGaps,
  typicalMemberAmount,
  weightedMedian,
  weightedTrimmedMean,
} from './pacing.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const HUBER = {
  scaleFloor: LOG_SCALE_FLOOR,
  maxIterations: HUBER_MAX_ITERATIONS,
  tolerance: 1e-12,
};
const PAUSE = {
  windowGaps: 20,
  minGaps: 10,
  defaultSec: 600,
  quantileZ: 1.645,
  maxSec: 1800,
};
const CADENCE = { floorSec: 3, defaultSec: 10, minSamples: 3 };

function member(createdAt: number, userId = 'a'): StepRow {
  return { createdAt, userId, member: true, herProactive: false };
}

function her(createdAt: number, proactive = true): StepRow {
  return { createdAt, userId: null, member: false, herProactive: proactive };
}

describe('logit and sigmoid', () => {
  it('are inverse to each other and refuse probabilities outside (0, 1)', () => {
    expect(logit(0.5)).toBe(0);
    expect(sigmoid(0)).toBe(0.5);
    expect(logit(0.8)).toBeCloseTo(Math.log(4), 12);
    for (const p of [0.01, 0.3, 0.65, 0.99]) expect(sigmoid(logit(p))).toBeCloseTo(p, 12);
    for (const p of [0, 1, -0.1, 1.1, Number.NaN]) expect(() => logit(p)).toThrow();
    expect(sigmoid(-1000)).toBe(0);
    expect(sigmoid(1000)).toBe(1);
  });
});

describe('effectiveThreshold', () => {
  it('moves the base in logit space by the share offset', () => {
    const half = effectiveThreshold({ base: 0.65, share: 1.6 * 0.5, speaker: 0, cap: 0.9 });
    expect(half.effective).toBeCloseTo(0.805, 3);
    expect(half.withoutShare).toBeCloseTo(0.65, 12);
    // σ(2.219) = 0.902 is above the cap.
    const full = effectiveThreshold({ base: 0.65, share: 1.6, speaker: 0, cap: 0.9 });
    expect(sigmoid(logit(0.65) + 1.6)).toBeCloseTo(0.902, 3);
    expect(full.effective).toBe(0.9);
    expect(full).toMatchObject({ base: 0.65, share: 1.6, speaker: 0, cap: 0.9 });
  });

  it('applies the speaker multiplier as −ln m on the odds', () => {
    expect(speakerOffset(1)).toBeCloseTo(0, 12);
    expect(speakerOffset(2)).toBeCloseTo(-Math.LN2, 12);
    expect(speakerOffset(0.5)).toBeCloseTo(Math.LN2, 12);
    for (const m of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => speakerOffset(m)).toThrow();
    }
    const eager = effectiveThreshold({ base: 0.8, share: 0, speaker: speakerOffset(2), cap: 0.9 });
    expect(eager.effective).toBeCloseTo(0.667, 3);
    const shy = effectiveThreshold({ base: 0.8, share: 0, speaker: speakerOffset(0.5), cap: 0.9 });
    expect(shy.effective).toBeCloseTo(0.889, 3);
    // The speaker offset is part of withoutShare; only the share is left out.
    const both = effectiveThreshold({ base: 0.5, share: 1, speaker: speakerOffset(2), cap: 0.9 });
    expect(both.withoutShare).toBeCloseTo(sigmoid(-Math.log(2)), 12);
    expect(both.effective).toBeCloseTo(sigmoid(1 - Math.log(2)), 12);
  });

  it('keeps a base at or above the cap and lets a base of 0 pass everything', () => {
    expect(effectiveThreshold({ base: 0.95, share: 3, speaker: 2, cap: 0.9 })).toMatchObject({
      effective: 0.95,
      withoutShare: 0.95,
    });
    expect(effectiveThreshold({ base: 0.9, share: -3, speaker: 0, cap: 0.9 }).effective).toBe(0.9);
    expect(effectiveThreshold({ base: 1, share: 0, speaker: 0, cap: 1 }).effective).toBe(1);
    expect(effectiveThreshold({ base: 0, share: 5, speaker: 5, cap: 0.9 })).toMatchObject({
      effective: 0,
      withoutShare: 0,
    });
    expect(() =>
      effectiveThreshold({ base: 0.5, share: Number.NaN, speaker: 0, cap: 0.9 }),
    ).toThrow();
  });
});

describe('weightedMedian', () => {
  it('gives the usual median for unit weights and follows the weights otherwise', () => {
    expect(weightedMedian([3, 1, 2], [1, 1, 1])).toBe(2);
    expect(weightedMedian([4, 1, 3, 2], [1, 1, 1, 1])).toBe(2.5);
    expect(weightedMedian([1, 2, 3], [1, 1, 5])).toBe(3);
    expect(weightedMedian([1, 2, 3], [0, 1, 0])).toBe(2);
    expect(() => weightedMedian([1], [0])).toThrow();
    expect(() => weightedMedian([1, 2], [1])).toThrow();
    expect(() => weightedMedian([1], [-1])).toThrow();
  });
});

describe('weightedTrimmedMean', () => {
  it('averages the middle of the weight, cutting through the entries at the boundaries', () => {
    // Total 3, 0.75 cut from each end: a quarter of the 1, all of the 2, a quarter of the 6.
    expect(weightedTrimmedMean([6, 1, 2], [1, 1, 1], 0.25)).toBeCloseTo(2.5, 12);
    expect(weightedTrimmedMean([3, 1, 2], [1, 1, 2], 0.25)).toBeCloseTo(2, 12);
    expect(weightedTrimmedMean([1, 2, 100], [1, 1, 1], 0)).toBeCloseTo(103 / 3, 12);
    // Cut 0.5 of the 1 and 0.5 of the 10 (total 2, trim 0.25 → keep [0.5, 1.5]).
    expect(weightedTrimmedMean([1, 10], [1, 1], 0.25)).toBeCloseTo(5.5, 12);
    expect(weightedTrimmedMean([1, 2, 3], [0, 1, 0], 0.25)).toBe(2);
    expect(() => weightedTrimmedMean([1], [0], 0.25)).toThrow();
    expect(() => weightedTrimmedMean([1, 2], [1], 0.25)).toThrow();
    expect(() => weightedTrimmedMean([1], [-1], 0.25)).toThrow();
    expect(() => weightedTrimmedMean([1], [1], 0.5)).toThrow();
  });

  it('moves continuously with the weights', () => {
    const at = (w: number) => weightedTrimmedMean([1, 15], [w, 1], 0.25);
    expect(Math.abs(at(1.01) - at(0.99))).toBeLessThan(0.2);
    expect(at(0.99)).toBeGreaterThan(at(1.01));
  });
});

describe('huberJointLocationScale', () => {
  it('divides by E[ψ(Z)²] of a standard normal', () => {
    // Midpoint rule over ±10 σ.
    const h = 1e-4;
    let sum = 0;
    for (let z = -10 + h / 2; z < 10; z += h) {
      sum += Math.min(HUBER_K, Math.abs(z)) ** 2 * Math.exp((-z * z) / 2);
    }
    expect((sum * h) / Math.sqrt(2 * Math.PI)).toBeCloseTo(HUBER_BETA, 7);
  });

  it('returns the centre of symmetric data with symmetric outliers, which widen the scale only so far', () => {
    const r = huberJointLocationScale([-100, 1, 2, 3, 4, 5, 106], HUBER);
    expect(r.location).toBeCloseTo(3, 9);
    expect(r.scale).toBeGreaterThan(2.7);
    expect(r.scale).toBeLessThan(2.75);
  });

  it('resists an outlier that drags the mean far away', () => {
    const values = [1, 2, 3, 4, 100];
    const r = huberJointLocationScale(values, HUBER);
    expect(values.reduce((s, v) => s + v, 0) / values.length).toBe(22);
    expect(r.location).toBeGreaterThan(3.16);
    expect(r.location).toBeLessThan(3.17);
  });

  it('moves in small steps while one value crosses between two clusters', () => {
    // Ten values near ln 4 and nine near ln 90: the median sits on the boundary, where a MAD
    // scale jumps as one value crosses.
    const base = [
      ...Array.from({ length: 10 }, (_, i) => Math.log(4) + 0.01 * i),
      ...Array.from({ length: 9 }, (_, i) => Math.log(90) + 0.02 * i),
    ];
    let prev: { location: number; scale: number } | null = null;
    let worst = 0;
    for (let x = Math.log(4); x <= Math.log(90); x += 0.01) {
      const r = huberJointLocationScale([...base, x], HUBER);
      if (prev !== null) {
        worst = Math.max(
          worst,
          Math.abs(r.location - prev.location),
          Math.abs(r.scale - prev.scale),
        );
      }
      prev = r;
    }
    expect(worst).toBeLessThan(0.001);
  });

  it('uses the floor for identical values and refuses bad input', () => {
    expect(huberJointLocationScale([5, 5, 5], HUBER)).toEqual({ location: 5, scale: 0.3 });
    expect(() => huberJointLocationScale([], HUBER)).toThrow();
    expect(() => huberJointLocationScale([1], { ...HUBER, scaleFloor: 0 })).toThrow();
    expect(() => huberJointLocationScale([1, Number.NaN], HUBER)).toThrow();
  });
});

describe('turnGaps', () => {
  it('keeps the gaps where the speaker changes and skips her rows and other rows', () => {
    const other: StepRow = {
      createdAt: 12 * SEC,
      userId: 'bot',
      member: false,
      herProactive: false,
    };
    const rows = [
      member(0, 'a'),
      member(1 * SEC, 'a'),
      member(2 * SEC, 'a'),
      her(5 * SEC),
      member(10 * SEC, 'b'),
      other,
      member(15 * SEC, 'b'),
      member(40 * SEC, 'a'),
    ];
    expect(turnGaps(rows)).toEqual([8 * SEC, 25 * SEC]);
    expect(() => turnGaps([{ ...member(0), userId: null }])).toThrow();
  });
});

describe('normalPause', () => {
  it('reads equal gaps as e^(μ + z·s) with the scale floor', () => {
    const r = normalPause(Array(20).fill(60 * SEC), PAUSE);
    expect(r.fallback).toBe(false);
    expect(r.samples).toBe(20);
    expect(r.pauseMs).toBeCloseTo(60 * Math.exp(1.645 * LOG_SCALE_FLOOR) * SEC, 6);
  });

  it('uses only the last window of gaps', () => {
    const r = normalPause([...Array(10).fill(10 * HOUR), ...Array(20).fill(60 * SEC)], PAUSE);
    expect(r.samples).toBe(20);
    expect(r.pauseMs).toBeCloseTo(60 * Math.exp(1.645 * 0.3) * SEC, 6);
  });

  it('falls back to the default below the minimum number of gaps', () => {
    expect(normalPause(Array(9).fill(5 * SEC), PAUSE)).toEqual({
      pauseMs: 600 * SEC,
      samples: 9,
      fallback: true,
    });
    expect(normalPause([], { ...PAUSE, maxSec: 300 }).pauseMs).toBe(300 * SEC);
  });

  it('caps the pause', () => {
    expect(normalPause(Array(20).fill(2 * HOUR), PAUSE).pauseMs).toBe(1800 * SEC);
  });

  it('reads gaps below half a second as half a second', () => {
    const conversation = [40, 50, 55, 60, 60, 65, 70, 75, 80, 45, 52, 58, 62, 68].map(
      (s) => s * SEC,
    );
    const zeros = normalPause([...conversation, ...Array(6).fill(0)], PAUSE);
    const halves = normalPause([...conversation, ...Array(6).fill(500)], PAUSE);
    expect(zeros.pauseMs).toBe(halves.pauseMs);
    expect(Number.isFinite(zeros.pauseMs)).toBe(true);
  });

  it('is not moved far by a few long silences', () => {
    const conversation = [40, 50, 55, 60, 60, 65, 70, 75, 80, 45, 52, 58, 62, 68, 55, 60, 50].map(
      (s) => s * SEC,
    );
    const calm = normalPause(conversation, PAUSE);
    const night = normalPause([...conversation, 8 * HOUR, 6 * HOUR, 9 * HOUR], PAUSE);
    // Three nights among twenty gaps: the pause stays near the conversation's, about 100 s.
    expect(night.pauseMs).toBeGreaterThan(calm.pauseMs);
    expect(night.pauseMs).toBeLessThan(calm.pauseMs * 1.2);
  });
});

describe('elapsedSteps and decayWeight', () => {
  it('counts member rows after each row; her rows are not steps', () => {
    const rows = [member(0), member(10 * SEC, 'b'), her(15 * SEC), member(20 * SEC)];
    expect(elapsedSteps(rows, 25 * SEC, 10 * MIN, MIN)).toEqual([2, 1, 1, 0]);
  });

  it('adds the silence beyond the normal pause in step units, through each later member row', () => {
    const rows = [member(0), her(100 * SEC), member(200 * SEC)];
    const steps = elapsedSteps(rows, 500 * SEC, MIN, MIN);
    expect(steps[0]).toBeCloseTo(1 + 140 / 60 + 240 / 60, 12);
    expect(steps[1]).toBeCloseTo(1 + 40 / 60 + 240 / 60, 12);
    expect(steps[2]).toBeCloseTo(240 / 60, 12);
  });

  it('forgets most of a conversation after 4 hours of silence and all of it after 12', () => {
    const fourHours = elapsedSteps([member(0)], 4 * HOUR, 30 * MIN, MIN)[0] as number;
    expect(fourHours).toBeCloseTo(210, 9);
    expect(decayWeight(fourHours, 50)).toBeCloseTo(0.054, 3);
    const twelveHours = elapsedSteps([member(0)], 12 * HOUR, 30 * MIN, MIN)[0] as number;
    expect(twelveHours).toBeCloseTo(690, 9);
    expect(decayWeight(twelveHours, 50)).toBeCloseTo(7e-5, 5);
    expect(decayWeight(0, 50)).toBe(1);
    expect(decayWeight(50, 50)).toBe(0.5);
  });
});

describe('inverseSimpson and typicalMemberAmount', () => {
  it('counts equal speakers fully and occasional speakers barely', () => {
    expect(inverseSimpson([2, 2, 2, 2])).toBeCloseTo(4, 12);
    expect(inverseSimpson([7])).toBe(1);
    expect(inverseSimpson([5, 0, 0])).toBe(1);
    expect(inverseSimpson([])).toBe(1);
    expect(inverseSimpson([10, 0.1])).toBeLessThan(1.03);
    // The squares of these are 0 in a double.
    expect(inverseSimpson([1e-200, 1e-200])).toBe(2);
  });

  it('takes a typical member near the bulk, not the mean pulled up by one flooder', () => {
    // A flooder holding at most a quarter of the weight is trimmed away.
    expect(typicalMemberAmount([2, 2, 2, 2, 2, 20])).toBeCloseTo(2, 12);
    expect(typicalMemberAmount([3, 3, 3, 3, 30])).toBeCloseTo(3, 12);
    // Four members of one message weigh 0.5 each and the flooder 1: a quarter of the flooder's
    // weight stays in the middle half, (1.25 × 1 + 0.25 × 12) / 1.5, below the mean 3.2.
    const amounts = [1, 1, 1, 1, 12];
    expect(amounts.reduce((s, a) => s + a, 0) / amounts.length).toBe(3.2);
    expect(typicalMemberAmount(amounts)).toBeCloseTo(17 / 6, 12);
    expect(typicalMemberAmount([])).toBe(1);
    expect(typicalMemberAmount([0.2, 0.3])).toBe(1);
    expect(typicalMemberAmount([6, 6, 6])).toBeCloseTo(6, 9);
  });

  it('moves by a bounded step when a quiet member says one more message', () => {
    // Where the quiet members weigh as much as the one who talks, a small change stays small.
    const even = typicalMemberAmount([15, 1, 1]);
    for (const quiet of [0.95, 1.05]) {
      const ratio = typicalMemberAmount([15, 1, quiet]) / even;
      expect(ratio).toBeGreaterThan(0.95);
      expect(ratio).toBeLessThan(1.05);
    }
    // Each further member of one message lowers it, by less than half.
    let prev = typicalMemberAmount([15]);
    for (let quiet = 1; quiet <= 5; quiet += 1) {
      const t = typicalMemberAmount([15, ...new Array<number>(quiet).fill(1)]);
      expect(t).toBeLessThan(prev);
      expect(t / prev).toBeGreaterThan(0.5);
      prev = t;
    }
  });
});

describe('allowedShare and shareOffset', () => {
  const c = { alone: 0.5, crowd: 1.2, growth: 8, stepLogit: 1.6 };

  it('rises from alone towards crowd with the effective number of people', () => {
    expect(allowedShare(1, c)).toBeCloseTo(0.5, 12);
    expect(allowedShare(5, c)).toBeCloseTo(0.775, 3);
    expect(allowedShare(1e9, c)).toBeCloseTo(1.2, 12);
  });

  it('turns the excess over the allowed share into a logit offset', () => {
    expect(shareOffset({ herAmount: 0, typical: 1, effectivePeople: 3 }, c)).toMatchObject({
      ratio: 0,
      excess: 0,
      offset: 0,
    });
    const over = shareOffset({ herAmount: 3, typical: 2, effectivePeople: 1 }, c);
    expect(over).toMatchObject({ herAmount: 3, typical: 2, effectivePeople: 1, ratio: 1.5 });
    expect(over.allowed).toBeCloseTo(0.5, 12);
    expect(over.excess).toBeCloseTo(1, 12);
    expect(over.offset).toBeCloseTo(1.6, 12);
    // Excess 0.5 on a 0.65 base gives about 0.8, excess 1 about 0.9.
    const half = shareOffset({ herAmount: 1, typical: 1, effectivePeople: 1 }, c);
    expect(
      effectiveThreshold({ base: 0.65, share: half.offset, speaker: 0, cap: 0.9 }).effective,
    ).toBeCloseTo(0.805, 3);
  });
});

describe('cadences', () => {
  it('takes the median of a member’s consecutive gaps, floored, and marks a splitter', () => {
    const rows = [
      member(0, 'a'),
      member(4 * SEC, 'a'),
      member(10 * SEC, 'a'),
      member(15 * SEC, 'a'),
      member(16 * SEC, 'b'),
      member(17 * SEC, 'b'),
    ];
    const c = cadences(rows, [], 10 * MIN, CADENCE);
    expect(c.of('a')).toEqual({ cadenceMs: 5 * SEC, splitter: true });
    // b has one gap of 1 s: not enough of their own, so the group median over all four gaps.
    expect(c.of('b')).toEqual({ cadenceMs: 4.5 * SEC, splitter: false });
    const fast = cadences(
      [member(0), member(SEC), member(2 * SEC), member(3 * SEC)],
      [],
      10 * MIN,
      CADENCE,
    );
    expect(fast.of('a').cadenceMs).toBe(3 * SEC);
  });

  it('counts only gaps between messages of the same member with nobody in between', () => {
    const rows = [
      member(0, 'a'),
      member(5 * SEC, 'b'),
      member(10 * SEC, 'a'),
      member(15 * SEC, 'b'),
      member(20 * SEC, 'a'),
      her(21 * SEC, false),
      member(25 * SEC, 'a'),
    ];
    // Only 20 s → 25 s qualifies; her row does not break a member's run.
    const c = cadences(rows, [], 10 * MIN, CADENCE);
    expect(c.of('a')).toEqual({ cadenceMs: 10 * SEC, splitter: false });
    expect(cadences(rows, [], 10 * MIN, { ...CADENCE, minSamples: 1 }).of('a')).toEqual({
      cadenceMs: 5 * SEC,
      splitter: true,
    });
  });

  it('drops gaps longer than the normal pause and gaps with a turn start inside', () => {
    const rows = [
      member(0),
      member(6 * SEC),
      member(12 * SEC),
      member(18 * SEC),
      member(10 * MIN),
      member(10 * MIN + 20 * SEC),
    ];
    const needs = (minSamples: number, turnStarts: number[]) =>
      cadences(rows, turnStarts, 2 * MIN, { ...CADENCE, minSamples }).of('a');
    // Four of the five gaps count, the 20 s one among them.
    expect(needs(4, [])).toEqual({ cadenceMs: 6 * SEC, splitter: true });
    expect(needs(5, [])).toEqual({ cadenceMs: 10 * SEC, splitter: false });
    // A turn of hers started between 6 s and 12 s, and one at 10:05.
    const withTurns = [10 * MIN + 5 * SEC, 9 * SEC];
    expect(needs(2, withTurns)).toEqual({ cadenceMs: 6 * SEC, splitter: true });
    expect(needs(3, withTurns)).toEqual({ cadenceMs: 10 * SEC, splitter: false });
    expect(needs(3, [9 * SEC])).toEqual({ cadenceMs: 6 * SEC, splitter: true });
    expect(needs(4, [9 * SEC])).toEqual({ cadenceMs: 10 * SEC, splitter: false });
  });

  it('uses the default for a quiet group and for unknown members', () => {
    const c = cadences([member(0)], [], 10 * MIN, CADENCE);
    expect(c.of('nobody')).toEqual({ cadenceMs: 10 * SEC, splitter: false });
    expect(cadences([], [], 10 * MIN, { ...CADENCE, floorSec: 30 }).of('x').cadenceMs).toBe(
      30 * SEC,
    );
  });
});

describe('chimeExcess', () => {
  it('is 0 at a bare pass and 1 at a full score', () => {
    expect(chimeExcess(0.65, 0.65)).toBe(0);
    expect(chimeExcess(1, 0.65)).toBe(1);
    expect(chimeExcess(0.825, 0.65)).toBeCloseTo(0.5, 12);
  });

  it('clamps and handles an effective threshold of 1', () => {
    expect(chimeExcess(0.5, 0.65)).toBe(0);
    expect(chimeExcess(1, 1)).toBe(1);
    expect(chimeExcess(0.9, 1)).toBe(0);
  });
});

describe('chimePauseMs', () => {
  it('waits 3.8 cadences at a bare pass and 2 at a full score', () => {
    const c = { cadences: 2, spread: 0.9 };
    expect(chimePauseMs(0, 10 * SEC, c)).toBe(38 * SEC);
    expect(chimePauseMs(1, 10 * SEC, c)).toBe(20 * SEC);
    expect(chimePauseMs(0.5, 10 * SEC, c)).toBeCloseTo(29 * SEC, 6);
  });
});

describe('effectiveMergeWindowMs', () => {
  it('stays within the shortest wait before a reply', () => {
    expect(effectiveMergeWindowMs(2 * SEC, 5 * SEC)).toBe(2 * SEC);
    expect(effectiveMergeWindowMs(2 * SEC, SEC)).toBe(SEC);
  });
});

describe('isInConversation', () => {
  const at = (direction: 'in' | 'out', createdAt: number) => ({ direction, createdAt });

  it('needs one of her rows in the window', () => {
    expect(isInConversation([at('in', 0), at('in', MIN)], MIN, 1800)).toBe(false);
    expect(isInConversation([at('out', 0), at('in', MIN)], MIN, 1800)).toBe(true);
  });

  it('breaks on a gap above the limit after her last row, including the gap to now', () => {
    expect(isInConversation([at('out', 0), at('in', 31 * MIN)], 31 * MIN, 1800)).toBe(false);
    expect(isInConversation([at('out', 0), at('in', 30 * MIN)], 30 * MIN, 1800)).toBe(true);
    expect(isInConversation([at('out', 0), at('in', MIN)], 32 * MIN, 1800)).toBe(false);
    // A long gap before her last row does not matter.
    expect(
      isInConversation(
        [at('in', 0), at('out', 2 * HOUR), at('in', 2 * HOUR + MIN)],
        2 * HOUR + MIN,
        1800,
      ),
    ).toBe(true);
    expect(isInConversation([], 0, 1800)).toBe(false);
  });
});

describe('computePace', () => {
  const cfg = DEFAULT_PERSONA_JUDGMENT_CONFIG;

  function chat(userIds: string[], start: number, gapMs: number): StepRow[] {
    return userIds.map((u, i) => member(start + i * gapMs, u));
  }

  it('has no offset when she said nothing proactive', () => {
    const rows = chat(['a', 'b', 'a', 'b', 'a', 'b'], 0, 20 * SEC);
    const pace = computePace({ rows, turnStarts: [], now: 2 * MIN }, cfg);
    expect(pace.snapshot).toMatchObject({
      at: 2 * MIN,
      rowsRead: 6,
      pauseFallback: true,
      pauseSamples: 5,
      normalPauseSec: 600,
      herAmount: 0,
      excess: 0,
      shareOffset: 0,
    });
    expect(pace.snapshot.effectivePeople).toBeCloseTo(2, 1);
    expect(pace.share.offset).toBe(0);
  });

  it('raises the offset with her follow and chime rows; replies to a call do not count', () => {
    const rows = [
      ...chat(['a', 'b', 'a', 'b'], 0, 20 * SEC),
      her(81 * SEC),
      her(82 * SEC),
      her(83 * SEC, false),
      member(90 * SEC, 'a'),
    ];
    const pace = computePace({ rows, turnStarts: [], now: 95 * SEC }, cfg);
    // Two proactive rows, each one member step old.
    expect(pace.snapshot.herAmount).toBeCloseTo(2 * decayWeight(1, cfg.paceMemorySteps), 12);
    expect(pace.snapshot.ratio).toBeGreaterThan(pace.snapshot.allowed);
    expect(pace.share.offset).toBeCloseTo(cfg.paceStepLogit * pace.share.excess, 12);
    expect(pace.share.offset).toBeGreaterThan(0);
    expect(pace.snapshot.rowsRead).toBe(8);
  });

  it('keeps her follow threshold in a talk with one member when a quiet member says one thing', () => {
    // Two quiet members said one thing each; then 'a' talks with her, 16 messages 20 s apart,
    // with a follow of hers after every fourth.
    const rows: StepRow[] = [member(0, 'q1'), member(20 * SEC, 'q2')];
    for (let i = 0; i < 16; i += 1) {
      rows.push(member(40 * SEC + i * 20 * SEC, 'a'));
      if (i % 4 === 3) rows.push(her(45 * SEC + i * 20 * SEC));
    }
    const now = 350 * SEC;
    const read = (extra: StepRow[]) => {
      const pace = computePace({ rows: [...rows, ...extra], turnStarts: [], now }, cfg);
      const follow = effectiveThreshold({
        base: cfg.followThreshold,
        share: pace.share.offset,
        speaker: 0,
        cap: cfg.paceCap,
      });
      return { typical: pace.snapshot.typicalAmount, follow: follow.effective };
    };
    const before = read([]);
    expect(before.typical).toBeGreaterThan(8);
    expect(before.follow).toBe(cfg.followThreshold);
    // A third quiet member, or the first one again, says one thing.
    for (const who of ['q3', 'q1']) {
      const after = read([member(now, who)]);
      expect(after.typical / before.typical).toBeGreaterThan(0.5);
      expect(after.follow).toBeLessThan(0.6);
    }
  });

  it('gives a finite threshold after any length of silence', () => {
    const rows = [...chat(['a', 'b', 'a', 'b'], 0, 20 * SEC), her(81 * SEC)];
    for (const days of [1, 10, 19, 25, 37, 60, 400]) {
      const pace = computePace({ rows, turnStarts: [], now: days * 24 * 60 * MIN }, cfg);
      const { effective } = effectiveThreshold({
        base: cfg.followThreshold,
        share: pace.share.offset,
        speaker: 0,
        cap: cfg.paceCap,
      });
      expect(effective, `${days} days`).toBe(cfg.followThreshold);
    }
  });

  it('reads the pause from turn gaps, so a burst of one member does not move it', () => {
    const users = ['a', 'b', 'c'];
    const rows: StepRow[] = [];
    let t = 0;
    for (const s of [40, 50, 55, 60, 60, 65, 70, 75, 80, 45, 52, 58, 62, 68]) {
      t += s * SEC;
      rows.push(member(t, users[rows.length % 3]));
    }
    const last = rows[rows.length - 1] as StepRow;
    const burst = Array.from({ length: 8 }, (_, i) =>
      member(t + (i + 1) * SEC, last.userId as string),
    );
    const now = t + 10 * SEC;
    const calm = computePace({ rows, turnStarts: [], now }, cfg).snapshot;
    const bursty = computePace({ rows: [...rows, ...burst], turnStarts: [], now }, cfg).snapshot;
    expect(calm.pauseFallback).toBe(false);
    expect(bursty.normalPauseSec).toBe(calm.normalPauseSec);
    expect(bursty.pauseSamples).toBe(calm.pauseSamples);
  });

  it('ignores rows that are neither members nor her proactive messages', () => {
    const base = chat(['a', 'b', 'a', 'b'], 0, 20 * SEC);
    const bot: StepRow = { createdAt: 70 * SEC, userId: 'bot', member: false, herProactive: false };
    const plain = computePace({ rows: base, turnStarts: [], now: 2 * MIN }, cfg).snapshot;
    const withBot = computePace(
      { rows: [...base, bot], turnStarts: [], now: 2 * MIN },
      cfg,
    ).snapshot;
    expect({ ...withBot, rowsRead: 4 }).toEqual(plain);
  });

  it('gives cadences with her turn starts excluded', () => {
    const rows = chat(['a', 'a', 'a', 'a'], 0, 5 * SEC);
    const pace = computePace({ rows, turnStarts: [7 * SEC], now: 20 * SEC }, cfg);
    expect(pace.cadence('a')).toEqual({
      cadenceMs: cfg.cadenceDefaultSec * SEC,
      splitter: false,
    });
    expect(computePace({ rows, turnStarts: [], now: 20 * SEC }, cfg).cadence('a')).toEqual({
      cadenceMs: 5 * SEC,
      splitter: true,
    });
  });
});
