import {
  DEFAULT_PERSONA_MEMORY_CONFIG,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
  MEMORY_CATEGORIES,
  parsePersonaMemoryConfig,
} from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  type Curve,
  type CurveSource,
  clarity,
  curveOf,
  type ForgettingConfig,
  forgetAt,
  hasFaded,
  MS_PER_DAY,
  NEW_ENTRY_FACTOR,
  review,
} from './forgetting.js';

const T0 = 1_797_000_000_000;
const days = (n: number) => T0 + n * MS_PER_DAY;

describe('forgetting curve', () => {
  const curve: Curve = { lastReviewedAt: T0, halfLifeDays: 10 };
  // The entry whose curve is the one above.
  const cfg: ForgettingConfig = {
    halfLifeDays: { ...DEFAULT_PERSONA_MEMORY_CONFIG.halfLifeDays, news: 5 },
    forgetClarityThreshold: 0.2,
  };
  const entry: CurveSource = { category: 'news', lastReviewedAt: T0, halfLifeFactor: 2 };

  it('halves clarity every half-life and is whole at or before the last review', () => {
    expect(clarity(curve, T0)).toBe(1);
    expect(clarity(curve, days(-3))).toBe(1);
    expect(clarity(curve, days(10))).toBeCloseTo(0.5, 12);
    expect(clarity(curve, days(20))).toBeCloseTo(0.25, 12);
  });

  it('takes the half-life of the category times what reviews added', () => {
    expect(curveOf(entry, cfg)).toEqual(curve);
    expect(curveOf({ ...entry, category: 'personal' }, cfg)).toEqual({
      lastReviewedAt: T0,
      halfLifeDays: cfg.halfLifeDays.personal * 2,
    });
  });

  it('forgets an entry nobody mentions after the days set for its category', () => {
    const forgottenAfter = (category: CurveSource['category'], json: string) => {
      const config = parsePersonaMemoryConfig(json);
      const unreviewed = { category, lastReviewedAt: T0, halfLifeFactor: NEW_ENTRY_FACTOR };
      const at = forgetAt(curveOf(unreviewed, config), config.forgetClarityThreshold);
      return (at - T0) / MS_PER_DAY;
    };
    for (const category of MEMORY_CATEGORIES) {
      const days = DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays[category];
      expect(forgottenAfter(category, '{}')).toBeCloseTo(days, 5);
    }
    // The setting reaches the entries that are there already.
    expect(forgottenAfter('news', '{"forgetAfterDays":{"news":30}}')).toBeCloseTo(30, 5);
  });

  it('lengthens the half-life by how far the entry had faded', () => {
    expect(review(entry, days(10), 3, cfg)).toEqual({
      lastReviewedAt: days(10),
      halfLifeFactor: 5,
    });
    // Reviewed at full clarity: nothing to strengthen.
    expect(review(entry, T0, 3, cfg)).toEqual({ lastReviewedAt: T0, halfLifeFactor: 2 });
    expect(review(entry, days(10), 0, cfg)).toEqual({
      lastReviewedAt: days(10),
      halfLifeFactor: 2,
    });
  });

  it('never moves the last review back for a review dated earlier', () => {
    const later = { ...entry, lastReviewedAt: days(30) };
    expect(review(later, days(5), 3, cfg)).toEqual({
      lastReviewedAt: days(30),
      halfLifeFactor: 2,
    });
  });

  it('puts forgetAt where clarity reaches the threshold', () => {
    for (const threshold of [0.2, 0.5, 0.9]) {
      const at = forgetAt(curve, threshold);
      expect(clarity(curve, at)).toBeCloseTo(threshold, 9);
      expect(Number.isInteger(at)).toBe(true);
      const line = { ...cfg, forgetClarityThreshold: threshold };
      expect(hasFaded({ ...entry, isKept: false }, at - 1000, line)).toBe(false);
      expect(hasFaded({ ...entry, isKept: false }, at + 1000, line)).toBe(true);
    }
  });

  it('never fades a kept entry', () => {
    expect(hasFaded({ ...entry, isKept: true }, days(10_000), cfg)).toBe(false);
    expect(hasFaded({ ...entry, isKept: false }, days(10_000), cfg)).toBe(true);
  });

  it('refuses curves and parameters that would divide by zero or never fade', () => {
    expect(() => clarity({ lastReviewedAt: T0, halfLifeDays: 0 }, T0)).toThrow(/halfLifeDays/);
    expect(() => clarity({ lastReviewedAt: Number.NaN, halfLifeDays: 1 }, T0)).toThrow(
      /lastReviewedAt/,
    );
    expect(() => forgetAt(curve, 0)).toThrow(/threshold/);
    expect(() => forgetAt(curve, 1)).toThrow(/threshold/);
    expect(() => review(entry, T0, -1, cfg)).toThrow(/k must/);
    expect(() => review({ ...entry, halfLifeFactor: 0 }, T0, 3, cfg)).toThrow(/halfLifeDays/);
    expect(() =>
      hasFaded({ ...entry, isKept: true }, T0, { ...cfg, forgetClarityThreshold: 1 }),
    ).toThrow(/threshold/);
  });
});
