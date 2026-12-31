import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnswerRecord, QuestionParams } from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import { judgmentLogs, usageLedger } from '../db/schema.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import { type JudgmentMediaSource, StoredMediaSource } from '../judgment/media.js';
import { buildQuestion } from '../judgment/questions.js';
import { createDescribeFixture } from '../test-harness/describe-fixture.js';
import {
  createFakeDecisionClient,
  type FakeDecisionClient,
  noulAnswer,
  scoreAnswer,
} from '../test-harness/fake-decision.js';
import { JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import { animatedGif, noiseFrames, noiseImage } from '../test-harness/media-fixtures.js';
import { equalRateThreshold, formatReaskSummary, type ReaskOptions, runReask } from './reask.js';

const T0 = shanghai('20:00');
const MINUTE = 60_000;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

const CHIME_LEVELS = (() => {
  const q = buildQuestion({ family: 'chime', m: 'm1' }, '艾可').question;
  if (q.type !== 'score') throw new Error('chime is a score question');
  return q.levels.length;
})();

/** A score answer whose 1 − p(lowest level) is `x`. */
function chimeScore(x: number): AnswerRecord {
  return scoreAnswer(
    Array.from({ length: CHIME_LEVELS }, (_, i) => (i === 0 ? 1 - x : i === 1 ? x : 0)),
  );
}

const media: JudgmentMediaSource = {
  readImage: async (contentId) =>
    contentId === 'md5:here' ? { mimeType: 'image/png', data: PNG } : null,
};

let fx: JudgmentFixture;
let acheng: string;
let xiaoming: string;
let fake: FakeDecisionClient;

beforeEach(() => {
  fx = JudgmentFixture.create();
  acheng = fx.member({ nickname: '阿澄' });
  xiaoming = fx.member({ nickname: '小明' });
  fake = createFakeDecisionClient();
});

afterEach(() => {
  fx.close();
});

function chat(count: number): MessageRow[] {
  return Array.from({ length: count }, (_, i) =>
    fx.say(i % 2 === 0 ? acheng : xiaoming, { at: T0 + i * MINUTE, text: `第${i + 1}条` }),
  );
}

function options(o: Partial<ReaskOptions> = {}): ReaskOptions {
  return {
    handle: fx.handle,
    client: fake.client,
    media,
    entityId: fx.entityId,
    since: T0,
    until: T0 + 60 * MINUTE,
    stage: null,
    families: null,
    limit: 100,
    concurrency: 2,
    input: 'logged',
    questions: 'logged',
    steps: null,
    near: { span: 0.05, bin: 0.01 },
    ...o,
  };
}

/** By the seq in the question id. */
function bySeq(values: Record<number, AnswerRecord>) {
  return (q: { id: string }) => {
    const answer = values[Number(/m(\d+)$/.exec(q.id)?.[1])];
    if (!answer) throw new Error(`no answer for ${q.id}`);
    return answer;
  };
}

describe('runReask', () => {
  it('compares old and new scores per family against the equal-rate threshold', async () => {
    const rows = chat(4);
    const oldSelf = [0.9, 0.85, 0.3, 0.1];
    const newSelf = [0.7, 0.95, 0.75, 0.2];
    const oldChime = [0.8, 0.5, 0.7, 0.2];
    const newChime = [0.6, 0.9, 0.3, 0.1];
    rows.forEach((row, i) => {
      const m = `m${row.seq}`;
      insertCraftedLog(fx, {
        id: `jlog_${i + 1}`,
        createdAt: row.createdAt + 2000,
        judged: [row],
        questions: [
          { family: 'to_self', m },
          { family: 'chime', m },
        ],
        answers: {
          [`to.self.${m}`]: noulAnswer(oldSelf[i] as number),
          [`chime.${m}`]: chimeScore(oldChime[i] as number),
        },
        serializedInput: `<chat>${m}</chat>`,
      });
    });
    fake.rules.push(
      {
        match: /^to\.self\./,
        answer: bySeq(
          Object.fromEntries(rows.map((r, i) => [r.seq, noulAnswer(newSelf[i] as number)])),
        ),
      },
      {
        match: /^chime\./,
        answer: bySeq(
          Object.fromEntries(rows.map((r, i) => [r.seq, chimeScore(newChime[i] as number)])),
        ),
      },
    );
    const logsBefore = fx.handle.db.select().from(judgmentLogs).all().length;

    const report = await runReask(options());

    expect(report.rows.map((r) => [r.logId, r.questionId, r.family, r.skipped])).toEqual(
      rows.flatMap((r, i) => [
        [`jlog_${i + 1}`, `to.self.m${r.seq}`, 'to_self', null],
        [`jlog_${i + 1}`, `chime.m${r.seq}`, 'chime', null],
      ]),
    );
    const toSelfRows = report.rows.filter((r) => r.family === 'to_self');
    expect(toSelfRows.map((r) => r.old)).toEqual(oldSelf);
    expect(toSelfRows.map((r) => r.new)).toEqual(newSelf);

    expect(report.families.map((f) => f.family)).toEqual(['to_self', 'chime']);
    const [self, chime] = report.families as [
      (typeof report.families)[number],
      (typeof report.families)[number],
    ];
    expect(self.n).toBe(4);
    expect(self.meanOld).toBeCloseTo(0.5375, 10);
    expect(self.meanNew).toBeCloseTo(0.65, 10);
    expect(self.meanAbsDiff).toBeCloseTo((0.2 + 0.1 + 0.45 + 0.1) / 4, 10);
    expect(self.baseThreshold).toBe(0.8);
    expect(self.passRateOld).toBe(0.5);
    expect(self.passRateNew).toBe(0.25);
    // Two old scores pass 0.8, so the threshold sits between the 2nd and 3rd highest new scores.
    expect(self.equalRateThreshold).toBeCloseTo((0.75 + 0.7) / 2, 10);
    expect(self.nearThreshold).toEqual([
      { score: 0.7, count: 1 },
      { score: 0.75, count: 1 },
    ]);

    expect(chime.baseThreshold).toBe(0.65);
    expect(chime.passRateOld).toBe(0.5);
    expect(chime.equalRateThreshold).toBeCloseTo((0.6 + 0.3) / 2, 10);

    // The logged input verbatim, the logged questions as they were sent.
    expect(fake.requests.map((r) => r.inputText).sort()).toEqual(
      rows.map((r) => `<chat>m${r.seq}</chat>`).sort(),
    );
    const sent = fake.requests.find((r) => r.inputText === '<chat>m1</chat>');
    expect(sent?.questions).toEqual([
      {
        id: 'to.self.m1',
        question: buildQuestion({ family: 'to_self', m: 'm1' }, '艾可').question,
      },
      { id: 'chime.m1', question: buildQuestion({ family: 'chime', m: 'm1' }, '艾可').question },
    ]);
    expect(sent?.scope).toEqual({
      entityId: null,
      groupId: fx.view.groupId,
      modelGroupId: fx.entity().modelGroupId,
      steps: [],
    });
    // Nothing is logged; usage rows are the decision client's business.
    expect(fx.handle.db.select().from(judgmentLogs).all()).toHaveLength(logsBefore);
    expect(fx.handle.db.select().from(usageLedger).all()).toHaveLength(0);

    const summary = formatReaskSummary(report);
    expect(summary.split('\n')[0]).toContain('等比例门槛');
    expect(summary).toContain('to_self\t4\t');
  });

  it('asks the logs of a merged group as they were, and cannot rebuild their inputs', async () => {
    const m5 = chat(6)[4] as MessageRow;
    const m = `m${m5.seq}`;
    // 阿澄 is u1 and 小明 u2.
    insertCraftedLog(fx, {
      id: 'jlog_1',
      createdAt: m5.createdAt + 2000,
      judged: [m5],
      questions: [
        { family: 'to_self', m },
        { family: 'to_user', m, u: 'u2', userId: xiaoming, name: '小明' },
      ],
      answers: { [`to.self.${m}`]: noulAnswer(0.2), [`to.u2.${m}`]: noulAnswer(0.9) },
    });
    // Two rows of the other group move these to m3..m8, so m5 now names the row that was m3,
    // and its u2 is 丁.
    const target = fx.otherGroup({ members: ['丙', '丁'], messages: 2, at: T0 });
    fx.identity.mergeGroups(fx.view.groupId, target, T0 + 60 * MINUTE);
    fake.rules.push(
      { match: `to.self.${m}`, answer: noulAnswer(0.1) },
      { match: `to.u2.${m}`, answer: noulAnswer(0.8) },
    );

    const report = await runReask(options());

    expect(report.rows.map((r) => [r.questionId, r.skipped])).toEqual([
      [`to.self.${m}`, null],
      [`to.u2.${m}`, null],
    ]);

    // A rebuilt input would number the rows and members anew, unlike the logged questions.
    const rebuilt = await runReask(
      options({ input: 'rebuild', stage: 'on_message', questions: 'current' }),
    );
    expect(rebuilt.rows.map((r) => r.skipped)).toEqual(['renumbered', 'renumbered']);
    expect(formatReaskSummary(rebuilt)).toContain('合并后编号已变 2');
  });

  it('skips logs whose images were evicted or whose input was pruned', async () => {
    const [m1, m2, m3, m4] = chat(4) as [MessageRow, MessageRow, MessageRow, MessageRow];
    const self = (row: MessageRow): QuestionParams => ({ family: 'to_self', m: `m${row.seq}` });
    const answer = (row: MessageRow) => ({ [`to.self.m${row.seq}`]: noulAnswer(0.6) });
    const imageRef = (row: MessageRow, offset: number, contentId: string) => ({
      offset,
      messageId: row.id,
      seq: row.seq,
      ordinal: 0,
      contentId,
      mimeType: 'image/png',
    });
    insertCraftedLog(fx, {
      id: 'jlog_pruned',
      createdAt: m1.createdAt,
      judged: [m1],
      questions: [self(m1)],
      answers: answer(m1),
    });
    const evicted = `<chat/>\nm${m2.seq} 的第 1 张图片：`;
    insertCraftedLog(fx, {
      id: 'jlog_evicted',
      createdAt: m2.createdAt,
      judged: [m2],
      questions: [self(m2)],
      answers: answer(m2),
      serializedInput: evicted,
      inputMedia: [imageRef(m2, evicted.length, 'md5:gone')],
    });
    const beforeImage = `<chat/>\nm${m3.seq} 的第 1 张图片：`;
    insertCraftedLog(fx, {
      id: 'jlog_image',
      createdAt: m3.createdAt,
      judged: [m3],
      questions: [self(m3)],
      answers: answer(m3),
      serializedInput: `${beforeImage}\n后面`,
      inputMedia: [imageRef(m3, beforeImage.length, 'md5:here')],
    });
    insertCraftedLog(fx, {
      id: 'jlog_failed',
      createdAt: m4.createdAt,
      judged: [m4],
      questions: [self(m4)],
      status: 'failed',
    });
    new JudgmentLogRepository(fx.handle).pruneInputs(m1.createdAt + 1, m4.createdAt);
    fake.failNext();
    fake.rules.push({ match: /^to\.self\./, answer: noulAnswer(0.7) });

    const report = await runReask(options({ concurrency: 1 }));

    expect(report.rows).toEqual([
      {
        logId: 'jlog_pruned',
        questionId: `to.self.m${m1.seq}`,
        family: 'to_self',
        old: 0.6,
        new: null,
        skipped: 'input_pruned',
      },
      {
        logId: 'jlog_evicted',
        questionId: `to.self.m${m2.seq}`,
        family: 'to_self',
        old: 0.6,
        new: null,
        skipped: 'media_missing',
      },
      {
        logId: 'jlog_image',
        questionId: `to.self.m${m3.seq}`,
        family: 'to_self',
        old: 0.6,
        new: null,
        skipped: 'failed',
      },
      {
        logId: 'jlog_failed',
        questionId: `to.self.m${m4.seq}`,
        family: 'to_self',
        old: null,
        new: 0.7,
        skipped: null,
      },
    ]);
    // No row has both scores.
    expect(report.families).toEqual([]);
    // The image goes back where the logged offset puts it.
    expect(fake.requests[0]?.request.input).toEqual([
      { type: 'text', text: beforeImage },
      { type: 'image', mimeType: 'image/png', data: PNG },
      { type: 'text', text: '\n后面' },
    ]);
    expect(formatReaskSummary(report)).toContain('图片已清理 1，输入原文已清理 1，请求失败 1');
  });

  it('skips a logged GIF whose sheet was never built, reading the store without writing it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-reask-media-'));
    const d = createDescribeFixture({ mediaDir: dir });
    try {
      const still = await d.storeMedia(await noiseImage(1), 'image');
      const gif = await d.storeMedia(await animatedGif(noiseFrames(6)), 'gif');
      const logged = [
        ['jlog_still', still, 'image'],
        ['jlog_gif', gif, 'gif'],
      ] as const;
      for (const [i, [id, contentId, kind]] of logged.entries()) {
        const row = d.fx.say(d.member, { at: T0 + i * MINUTE, media: [{ kind, contentId }] });
        const before = `<chat/>\nm${row.seq} 的第 1 张${kind === 'gif' ? '动图' : '图片'}：`;
        insertCraftedLog(d.fx, {
          id,
          createdAt: row.createdAt + 2000,
          judged: [row],
          questions: [{ family: 'to_self', m: `m${row.seq}` }],
          answers: { [`to.self.m${row.seq}`]: noulAnswer(0.6) },
          serializedInput: before,
          inputMedia: [
            {
              offset: before.length,
              messageId: row.id,
              seq: row.seq,
              ordinal: 0,
              contentId,
              mimeType: 'image/jpeg',
            },
          ],
        });
      }
      fake.rules.push({ match: /^to\.self\./, answer: noulAnswer(0.7) });

      const report = await runReask(
        options({
          handle: d.handle,
          entityId: d.fx.entityId,
          media: new StoredMediaSource(d.files, { createRenditions: false }),
        }),
      );

      expect(report.rows.map((r) => [r.logId, r.skipped])).toEqual([
        ['jlog_still', null],
        ['jlog_gif', 'media_missing'],
      ]);
      const image = fake.requests[0]?.request.input.find((b) => b.type === 'image');
      expect(image?.type === 'image' && image.mimeType).toBe('image/jpeg');
      expect(d.files.linked(gif, 'frame_sheet')).toBeNull();
    } finally {
      await d.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rebuilds on_message inputs from the stored messages, images included', async () => {
    fx.close();
    fx = JudgmentFixture.create({ modelOptions: { judgmentImageMode: 'raw_image' } });
    acheng = fx.member({ nickname: '阿澄' });
    const m1 = fx.say(acheng, { at: T0, text: '看这个' });
    // The sticker's bytes are gone, but its line says what it is, so it is not needed.
    const stickerId = 'a1'.repeat(16);
    fx.sticker(stickerId, '比心');
    const m2 = fx.say(acheng, {
      at: T0 + MINUTE,
      media: [
        { kind: 'image', status: 'ok', contentId: stickerId },
        { kind: 'image', status: 'ok', contentId: 'md5:here' },
      ],
    });
    const m3 = fx.say(acheng, {
      at: T0 + 2 * MINUTE,
      media: [{ kind: 'image', status: 'ok', contentId: 'md5:gone' }],
    });
    for (const row of [m2, m3]) {
      insertCraftedLog(fx, {
        id: `jlog_${row.seq}`,
        createdAt: row.createdAt + 2000,
        judged: [row],
        questions: [{ family: 'to_self', m: `m${row.seq}` }],
        answers: { [`to.self.m${row.seq}`]: noulAnswer(0.5) },
      });
    }
    fake = createFakeDecisionClient();

    const report = await runReask(
      options({ input: 'rebuild', stage: 'on_message', questions: 'current' }),
    );

    expect(report.rows.map((r) => r.skipped)).toEqual([null, 'media_missing']);
    expect(fake.requests).toHaveLength(1);
    const input = fake.requests[0]?.request.input ?? [];
    expect(input.map((b) => b.type)).toEqual(['text', 'image']);
    const text = fake.requests[0]?.inputText ?? '';
    expect(text).toContain('我是艾可');
    expect(text).toContain(`<msg id="m${m1.seq}"`);
    expect(text).toContain(`<msg id="m${m2.seq}"`);
    expect(text).toContain('[表情：比心]');
    expect(text).toContain(`m${m2.seq} 的第 1 张图片：`);
    // As of the log's time, not the run's.
    expect(text).toContain('<chat now="2026-12-19 20:01">');
  });

  it('filters by stage and family and takes the newest logs within the limit', async () => {
    const [m1, m2, m3] = chat(3) as [MessageRow, MessageRow, MessageRow];
    const both = (row: MessageRow): QuestionParams[] => [
      { family: 'to_self', m: `m${row.seq}` },
      { family: 'chime', m: `m${row.seq}` },
    ];
    insertCraftedLog(fx, {
      id: 'jlog_a',
      createdAt: m1.createdAt,
      judged: [m1],
      questions: both(m1),
    });
    insertCraftedLog(fx, {
      id: 'jlog_pre_reply',
      stage: 'pre_reply',
      createdAt: m2.createdAt,
      judged: [m2],
      questions: [{ family: 'lookup', targets: [`m${m2.seq}`] }],
    });
    insertCraftedLog(fx, {
      id: 'jlog_b',
      createdAt: m3.createdAt,
      judged: [m3],
      questions: both(m3),
    });

    const onMessage = await runReask(
      options({ stage: 'on_message', limit: 1, families: ['chime'] }),
    );
    expect(onMessage.rows.map((r) => [r.logId, r.questionId])).toEqual([
      ['jlog_b', `chime.m${m3.seq}`],
    ]);

    const all = await runReask(options({ families: ['lookup'] }));
    expect(all.rows.map((r) => [r.logId, r.questionId, r.old])).toEqual([
      ['jlog_pre_reply', 'lookup', null],
    ]);

    const steps = [{ providerId: 'prv_x', modelId: 'gemini-x' }];
    await runReask(options({ steps, limit: 1 }));
    expect(fake.requests.at(-1)?.scope.steps).toEqual(steps);
  });

  it('rejects options it cannot honour', async () => {
    await expect(runReask(options({ input: 'rebuild' }))).rejects.toThrow(/on_message/);
    await expect(runReask(options({ since: T0 + 1, until: T0 }))).rejects.toThrow(/since/);
    await expect(runReask(options({ concurrency: 0 }))).rejects.toThrow(/concurrency/);
    await expect(runReask(options({ entityId: 'ent_missing' }))).rejects.toThrow(/Unknown entity/);
    const unconfigured = createFakeDecisionClient({ configured: false });
    await expect(runReask(options({ client: unconfigured.client }))).rejects.toThrow(
      /No usable decision step/,
    );
  });
});

describe('equalRateThreshold', () => {
  it('sits midway between the passing and the first failing score, or beyond the ends', () => {
    expect(equalRateThreshold([0.2, 0.9, 0.5], 1)).toBeCloseTo(0.7, 10);
    expect(equalRateThreshold([0.2, 0.9, 0.5], 0)).toBeCloseTo(0.95, 10);
    expect(equalRateThreshold([0.2, 0.9, 0.5], 3)).toBeCloseTo(0.1, 10);
    expect(() => equalRateThreshold([0.2], 2)).toThrow(/passing/);
  });
});
