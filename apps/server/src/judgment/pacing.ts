import type { PaceSnapshot, PersonaJudgmentConfig, ThresholdRecord } from '@eku-pi/shared';

// Estimator constants. They define the share and pause estimators; they are not behaviour knobs,
// so they are not settings.

/** Huber tuning constant: 95% efficiency at the normal distribution. */
export const HUBER_K = 1.345;
/**
 * E[ψ(Z)²] for a standard normal Z and ψ(r) = clamp(r, −K, K):
 * 2Φ(K) − 1 − 2Kφ(K) + 2K²(1 − Φ(K)). Dividing by it makes the joint scale a normal's σ.
 */
export const HUBER_BETA = 0.7101645482690484;
/** Median absolute deviation → standard deviation at the normal distribution. */
export const MAD_TO_SIGMA = 1.4826;
/** Gaps below this are read as this many seconds before the log, so bursts stay finite. */
export const LOG_GAP_FLOOR_SEC = 0.5;
/** Floor of the log-gap scale s. */
export const LOG_SCALE_FLOOR = 0.3;
/** A member's prior weight in the typical-amount estimate is min(1, a / TYPICAL_PRIOR_HALF). */
export const TYPICAL_PRIOR_HALF = 2;
/** The typical member amount is at least one message. */
export const TYPICAL_FLOOR = 1;
/** Share of the prior weight trimmed from each end in the typical-amount estimate. */
export const TYPICAL_TRIM = 0.25;
/** Rows read = PACE_READ_HALF_LIVES × memory; older rows weigh less than 1/256. */
export const PACE_READ_HALF_LIVES = 8;
/**
 * Iteration bound and convergence tolerance of the joint Huber estimate. It usually converges
 * within a few dozen iterations, and within a few hundred at worst.
 */
export const HUBER_MAX_ITERATIONS = 1000;
export const HUBER_TOLERANCE = 1e-9;

const MS_PER_SEC = 1000;

export function logit(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`logit needs 0 < p < 1, got ${p}`);
  return Math.log(p / (1 - p));
}

export function sigmoid(x: number): number {
  if (Number.isNaN(x)) throw new Error('sigmoid of NaN');
  return 1 / (1 + Math.exp(-x));
}

/** Logit offset of a speaker's odds multiplier: 2 doubles the odds of passing, 0.5 halves them. */
export function speakerOffset(multiplier: number): number {
  if (!(multiplier > 0 && Number.isFinite(multiplier))) {
    throw new Error(`speaker multiplier must be a positive number, got ${multiplier}`);
  }
  return -Math.log(multiplier);
}

/**
 * The base threshold moved in logit space and capped. A base at or above the cap is used as is,
 * so the owner can set a threshold no share or speaker can lower; a base of 0 always passes.
 */
export function effectiveThreshold(i: {
  base: number;
  share: number;
  speaker: number;
  cap: number;
}): Omit<ThresholdRecord, 'score' | 'pass'> {
  const { base, share, speaker, cap } = i;
  for (const [name, v] of Object.entries(i)) {
    if (!Number.isFinite(v)) throw new Error(`effectiveThreshold: ${name} is ${v}`);
  }
  if (base <= 0) return { base, share, speaker, cap, withoutShare: 0, effective: 0 };
  if (base >= cap) return { base, share, speaker, cap, withoutShare: base, effective: base };
  const l = logit(base);
  return {
    base,
    share,
    speaker,
    cap,
    withoutShare: Math.min(cap, sigmoid(l + speaker)),
    effective: Math.min(cap, sigmoid(l + share + speaker)),
  };
}

/**
 * Weighted median: the value where the cumulative weight first exceeds half the total; when it
 * lands exactly on half, the mean of that value and the next (so unit weights give the usual
 * median). Entries of weight 0 do not count.
 */
export function weightedMedian(values: readonly number[], weights: readonly number[]): number {
  if (values.length !== weights.length) {
    throw new Error(`weightedMedian: ${values.length} values, ${weights.length} weights`);
  }
  const entries: Array<{ v: number; w: number }> = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    const w = weights[i];
    if (v === undefined || w === undefined || !Number.isFinite(v) || !(w >= 0)) {
      throw new Error(`weightedMedian: invalid entry ${i} (${v}, ${w})`);
    }
    if (w > 0) entries.push({ v, w });
  }
  if (entries.length === 0) throw new Error('weightedMedian: no positive weight');
  entries.sort((a, b) => a.v - b.v);
  const half = entries.reduce((sum, e) => sum + e.w, 0) / 2;
  let cumulative = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i] as { v: number; w: number };
    cumulative += e.w;
    if (cumulative > half) return e.v;
    if (cumulative === half) {
      const next = entries[i + 1];
      return next ? (e.v + next.v) / 2 : e.v;
    }
  }
  // Unreachable: the cumulative weight reaches the total, which exceeds half.
  throw new Error('weightedMedian: no median found');
}

/**
 * Weighted trimmed mean: the values sorted, each spanning its weight along the cumulative axis;
 * the share `trim` of the total weight is cut from each end, cutting through an entry where a
 * boundary falls, and the rest is averaged by the weight it keeps. Splitting entries at the
 * boundaries keeps the result continuous in the values and the weights.
 */
export function weightedTrimmedMean(
  values: readonly number[],
  weights: readonly number[],
  trim: number,
): number {
  if (values.length !== weights.length) {
    throw new Error(`weightedTrimmedMean: ${values.length} values, ${weights.length} weights`);
  }
  if (!(trim >= 0 && trim < 0.5)) throw new Error(`weightedTrimmedMean: trim ${trim}`);
  const entries: Array<{ v: number; w: number }> = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    const w = weights[i];
    if (v === undefined || w === undefined || !Number.isFinite(v) || !(w >= 0)) {
      throw new Error(`weightedTrimmedMean: invalid entry ${i} (${v}, ${w})`);
    }
    if (w > 0) entries.push({ v, w });
  }
  if (entries.length === 0) throw new Error('weightedTrimmedMean: no positive weight');
  entries.sort((a, b) => a.v - b.v);
  const total = entries.reduce((sum, e) => sum + e.w, 0);
  const lo = trim * total;
  const hi = total - lo;
  let start = 0;
  let sum = 0;
  for (const e of entries) {
    const kept = Math.min(start + e.w, hi) - Math.max(start, lo);
    if (kept > 0) sum += kept * e.v;
    start += e.w;
  }
  return sum / (hi - lo);
}

/**
 * Huber's proposal 2: location μ and scale s solved together, s at least `scaleFloor`. With
 * r = (x − μ) / s and ψ(r) = clamp(r, −K, K), each step sets μ += s · mean ψ(r) and
 * s = max(floor, s · √(mean ψ(r)² / β)), from the median and the MAD, until neither moves more
 * than the tolerance. The problem is jointly convex, so the result is one solution that moves
 * continuously with the values: a MAD scale held fixed jumps when the values form two clusters
 * and the median crosses from one to the other.
 */
export function huberJointLocationScale(
  values: readonly number[],
  o: { scaleFloor: number; maxIterations: number; tolerance: number },
): { location: number; scale: number } {
  if (values.length === 0) throw new Error('huberJointLocationScale: no values');
  if (!(o.scaleFloor > 0)) throw new Error('huberJointLocationScale: scaleFloor must be positive');
  for (const v of values) {
    if (!Number.isFinite(v)) throw new Error(`huberJointLocationScale: value ${v}`);
  }
  const n = values.length;
  const ones = values.map(() => 1);
  let mu = weightedMedian(values, ones);
  let s = Math.max(
    o.scaleFloor,
    MAD_TO_SIGMA *
      weightedMedian(
        values.map((x) => Math.abs(x - mu)),
        ones,
      ),
  );
  for (let iter = 0; iter < o.maxIterations; iter += 1) {
    let sum = 0;
    let squares = 0;
    for (const x of values) {
      const psi = Math.min(HUBER_K, Math.max(-HUBER_K, (x - mu) / s));
      sum += psi;
      squares += psi * psi;
    }
    const nextMu = mu + (s * sum) / n;
    const nextS = Math.max(o.scaleFloor, s * Math.sqrt(squares / (n * HUBER_BETA)));
    const moved = Math.max(Math.abs(nextMu - mu), Math.abs(nextS - s));
    mu = nextMu;
    s = nextS;
    if (moved < o.tolerance) break;
  }
  return { location: mu, scale: s };
}

const HUBER_OPTIONS = { maxIterations: HUBER_MAX_ITERATIONS, tolerance: HUBER_TOLERANCE };

/**
 * The gaps where the speaker changes: from each member row to the next member row, when the two
 * are by different members. A member's own run of messages is their cadence, not a pause of the
 * group, and left in it would split the gaps into two clusters, a few seconds and the group's
 * real pauses.
 */
export function turnGaps(rows: readonly StepRow[]): number[] {
  const gaps: number[] = [];
  let prev: StepRow | null = null;
  for (const row of rows) {
    if (!row.member) continue;
    if (row.userId === null) throw new Error('turnGaps: member row without a user');
    if (prev !== null && prev.userId !== row.userId) gaps.push(row.createdAt - prev.createdAt);
    prev = row;
  }
  return gaps;
}

/**
 * The group's normal pause: the last `windowGaps` turn gaps read as a log-normal
 * (ln of max(0.5 s, gap)), Huber's proposal 2 for location μ and scale s, pause = e^(μ + z·s)
 * seconds. Fewer than `minGaps` gaps read as `defaultSec`. Both are capped at `maxSec`.
 */
export function normalPause(
  gapsMs: readonly number[],
  c: { windowGaps: number; minGaps: number; defaultSec: number; quantileZ: number; maxSec: number },
): { pauseMs: number; samples: number; fallback: boolean } {
  const window = gapsMs.slice(-c.windowGaps);
  const maxMs = c.maxSec * MS_PER_SEC;
  if (window.length < c.minGaps) {
    return {
      pauseMs: Math.min(maxMs, c.defaultSec * MS_PER_SEC),
      samples: window.length,
      fallback: true,
    };
  }
  const logs = window.map((g) => Math.log(Math.max(LOG_GAP_FLOOR_SEC, g / MS_PER_SEC)));
  const { location, scale } = huberJointLocationScale(logs, {
    scaleFloor: LOG_SCALE_FLOOR,
    ...HUBER_OPTIONS,
  });
  const pauseMs = Math.min(maxMs, Math.exp(location + c.quantileZ * scale) * MS_PER_SEC);
  return { pauseMs, samples: window.length, fallback: false };
}

/**
 * One row of the pace read. `member`: inbound from a human, or from a bot counted in the pace.
 * `herProactive`: her outbound row sent by a follow or chime turn. Rows with neither are ignored
 * by steps, gaps and amounts.
 */
export interface StepRow {
  createdAt: number;
  userId: string | null;
  member: boolean;
  herProactive: boolean;
}

/**
 * Group-chat steps elapsed since each row: the member rows after it, plus the silence beyond the
 * normal pause, in `silenceStepMs` units, of every interval from the row through each later
 * member row to `now`. Her own rows are not steps and do not split an interval.
 */
export function elapsedSteps(
  rows: readonly StepRow[],
  now: number,
  normalPauseMs: number,
  silenceStepMs: number,
): number[] {
  if (!(silenceStepMs > 0)) throw new Error('elapsedSteps: silenceStepMs must be positive');
  const silence = (from: number, to: number) =>
    Math.max(0, to - from - normalPauseMs) / silenceStepMs;
  // Walking backwards: the next member row after i, how many member rows follow, and the
  // silence steps from that member row to now.
  const out = new Array<number>(rows.length);
  let nextMemberAt: number | null = null;
  let membersAfter = 0;
  let silenceFromNext = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i] as StepRow;
    const toNext =
      nextMemberAt === null ? silence(row.createdAt, now) : silence(row.createdAt, nextMemberAt);
    const steps = membersAfter + toNext + silenceFromNext;
    out[i] = steps;
    if (row.member) {
      silenceFromNext = toNext + silenceFromNext;
      nextMemberAt = row.createdAt;
      membersAfter += 1;
    }
  }
  return out;
}

/** 2^(−steps / memory): a row loses half its weight every `memorySteps` steps. */
export function decayWeight(steps: number, memorySteps: number): number {
  if (!(memorySteps > 0)) throw new Error('decayWeight: memorySteps must be positive');
  return 2 ** (-steps / memorySteps);
}

/**
 * Effective number of people: (Σa)² / Σa²; 1 when nobody has weight. The amounts are taken
 * relative to the largest, because the squares of amounts that decayed over weeks of silence are
 * too small for a double and would sum to 0.
 */
export function inverseSimpson(amounts: readonly number[]): number {
  const largest = Math.max(0, ...amounts);
  if (largest === 0) return 1;
  let sum = 0;
  let squares = 0;
  for (const a of amounts) {
    const share = a / largest;
    sum += share;
    squares += share * share;
  }
  return (sum * sum) / squares;
}

/**
 * How much a typical member says: the mean of the middle half of the member amounts, each member
 * weighing min(1, a / 2), so occasional speakers count little and a flooding member holding at
 * most a quarter of the weight is trimmed away. It moves continuously with the amounts, so one
 * more message from a quiet member shifts it by a bounded step, also when the members split into
 * a few who talk a lot and several who say little. At least one message, and one when nobody
 * spoke.
 */
export function typicalMemberAmount(amounts: readonly number[]): number {
  const present = amounts.filter((a) => a > 0);
  if (present.length === 0) return TYPICAL_FLOOR;
  const mean = weightedTrimmedMean(
    present,
    present.map((a) => Math.min(1, a / TYPICAL_PRIOR_HALF)),
    TYPICAL_TRIM,
  );
  return Math.max(TYPICAL_FLOOR, mean);
}

/** Her allowed share of a typical member's amount, rising from `alone` towards `crowd` with k. */
export function allowedShare(
  k: number,
  c: { alone: number; crowd: number; growth: number },
): number {
  if (!(c.growth > 0)) throw new Error('allowedShare: growth must be positive');
  return c.crowd - (c.crowd - c.alone) * Math.exp(-(k - 1) / c.growth);
}

export interface ShareResult {
  herAmount: number;
  typical: number;
  effectivePeople: number;
  ratio: number;
  allowed: number;
  excess: number;
  /** Logit offset added to the follow and chime thresholds. */
  offset: number;
}

export function shareOffset(
  i: { herAmount: number; typical: number; effectivePeople: number },
  c: { alone: number; crowd: number; growth: number; stepLogit: number },
): ShareResult {
  if (!(i.typical > 0)) throw new Error('shareOffset: typical amount must be positive');
  const ratio = i.herAmount / i.typical;
  const allowed = allowedShare(i.effectivePeople, c);
  const excess = Math.max(0, ratio - allowed);
  return { ...i, ratio, allowed, excess, offset: c.stepLogit * excess };
}

export interface Cadence {
  cadenceMs: number;
  /** Enough consecutive messages of their own to have a personal cadence. */
  splitter: boolean;
}

/**
 * Cadence: the median gap between a member's consecutive messages (no other member row in
 * between), counting gaps up to the normal pause that contain no turn start of hers. Personal
 * with at least `minSamples` gaps (which also marks the member a splitter), else the group's
 * median over all such gaps when it has `minSamples`, else `defaultSec`; never below `floorSec`.
 */
export function cadences(
  rows: readonly StepRow[],
  turnStarts: readonly number[],
  normalPauseMs: number,
  c: { floorSec: number; defaultSec: number; minSamples: number },
): { of(userId: string): Cadence } {
  const starts = [...turnStarts].sort((a, b) => a - b);
  const startInside = (from: number, to: number) => {
    // First start after `from`, by binary search.
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((starts[mid] as number) <= from) lo = mid + 1;
      else hi = mid;
    }
    const first = starts[lo];
    return first !== undefined && first < to;
  };

  const personal = new Map<string, number[]>();
  const all: number[] = [];
  let prev: StepRow | null = null;
  for (const row of rows) {
    if (!row.member) continue;
    if (row.userId === null) throw new Error('cadences: member row without a user');
    if (prev !== null && prev.userId === row.userId) {
      const gap = row.createdAt - prev.createdAt;
      if (gap >= 0 && gap <= normalPauseMs && !startInside(prev.createdAt, row.createdAt)) {
        const list = personal.get(row.userId);
        if (list) list.push(gap);
        else personal.set(row.userId, [gap]);
        all.push(gap);
      }
    }
    prev = row;
  }

  const floorMs = c.floorSec * MS_PER_SEC;
  const median = (gaps: readonly number[]) =>
    weightedMedian(
      gaps,
      gaps.map(() => 1),
    );
  const fallback: Cadence = {
    cadenceMs: Math.max(
      floorMs,
      all.length >= c.minSamples ? median(all) : c.defaultSec * MS_PER_SEC,
    ),
    splitter: false,
  };
  const byUser = new Map<string, Cadence>();
  for (const [userId, gaps] of personal) {
    if (gaps.length < c.minSamples) continue;
    byUser.set(userId, { cadenceMs: Math.max(floorMs, median(gaps)), splitter: true });
  }
  return { of: (userId) => byUser.get(userId) ?? fallback };
}

/** How far a score passed its threshold: (score − effective) / (1 − effective) in [0, 1]. */
export function chimeExcess(score: number, effective: number): number {
  const raw = effective >= 1 ? (score >= effective ? 1 : 0) : (score - effective) / (1 - effective);
  return Math.min(1, Math.max(0, raw));
}

/**
 * How long a chime waits for a pause: `cadences × (1 + spread × (1 − excess))` cadences, with the
 * excess of chimeExcess; a bare pass waits longest.
 */
export function chimePauseMs(
  excess: number,
  cadenceMs: number,
  c: { cadences: number; spread: number },
): number {
  return c.cadences * (1 + c.spread * (1 - excess)) * cadenceMs;
}

/**
 * How long judgment gathers messages into one request: the setting, but never longer than the
 * shortest wait before a reply, or judging alone would exceed it.
 */
export function effectiveMergeWindowMs(settingMs: number, waitMinMs: number): number {
  return Math.min(settingMs, Math.round(waitMinMs));
}

/**
 * In conversation: the window (the last rows ending at the judged message) holds one of her
 * rows, and no gap from her last row through the judged message and on to `now` exceeds
 * `maxGapSec`.
 */
export function isInConversation(
  window: ReadonlyArray<{ direction: 'in' | 'out'; createdAt: number }>,
  now: number,
  maxGapSec: number,
): boolean {
  let lastOut = -1;
  for (let i = window.length - 1; i >= 0; i -= 1) {
    if (window[i]?.direction === 'out') {
      lastOut = i;
      break;
    }
  }
  if (lastOut < 0) return false;
  const maxGapMs = maxGapSec * MS_PER_SEC;
  const times = [...window.slice(lastOut).map((r) => r.createdAt), now];
  for (let i = 1; i < times.length; i += 1) {
    if ((times[i] as number) - (times[i - 1] as number) > maxGapMs) return false;
  }
  return true;
}

export interface PaceInput {
  /** Ascending; every row read, including the ones the pace ignores. */
  rows: StepRow[];
  /** Her turn starts inside the read range, the running turn's included. */
  turnStarts: number[];
  now: number;
}

export interface PaceComputation {
  snapshot: PaceSnapshot;
  share: ShareResult;
  cadence(userId: string): Cadence;
}

/**
 * The share and cadences of one moment: normal pause from the turn gaps, decayed weights from
 * the elapsed steps, member amounts aᵢ and her proactive amount S, then k, T and the offset.
 */
export function computePace(input: PaceInput, cfg: PersonaJudgmentConfig): PaceComputation {
  const pause = normalPause(turnGaps(input.rows), {
    windowGaps: cfg.normalPauseWindowGaps,
    minGaps: cfg.normalPauseMinGaps,
    defaultSec: cfg.normalPauseDefaultSec,
    quantileZ: cfg.normalPauseQuantileZ,
    maxSec: cfg.pacePauseMaxSec,
  });
  const steps = elapsedSteps(
    input.rows,
    input.now,
    pause.pauseMs,
    cfg.paceSilenceStepSec * MS_PER_SEC,
  );

  const amounts = new Map<string, number>();
  let herAmount = 0;
  input.rows.forEach((row, i) => {
    if (!row.member && !row.herProactive) return;
    const w = decayWeight(steps[i] as number, cfg.paceMemorySteps);
    if (row.herProactive) {
      herAmount += w;
      return;
    }
    if (row.userId === null) throw new Error('computePace: member row without a user');
    amounts.set(row.userId, (amounts.get(row.userId) ?? 0) + w);
  });
  const a = [...amounts.values()];
  const share = shareOffset(
    { herAmount, typical: typicalMemberAmount(a), effectivePeople: inverseSimpson(a) },
    {
      alone: cfg.paceAlone,
      crowd: cfg.paceCrowd,
      growth: cfg.paceGrowth,
      stepLogit: cfg.paceStepLogit,
    },
  );
  const cadence = cadences(input.rows, input.turnStarts, pause.pauseMs, {
    floorSec: cfg.cadenceFloorSec,
    defaultSec: cfg.cadenceDefaultSec,
    minSamples: cfg.cadenceMinSamples,
  });
  return {
    snapshot: {
      at: input.now,
      rowsRead: input.rows.length,
      normalPauseSec: pause.pauseMs / MS_PER_SEC,
      pauseSamples: pause.samples,
      pauseFallback: pause.fallback,
      effectivePeople: share.effectivePeople,
      typicalAmount: share.typical,
      herAmount: share.herAmount,
      ratio: share.ratio,
      allowed: share.allowed,
      excess: share.excess,
      shareOffset: share.offset,
    },
    share,
    cadence: cadence.of,
  };
}
