import type { PersonaJudgmentConfig } from '@eku-pi/shared';
import { chimePauseMs } from '../judgment/pacing.js';

/**
 * Whether a speaker has finished, as the newest judged message of theirs says: 'pending' while
 * that message is being judged, 'failed' when its request failed (they may have more to say, so
 * it waits like not_done), 'assumed' where nothing is judged (DMs, bots, entities without judgment, recovery).
 */
export type DoneState = 'done' | 'not_done' | 'pending' | 'failed' | 'assumed';

/** A person with a pending trigger: the batch waits until every speaker is ready. */
export interface SpeakerWait {
  /** Gateway arrival time of their newest message. */
  lastArrivedAt: number;
  done: DoneState;
  /** Their cadence; null until a verdict brings it, and after a failed request that has none. */
  cadenceMs: number | null;
  /** Every trigger of theirs is a follow. */
  followOnly: boolean;
  /** They have a personal cadence, i.e. they often split one thought into several messages. */
  splitter: boolean;
}

export interface WaitConfig {
  waitMinMs: number;
  waitMaxMs: number;
  notDoneWaitCadences: number;
  followSplitterWaitCadences: number;
  cadenceDefaultMs: number;
  chimePauseCadences: number;
  chimePauseSpread: number;
  chimeMaxWaitMs: number;
  chimeWithinMessages: number;
}

export function waitConfigOf(cfg: PersonaJudgmentConfig): WaitConfig {
  return {
    waitMinMs: cfg.waitMinSec * 1000,
    waitMaxMs: cfg.waitMaxSec * 1000,
    notDoneWaitCadences: cfg.notDoneWaitCadences,
    followSplitterWaitCadences: cfg.followSplitterWaitCadences,
    cadenceDefaultMs: cfg.cadenceDefaultSec * 1000,
    chimePauseCadences: cfg.chimePauseCadences,
    chimePauseSpread: cfg.chimePauseSpread,
    chimeMaxWaitMs: cfg.chimeMaxWaitSec * 1000,
    chimeWithinMessages: cfg.chimeWithinMessages,
  };
}

function cadenceOf(s: SpeakerWait, cfg: WaitConfig): number {
  if (s.cadenceMs !== null) return s.cadenceMs;
  if (s.done !== 'failed') throw new Error(`A ${s.done} speaker needs a cadence`);
  return cfg.cadenceDefaultMs;
}

/**
 * When the speaker is ready: waitMin after a finished message; notDoneWaitCadences cadences after
 * an unfinished one or a failed request, and at least waitMin; never while their message is being
 * judged (the batch's waitMax decides then). A follow-only splitter is given at least
 * followSplitterWaitCadences cadences to send the rest.
 */
export function speakerReadyAt(s: SpeakerWait, cfg: WaitConfig): number {
  let readyAt: number;
  switch (s.done) {
    case 'done':
    case 'assumed':
      readyAt = s.lastArrivedAt + cfg.waitMinMs;
      break;
    case 'not_done':
    case 'failed':
      readyAt =
        s.lastArrivedAt + Math.max(cfg.waitMinMs, cfg.notDoneWaitCadences * cadenceOf(s, cfg));
      break;
    case 'pending':
      readyAt = Number.POSITIVE_INFINITY;
      break;
  }
  if (s.followOnly && s.splitter) {
    readyAt = Math.max(
      readyAt,
      s.lastArrivedAt + cfg.followSplitterWaitCadences * cadenceOf(s, cfg),
    );
  }
  return readyAt;
}

/**
 * When a called/follow batch fires: once every speaker is ready, but never later than waitMax
 * after the batch's first trigger arrived; DM-only batches fire at once. A turn that could not
 * start pushes the next attempt to retryAt.
 */
export function batchFireAt(
  input: {
    speakers: readonly SpeakerWait[];
    firstTriggerAt: number;
    retryAt: number | null;
    immediate: boolean;
    now: number;
  },
  cfg: WaitConfig,
): number {
  let fireAt: number;
  if (input.immediate) {
    fireAt = input.now;
  } else {
    const ready =
      input.speakers.length === 0
        ? input.now
        : Math.max(...input.speakers.map((s) => speakerReadyAt(s, cfg)));
    fireAt = Math.min(ready, input.firstTriggerAt + cfg.waitMaxMs);
  }
  return input.retryAt === null ? fireAt : Math.max(fireAt, input.retryAt);
}

/**
 * When a chime wait ends: a pause of chimePauseCadences × (1 + chimePauseSpread × (1 − excess))
 * cadences after the newest judged message (with its sender's cadence), so a bare pass waits
 * longest; at once after chimeWithinMessages new messages, because a busy group does not pause;
 * and never later than chimeMaxWait after the chime message arrived.
 */
export function chimeFireAt(
  input: {
    arrivedAt: number;
    lastArrivedAt: number;
    lastCadenceMs: number;
    excess: number;
    newMessages: number;
    now: number;
  },
  cfg: WaitConfig,
): number {
  if (input.newMessages >= cfg.chimeWithinMessages) return input.now;
  const pause = chimePauseMs(input.excess, input.lastCadenceMs, {
    cadences: cfg.chimePauseCadences,
    spread: cfg.chimePauseSpread,
  });
  return Math.min(input.lastArrivedAt + pause, input.arrivedAt + cfg.chimeMaxWaitMs);
}

/**
 * Whether an ended chime wait speaks: only the newest still score counts (a low score in the
 * middle does not end the wait), no score means nothing came after the chime message, and a
 * chime message that left the judgment window is too old to answer.
 */
export function chimeEndVerdict(
  input: { still: number | null; inWindow: boolean },
  stillThreshold: number,
): 'speak' | 'abandon' {
  if (!input.inWindow) return 'abandon';
  return input.still === null || input.still >= stillThreshold ? 'speak' : 'abandon';
}
