import {
  type AnswerRecord,
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  type InputMediaRef,
  type JudgmentLogDetail,
  type JudgmentStage,
  type PointDecision,
  type QuestionParams,
  type ThresholdRecord,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { MessageRow } from '../db/messages.js';
import { judgmentLogs } from '../db/schema.js';
import { JudgmentLogRepository, type NewJudgmentLog } from '../judgment/log-repository.js';
import { buildQuestion } from '../judgment/questions.js';
import { formatMessageId } from '../messages/message-view.js';
import type { JudgmentFixture } from './judgment-fixture.js';

export interface CraftedLog {
  id: string;
  createdAt: number;
  /** Default on_message. */
  stage?: JudgmentStage;
  /** on_message: each row gets a point holding the questions about it. The last one anchors the log. */
  judged: readonly MessageRow[];
  questions: readonly QuestionParams[];
  answers?: Record<string, AnswerRecord>;
  thresholds?: Record<string, ThresholdRecord>;
  status?: 'ok' | 'failed';
  serializedInput?: string;
  inputMedia?: InputMediaRef[];
  /** By message id; 'silent' otherwise. */
  decisions?: Record<string, PointDecision>;
  personaName?: string;
}

/** The pre_reply and pre_send logs of a turn, oldest first. */
export function logsOfTurn(handle: DatabaseHandle, turnId: string): JudgmentLogDetail[] {
  const logs = new JudgmentLogRepository(handle);
  return handle.db
    .select({ id: judgmentLogs.id })
    .from(judgmentLogs)
    .where(eq(judgmentLogs.turnId, turnId))
    .orderBy(judgmentLogs.createdAt, judgmentLogs.id)
    .all()
    .flatMap(({ id }) => logs.getLogDetail(id) ?? []);
}

/** Writes a judgment log as the engine would have, with the current question catalog. */
export function insertCraftedLog(fx: JudgmentFixture, log: CraftedLog): void {
  const personaName = log.personaName ?? '艾可';
  const planned = log.questions.map((p) => buildQuestion(p, personaName));
  const stage = log.stage ?? 'on_message';
  const anchor = log.judged[log.judged.length - 1];
  const status = log.status ?? 'ok';
  const row: NewJudgmentLog = {
    id: log.id,
    entityId: fx.entityId,
    messageId: anchor?.id ?? null,
    stage,
    turnId: stage === 'on_message' ? null : `turn_${log.id}`,
    providerId: 'fake',
    modelId: 'fake-decision',
    serializedInput: log.serializedInput ?? `<chat>${log.id}</chat>`,
    inputMedia: log.inputMedia ?? [],
    questions: planned.map((q, i) => ({
      id: q.id,
      key: `q${i}`,
      params: q.params,
      template: q.template,
    })),
    answers: status === 'failed' ? {} : (log.answers ?? {}),
    thresholds: log.thresholds ?? {},
    pace: null,
    attempts: [],
    config: {
      personaName,
      aliases: [],
      judgmentRules: '',
      config: DEFAULT_PERSONA_JUDGMENT_CONFIG,
      imageMode: 'text_description',
      mergeWindowMs: 2000,
      mediaWaitMs: 10_000,
    },
    decision: null,
    status,
    durationMs: 10,
    inputTokens: 20,
    error: status === 'failed' ? 'fake decision failure' : null,
    createdAt: log.createdAt,
  };
  const repo = new JudgmentLogRepository(fx.handle);
  if (stage !== 'on_message') {
    repo.insertLog(row);
    return;
  }
  repo.insertOnMessage(
    row,
    log.judged.map((r) => {
      const m = formatMessageId(r.seq);
      return {
        id: `jpt_${log.id}_${r.seq}`,
        entityId: fx.entityId,
        messageId: r.id,
        questionIds: planned
          .filter((q) => q.params.family !== 'still' && 'm' in q.params && q.params.m === m)
          .map((q) => q.id),
        signal: null,
        route: status === 'failed' ? 'fallback' : 'judged',
        decision: log.decisions?.[r.id] ?? 'silent',
        chimeEnd: null,
        createdAt: log.createdAt,
      };
    }),
    new Map(),
  );
}
