import type { ThresholdRecord } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import { judgmentLogs, judgmentPoints } from '../db/schema.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import { effectiveThreshold } from './pacing.js';
import { judgmentsIn, reasonOf } from './reasons.js';

function record(
  score: number,
  base: number,
  { share = 0, speaker = 0 }: { share?: number; speaker?: number } = {},
): ThresholdRecord {
  const t = effectiveThreshold({ base, share, speaker, cap: 0.9 });
  return { ...t, score, pass: score >= t.effective };
}

describe('reasonOf', () => {
  const point = {
    signal: null,
    route: 'judged',
    decision: 'silent',
    chimeEnd: null,
    turnId: null,
    questionIdsJson: JSON.stringify(['to.self.m1', 'to.u2.m1', 'follow.m1', 'chime.m1']),
  };
  const wake = { 'to.self.m1': record(0.2, 0.8) };

  it('names what made her answer, once a turn took the message', () => {
    const called = { ...point, decision: 'called', turnId: 'trn_1' };
    expect(reasonOf({ ...called, signal: 'at' }, wake)).toBe('at');
    expect(reasonOf({ ...called, signal: 'reply' }, {})).toBe('reply');
    expect(reasonOf(called, wake)).toBe('wake');
    // The question was asked about a name as well.
    expect(reasonOf({ ...called, signal: 'alias' }, wake)).toBe('wake');
    expect(reasonOf({ ...called, signal: 'alias', route: 'fallback' }, {})).toBe('alias');
    expect(reasonOf(called, {})).toBe('at');
    expect(reasonOf({ ...point, decision: 'follow', turnId: 'trn_1' }, wake)).toBe('follow');
    expect(reasonOf({ ...called, turnId: null }, wake)).toBeNull();
    expect(reasonOf({ ...point, decision: 'follow' }, wake)).toBeNull();
  });

  it('tells how a chime ended', () => {
    const chime = (chimeEnd: string | null) =>
      reasonOf({ ...point, decision: 'chime', chimeEnd }, wake);
    expect(
      ['spoke', 'upgraded', 'abandoned', 'superseded', 'interrupted', 'cancelled', null].map(chime),
    ).toEqual([
      'chime',
      'chime',
      'chime_abandoned',
      'chime_superseded',
      'chime_interrupted',
      'chime_cancelled',
      null,
    ]);
  });

  it('names the question that came closest when she left the message', () => {
    expect(reasonOf(point, wake)).toBe('not_wake');
    expect(reasonOf(point, { ...wake, 'follow.m1': record(0.4, 0.5) })).toBe('not_follow');
    expect(reasonOf(point, { ...wake, 'chime.m1': record(0.3, 0.65) })).toBe('not_chime');
    expect(
      reasonOf(point, {
        'to.self.m1': record(0.75, 0.8),
        'to.u2.m1': record(0.9, 0.5),
        'chime.m1': record(0.3, 0.65),
      }),
    ).toBe('not_wake');
    const blocked = { ...record(0.9, 0.5), pass: false, blockedBy: 'others' as const };
    expect(reasonOf(point, { ...wake, 'follow.m1': blocked })).toBe('others');
    expect(reasonOf({ ...point, decision: 'chime_held' }, wake)).toBe('chime_held');
    expect(reasonOf({ ...point, decision: 'covered' }, wake)).toBe('covered');
    expect(reasonOf({ ...point, route: 'fallback' }, {})).toBe('failed');
    expect(reasonOf(point, {})).toBeNull();
  });

  it('blames the multiplier only where it alone kept her from answering', () => {
    const half = { speaker: Math.log(2) };
    expect(reasonOf(point, { ...wake, 'chime.m1': record(0.7, 0.65, half) })).toBe('multiplier');
    expect(reasonOf(point, { ...wake, 'chime.m1': record(0.5, 0.65, half) })).toBe('not_chime');
    const quiet = { speaker: Math.log(2), share: 1 };
    expect(reasonOf(point, { ...wake, 'chime.m1': record(0.7, 0.65, quiet) })).toBe('not_chime');
  });
});

describe('judgmentsIn', () => {
  const T0 = Date.parse('2026-12-19T12:00:00Z');
  const ZONE = 'Asia/Shanghai';
  let fx: JudgmentFixture;

  beforeEach(() => {
    fx = JudgmentFixture.create({ now: T0 });
  });

  afterEach(() => {
    fx.close();
  });

  it('finds the messages the texts show by their id and time', () => {
    const sender = fx.member({ nickname: '甲' });
    const rows = [0, 1, 2].map((n) =>
      fx.say(sender, { at: T0 + n * 60_000, text: `第${n}条 <msg id="m9" time="x">` }),
    );
    rows.forEach((row, i) => {
      insertCraftedLog(fx, {
        id: `jlog_${i}`,
        createdAt: row.createdAt,
        judged: [row],
        questions: [{ family: 'to_self', m: `m${row.seq}` }],
        thresholds: { [`to.self.m${row.seq}`]: record(0.1, 0.8) },
      });
    });
    const text = [
      '<context>',
      '<msg id="m1" time="2026-12-19 20:00" from="甲" uid="u1">第0条</msg>',
      '</context>',
      '<msg id="m2" time="2026-12-19 21:01" from="甲" uid="u1">在合并前是另一条</msg>',
      '<msg id="m7" time="2026-12-19 20:02" from="乙" uid="u2">没有判断过</msg>',
    ].join('\n');
    expect(judgmentsIn(fx.handle, fx.view, [text, '没有消息'], ZONE)).toEqual({
      m1: { messageId: rows[0]?.id, reason: 'not_wake', logId: 'jlog_0' },
    });
    expect(judgmentsIn(fx.handle, fx.view, ['没有消息'], ZONE)).toEqual({});

    fx.handle.db
      .update(judgmentPoints)
      .set({ logId: null })
      .where(eq(judgmentPoints.logId, 'jlog_0'))
      .run();
    expect(judgmentsIn(fx.handle, fx.view, [text], ZONE)).toEqual({});
  });

  it('gives the record of the request that decided it', () => {
    const sender = fx.member({ nickname: '甲' });
    const [covered, abandoned] = [0, 1].map((n) => {
      const row = fx.say(sender, { at: T0 + n * 60_000, text: `第${n}条` });
      insertCraftedLog(fx, {
        id: `jlog_${n}`,
        createdAt: row.createdAt,
        judged: [row],
        questions: [],
      });
      return row;
    });
    if (!covered || !abandoned) throw new Error('missing messages');
    const update = (row: MessageRow, set: Partial<typeof judgmentPoints.$inferInsert>) =>
      fx.handle.db
        .update(judgmentPoints)
        .set(set)
        .where(eq(judgmentPoints.messageId, row.id))
        .run();
    const shown = () => {
      const texts = [
        '<msg id="m1" time="2026-12-19 20:00" from="甲" uid="u1">第0条</msg>',
        '<msg id="m2" time="2026-12-19 20:01" from="甲" uid="u1">第1条</msg>',
      ];
      return Object.values(judgmentsIn(fx.handle, fx.view, texts, ZONE)).map((j) => j.logId);
    };
    update(covered, { decision: 'covered', turnId: 'turn_jlog_reply' });
    update(abandoned, { decision: 'chime', chimeEnd: 'abandoned' });
    expect(shown()).toEqual(['jlog_0', 'jlog_1']);

    for (const [id, coveredIds] of [
      ['jlog_reply', [covered.id]],
      ['jlog_later', []],
    ] as const) {
      insertCraftedLog(fx, {
        id,
        createdAt: T0,
        stage: 'pre_reply',
        judged: [covered],
        questions: [],
      });
      const decision = { lookupHint: false, thinkingLevel: null, recallIds: [], coveredIds };
      fx.handle.db
        .update(judgmentLogs)
        .set({ turnId: 'turn_jlog_reply', decisionJson: JSON.stringify(decision) })
        .where(eq(judgmentLogs.id, id))
        .run();
    }
    const still = (logId: string) => ({ logId, score: 0.2, at: T0 });
    update(abandoned, {
      chimeDetailJson: JSON.stringify({ stills: [still('jlog_s1'), still('jlog_s2')] }),
    });
    expect(shown()).toEqual(['jlog_reply', 'jlog_s2']);
  });
});
