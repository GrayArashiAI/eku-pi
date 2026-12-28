import { DEFAULT_PERSONA_JUDGMENT_CONFIG } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  batchFireAt,
  chimeEndVerdict,
  chimeFireAt,
  type SpeakerWait,
  speakerReadyAt,
  waitConfigOf,
} from './waits.js';

const cfg = waitConfigOf(DEFAULT_PERSONA_JUDGMENT_CONFIG);
const SEC = 1000;

function speaker(o: Partial<SpeakerWait> = {}): SpeakerWait {
  return {
    lastArrivedAt: 10 * SEC,
    done: 'done',
    cadenceMs: 4 * SEC,
    followOnly: false,
    splitter: false,
    ...o,
  };
}

describe('speakerReadyAt', () => {
  it('waits waitMin after a finished message and cadences after an unfinished one', () => {
    expect(cfg).toEqual({
      waitMinMs: 2 * SEC,
      waitMaxMs: 20 * SEC,
      notDoneWaitCadences: 1.5,
      followSplitterWaitCadences: 2,
      cadenceDefaultMs: 10 * SEC,
      chimePauseCadences: 2,
      chimePauseSpread: 0.9,
      chimeMaxWaitMs: 120 * SEC,
      chimeWithinMessages: 6,
    });
    expect(speakerReadyAt(speaker(), cfg)).toBe(12 * SEC);
    expect(speakerReadyAt(speaker({ done: 'assumed', cadenceMs: null }), cfg)).toBe(12 * SEC);
    expect(speakerReadyAt(speaker({ done: 'not_done' }), cfg)).toBe(16 * SEC);
    expect(speakerReadyAt(speaker({ done: 'pending' }), cfg)).toBe(Number.POSITIVE_INFINITY);
  });

  it('waits after a failed request as after an unfinished message, by the default cadence if none is known', () => {
    expect(speakerReadyAt(speaker({ done: 'failed' }), cfg)).toBe(16 * SEC);
    expect(speakerReadyAt(speaker({ done: 'failed', cadenceMs: null }), cfg)).toBe(25 * SEC);
  });

  it('never replies sooner than waitMin after an unfinished message', () => {
    const slow = { ...cfg, waitMinMs: 8 * SEC };
    for (const done of ['not_done', 'failed'] as const) {
      expect(speakerReadyAt(speaker({ done }), slow)).toBe(18 * SEC);
      expect(speakerReadyAt(speaker({ done, cadenceMs: 6 * SEC }), slow)).toBe(19 * SEC);
    }
  });

  it('gives a follow-only splitter followSplitterWaitCadences cadences', () => {
    expect(speakerReadyAt(speaker({ followOnly: true, splitter: true }), cfg)).toBe(18 * SEC);
    expect(speakerReadyAt(speaker({ followOnly: true }), cfg)).toBe(12 * SEC);
    expect(speakerReadyAt(speaker({ splitter: true }), cfg)).toBe(12 * SEC);
  });

  it('refuses a judged state without a cadence', () => {
    expect(() => speakerReadyAt(speaker({ done: 'not_done', cadenceMs: null }), cfg)).toThrow(
      /needs a cadence/,
    );
  });
});

describe('batchFireAt', () => {
  const base = { firstTriggerAt: 5 * SEC, retryAt: null, immediate: false, now: 11 * SEC };

  it('fires when the last speaker is ready, never after waitMax', () => {
    const late = speaker({ lastArrivedAt: 12 * SEC });
    expect(batchFireAt({ ...base, speakers: [speaker(), late] }, cfg)).toBe(14 * SEC);
    expect(batchFireAt({ ...base, speakers: [speaker({ done: 'pending' })] }, cfg)).toBe(25 * SEC);
    expect(batchFireAt({ ...base, speakers: [] }, cfg)).toBe(11 * SEC);
  });

  it('fires DM-only batches at once and never before retryAt', () => {
    expect(batchFireAt({ ...base, speakers: [speaker()], immediate: true }, cfg)).toBe(11 * SEC);
    expect(batchFireAt({ ...base, speakers: [speaker()], retryAt: 40 * SEC }, cfg)).toBe(40 * SEC);
  });
});

describe('chimeFireAt', () => {
  const base = {
    arrivedAt: 10 * SEC,
    lastArrivedAt: 10 * SEC,
    lastCadenceMs: 10 * SEC,
    newMessages: 0,
    now: 12 * SEC,
  };

  it('waits 3.8 cadences after a bare pass and 2 cadences at full excess', () => {
    expect(chimeFireAt({ ...base, excess: 0 }, cfg)).toBeCloseTo(48 * SEC, 6);
    expect(chimeFireAt({ ...base, excess: 1 }, cfg)).toBe(30 * SEC);
  });

  it('restarts the pause from the newest message with its sender cadence', () => {
    const later = { ...base, lastArrivedAt: 30 * SEC, lastCadenceMs: 4 * SEC, newMessages: 2 };
    expect(chimeFireAt({ ...later, excess: 1 }, cfg)).toBe(38 * SEC);
  });

  it('ends at once after chimeWithinMessages new messages and never after the max wait', () => {
    expect(chimeFireAt({ ...base, excess: 1, newMessages: 6 }, cfg)).toBe(12 * SEC);
    const late = { ...base, excess: 0, lastArrivedAt: 110 * SEC };
    expect(chimeFireAt(late, cfg)).toBe(130 * SEC);
  });
});

describe('chimeEndVerdict', () => {
  it('speaks on the newest still score, or without one, while the message is in the window', () => {
    expect(chimeEndVerdict({ still: null, inWindow: true }, 0.4)).toBe('speak');
    expect(chimeEndVerdict({ still: 0.4, inWindow: true }, 0.4)).toBe('speak');
    expect(chimeEndVerdict({ still: 0.39, inWindow: true }, 0.4)).toBe('abandon');
    expect(chimeEndVerdict({ still: 0.9, inWindow: false }, 0.4)).toBe('abandon');
  });
});
