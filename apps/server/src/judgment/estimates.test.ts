import {
  type AnswerRecord,
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  type ThresholdRecord,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../db/ids.js';
import type { MessageRow } from '../db/messages.js';
import { entities, judgmentLogs, judgmentPoints, personas } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { noulAnswer, scoreAnswer } from '../test-harness/fake-decision.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { type EstimatedPersona, ThresholdEstimates } from './estimates.js';
import { effectiveThreshold } from './pacing.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-19T12:00:00Z');
const NOW = T0 + 2 * DAY;
/** Wake 0.8, follow 0.5, chime 0.65. */
const CONFIG = DEFAULT_PERSONA_JUDGMENT_CONFIG;

let fx: JudgmentFixture;
let estimates: ThresholdEstimates;
let persona: EstimatedPersona;
let sender: string;
let count = 0;

beforeEach(() => {
  fx = JudgmentFixture.create({ now: T0 });
  estimates = new ThresholdEstimates(
    fx.handle,
    new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS),
  );
  persona = { id: fx.personaId, name: '艾可', config: CONFIG };
  sender = fx.member({ nickname: '甲' });
  count = 0;
});

afterEach(() => {
  fx.close();
});

function record(score: number, base: number, speaker = 0): ThresholdRecord {
  const t = effectiveThreshold({ base, share: 0, speaker, cap: 0.9 });
  return { ...t, score, pass: score >= t.effective };
}

interface Scores {
  wake: number;
  follow?: number;
  chime?: number;
  /** That it talks to another member. */
  other?: number;
  speaker?: number;
  share?: number;
}

/** A judged message, with what the engine records of its scores. */
function judged(
  { wake, follow, chime, other, speaker = 0, share }: Scores,
  { at = T0, chimeEnd = null as string | null, turnId = null as string | null } = {},
): MessageRow {
  count += 1;
  const row = fx.say(sender, { at: at + count, text: `第${count}条` });
  const m = `m${row.seq}`;
  const answers: Record<string, AnswerRecord> = {
    [`to.self.${m}`]: noulAnswer(wake),
    ...(other === undefined ? {} : { [`to.u1.${m}`]: noulAnswer(other) }),
    ...(follow === undefined ? {} : { [`follow.${m}`]: noulAnswer(follow) }),
    ...(chime === undefined ? {} : { [`chime.${m}`]: scoreAnswer([1 - chime, chime]) }),
  };
  insertCraftedLog(fx, {
    id: `jlog_${count}`,
    createdAt: at + count,
    judged: [row],
    questions: [
      { family: 'to_self', m },
      ...(other === undefined
        ? []
        : [{ family: 'to_user' as const, m, u: 'u1', userId: sender, name: '甲' }]),
      ...(follow === undefined ? [] : [{ family: 'follow' as const, m }]),
      ...(chime === undefined ? [] : [{ family: 'chime' as const, m }]),
    ],
    answers,
    // What follows a wake that passes is not checked, so its record is missing.
    thresholds: { [`to.self.${m}`]: record(wake, CONFIG.wakeThreshold, speaker) },
  });
  if (share !== undefined) {
    fx.handle.db
      .update(judgmentLogs)
      .set({ paceSnapshotJson: JSON.stringify({ shareOffset: share }) })
      .where(eq(judgmentLogs.id, `jlog_${count}`))
      .run();
  }
  fx.handle.db
    .update(judgmentPoints)
    .set({ chimeEnd, turnId })
    .where(eq(judgmentPoints.messageId, row.id))
    .run();
  return row;
}

describe('ThresholdEstimates', () => {
  it('counts the messages each setting makes her answer', () => {
    judged({ wake: 0.9, follow: 0.7 });
    judged({ wake: 0.85, chime: 0.1 });
    judged({ wake: 0.1, follow: 0.6 });
    judged({ wake: 0.1, chime: 0.7 });
    judged({ wake: 0.1, chime: 0.7, share: 1.5 });
    judged({ wake: 0.3, follow: 0.9, other: 0.95 });
    const { days, counts } = estimates.estimates(persona, NOW);
    expect(days.wakeThreshold).toBeCloseTo(2, 5);
    const at = (setting: keyof typeof counts, steps: number[]) =>
      steps.map((step) => counts[setting][step]);

    // At 0.88 only the second message is lost: she would still follow the first one.
    expect(at('wakeThreshold', [80, 86, 95, 100])).toEqual([2, 1, 1, 1]);
    // Down to 0.2 it only adds the one that talks to someone else.
    expect(at('wakeThreshold', [20, 5])).toEqual([3, 4]);
    // The others rule holds at every value.
    expect(at('followThreshold', [0, 50, 61])).toEqual([1, 1, 0]);
    // logit(0.7) − 1.5 is the logit of 0.342.
    expect(at('chimeThreshold', [34, 35, 65, 71])).toEqual([2, 1, 1, 0]);
    expect(at('chimeThreshold', [0])).toEqual([2]);
  });

  it('leaves out what she was to say and then did not, and what has no scores', () => {
    judged({ wake: 0.1, chime: 0.9 }, { chimeEnd: 'abandoned' });
    judged({ wake: 0.1, chime: 0.9 }, { chimeEnd: 'spoke' });
    const covered = judged({ wake: 0.9 });
    fx.handle.db
      .update(judgmentPoints)
      .set({ decision: 'covered' })
      .where(eq(judgmentPoints.messageId, covered.id))
      .run();
    const failed = fx.say(sender, { at: T0, text: '判断失败' });
    insertCraftedLog(fx, {
      id: 'jlog_failed',
      createdAt: T0,
      judged: [failed],
      questions: [],
      status: 'failed',
    });
    const { counts } = estimates.estimates(persona, NOW);
    expect([counts.chimeThreshold[65], counts.wakeThreshold[80]]).toEqual([1, 0]);
  });

  it('counts the other settings by their own scores', () => {
    const row = fx.say(sender, { at: T0, text: '帮我查一下' });
    insertCraftedLog(fx, {
      id: 'jlog_reply',
      createdAt: T0,
      stage: 'pre_reply',
      judged: [row],
      questions: [],
      thresholds: {
        lookup: record(0.4, 0.7),
        'recall.mem_1': record(1, 0.8),
        'recall.mem_2': record(0.6, 0.8),
        [`covered.m${row.seq}`]: record(0.5, 0.8),
      },
    });
    const { counts } = estimates.estimates(persona, NOW);
    expect([39, 41].map((step) => counts.lookupThreshold[step])).toEqual([1, 0]);
    expect([0, 60, 100].map((step) => counts.recallThreshold[step])).toEqual([2, 2, 1]);
    expect([50, 51].map((step) => counts.coveredThreshold[step])).toEqual([1, 0]);
  });

  it('covers the last week of the one character, and says nothing about less than a day', () => {
    judged({ wake: 0.9 }, { at: NOW - 8 * DAY });
    expect(estimates.estimates(persona, NOW).days.wakeThreshold).toBeNull();
    judged({ wake: 0.9 }, { at: NOW - 6 * DAY });
    const { days, counts } = estimates.estimates(persona, NOW);
    expect([Math.round(days.wakeThreshold ?? 0), counts.wakeThreshold[80]]).toEqual([6, 1]);

    const other = newId('per');
    fx.handle.db
      .insert(personas)
      .values({ id: other, name: '小助手', createdAt: T0, updatedAt: T0 })
      .run();
    const someoneElse = { ...persona, id: other };
    expect(estimates.estimates(someoneElse, NOW).days).toMatchObject({
      wakeThreshold: null,
      lookupThreshold: null,
    });
    fx.handle.db.update(entities).set({ personaId: other }).run();
    expect(estimates.estimates(someoneElse, NOW).counts.wakeThreshold[80]).toBe(1);
  });

  it('starts the days of the answers with the first judged message', () => {
    const inPrivate = fx.say(sender, { at: T0, text: '私聊里的话' });
    insertCraftedLog(fx, {
      id: 'jlog_reply',
      createdAt: T0,
      stage: 'pre_reply',
      judged: [inPrivate],
      questions: [],
    });
    judged({ wake: 0.9 }, { at: NOW - DAY / 2 });
    const { days } = estimates.estimates(persona, NOW);
    expect(days.wakeThreshold).toBeNull();
    expect(days.lookupThreshold).toBeCloseTo(2, 5);
  });

  it('leaves out what turned out to address her', () => {
    const row = judged({ wake: 0.9 });
    fx.handle.db.update(judgmentPoints).set({ signal: 'at', decision: 'called' }).run();
    expect(estimates.estimates(persona, NOW).counts.wakeThreshold[80]).toBe(0);
    expect(estimates.message(persona, 'wakeThreshold', row.id)).toBeUndefined();
  });

  it('lists the messages a new value changes, the newest first, with what she said', () => {
    // The turn took the judged message while it was under way.
    fx.say('self', { at: T0, text: '前一句', turnId: 'trn_1' });
    const answered = judged({ wake: 0.1, chime: 0.7 }, { chimeEnd: 'spoke', turnId: 'trn_1' });
    fx.say('self', { at: T0 + 100, text: '第一句\n分两行', turnId: 'trn_1' });
    fx.say('self', { at: T0 + 101, text: '第二句', turnId: 'trn_1' });
    const unsent = judged({ wake: 0.1, chime: 0.72 }, { chimeEnd: 'spoke', turnId: 'trn_2' });
    judged({ wake: 0.9, chime: 0.7 });
    const left = judged({ wake: 0.1, chime: 0.5 });

    const less = estimates.changes(persona, 'chimeThreshold', 0.75, NOW);
    expect(less.total).toBe(2);
    expect(less.messages).toEqual([
      expect.objectContaining({ id: unsent.id, reply: null }),
      {
        id: answered.id,
        entityId: fx.entityId,
        at: answered.createdAt,
        author: '甲',
        text: '第1条',
        reply: '第一句 分两行',
      },
    ]);
    const more = estimates.changes(persona, 'chimeThreshold', 0.4, NOW);
    expect(more.messages.map((m) => [m.id, m.reply])).toEqual([[left.id, null]]);
    expect(estimates.changes(persona, 'chimeThreshold', CONFIG.chimeThreshold, NOW).total).toBe(0);
  });

  it('says up to which value she answers one message', () => {
    const own = judged({ wake: 0.305, chime: 0.525 });
    const followed = judged({ wake: 0.3, follow: 0.9 });
    const toOther = judged({ wake: 0.3, follow: 0.9, other: 0.9 });
    const highest = (row: MessageRow, setting: 'wakeThreshold' | 'followThreshold') =>
      estimates.message(persona, setting, row.id)?.highest;
    expect(estimates.message(persona, 'chimeThreshold', own.id)).toMatchObject({
      message: { id: own.id, author: '甲' },
      highest: 52,
    });
    expect(highest(own, 'wakeThreshold')).toBe(30);
    expect(highest(followed, 'wakeThreshold')).toBe(100);
    expect(highest(toOther, 'followThreshold')).toBe(-1);
    expect(estimates.message(persona, 'chimeThreshold', 'msg_none')).toBeUndefined();
  });
});
