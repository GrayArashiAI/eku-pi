import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnswerRecord, QuestionParams, TriggerKind } from '@eku-pi/shared';
import { asc, eq, getTableName } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import type { MessageRow } from '../db/messages.js';
import * as schema from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import { buildQuestion } from '../judgment/questions.js';
import { FileMediaStore } from '../media/store.js';
import { createDescribeFixture } from '../test-harness/describe-fixture.js';
import {
  createFakeDecisionClient,
  type FakeDecisionClient,
  noulAnswer,
  scoreAnswer,
} from '../test-harness/fake-decision.js';
import { type JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import { animatedGif, noiseFrames, noiseImage } from '../test-harness/media-fixtures.js';
import { type ClonePlan, schemaTableNames } from './clone.js';
import { DRYRUN_PLAN } from './dryrun-tables.js';
import {
  formatReplaySummary,
  REPLAY_MODEL_ID,
  REPLAY_REPLY_TEXT,
  type ReplayOptions,
  type ReplayReport,
  runReplay,
} from './replay.js';
import { REPLAY_PLAN } from './replay-tables.js';

const T = shanghai('21:00');
const MINUTE = 60_000;
/** The source chat and its replays judge with these; no addressee questions. */
const TUNING = { inConversationWindowSec: 300, addresseeCandidates: 0 };
const HOUR = 60 * MINUTE;

/** A score answer to a `family` question whose 1 − p(lowest level) is `x`. */
function score(family: 'chime' | 'still', x: number): AnswerRecord {
  const q = buildQuestion({ family, m: 'm1' }, '艾可').question;
  if (q.type !== 'score') throw new Error(`${family} is not a score question`);
  return scoreAnswer(q.levels.map((_, i) => (i === 0 ? 1 - x : i === 1 ? x : 0)));
}

/**
 * Before `from`: five rows (one of the persona's) and turn_before. Replayed: r1 calls the persona,
 * r2 follows its reply, r3 follows again but its share is used up, r4 starts a chime wait that r5
 * ends. The persona's original reply and turn_after come after r5 and are not replayed. Original
 * seqs: r1..r5 are m6..m10; in the clone the persona's two simulated replies take m7 and m9, so
 * r1..r5 become m6, m8, m10, m11 and m12.
 */
interface Scenario {
  dir: string;
  sourcePath: string;
  mediaDir: string;
  fx: JudgmentFixture;
  rows: [MessageRow, MessageRow, MessageRow, MessageRow, MessageRow];
  /** With rawImage: what r4 carries, and what a model is shown of the still and the GIF. */
  media: {
    ids: { still: string; gif: string; evicted: string };
    still: { mimeType: string; data: Buffer };
    sheet: { mimeType: string; data: Buffer };
  } | null;
  /** With calledPicture: the stored, undescribed picture r1 carries. */
  calledPicture: string | null;
}

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * r4's pictures in the source: a still, a GIF whose sheet was built there, and a picture whose
 * file was evicted.
 */
async function seedPictures(d: ReturnType<typeof createDescribeFixture>) {
  const still = await d.storeMedia(await noiseImage(1), 'image');
  const gif = await d.storeMedia(await animatedGif(noiseFrames(6)), 'gif');
  const evicted = await d.storeMedia(await noiseImage(2), 'image');
  await d.files.dropFile(evicted);
  const stillView = await d.files.readForModel(still, { create: false });
  const sheet = await d.files.readForModel(gif, { create: true });
  if (stillView === null || sheet === null) throw new Error('The source pictures are unreadable');
  return {
    ids: { still, gif, evicted },
    still: { mimeType: stillView.mimeType, data: stillView.data },
    sheet: { mimeType: sheet.mimeType, data: sheet.data },
  };
}

async function seed(
  o: { rawImage?: boolean; firstSignal?: TriggerKind; calledPicture?: boolean } = {},
): Promise<Scenario> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-replay-test-'));
  dirs.push(dir);
  const sourcePath = path.join(dir, 'source.db');
  const mediaDir = path.join(dir, 'media');
  const d = createDescribeFixture({
    mediaDir,
    dbPath: sourcePath,
    // Any proactive reply uses up the persona's share.
    config: { paceCrowd: 0, ...TUNING },
    modelOptions: o.rawImage ? { judgmentImageMode: 'raw_image' } : {},
  });
  closers.push(() => d.close());
  const { fx } = d;
  const media = o.rawImage ? await seedPictures(d) : null;
  const calledPicture = o.calledPicture ? await d.storeMedia(await noiseImage(3), 'image') : null;
  const acheng = d.member;
  const xiaoming = fx.member({ nickname: '小明' });
  const butler = fx.member({ nickname: '群管家', bot: true });
  fx.say(acheng, { at: T - 30 * MINUTE, text: '晚上好' });
  fx.say(xiaoming, { at: T - 29 * MINUTE, text: '晚上好呀' });
  fx.say('self', { at: T - 28 * MINUTE, text: '大家晚上好' });
  fx.say(butler, { at: T - 20 * MINUTE, text: '签到成功' });
  fx.say(xiaoming, { at: T - 10 * MINUTE, text: '今天好冷' });
  const rows: Scenario['rows'] = [
    fx.say(acheng, {
      at: T,
      text: '艾可在吗',
      signal: o.firstSignal ?? null,
      media:
        calledPicture === null ? [] : [{ kind: 'image', status: 'ok', contentId: calledPicture }],
    }),
    fx.say(xiaoming, { at: T + MINUTE, text: '她好像在忙' }),
    fx.say(acheng, { at: T + 2 * MINUTE, text: '那我们先聊' }),
    fx.say(acheng, {
      at: T + 20 * MINUTE,
      text: '有人看比赛吗',
      media:
        media === null
          ? []
          : [
              { kind: 'image', status: 'ok', contentId: media.ids.still },
              { kind: 'gif', status: 'ok', contentId: media.ids.gif },
              { kind: 'image', status: 'ok', contentId: media.ids.evicted },
            ],
    }),
    fx.say(xiaoming, { at: T + 20 * MINUTE + 5000, text: '我在看' }),
  ];
  fx.say('self', { at: T + 25 * MINUTE, text: '原来的回复' });
  fx.say(acheng, { at: T + 40 * MINUTE, text: '范围之外' });
  const snapshots = new TurnSnapshotRepository(fx.handle);
  const hash = snapshots.ensureSystemPrompt('原来的系统提示', T - HOUR);
  for (const [id, at] of [
    ['turn_before', T - 28 * MINUTE],
    ['turn_after', T + 25 * MINUTE],
  ] as const) {
    snapshots.insert({
      id,
      entityId: fx.entityId,
      groupId: fx.view.groupId,
      triggerType: 'addressed',
      outcome: 'completed',
      providerId: 'p',
      modelId: 'm',
      systemPromptHash: hash,
      turnEntriesJson: '[]',
      durationMs: 5000,
      createdAt: at,
    });
  }
  return { dir, sourcePath, mediaDir, fx, rows, media, calledPicture };
}

/**
 * The original on_message logs, by original seq; r3's lacks the follow question. With
 * `firstFailed`, r1's request failed and its log has no answers.
 */
function seedOriginalLogs(s: Scenario, o: { firstFailed?: boolean } = {}): void {
  const [r1, r2, r3, r4, r5] = s.rows;
  const log = (
    row: MessageRow,
    answers: Array<[QuestionParams, AnswerRecord]>,
    decision: 'called' | 'follow' | 'chime' | 'silent',
  ) =>
    insertCraftedLog(s.fx, {
      id: `jlog_m${row.seq}`,
      createdAt: row.createdAt + 2000,
      judged: [row],
      questions: answers.map(([p]) => p),
      answers: Object.fromEntries(answers.map(([p, a]) => [buildQuestion(p, '艾可').id, a])),
      decisions: { [row.id]: decision },
      status: row === r1 && o.firstFailed ? 'failed' : 'ok',
    });
  const m = (row: MessageRow) => `m${row.seq}`;
  const plain = (row: MessageRow, self: number): Array<[QuestionParams, AnswerRecord]> => [
    [{ family: 'to_self', m: m(row) }, noulAnswer(self)],
    [{ family: 'done', m: m(row) }, noulAnswer(0.9)],
  ];
  log(r1, [...plain(r1, 0.95), [{ family: 'chime', m: m(r1) }, score('chime', 0)]], 'called');
  log(r2, [...plain(r2, 0), [{ family: 'follow', m: m(r2) }, noulAnswer(0.6)]], 'follow');
  log(r3, [...plain(r3, 0), [{ family: 'chime', m: m(r3) }, score('chime', 0)]], 'silent');
  log(r4, [...plain(r4, 0), [{ family: 'chime', m: m(r4) }, score('chime', 0.95)]], 'chime');
  log(
    r5,
    [
      ...plain(r5, 0),
      [{ family: 'chime', m: m(r5) }, score('chime', 0)],
      [{ family: 'still', m: m(r4) }, score('still', 0.25)],
    ],
    'silent',
  );
}

/** Answers by clone seq: r1..r5 are m6, m8, m10, m11, m12 there. */
function cloneRules(fake: FakeDecisionClient): void {
  fake.rules.push(
    { match: /^done\./, answer: noulAnswer(0.9) },
    { match: 'to.self.m6', answer: noulAnswer(0.95) },
    { match: /^follow\.m(8|10)$/, answer: noulAnswer(0.6) },
    { match: 'chime.m11', answer: score('chime', 0.95) },
    { match: 'still.m11', answer: score('still', 0.25) },
  );
}

function options(s: Scenario, o: Partial<ReplayOptions> = {}): ReplayOptions {
  return {
    sourcePath: s.sourcePath,
    clonePath: path.join(s.dir, `clone-${dirs.length}-${Math.random().toString(36).slice(2)}.db`),
    mediaStore: new FileMediaStore(s.mediaDir),
    logger: pino({ level: 'silent' }),
    entityId: s.fx.entityId,
    from: T,
    to: T + 30 * MINUTE,
    oracle: { kind: 'logged', fill: null },
    configOverrides: TUNING,
    settingsOverrides: {},
    turnMs: 10_000,
    replySegments: 1,
    keepDb: false,
    ...o,
  };
}

type Point = Extract<ReplayReport['timeline'][number], { kind: 'point' }>;

/**
 * The timeline without scores, times relative to `from`. A chime end shows no time: it falls at
 * the end of the pause, which the cadences decide.
 */
function outline(report: ReplayReport): string[] {
  return report.timeline.map((item) => {
    const at = `+${(item.at - T) / 1000}s`;
    if (item.kind === 'point') return `${at} point m${item.seq} ${item.decision}`;
    if (item.kind === 'turn') {
      return `${at} turn ${item.turn} ${item.mode} [${item.triggerSeqs.join(',')}]`;
    }
    if (item.kind === 'steer') return `${at} steer ${item.turn} [${item.triggerSeqs.join(',')}]`;
    return `chime_end ${item.messageId} ${item.end} ${item.still}`;
  });
}

function pointOf(report: ReplayReport, seq: number): Point {
  const point = report.timeline.find((i): i is Point => i.kind === 'point' && i.seq === seq);
  if (!point) throw new Error(`no point for m${seq}`);
  return point;
}

describe('clone plans', () => {
  it.each([
    ['judgment:replay', REPLAY_PLAN],
    ['memory:dryrun', DRYRUN_PLAN],
  ] as Array<[string, ClonePlan]>)('%s puts every schema table in exactly one class', (_, plan) => {
    const classified = [...plan.whole, ...plan.filtered, ...plan.uncopied].map((t) =>
      getTableName(t),
    );
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual(schemaTableNames().sort());
  });
});

describe('runReplay', () => {
  it('replays with a decision client: speaks, holds and abandons where the answers say', async () => {
    const s = await seed();
    const [r1, r2, r3, r4, r5] = s.rows;
    const fake = createFakeDecisionClient();
    cloneRules(fake);
    const o = options(s, { oracle: { kind: 'client', client: () => fake.client }, keepDb: true });

    const report = await runReplay(o);

    expect(outline(report)).toEqual([
      `+2s point m${r1.seq} called`,
      `+2s turn 1 addressed [${r1.seq}]`,
      `+62s point m${r2.seq} follow`,
      `+62s turn 2 follow [${r2.seq}]`,
      `+122s point m${r3.seq} follow_held`,
      `+1202s point m${r4.seq} chime`,
      `+1207s point m${r5.seq} silent`,
      `chime_end ${r4.id} abandoned 0.25`,
    ]);
    const end = report.timeline.find((i) => i.kind === 'chime_end');
    expect(end?.at).toBeGreaterThan(r5.createdAt);
    expect(end?.at).toBeLessThan(r4.createdAt + 120_000);
    // The persona's proactive reply raised the follow threshold above 0.6 for r3.
    const held = pointOf(report, r3.seq);
    expect(held.scores[`follow.m${r3.seq}`]).toBe(0.6);
    expect(held.thresholds[`follow.m${r3.seq}`]).toBeGreaterThan(0.6);
    expect(report.summary).toEqual({
      memberMessages: 5,
      per100: { called: 20, follow: 20, chime: 20 },
      held: { follow: 1, chime: 0 },
      covered: 0,
      abandoned: 1,
      failedRequests: 0,
      unanswered: {},
      filled: {},
    });
    expect(formatReplaySummary(report)).toContain(
      '超出份额：继续对话 1，插话 0；已回应 0；插话跳过 1',
    );

    // The client was asked with clone ids: the simulated replies took m7 and m9.
    expect(fake.requests.map((r) => r.ids.filter((id) => !id.startsWith('done.')))).toEqual([
      ['to.self.m6', 'chime.m6'],
      ['to.self.m8', 'follow.m8'],
      ['covered.m8'],
      ['to.self.m10', 'follow.m10'],
      ['to.self.m11', 'chime.m11'],
      // A chime wait allows no second chime.
      ['to.self.m12', 'still.m11'],
    ]);
    const clone = openDatabase(o.clonePath);
    try {
      const rows = clone.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.groupId, s.fx.view.groupId))
        .orderBy(asc(schema.messages.seq))
        .all();
      expect(rows.filter((r) => r.seq > 5).map((r) => [r.seq, r.id, r.direction])).toEqual([
        [6, r1.id, 'in'],
        [7, expect.any(String), 'out'],
        [8, r2.id, 'in'],
        [9, expect.any(String), 'out'],
        [10, r3.id, 'in'],
        [11, r4.id, 'in'],
        [12, r5.id, 'in'],
      ]);
      expect(rows.find((r) => r.seq === 7)).toMatchObject({
        normalizedContent: REPLAY_REPLY_TEXT,
        replyMode: 'addressed',
      });
      expect(rows.find((r) => r.seq === 9)?.replyMode).toBe('follow');
      // Original turns from `from` on are not copied; the simulated ones are stored.
      const turns = clone.db
        .select()
        .from(schema.turnSnapshots)
        .orderBy(asc(schema.turnSnapshots.createdAt))
        .all();
      expect(
        turns.map((t) => [t.id === 'turn_before', t.providerId, (t.createdAt - T) / 1000]),
      ).toEqual([
        [true, 'p', -28 * 60],
        [false, REPLAY_MODEL_ID, 12],
        [false, REPLAY_MODEL_ID, 72],
      ]);
      expect(turns[1]?.durationMs).toBe(10_000);
    } finally {
      clone.close();
    }
  });

  it('answers from the original logs through the seq map and counts the questions they lack', async () => {
    const s = await seed();
    seedOriginalLogs(s);
    const [r1, r2, r3, r4, r5] = s.rows;

    const report = await runReplay(options(s));

    expect(outline(report)).toEqual([
      `+2s point m${r1.seq} called`,
      `+2s turn 1 addressed [${r1.seq}]`,
      `+62s point m${r2.seq} follow`,
      `+62s turn 2 follow [${r2.seq}]`,
      // The original log of r3 has no follow question: read as not asked.
      `+122s point m${r3.seq} silent`,
      `+1202s point m${r4.seq} chime`,
      `+1207s point m${r5.seq} silent`,
      `chime_end ${r4.id} abandoned 0.25`,
    ]);
    // r2 sits at m8 in the clone; its answers come from the log of the original m7.
    expect(pointOf(report, r2.seq).scores).toEqual({
      [`to.self.m${r2.seq}`]: 0,
      [`done.m${r2.seq}`]: 0.9,
      [`follow.m${r2.seq}`]: 0.6,
    });
    expect(pointOf(report, r3.seq).scores).toEqual({
      [`to.self.m${r3.seq}`]: 0,
      [`done.m${r3.seq}`]: 0.9,
    });
    expect(report.summary.unanswered).toEqual({ follow: 1 });
    expect(report.summary.filled).toEqual({});

    const fill = createFakeDecisionClient();
    cloneRules(fill);
    const filled = await runReplay(
      options(s, { oracle: { kind: 'logged', fill: () => fill.client } }),
    );
    expect(fill.requests.map((r) => r.ids)).toEqual([['follow.m10']]);
    expect(pointOf(filled, r3.seq).decision).toBe('follow_held');
    expect(filled.summary.unanswered).toEqual({ follow: 1 });
    expect(filled.summary.filled).toEqual({ follow: 1 });
    expect(formatReplaySummary(filled)).toContain('原日志缺的题：follow 1；补问：follow 1');
  });

  it('replays a request whose original failed as failed, unless fill answers all of it', async () => {
    const s = await seed({ firstSignal: 'alias' });
    seedOriginalLogs(s, { firstFailed: true });
    const [r1] = s.rows;

    const report = await runReplay(options(s));

    // The failure fallback calls the persona by name as the original did, with no done answer, so
    // the turn waits as after an unfinished message.
    expect(outline(report).slice(0, 2)).toEqual([
      `+2s point m${r1.seq} called`,
      `+15s turn 1 addressed [${r1.seq}]`,
    ]);
    expect(pointOf(report, r1.seq).scores).toEqual({});
    expect(report.summary.failedRequests).toBe(1);
    // The failed request's questions are not counted as missing; r3's follow is.
    expect(report.summary.unanswered).toEqual({ follow: 1 });
    expect(report.summary.filled).toEqual({});

    const fill = createFakeDecisionClient();
    cloneRules(fill);
    const filled = await runReplay(
      options(s, { oracle: { kind: 'logged', fill: () => fill.client } }),
    );
    // fill answers every question of r1's request (clone m6), then r3's follow (clone m10).
    expect(fill.requests.map((r) => r.ids)).toEqual([
      ['to.self.m6', 'done.m6', 'chime.m6'],
      ['follow.m10'],
    ]);
    expect(outline(filled).slice(0, 2)).toEqual([
      `+2s point m${r1.seq} called`,
      `+2s turn 1 addressed [${r1.seq}]`,
    ]);
    expect(pointOf(filled, r1.seq).scores[`to.self.m${r1.seq}`]).toBe(0.95);
    expect(filled.summary.failedRequests).toBe(0);
    expect(filled.summary.unanswered).toEqual({ chime: 1, done: 1, follow: 1, to_self: 1 });
    expect(filled.summary.filled).toEqual({ chime: 1, done: 1, follow: 1, to_self: 1 });
  });

  it('gives identical reports on repeated runs, reading stored images and copied sheets', async () => {
    const s = await seed({ rawImage: true });
    const [, , , r4] = s.rows;
    const runs: string[] = [];
    const clonePaths: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const fake = createFakeDecisionClient();
      cloneRules(fake);
      const o = options(s, {
        oracle: { kind: 'client', client: () => fake.client },
        keepDb: i === 0,
      });
      clonePaths.push(o.clonePath);
      runs.push(JSON.stringify(await runReplay(o)));
      const chime = fake.requests.find((r) => r.ids.includes('chime.m11'));
      // The evicted picture is left out; the GIF's sheet is found through the copied links.
      expect(chime?.request.input.filter((b) => b.type === 'image')).toEqual([
        { type: 'image', ...s.media?.still },
        { type: 'image', ...s.media?.sheet },
      ]);
    }
    expect(runs[1]).toBe(runs[0]);
    // The reinserted row keeps its media.
    const clone = openDatabase(clonePaths[0] as string);
    try {
      expect(
        clone.db
          .select()
          .from(schema.messageMedia)
          .where(eq(schema.messageMedia.messageId, r4.id))
          .all()
          .map((m) => [m.kind, m.status, m.contentId]),
      ).toEqual([
        ['image', 'ok', s.media?.ids.still],
        ['gif', 'ok', s.media?.ids.gif],
        ['image', 'ok', s.media?.ids.evicted],
      ]);
    } finally {
      clone.close();
    }
    // Without keepDb nothing is left behind.
    expect(fs.existsSync(clonePaths[1] as string)).toBe(false);
  });

  it('starts a turn at once although its picture was never described', async () => {
    const s = await seed({ calledPicture: true });
    const [r1] = s.rows;
    const item = s.fx.handle.db
      .select()
      .from(schema.mediaItems)
      .where(eq(schema.mediaItems.contentId, s.calledPicture as string))
      .get();
    expect(item?.describeStatus).toBe('none');
    const fake = createFakeDecisionClient();
    cloneRules(fake);

    const report = await runReplay(
      options(s, { oracle: { kind: 'client', client: () => fake.client } }),
    );

    // A gate that waited for downloads or descriptions would start the turn later in virtual
    // time than the point that called the persona.
    expect(outline(report).slice(0, 2)).toEqual([
      `+2s point m${r1.seq} called`,
      `+2s turn 1 addressed [${r1.seq}]`,
    ]);
  });

  it('applies config overrides to the clone and never writes the source', async () => {
    const s = await seed();
    seedOriginalLogs(s);
    const [r1] = s.rows;
    const count = (table: typeof schema.judgmentLogs | typeof schema.messages) =>
      s.fx.handle.db.select().from(table).all().length;
    const before = [count(schema.judgmentLogs), count(schema.messages)];

    const report = await runReplay(
      options(s, { configOverrides: { ...TUNING, wakeThreshold: 0.99 } }),
    );

    expect(pointOf(report, r1.seq).decision).toBe('silent');
    expect(pointOf(report, r1.seq).thresholds[`to.self.m${r1.seq}`]).toBe(0.99);
    expect([count(schema.judgmentLogs), count(schema.messages)]).toEqual(before);
  });

  it('rejects options it cannot honour', async () => {
    const s = await seed();
    await expect(runReplay(options(s, { from: T + 1, to: T }))).rejects.toThrow(/from/);
    await expect(runReplay(options(s, { clonePath: s.sourcePath }))).rejects.toThrow(/source/);
    await expect(runReplay(options(s, { entityId: 'ent_missing' }))).rejects.toThrow(
      /Unknown entity/,
    );
    await expect(
      runReplay(options(s, { configOverrides: { waitMinSec: 30, waitMaxSec: 10 } })),
    ).rejects.toThrow(/waitMinSec/);
  });

  it('refuses an entity it would not judge', async () => {
    const s = await seed();
    seedOriginalLogs(s);
    const unconfigured = () => createFakeDecisionClient({ configured: false }).client;
    await expect(
      runReplay(options(s, { oracle: { kind: 'client', client: unconfigured } })),
    ).rejects.toThrow(/No usable decision step/);
    await expect(
      runReplay(options(s, { oracle: { kind: 'logged', fill: unconfigured } })),
    ).rejects.toThrow(/No usable decision step/);

    s.fx.handle.db
      .update(schema.entities)
      .set({ enabled: false })
      .where(eq(schema.entities.id, s.fx.entityId))
      .run();
    await expect(runReplay(options(s))).rejects.toThrow(/disabled/);
  });
});
