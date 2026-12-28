import crypto from 'node:crypto';
import {
  type AnswerRecord,
  type ChimeDetail,
  type ChimeEnd,
  type DecisionAttemptRecord,
  fullJudgmentConfigSchema,
  type InputMediaRef,
  type JudgmentConfigSnapshot,
  type JudgmentLogDetail,
  type JudgmentRequestStatus,
  type JudgmentStage,
  type PaceSnapshot,
  type PointDecision,
  type PointRoute,
  type PreReplyDecision,
  type PreSendDecision,
  type QuestionParams,
  type QuestionRecord,
  type StoredQuestion,
  type ThresholdRecord,
  type TriggerKind,
  thinkingLevelSchema,
} from '@eku-pi/shared';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import type { MessageRow } from '../db/messages.js';
import {
  judgmentConfigVersions,
  judgmentLogs,
  judgmentPoints,
  judgmentQuestionTemplates,
  messages,
} from '../db/schema.js';
import {
  type QuestionTemplate,
  questionParamsSchema,
  questionTemplateSchema,
  renderQuestion,
} from './questions.js';

export type JudgmentLogRow = typeof judgmentLogs.$inferSelect;
export type JudgmentPointRow = typeof judgmentPoints.$inferSelect;

export interface NewJudgmentLog {
  id: string;
  entityId: string | null;
  /** Anchor: the newest judged message (on_message) or the newest trigger. */
  messageId: string | null;
  stage: JudgmentStage;
  /** pre_reply and pre_send. */
  turnId: string | null;
  /** The step that answered, or the last one tried; null when none was tried. */
  providerId: string | null;
  modelId: string | null;
  serializedInput: string;
  inputMedia: readonly InputMediaRef[];
  /** In send order. */
  questions: ReadonlyArray<{
    id: string;
    key: string;
    params: QuestionParams;
    template: QuestionTemplate;
  }>;
  answers: Readonly<Record<string, AnswerRecord>>;
  thresholds: Readonly<Record<string, ThresholdRecord>>;
  pace: PaceSnapshot | null;
  attempts: readonly DecisionAttemptRecord[];
  config: JudgmentConfigSnapshot;
  decision: PreReplyDecision | PreSendDecision | null;
  status: JudgmentRequestStatus;
  durationMs: number;
  inputTokens: number;
  error: string | null;
  createdAt: number;
}

/** A judged message's point; it belongs to the log it is inserted with. */
export interface NewJudgmentPoint {
  id: string;
  entityId: string | null;
  messageId: string;
  questionIds: readonly string[];
  signal: TriggerKind | null;
  route: PointRoute;
  decision: PointDecision;
  chimeEnd: ChimeEnd | null;
  createdAt: number;
}

/** The logs judgment:reask asks again. */
export interface ReaskQuery {
  entityId: string;
  /** Inclusive bounds on created_at. */
  since: number;
  until: number;
  /** null: every stage. */
  stage: JudgmentStage | null;
  limit: number;
}

export interface PointPatch {
  decision?: PointDecision;
  signal?: TriggerKind | null;
  chimeEnd?: ChimeEnd | null;
  chimeStillScore?: number | null;
  chimeDetail?: ChimeDetail | null;
  turnId?: string | null;
}

/** JSON with object keys sorted at every level and no whitespace: the content-hash form. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Cannot hash the non-finite number ${value}`);
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`Cannot hash a ${typeof value}`);
  }
  return JSON.stringify(value);
}

function contentHash(json: string): string {
  return crypto.createHash('sha256').update(json, 'utf8').digest('hex');
}

// === Strict readers of the stored JSON columns ===

const unit = z.number().min(0).max(1);
const finite = z.number().refine(Number.isFinite, 'must be finite');

const inputMediaRefSchema = z.strictObject({
  offset: z.number().int().min(0),
  messageId: z.string().min(1),
  seq: z.number().int().min(1),
  ordinal: z.number().int().min(0),
  contentId: z.string().min(1),
  mimeType: z.string().min(1),
});

const storedQuestionSchema = z
  .strictObject({
    id: z.string().min(1),
    key: z.string().regex(/^q[0-9]+$/),
    family: z.string(),
    params: questionParamsSchema,
    templateHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((q) => q.family === q.params.family, 'family must match params.family');

const answerRecordSchema = z.union([
  z.strictObject({ type: z.literal('noul'), probability: unit }),
  z.strictObject({ type: z.literal('score'), levels: z.array(unit).min(2), notLowest: unit }),
  z.strictObject({
    type: z.literal('choice'),
    choice: z.string().min(1),
    probabilities: z.record(z.string(), unit),
  }),
]);

const thresholdRecordSchema = z.strictObject({
  base: unit,
  share: finite,
  speaker: finite,
  cap: unit,
  withoutShare: unit,
  effective: unit,
  score: unit,
  pass: z.boolean(),
  blockedBy: z.literal('others').optional(),
});

const paceSnapshotSchema = z.strictObject({
  at: z.number().int(),
  rowsRead: z.number().int().min(0),
  normalPauseSec: finite,
  pauseSamples: z.number().int().min(0),
  pauseFallback: z.boolean(),
  effectivePeople: finite,
  typicalAmount: finite,
  herAmount: finite,
  ratio: finite,
  allowed: finite,
  excess: finite,
  shareOffset: finite,
});

const attemptRecordSchema = z.strictObject({
  providerId: z.string(),
  modelId: z.string(),
  startedAt: z.number().int(),
  durationMs: z.number().min(0),
  error: z.string().nullable(),
  category: z.string().nullable(),
});

const preReplyDecisionSchema = z.strictObject({
  lookupHint: z.boolean(),
  thinkingLevel: thinkingLevelSchema.nullable(),
  recallIds: z.array(z.string()),
  coveredIds: z.array(z.string()),
});

const preSendDecisionSchema = z.strictObject({
  action: z.enum(['send', 'block', 'revise']),
  reason: z.enum(['retracted', 'answered', 'injection']).nullable(),
  checkedToSeq: z.number().int().min(0),
  freshSeqs: z.array(z.number().int().min(1)),
});

const configSnapshotSchema = z.strictObject({
  personaName: z.string().min(1),
  aliases: z.array(z.string()),
  judgmentRules: z.string(),
  config: fullJudgmentConfigSchema,
  imageMode: z.enum(['text_description', 'raw_image']),
  mergeWindowMs: z.number().int().min(0),
  mediaWaitMs: z.number().int().min(0),
});

const stageSchema = z.enum(['on_message', 'pre_reply', 'pre_send']);
const statusSchema = z.enum(['ok', 'failed']);

function parseJson<T>(schema: z.ZodType<T>, json: string, what: string): T {
  const parsed = schema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error(`Invalid ${what}: ${parsed.error.message}`);
  return parsed.data;
}

type Tx = Parameters<Parameters<DatabaseHandle['db']['transaction']>[0]>[0];
type Db = DatabaseHandle['db'] | Tx;

/**
 * Judgment logs, points and marks. A log stores its config snapshot and question templates by
 * content hash, so a request costs the input plus ids and params, not the texts again.
 */
export class JudgmentLogRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * One transaction: the config snapshot and question templates (INSERT OR IGNORE by content
   * hash), the log row, its points, and messages.inferred_to_json of the marked rows.
   */
  insertOnMessage(
    log: NewJudgmentLog,
    points: readonly NewJudgmentPoint[],
    marks: ReadonlyMap<string, readonly string[]>,
  ): void {
    if (log.stage !== 'on_message') throw new Error(`insertOnMessage got a ${log.stage} log`);
    this.handle.db.transaction(
      (tx) => {
        this.writeLog(tx, log);
        if (points.length > 0) {
          tx.insert(judgmentPoints)
            .values(
              points.map((p) => ({
                id: p.id,
                entityId: p.entityId,
                messageId: p.messageId,
                logId: log.id,
                questionIdsJson: JSON.stringify(p.questionIds),
                signal: p.signal,
                route: p.route,
                decision: p.decision,
                chimeEnd: p.chimeEnd,
                createdAt: p.createdAt,
                updatedAt: p.createdAt,
              })),
            )
            .run();
        }
        for (const [messageId, ids] of marks) {
          const res = tx
            .update(messages)
            .set({ inferredToJson: JSON.stringify(ids) })
            .where(and(eq(messages.id, messageId), eq(messages.direction, 'in')))
            .run();
          if (res.changes === 0) throw new Error(`No inbound message ${messageId} to mark`);
        }
      },
      { behavior: 'immediate' },
    );
  }

  /** pre_reply and pre_send logs, with the same snapshot and template dedupe. */
  insertLog(log: NewJudgmentLog): void {
    if (log.stage === 'on_message') throw new Error('on_message logs go through insertOnMessage');
    this.handle.db.transaction((tx) => this.writeLog(tx, log), { behavior: 'immediate' });
  }

  /** Blanks serialized_input and input_media_json of logs older than the cutoff. */
  pruneInputs(olderThan: number, now: number): number {
    return this.handle.db
      .update(judgmentLogs)
      .set({ serializedInput: '', inputMediaJson: '[]', inputPrunedAt: now })
      .where(and(lt(judgmentLogs.createdAt, olderThan), isNull(judgmentLogs.inputPrunedAt)))
      .run().changes;
  }

  updatePoint(id: string, patch: PointPatch, now: number): void {
    const set: Partial<typeof judgmentPoints.$inferInsert> = { updatedAt: now };
    if (patch.decision !== undefined) set.decision = patch.decision;
    if (patch.signal !== undefined) set.signal = patch.signal;
    if (patch.chimeEnd !== undefined) set.chimeEnd = patch.chimeEnd;
    if (patch.chimeStillScore !== undefined) set.chimeStillScore = patch.chimeStillScore;
    if (patch.chimeDetail !== undefined) {
      set.chimeDetailJson = patch.chimeDetail === null ? null : JSON.stringify(patch.chimeDetail);
    }
    if (patch.turnId !== undefined) set.turnId = patch.turnId;
    const res = this.handle.db
      .update(judgmentPoints)
      .set(set)
      .where(eq(judgmentPoints.id, id))
      .run();
    if (res.changes === 0) throw new Error(`Unknown judgment point ${id}`);
  }

  /** The turn that delivered these points as triggers; null puts them back as undelivered. */
  setPointsTurn(pointIds: readonly string[], turnId: string | null, now: number): void {
    const ids = [...new Set(pointIds)];
    if (ids.length === 0) return;
    const res = this.handle.db
      .update(judgmentPoints)
      .set({ turnId, updatedAt: now })
      .where(inArray(judgmentPoints.id, ids))
      .run();
    if (res.changes !== ids.length) {
      throw new Error(`Only ${res.changes} of ${ids.length} judgment points exist`);
    }
  }

  /**
   * Points decided called or follow that no turn delivered, whose message is above the cursor
   * (null: no lower bound) and created at or after sinceCreatedAt; ascending seq.
   */
  listUndelivered(
    entityId: string,
    afterSeq: number | null,
    sinceCreatedAt: number,
  ): Array<{ point: JudgmentPointRow; row: MessageRow }> {
    const conds: SQL[] = [
      eq(judgmentPoints.entityId, entityId),
      inArray(judgmentPoints.decision, ['called', 'follow']),
      isNull(judgmentPoints.turnId),
      gte(messages.createdAt, sinceCreatedAt),
    ];
    if (afterSeq !== null) conds.push(gt(messages.seq, afterSeq));
    return this.handle.db
      .select({ point: judgmentPoints, row: messages })
      .from(judgmentPoints)
      .innerJoin(messages, eq(messages.id, judgmentPoints.messageId))
      .where(and(...conds))
      .orderBy(asc(messages.seq))
      .all();
  }

  getPointByMessage(messageId: string): JudgmentPointRow | undefined {
    return this.handle.db
      .select()
      .from(judgmentPoints)
      .where(eq(judgmentPoints.messageId, messageId))
      .get();
  }

  /** The ids among `pointIds` whose point no turn has delivered as a trigger. */
  listUndeliveredPointIds(pointIds: readonly string[]): Set<string> {
    if (pointIds.length === 0) return new Set();
    return new Set(
      this.handle.db
        .select({ id: judgmentPoints.id })
        .from(judgmentPoints)
        .where(and(inArray(judgmentPoints.id, [...pointIds]), isNull(judgmentPoints.turnId)))
        .all()
        .map((p) => p.id),
    );
  }

  /** The ids among `messageIds` whose message has a point. */
  listJudgedMessageIds(messageIds: readonly string[]): Set<string> {
    if (messageIds.length === 0) return new Set();
    return new Set(
      this.handle.db
        .select({ messageId: judgmentPoints.messageId })
        .from(judgmentPoints)
        .where(inArray(judgmentPoints.messageId, [...messageIds]))
        .all()
        .map((p) => p.messageId),
    );
  }

  /** Gives the chime points among `pointIds` that have not ended yet `end`; ended ones keep theirs. */
  endOpenChimes(pointIds: readonly string[], end: ChimeEnd, now: number): number {
    const ids = [...new Set(pointIds)];
    if (ids.length === 0) return 0;
    return this.handle.db
      .update(judgmentPoints)
      .set({ chimeEnd: end, updatedAt: now })
      .where(
        and(
          inArray(judgmentPoints.id, ids),
          eq(judgmentPoints.decision, 'chime'),
          isNull(judgmentPoints.chimeEnd),
        ),
      )
      .run().changes;
  }

  /** Chime waits a restart cut short: decided chime, never ended. */
  markInterruptedChimes(now: number): number {
    return this.handle.db
      .update(judgmentPoints)
      .set({ chimeEnd: 'interrupted', updatedAt: now })
      .where(and(eq(judgmentPoints.decision, 'chime'), isNull(judgmentPoints.chimeEnd)))
      .run().changes;
  }

  getLogDetail(id: string): JudgmentLogDetail | undefined {
    const row = this.handle.db.select().from(judgmentLogs).where(eq(judgmentLogs.id, id)).get();
    return row ? this.toDetail(row) : undefined;
  }

  /**
   * The entity's logs created in [since, until] (of one stage, or every stage when null): the
   * newest `limit` of them, oldest first.
   */
  listForReask(q: ReaskQuery): JudgmentLogRow[] {
    if (!Number.isInteger(q.limit) || q.limit < 1) {
      throw new Error(`limit must be a positive integer, got ${q.limit}`);
    }
    const conds: SQL[] = [
      eq(judgmentLogs.entityId, q.entityId),
      gte(judgmentLogs.createdAt, q.since),
      lte(judgmentLogs.createdAt, q.until),
    ];
    if (q.stage !== null) conds.push(eq(judgmentLogs.stage, q.stage));
    return this.handle.db
      .select()
      .from(judgmentLogs)
      .where(and(...conds))
      .orderBy(desc(judgmentLogs.createdAt), desc(judgmentLogs.id))
      .limit(q.limit)
      .all()
      .reverse();
  }

  private writeLog(tx: Db, log: NewJudgmentLog): void {
    const configJson = canonicalJson(configSnapshotSchema.parse(log.config));
    const configHash = contentHash(configJson);
    tx.insert(judgmentConfigVersions)
      .values({ hash: configHash, json: configJson, createdAt: log.createdAt })
      .onConflictDoNothing()
      .run();
    const stored: StoredQuestion[] = log.questions.map((q) => {
      if (q.template.family !== q.params.family) {
        throw new Error(
          `Question ${q.id}: template of ${q.template.family}, params of ${q.params.family}`,
        );
      }
      const templateJson = canonicalJson(questionTemplateSchema.parse(q.template));
      const templateHash = contentHash(templateJson);
      tx.insert(judgmentQuestionTemplates)
        .values({ hash: templateHash, json: templateJson, createdAt: log.createdAt })
        .onConflictDoNothing()
        .run();
      return { id: q.id, key: q.key, family: q.params.family, params: q.params, templateHash };
    });
    tx.insert(judgmentLogs)
      .values({
        id: log.id,
        entityId: log.entityId,
        messageId: log.messageId,
        stage: log.stage,
        turnId: log.turnId,
        modelId: log.modelId,
        providerId: log.providerId,
        serializedInput: log.serializedInput,
        inputMediaJson: JSON.stringify(log.inputMedia),
        questionsJson: JSON.stringify(stored),
        answersJson: JSON.stringify(log.answers),
        thresholdsJson: JSON.stringify(log.thresholds),
        paceSnapshotJson: log.pace === null ? null : JSON.stringify(log.pace),
        attemptsJson: JSON.stringify(log.attempts),
        configHash,
        decisionJson: log.decision === null ? null : JSON.stringify(log.decision),
        outcome: log.status,
        durationMs: log.durationMs,
        inputTokens: log.inputTokens,
        error: log.error,
        createdAt: log.createdAt,
      })
      .run();
  }

  private toDetail(row: JudgmentLogRow): JudgmentLogDetail {
    const stage = stageSchema.parse(row.stage);
    const configRow = this.handle.db
      .select({ json: judgmentConfigVersions.json })
      .from(judgmentConfigVersions)
      .where(eq(judgmentConfigVersions.hash, row.configHash))
      .get();
    if (!configRow) throw new Error(`Judgment config ${row.configHash} is missing`);
    const config = parseJson(configSnapshotSchema, configRow.json, 'judgment config snapshot');
    const stored = parseJson(z.array(storedQuestionSchema), row.questionsJson, 'questions_json');
    const hashes = [...new Set(stored.map((q) => q.templateHash))];
    const templates = new Map(
      (hashes.length === 0
        ? []
        : this.handle.db
            .select()
            .from(judgmentQuestionTemplates)
            .where(inArray(judgmentQuestionTemplates.hash, hashes))
            .all()
      ).map((t) => [t.hash, parseJson(questionTemplateSchema, t.json, 'question template')]),
    );
    const questions: QuestionRecord[] = stored.map((q) => {
      const template = templates.get(q.templateHash);
      if (!template) throw new Error(`Question template ${q.templateHash} is missing`);
      const rendered = renderQuestion(template, q.params, config.personaName);
      const base = {
        id: q.id,
        key: q.key,
        family: q.params.family,
        params: q.params,
        type: rendered.type,
        instructions: rendered.instructions,
      };
      if (rendered.type === 'noul') {
        return {
          ...base,
          trueDescription: rendered.trueDescription,
          falseDescription: rendered.falseDescription,
        };
      }
      if (rendered.type === 'score') return { ...base, levels: [...rendered.levels] };
      return { ...base, options: { ...rendered.options } };
    });
    const decisionSchema =
      stage === 'pre_reply'
        ? preReplyDecisionSchema
        : stage === 'pre_send'
          ? preSendDecisionSchema
          : z.null();
    const pointIds = this.handle.db
      .select({ id: judgmentPoints.id })
      .from(judgmentPoints)
      .innerJoin(messages, eq(messages.id, judgmentPoints.messageId))
      .where(eq(judgmentPoints.logId, row.id))
      .orderBy(asc(messages.seq))
      .all()
      .map((p) => p.id);
    return {
      id: row.id,
      stage,
      createdAt: row.createdAt,
      status: statusSchema.parse(row.outcome),
      error: row.error,
      providerId: row.providerId,
      modelId: row.modelId,
      durationMs: row.durationMs,
      inputTokens: row.inputTokens,
      attempts: parseJson(z.array(attemptRecordSchema), row.attemptsJson, 'attempts_json'),
      serializedInput: row.serializedInput,
      inputMedia: parseJson(z.array(inputMediaRefSchema), row.inputMediaJson, 'input_media_json'),
      inputPrunedAt: row.inputPrunedAt,
      questions,
      answers: parseJson(z.record(z.string(), answerRecordSchema), row.answersJson, 'answers_json'),
      thresholds: parseJson(
        z.record(z.string(), thresholdRecordSchema),
        row.thresholdsJson,
        'thresholds_json',
      ),
      pace:
        row.paceSnapshotJson === null
          ? null
          : parseJson(paceSnapshotSchema, row.paceSnapshotJson, 'pace_snapshot_json'),
      decision:
        row.decisionJson === null
          ? null
          : parseJson<PreReplyDecision | PreSendDecision | null>(
              decisionSchema,
              row.decisionJson,
              'decision_json',
            ),
      config,
      pointIds,
      turnId: row.turnId,
    };
  }
}
