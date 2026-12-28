// The forgetting curve of an entry: clarity halves every half-life since the last review, and a
// review lengthens the half-life the more, the closer to forgotten the entry was. An entry stores
// its half-life as a factor of its category's, so the settings apply to the entries there are.

import type { PersonaMemoryConfig } from '@eku-pi/shared';
import { categoryOf, type MemoryEntryRow } from './types.js';

export const MS_PER_DAY = 86_400_000;

export interface Curve {
  lastReviewedAt: number;
  halfLifeDays: number;
}

/** What the curves of a book need of its persona's memory config. */
export type ForgettingConfig = Pick<PersonaMemoryConfig, 'halfLifeDays' | 'forgetClarityThreshold'>;

/** What a review changes on an entry. */
export type ReviewState = Pick<MemoryEntryRow, 'lastReviewedAt' | 'halfLifeFactor'>;

/** What an entry's curve comes from. */
export type CurveSource = ReviewState & Pick<MemoryEntryRow, 'category'>;

/** The factor of an entry no review has lengthened yet. */
export const NEW_ENTRY_FACTOR = 1;

export function curveOf(entry: CurveSource, cfg: ForgettingConfig): Curve {
  return {
    lastReviewedAt: entry.lastReviewedAt,
    halfLifeDays: cfg.halfLifeDays[categoryOf(entry)] * entry.halfLifeFactor,
  };
}

function requireCurve(c: Curve): void {
  if (!Number.isFinite(c.lastReviewedAt)) {
    throw new Error(`lastReviewedAt must be finite, got ${c.lastReviewedAt}`);
  }
  if (!(Number.isFinite(c.halfLifeDays) && c.halfLifeDays > 0)) {
    throw new Error(`halfLifeDays must be positive, got ${c.halfLifeDays}`);
  }
}

function requireThreshold(threshold: number): void {
  if (!(threshold > 0 && threshold < 1)) {
    throw new Error(`threshold must be inside (0, 1), got ${threshold}`);
  }
}

/** 0.5^(Δdays / halfLife); 1 at or before the last review. */
export function clarity(c: Curve, at: number): number {
  requireCurve(c);
  if (at <= c.lastReviewedAt) return 1;
  return 0.5 ** ((at - c.lastReviewedAt) / MS_PER_DAY / c.halfLifeDays);
}

/**
 * factor × (1 + k × (1 − clarity(at))), and lastReviewedAt = max(lastReviewedAt, at): a review
 * dated before the last one (a batch extracted late) adds nothing and never moves the clock back.
 */
export function review(
  entry: CurveSource,
  at: number,
  k: number,
  cfg: ForgettingConfig,
): ReviewState {
  if (!(Number.isFinite(k) && k >= 0)) throw new Error(`k must be non-negative, got ${k}`);
  return {
    halfLifeFactor: entry.halfLifeFactor * (1 + k * (1 - clarity(curveOf(entry, cfg), at))),
    lastReviewedAt: Math.max(entry.lastReviewedAt, at),
  };
}

/**
 * The moment clarity reaches the threshold: lastReviewedAt + halfLife × log2(1/threshold) days,
 * rounded up to a whole millisecond so it can be stored.
 */
export function forgetAt(c: Curve, threshold: number): number {
  requireCurve(c);
  requireThreshold(threshold);
  return Math.ceil(c.lastReviewedAt + c.halfLifeDays * Math.log2(1 / threshold) * MS_PER_DAY);
}

/** Not kept and clarity(at) below the forget line. */
export function hasFaded(
  entry: CurveSource & { isKept: boolean },
  at: number,
  cfg: ForgettingConfig,
): boolean {
  requireThreshold(cfg.forgetClarityThreshold);
  return !entry.isKept && clarity(curveOf(entry, cfg), at) < cfg.forgetClarityThreshold;
}
