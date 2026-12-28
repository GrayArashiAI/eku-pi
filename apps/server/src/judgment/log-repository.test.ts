import { DEFAULT_PERSONA_JUDGMENT_CONFIG, type QuestionParams } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import {
  judgmentConfigVersions,
  judgmentLogs,
  judgmentPoints,
  judgmentQuestionTemplates,
} from '../db/schema.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { logsOfTurn } from '../test-harness/judgment-logs.js';
import {
  canonicalJson,
  JudgmentLogRepository,
  type NewJudgmentLog,
  type NewJudgmentPoint,
} from './log-repository.js';
import { buildQuestion } from './questions.js';

const T0 = Date.parse('2026-12-19T12:00:00Z');
const DAY = 86_400_000;

let fx: JudgmentFixture;
let logs: JudgmentLogRepository;
let sender: string;
let logCount = 0;

beforeEach(() => {
  fx = JudgmentFixture.create();
  logs = new JudgmentLogRepository(fx.handle);
  sender = fx.member({ nickname: '甲' });
  logCount = 0;
});

afterEach(() => {
  fx.close();
});

function say(minutes: number): MessageRow {
  return fx.say(sender, { at: T0 + minutes * 60_000, text: `第${minutes}条` });
}

function log(row: MessageRow, o: Partial<NewJudgmentLog> = {}): NewJudgmentLog {
  logCount += 1;
  const m = `m${row.seq}`;
  const params: QuestionParams[] = [
    { family: 'to_self', m },
    { family: 'done', m },
    { family: 'chime', m },
  ];
  return {
    id: `jlog_${logCount}`,
    entityId: fx.entityId,
    messageId: row.id,
    stage: 'on_message',
    turnId: null,
    providerId: 'fake',
    modelId: 'fake-decision',
    serializedInput: `<chat>${m}</chat>`,
    inputMedia: [],
    questions: params.map((p, i) => {
      const q = buildQuestion(p, '艾可');
      return { id: q.id, key: `q${i}`, params: q.params, template: q.template };
    }),
    answers: { [`done.${m}`]: { type: 'noul', probability: 0.9 } },
    thresholds: {},
    pace: null,
    attempts: [],
    config: {
      personaName: '艾可',
      aliases: [],
      judgmentRules: '',
      config: DEFAULT_PERSONA_JUDGMENT_CONFIG,
      imageMode: 'text_description',
      mergeWindowMs: 2000,
      mediaWaitMs: 10_000,
    },
    decision: null,
    status: 'ok',
    durationMs: 12,
    inputTokens: 34,
    error: null,
    createdAt: row.createdAt,
    ...o,
  };
}

function point(row: MessageRow, o: Partial<NewJudgmentPoint> = {}): NewJudgmentPoint {
  return {
    id: `jpt_${row.seq}`,
    entityId: fx.entityId,
    messageId: row.id,
    questionIds: [`to.self.m${row.seq}`, `done.m${row.seq}`],
    signal: null,
    route: 'judged',
    decision: 'called',
    chimeEnd: null,
    createdAt: row.createdAt,
    ...o,
  };
}

const countOf = (
  table:
    | typeof judgmentLogs
    | typeof judgmentPoints
    | typeof judgmentConfigVersions
    | typeof judgmentQuestionTemplates,
) => fx.handle.db.select().from(table).all().length;

describe('JudgmentLogRepository', () => {
  it('writes the log, its points and the marks together', () => {
    const row = say(1);
    logs.insertOnMessage(log(row), [point(row)], new Map([[row.id, ['self', sender]]]));
    const detail = logs.getLogDetail('jlog_1');
    expect(detail).toMatchObject({
      stage: 'on_message',
      status: 'ok',
      serializedInput: `<chat>m${row.seq}</chat>`,
      pointIds: [`jpt_${row.seq}`],
      answers: { [`done.m${row.seq}`]: { type: 'noul', probability: 0.9 } },
    });
    expect(fx.row(row.id).inferredToJson).toBe(JSON.stringify(['self', sender]));
    const stored = fx.handle.db.select().from(judgmentPoints).get();
    expect(stored).toMatchObject({ logId: 'jlog_1', decision: 'called', route: 'judged' });
  });

  it('renders the stored questions back to the sent texts', () => {
    const row = say(1);
    const sent = log(row);
    logs.insertOnMessage(sent, [], new Map());
    const detail = logs.getLogDetail(sent.id);
    expect(detail?.questions.map((q) => [q.id, q.key, q.family])).toEqual([
      [`to.self.m${row.seq}`, 'q0', 'to_self'],
      [`done.m${row.seq}`, 'q1', 'done'],
      [`chime.m${row.seq}`, 'q2', 'chime'],
    ]);
    const built = buildQuestion({ family: 'chime', m: `m${row.seq}` }, '艾可').question;
    expect(detail?.questions[2]).toMatchObject({
      type: 'score',
      instructions: built.instructions,
      levels: built.type === 'score' ? built.levels : [],
    });
    expect(detail?.config).toEqual(sent.config);
  });

  it('stores the config snapshot and each template once across many logs', () => {
    for (let i = 1; i <= 5; i += 1) {
      const row = say(i);
      logs.insertOnMessage(log(row), [point(row)], new Map());
    }
    expect(countOf(judgmentLogs)).toBe(5);
    expect(countOf(judgmentConfigVersions)).toBe(1);
    expect(countOf(judgmentQuestionTemplates)).toBe(3);
    const changed = say(6);
    logs.insertOnMessage(
      log(changed, {
        config: { ...log(changed).config, judgmentRules: '新规则' },
      }),
      [],
      new Map(),
    );
    expect(countOf(judgmentConfigVersions)).toBe(2);
    const row = fx.handle.db.select().from(judgmentConfigVersions).all()[0];
    expect(row?.json).toBe(canonicalJson(JSON.parse(row?.json ?? 'null')));
  });

  it('writes nothing when any part of the transaction fails', () => {
    const row = say(1);
    logs.insertOnMessage(log(row), [point(row)], new Map());
    const next = say(2);
    // The first point already owns `row`, so inserting another point for it fails.
    expect(() =>
      logs.insertOnMessage(
        log(next),
        [point(next), point(row, { id: 'jpt_dup' })],
        new Map([[next.id, ['self']]]),
      ),
    ).toThrow();
    expect(countOf(judgmentLogs)).toBe(1);
    expect(countOf(judgmentPoints)).toBe(1);
    expect(fx.row(next.id).inferredToJson).toBeNull();

    const hers = fx.say('self', { at: T0 + 3 * 60_000, text: '我' });
    expect(() =>
      logs.insertOnMessage(log(next), [point(next)], new Map([[hers.id, ['self']]])),
    ).toThrow('No inbound message');
    expect(countOf(judgmentLogs)).toBe(1);
  });

  it('keeps on_message logs and the other stages on their own writers', () => {
    const row = say(1);
    expect(() => logs.insertLog(log(row))).toThrow('insertOnMessage');
    expect(() => logs.insertOnMessage(log(row, { stage: 'pre_reply' }), [], new Map())).toThrow(
      'got a pre_reply log',
    );
  });

  it('stores pre_reply and pre_send decisions and lists them by turn', () => {
    const row = say(1);
    const lookup = buildQuestion({ family: 'lookup', targets: [`m${row.seq}`] }, '艾可');
    const q = [{ id: lookup.id, key: 'q0', params: lookup.params, template: lookup.template }];
    logs.insertLog(
      log(row, {
        stage: 'pre_reply',
        turnId: 'trn_1',
        questions: q,
        answers: {},
        decision: { lookupHint: true, thinkingLevel: 'low', recallIds: [], coveredIds: [] },
        createdAt: T0 + 1,
      }),
    );
    const injection = buildQuestion(
      { family: 'presend_injection', targets: [`m${row.seq}`] },
      '艾可',
    );
    logs.insertLog(
      log(row, {
        stage: 'pre_send',
        turnId: 'trn_1',
        questions: [
          { id: injection.id, key: 'q0', params: injection.params, template: injection.template },
        ],
        answers: {},
        decision: {
          action: 'send',
          reason: null,
          checkedToSeq: row.seq,
          freshSeqs: [],
        },
        createdAt: T0 + 2,
      }),
    );
    const listed = logsOfTurn(fx.handle, 'trn_1');
    expect(listed.map((l) => [l.stage, l.decision])).toEqual([
      ['pre_reply', { lookupHint: true, thinkingLevel: 'low', recallIds: [], coveredIds: [] }],
      [
        'pre_send',
        {
          action: 'send',
          reason: null,
          checkedToSeq: row.seq,
          freshSeqs: [],
        },
      ],
    ]);
  });

  it('blanks only the inputs of logs older than the cutoff', () => {
    const old = say(1);
    const recent = say(2);
    logs.insertOnMessage(
      log(old, {
        createdAt: T0 - 100 * DAY,
        inputMedia: [
          {
            offset: 3,
            messageId: old.id,
            seq: old.seq,
            ordinal: 0,
            contentId: 'md5:a',
            mimeType: 'image/png',
          },
        ],
      }),
      [],
      new Map(),
    );
    logs.insertOnMessage(log(recent, { createdAt: T0 - 10 * DAY }), [], new Map());
    const cutoff = T0 - 90 * DAY;
    expect(logs.pruneInputs(cutoff, T0)).toBe(1);
    const pruned = logs.getLogDetail('jlog_1');
    expect(pruned).toMatchObject({ serializedInput: '', inputMedia: [], inputPrunedAt: T0 });
    expect(pruned?.questions).toHaveLength(3);
    expect(pruned?.answers).not.toEqual({});
    expect(logs.getLogDetail('jlog_2')).toMatchObject({
      serializedInput: `<chat>m${recent.seq}</chat>`,
      inputPrunedAt: null,
    });
    // An already pruned log keeps its first prune time.
    expect(logs.pruneInputs(T0, T0 + DAY)).toBe(1);
    expect(logs.getLogDetail('jlog_1')?.inputPrunedAt).toBe(T0);
  });

  it('tracks points through turns, recovery and interrupted chimes', () => {
    const a = say(1);
    const b = say(2);
    const c = say(3);
    logs.insertOnMessage(
      log(c),
      [point(a), point(b, { decision: 'follow' }), point(c, { decision: 'chime', chimeEnd: null })],
      new Map(),
    );
    expect(logs.listUndelivered(fx.entityId, null, 0).map((u) => u.row.seq)).toEqual([
      a.seq,
      b.seq,
    ]);
    expect(logs.listUndelivered(fx.entityId, a.seq, 0).map((u) => u.row.seq)).toEqual([b.seq]);
    expect(logs.listUndelivered(fx.entityId, null, b.createdAt).map((u) => u.row.seq)).toEqual([
      b.seq,
    ]);
    logs.setPointsTurn([`jpt_${a.seq}`], 'trn_1', T0);
    expect(logs.listUndelivered(fx.entityId, null, 0).map((u) => u.row.seq)).toEqual([b.seq]);
    expect(logs.listUndeliveredPointIds([`jpt_${a.seq}`, `jpt_${b.seq}`, 'jpt_missing'])).toEqual(
      new Set([`jpt_${b.seq}`]),
    );
    expect(logs.listUndeliveredPointIds([])).toEqual(new Set());
    expect(() => logs.setPointsTurn([`jpt_${a.seq}`, 'jpt_missing'], 'trn_1', T0)).toThrow(
      'Only 1 of 2',
    );
    expect(logs.markInterruptedChimes(T0)).toBe(1);
    expect(logs.markInterruptedChimes(T0)).toBe(0);
    logs.updatePoint(`jpt_${c.seq}`, { chimeEnd: null }, T0);
    // Only an open chime point ends; ended ones and other decisions keep theirs.
    expect(
      logs.endOpenChimes([`jpt_${a.seq}`, `jpt_${c.seq}`, `jpt_${c.seq}`], 'abandoned', T0),
    ).toBe(1);
    expect(logs.endOpenChimes([`jpt_${c.seq}`], 'cancelled', T0)).toBe(0);
    expect(logs.endOpenChimes([], 'cancelled', T0)).toBe(0);
    expect(logs.getPointByMessage(c.id)?.chimeEnd).toBe('abandoned');
    expect(logs.getPointByMessage(a.id)?.chimeEnd).toBeNull();
    logs.updatePoint(`jpt_${b.seq}`, { decision: 'called', signal: 'at' }, T0 + 5);
    expect(
      fx.handle.db
        .select()
        .from(judgmentPoints)
        .where(eq(judgmentPoints.id, `jpt_${b.seq}`))
        .get(),
    ).toMatchObject({ decision: 'called', signal: 'at', updatedAt: T0 + 5 });
    expect(() => logs.updatePoint('jpt_missing', { decision: 'called' }, T0)).toThrow(
      'Unknown judgment point',
    );
  });

  it('refuses a stored row whose JSON does not validate', () => {
    const row = say(1);
    logs.insertOnMessage(log(row), [], new Map());
    fx.handle.db
      .update(judgmentLogs)
      .set({ answersJson: JSON.stringify({ x: { type: 'noul', probability: 2 } }) })
      .run();
    expect(() => logs.getLogDetail('jlog_1')).toThrow('Invalid answers_json');
  });
});
