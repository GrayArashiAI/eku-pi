import {
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  type JudgmentLogDetail,
  type ThresholdChangesResponse,
  type ThresholdEstimatesResponse,
  type ThresholdMessageResponse,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { judgmentConfigVersions, judgmentPoints } from '../db/schema.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import { effectiveThreshold } from '../judgment/pacing.js';
import { formatMessageId } from '../messages/message-view.js';
import { harness } from '../test-harness/api-fixture.js';
import { noulAnswer, scoreAnswer } from '../test-harness/fake-decision.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import { VirtualClock } from '../util/virtual-clock.js';

describe('judgment API', () => {
  const T0 = Date.parse('2026-12-19T12:00:00Z');

  /** Two messages nobody addressed to her: she chimed in on the first and left the second. */
  async function seed() {
    const fx = JudgmentFixture.create({ now: T0 });
    const acheng = fx.member({ nickname: '阿澄' });
    const judge = (at: number, text: string, chime: number, passed: boolean) => {
      const row = fx.say(acheng, { at, text });
      const m = formatMessageId(row.seq);
      const threshold = (score: number, base: number) => ({
        ...effectiveThreshold({ base, share: 0, speaker: 0, cap: 0.9 }),
        score,
        pass: score >= base,
      });
      insertCraftedLog(fx, {
        id: `jlog_${m}`,
        createdAt: at,
        judged: [row],
        questions: [
          { family: 'to_self', m },
          { family: 'chime', m },
        ],
        answers: {
          [`to.self.${m}`]: noulAnswer(0.1),
          [`chime.${m}`]: scoreAnswer([1 - chime, chime]),
        },
        thresholds: {
          [`to.self.${m}`]: threshold(0.1, 0.8),
          [`chime.${m}`]: threshold(chime, 0.65),
        },
        decisions: { [row.id]: passed ? 'chime' : 'silent' },
      });
      return row;
    };
    const first = judge(T0, '今天吃什么', 0.7, true);
    fx.handle.db
      .update(judgmentPoints)
      .set({ chimeEnd: 'spoke', turnId: 'trn_1' })
      .where(eq(judgmentPoints.messageId, first.id))
      .run();
    fx.say('self', { at: T0 + 5000, text: '火锅！', turnId: 'trn_1' });
    const second = judge(T0 + 60_000, '下雨了', 0.4, false);
    const h = await harness({
      handle: fx.handle,
      clock: new VirtualClock(T0 + 2 * 86_400_000, { autoAdvanceSleep: true }),
    });
    await h.login();
    return { h, fx, first, second };
  }

  it('says what another threshold would have changed', async () => {
    const { h, fx, first, second } = await seed();
    const persona = `personaId=${fx.personaId}`;
    const estimates = await h.json<ThresholdEstimatesResponse>(
      `/api/judgment/estimates?${persona}`,
    );
    expect(estimates.status).toBe(200);
    expect(estimates.body.days.chimeThreshold).toBe(2);
    const { chimeThreshold, wakeThreshold } = estimates.body.counts;
    expect([39, 41, 65, 71].map((step) => chimeThreshold[step])).toEqual([2, 1, 1, 0]);
    expect(wakeThreshold[80]).toBe(0);

    const changes = (to: string) =>
      h.json<ThresholdChangesResponse>(
        `/api/judgment/changes?${persona}&setting=chimeThreshold&to=${to}`,
      );
    expect((await changes('0.75')).body).toEqual({
      total: 1,
      messages: [
        {
          id: first.id,
          entityId: fx.entityId,
          at: T0,
          author: '阿澄',
          text: '今天吃什么',
          reply: '火锅！',
        },
      ],
    });
    expect((await changes('0.35')).body).toMatchObject({
      total: 1,
      messages: [{ id: second.id, reply: null }],
    });

    const message = await h.json<ThresholdMessageResponse>(
      `/api/judgment/message?${persona}&setting=chimeThreshold&messageId=${second.id}`,
    );
    expect(message.body).toMatchObject({ message: { text: '下雨了' }, highest: 40 });

    for (const [path, status] of [
      ['estimates', 400],
      ['estimates?personaId=per_none', 404],
      [`changes?${persona}&setting=chimeThreshold&to=1.2`, 400],
      [`changes?${persona}&setting=recallThreshold&to=0.5`, 400],
      [`message?${persona}&setting=chimeThreshold&messageId=msg_none`, 404],
    ] as const) {
      expect((await h.request(`/api/judgment/${path}`)).status, path).toBe(status);
    }
  });

  it('shows a request with its config by hash and a pruned input', async () => {
    const { h, fx } = await seed();
    const before = await h.json<JudgmentLogDetail>('/api/judgment/logs/jlog_m1');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      serializedInput: '<chat>jlog_m1</chat>',
      inputPrunedAt: null,
      config: { personaName: '艾可', config: DEFAULT_PERSONA_JUDGMENT_CONFIG },
    });
    expect(fx.handle.db.select().from(judgmentConfigVersions).all()).toHaveLength(1);

    const prunedAt = T0 + 86_400_000;
    new JudgmentLogRepository(fx.handle).pruneInputs(T0 + 30_000, prunedAt);
    const after = await h.json<JudgmentLogDetail>('/api/judgment/logs/jlog_m1');
    expect(after.body).toMatchObject({
      serializedInput: '',
      inputMedia: [],
      inputPrunedAt: prunedAt,
    });
    expect(after.body.questions.map((q) => q.id)).toEqual(['to.self.m1', 'chime.m1']);
    expect(after.body.answers['to.self.m1']).toEqual(noulAnswer(0.1));
    expect((await h.request('/api/judgment/logs/jlog_missing')).status).toBe(404);
  });
});
