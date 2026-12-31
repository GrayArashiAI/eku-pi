import type {
  AnswerRecord,
  JudgmentLogDetail,
  JudgmentStage,
  ModelFallbackStep,
  PersonaJudgmentConfig,
  QuestionFamily,
  QuestionRecord,
  SerializableMessage,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { type EntityViewKey, MessageRepository, type MessageRow, viewOf } from '../db/messages.js';
import { groupMemberProfiles, judgmentPoints, messages } from '../db/schema.js';
import { type JudgmentPersona, loadJudgmentPersona } from '../judgment/engine.js';
import {
  type InputImage,
  JudgmentInputBuilder,
  selectJudgmentRows,
  shownPictures,
} from '../judgment/input.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import type { JudgmentMediaSource } from '../judgment/media.js';
import { buildQuestion } from '../judgment/questions.js';
import { visualMatchConfig } from '../media/visual-match.js';
import { formatUserShortId, MessageViewBuilder, parseMessageId } from '../messages/message-view.js';
import {
  type DecisionAnswer,
  type DecisionClient,
  DecisionFailedError,
  type DecisionInputBlock,
  type DecisionQuestion,
  type DecisionScope,
} from '../providers/decision/types.js';
import { loadRoleChain } from '../providers/role-chain.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { RealClock } from '../util/clock.js';
import { mapConcurrent } from '../util/map-concurrent.js';

/** Families whose answers are scores to compare; think is a choice and has none. */
export type ReaskFamily = Exclude<QuestionFamily, 'think'>;

export const REASK_FAMILIES: readonly ReaskFamily[] = [
  'to_self',
  'to_user',
  'done',
  'follow',
  'chime',
  'still',
  'lookup',
  'covered',
  'recall',
  'presend_retracted',
  'presend_answered',
  'presend_revise',
  'presend_injection',
  'presend_injection_wakeup',
];

/** The persona setting each family's answers are compared with. */
const BASE_THRESHOLD: Record<ReaskFamily, keyof PersonaJudgmentConfig> = {
  to_self: 'wakeThreshold',
  to_user: 'addresseeMarkThreshold',
  done: 'doneThreshold',
  follow: 'followThreshold',
  chime: 'chimeThreshold',
  still: 'chimeStillThreshold',
  lookup: 'lookupThreshold',
  covered: 'coveredThreshold',
  recall: 'recallThreshold',
  presend_retracted: 'preSendRetractedThreshold',
  presend_answered: 'preSendAnsweredThreshold',
  presend_revise: 'preSendReviseThreshold',
  presend_injection: 'preSendInjectionThreshold',
  presend_injection_wakeup: 'preSendInjectionThreshold',
};

/** renumbered: a merge changed the ids the log's questions use, so its input is not rebuilt. */
export type ReaskSkip = 'media_missing' | 'input_pruned' | 'failed' | 'renumbered';

export interface ReaskOptions {
  /** The live database: logs are read from it, usage rows of the new requests written to it. */
  handle: DatabaseHandle;
  client: DecisionClient;
  media: JudgmentMediaSource;
  entityId: string;
  /** Inclusive bounds on the logs' created_at. */
  since: number;
  until: number;
  /** null: every stage. */
  stage: JudgmentStage | null;
  /** null: every family in REASK_FAMILIES. */
  families: readonly ReaskFamily[] | null;
  /** The newest this many logs of the range. */
  limit: number;
  /** Requests in flight at once. */
  concurrency: number;
  /**
   * logged: the logged text verbatim with its images reread. rebuild (on_message only): the
   * input built again from the stored messages with the current input builder and the entity's
   * current persona and settings, as of the log's time.
   */
  input: 'logged' | 'rebuild';
  /** logged: the logged template, params and persona name. current: the params with the current catalog and persona name. */
  questions: 'logged' | 'current';
  /** Replaces the model group's decision steps (--model). */
  steps: readonly ModelFallbackStep[] | null;
  /** The histogram around the equal-rate threshold: half-width and bin size in score units. */
  near: { span: number; bin: number };
}

export interface ReaskRow {
  logId: string;
  questionId: string;
  family: ReaskFamily;
  /** noul: the probability; score: 1 − p(lowest level). null when the logged request failed. */
  old: number | null;
  new: number | null;
  skipped: ReaskSkip | null;
}

/** Over the rows of the family that have both an old and a new score. */
export interface ReaskFamilyStats {
  family: ReaskFamily;
  n: number;
  meanOld: number;
  meanNew: number;
  meanAbsDiff: number;
  /** The entity's current setting for the family. */
  baseThreshold: number;
  /** Shares of scores at or above the base threshold. */
  passRateOld: number;
  passRateNew: number;
  /**
   * The threshold on the new scores that passes as many rows as the old scores pass at the base:
   * midway between the k-th and the (k+1)-th highest new score (1 above the highest, 0 below the
   * lowest), k being the number of old scores at or above the base.
   */
  equalRateThreshold: number;
  /** New scores within `near.span` of the equal-rate threshold, counted per bin. */
  nearThreshold: Array<{ score: number; count: number }>;
}

export interface ReaskReport {
  /** Logs oldest first, each log's questions in send order. */
  rows: ReaskRow[];
  /** In REASK_FAMILIES order; families without a paired row are left out. */
  families: ReaskFamilyStats[];
}

type ReaskQuestion = QuestionRecord & { family: ReaskFamily };

interface Job {
  detail: JudgmentLogDetail;
  asked: ReaskQuestion[];
}

interface InputContext {
  handle: DatabaseHandle;
  view: EntityViewKey;
  persona: JudgmentPersona;
  media: JudgmentMediaSource;
  messages: MessageRepository;
  viewBuilder: MessageViewBuilder;
  builder: JudgmentInputBuilder;
  timeZone: string;
  maxOcrChars: number;
}

const questionIdsSchema = z.array(z.string().min(1));

function isReaskFamily(family: QuestionFamily): family is ReaskFamily {
  return family !== 'think';
}

function requireInteger(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${value}`);
  }
}

function validate(o: ReaskOptions): void {
  requireInteger('since', o.since, 0);
  requireInteger('until', o.until, 0);
  if (o.since > o.until) throw new Error('since must not be after until');
  requireInteger('limit', o.limit, 1);
  requireInteger('concurrency', o.concurrency, 1);
  for (const [name, value] of [
    ['near.span', o.near.span],
    ['near.bin', o.near.bin],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${name} must be a positive number, got ${value}`);
    }
  }
  if (o.families !== null) {
    if (o.families.length === 0) throw new Error('families must not be empty');
    if (new Set(o.families).size !== o.families.length) throw new Error('families repeat');
    for (const f of o.families) {
      if (!REASK_FAMILIES.includes(f)) throw new Error(`Unknown reask family ${f}`);
    }
  }
  if (o.steps !== null && o.steps.length === 0) throw new Error('steps must not be empty');
  if (o.input === 'rebuild' && o.stage !== 'on_message') {
    throw new Error(
      'input rebuild needs stage on_message: a pre_reply or pre_send input depends on a turn and a draft the log keeps only in its text',
    );
  }
}

/** noul: the probability; score: 1 − p(lowest level), as every threshold reads them. */
function scoreOf(answer: AnswerRecord | DecisionAnswer): number {
  switch (answer.type) {
    case 'noul':
      return answer.probability;
    case 'score':
      return answer.notLowest;
    case 'choice':
      throw new Error('A choice answer has no score');
  }
}

function seqOf(messageId: string): number {
  const seq = parseMessageId(messageId);
  if (seq === null) throw new Error(`Invalid message id ${messageId}`);
  return seq;
}

/** The logged question as it was sent: its template rendered with the logged params and name. */
function loggedQuestion(q: QuestionRecord): DecisionQuestion {
  switch (q.type) {
    case 'noul':
      if (q.trueDescription === undefined || q.falseDescription === undefined) {
        throw new Error(`Logged question ${q.id} has no descriptions`);
      }
      return {
        type: 'noul',
        instructions: q.instructions,
        trueDescription: q.trueDescription,
        falseDescription: q.falseDescription,
      };
    case 'score':
      if (q.levels === undefined) throw new Error(`Logged question ${q.id} has no levels`);
      return { type: 'score', instructions: q.instructions, levels: q.levels };
    case 'choice':
      if (q.options === undefined) throw new Error(`Logged question ${q.id} has no options`);
      return { type: 'choice', instructions: q.instructions, options: q.options };
  }
}

function currentQuestion(q: QuestionRecord, personaName: string): DecisionQuestion {
  const built = buildQuestion(q.params, personaName);
  if (built.id !== q.id) {
    throw new Error(`Logged question ${q.id} has the current id ${built.id}`);
  }
  return built.question;
}

/** The logged text split at its image offsets, with each image reread by content id. */
async function loggedInput(
  detail: JudgmentLogDetail,
  media: JudgmentMediaSource,
): Promise<DecisionInputBlock[] | ReaskSkip> {
  if (detail.inputPrunedAt !== null) return 'input_pruned';
  const text = detail.serializedInput;
  const blocks: DecisionInputBlock[] = [];
  let pos = 0;
  for (const ref of detail.inputMedia) {
    if (ref.offset < pos || ref.offset > text.length) {
      throw new Error(`Judgment log ${detail.id} has an image offset outside its input`);
    }
    if (ref.offset > pos) blocks.push({ type: 'text', text: text.slice(pos, ref.offset) });
    const image = await media.readImage(ref.contentId);
    if (image === null) return 'media_missing';
    blocks.push({ type: 'image', mimeType: image.mimeType, data: image.data });
    pos = ref.offset;
  }
  if (pos < text.length) blocks.push({ type: 'text', text: text.slice(pos) });
  return blocks;
}

/**
 * The stored pictures the judged rows' lines show as pictures; null when any of them was evicted.
 * `rendered` is the rendering of `rows`, one message per row.
 */
async function judgedImages(
  ctx: InputContext,
  rows: readonly MessageRow[],
  rendered: readonly SerializableMessage[],
  judged: ReadonlySet<number>,
): Promise<InputImage[] | null> {
  const out: InputImage[] = [];
  for (const [i, row] of rows.entries()) {
    const message = rendered[i];
    if (message?.seq !== row.seq) throw new Error(`m${row.seq} has no rendering`);
    if (!judged.has(row.seq)) continue;
    for (const { ordinal, contentId } of shownPictures(message)) {
      const image = await ctx.media.readImage(contentId);
      if (image === null) return null;
      out.push({
        messageId: row.id,
        seq: row.seq,
        ordinal,
        contentId,
        mimeType: image.mimeType,
        data: image.data,
      });
    }
  }
  return out;
}

/**
 * Whether the log's ids no longer name its messages and members: a group merge moves the merged
 * group's seqs and short ids. The log's questions would then not match an input rendered now.
 */
function renumbered(ctx: InputContext, detail: JudgmentLogDetail): boolean {
  const paramsOf = new Map(detail.questions.map((q) => [q.id, q.params]));
  const points = ctx.handle.db
    .select({ seq: messages.seq, questionIdsJson: judgmentPoints.questionIdsJson })
    .from(judgmentPoints)
    .innerJoin(messages, eq(messages.id, judgmentPoints.messageId))
    .where(eq(judgmentPoints.logId, detail.id))
    .all();
  for (const point of points) {
    for (const id of questionIdsSchema.parse(JSON.parse(point.questionIdsJson))) {
      const params = paramsOf.get(id);
      if (params && 'm' in params && seqOf(params.m) !== point.seq) return true;
    }
  }
  const asked = detail.questions.flatMap((q) => (q.params.family === 'to_user' ? [q.params] : []));
  if (asked.length === 0) return false;
  const uidOf = new Map(
    ctx.handle.db
      .select({ userId: groupMemberProfiles.userId, shortId: groupMemberProfiles.shortId })
      .from(groupMemberProfiles)
      .where(
        and(
          eq(groupMemberProfiles.groupId, ctx.view.groupId),
          inArray(
            groupMemberProfiles.userId,
            asked.map((p) => p.userId),
          ),
        ),
      )
      .all()
      .map((p) => [p.userId, formatUserShortId(p.shortId)]),
  );
  return asked.some((p) => uidOf.get(p.userId) !== p.u);
}

/** The on_message input built again from the stored messages the log's questions name. */
async function rebuiltInput(
  ctx: InputContext,
  detail: JudgmentLogDetail,
): Promise<DecisionInputBlock[] | ReaskSkip> {
  if (detail.stage !== 'on_message') {
    throw new Error(`Judgment log ${detail.id} is ${detail.stage}; only on_message is rebuilt`);
  }
  const judged = new Set<number>();
  let chime: number | null = null;
  for (const q of detail.questions) {
    const p = q.params;
    if (p.family === 'still') chime = seqOf(p.m);
    else if ('m' in p) judged.add(seqOf(p.m));
  }
  if (judged.size === 0) throw new Error(`Judgment log ${detail.id} judged no message`);
  if (renumbered(ctx, detail)) return 'renumbered';
  const cfg = ctx.persona.config;
  const { contextRows, inputRows } = selectJudgmentRows(
    ctx.messages,
    ctx.view,
    [...judged].sort((a, b) => a - b),
    cfg.inputContextMessages,
    cfg.inConversationWindowMessages,
    chime === null ? [] : [chime],
  );
  // Rendered over the whole context like the engine does, so quotes resolve the same way.
  const viewCtx = { view: ctx.view, selfDisplayName: ctx.persona.name };
  const rendered = ctx.viewBuilder
    .build(viewCtx, contextRows)
    .slice(contextRows.length - inputRows.length);
  let images: InputImage[] = [];
  if (ctx.persona.modelOptions.judgmentImageMode === 'raw_image') {
    const read = await judgedImages(ctx, inputRows, rendered, judged);
    if (read === null) return 'media_missing';
    images = read;
  }
  return ctx.builder.build({
    persona: ctx.persona,
    chatType: 'group',
    ctx: viewCtx,
    rows: inputRows,
    rendered,
    fullSeqs: judged,
    truncateChars: cfg.inputTruncateChars,
    timeZone: ctx.timeZone,
    maxOcrChars: ctx.maxOcrChars,
    now: new Date(detail.createdAt),
    images,
    tail: null,
  }).blocks;
}

async function reaskLog(
  o: ReaskOptions,
  ctx: InputContext,
  scope: DecisionScope,
  signal: AbortSignal,
  job: Job,
): Promise<ReaskRow[]> {
  const { detail, asked } = job;
  const rows = (skipped: ReaskSkip | null, fresh: ReadonlyMap<string, number> | null) =>
    asked.map((q): ReaskRow => {
      const logged = detail.answers[q.id];
      if (logged !== undefined && logged.type !== q.type) {
        throw new Error(`Judgment log ${detail.id} answers ${q.id} with a ${logged.type}`);
      }
      return {
        logId: detail.id,
        questionId: q.id,
        family: q.family,
        old: logged === undefined ? null : scoreOf(logged),
        new: fresh?.get(q.id) ?? null,
        skipped,
      };
    });

  const input =
    o.input === 'logged' ? await loggedInput(detail, o.media) : await rebuiltInput(ctx, detail);
  if (typeof input === 'string') return rows(input, null);
  const questions = asked.map((q) => ({
    id: q.id,
    question: o.questions === 'logged' ? loggedQuestion(q) : currentQuestion(q, ctx.persona.name),
  }));
  let answers: ReadonlyMap<string, DecisionAnswer>;
  try {
    answers = (await o.client.decide({ input, questions }, scope, signal)).answers;
  } catch (err) {
    if (err instanceof DecisionFailedError) return rows('failed', null);
    throw err;
  }
  const fresh = new Map<string, number>();
  for (const q of questions) {
    const answer = answers.get(q.id);
    if (answer === undefined) throw new Error(`The decision client did not answer ${q.id}`);
    if (answer.type !== q.question.type) {
      throw new Error(`The decision client answered ${q.id} with a ${answer.type}`);
    }
    fresh.set(q.id, scoreOf(answer));
  }
  return rows(null, fresh);
}

/** See ReaskFamilyStats.equalRateThreshold. */
export function equalRateThreshold(newScores: readonly number[], passing: number): number {
  const desc = [...newScores].sort((a, b) => b - a);
  if (!Number.isInteger(passing) || passing < 0 || passing > desc.length) {
    throw new Error(`passing must be in 0..${desc.length}, got ${passing}`);
  }
  const above = passing === 0 ? 1 : (desc[passing - 1] as number);
  const below = passing === desc.length ? 0 : (desc[passing] as number);
  return (above + below) / 2;
}

/** Drops binary floating-point noise from bin edges such as 3 × 0.1. */
function roundScore(x: number): number {
  return Number(x.toFixed(10));
}

function nearThreshold(
  scores: readonly number[],
  threshold: number,
  near: ReaskOptions['near'],
): Array<{ score: number; count: number }> {
  const counts = new Map<number, number>();
  for (const s of scores) {
    if (Math.abs(s - threshold) > near.span) continue;
    const bin = roundScore(Math.round(s / near.bin) * near.bin);
    counts.set(bin, (counts.get(bin) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => a[0] - b[0]).map(([score, count]) => ({ score, count }));
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function familyStats(
  rows: readonly ReaskRow[],
  cfg: PersonaJudgmentConfig,
  near: ReaskOptions['near'],
): ReaskFamilyStats[] {
  const out: ReaskFamilyStats[] = [];
  for (const family of REASK_FAMILIES) {
    const paired = rows.flatMap((r) =>
      r.family === family && r.old !== null && r.new !== null ? [{ old: r.old, new: r.new }] : [],
    );
    if (paired.length === 0) continue;
    const base = cfg[BASE_THRESHOLD[family]];
    const olds = paired.map((r) => r.old);
    const news = paired.map((r) => r.new);
    const passingOld = olds.filter((s) => s >= base).length;
    const equalRate = equalRateThreshold(news, passingOld);
    out.push({
      family,
      n: paired.length,
      meanOld: mean(olds),
      meanNew: mean(news),
      meanAbsDiff: mean(paired.map((r) => Math.abs(r.new - r.old))),
      baseThreshold: base,
      passRateOld: passingOld / paired.length,
      passRateNew: news.filter((s) => s >= base).length / paired.length,
      equalRateThreshold: equalRate,
      nearThreshold: nearThreshold(news, equalRate, near),
    });
  }
  return out;
}

/**
 * Asks logged judgment requests again with the production decision client (the entity's decision
 * steps, or `steps`) and compares the score distributions. Never writes judgment logs; the client
 * records its usage with no entity.
 */
export async function runReask(o: ReaskOptions): Promise<ReaskReport> {
  validate(o);
  const entity = new EntityRepository(o.handle).get(o.entityId);
  if (!entity) throw new Error(`Unknown entity ${o.entityId}`);
  if (o.input === 'rebuild' && entity.chatType !== 'group') {
    throw new Error(`Entity ${entity.id} is not a group chat and has no on_message logs`);
  }
  const persona = loadJudgmentPersona(o.handle, entity);
  const scope: DecisionScope = {
    entityId: null,
    groupId: entity.groupId,
    modelGroupId: entity.modelGroupId,
    // Named even when they are the group's own, so that a role in rotate mode stays where it is.
    steps:
      o.steps ?? loadRoleChain(o.handle, new RealClock(), entity.modelGroupId, 'decision').steps,
  };
  if (!o.client.isConfigured(scope)) {
    throw new Error(`No usable decision step for entity ${entity.id}`);
  }

  const settings = new AppSettingsService(o.handle).get();
  const viewOptions = { visualMatch: () => visualMatchConfig(settings.media) };
  const logs = new JudgmentLogRepository(o.handle);
  const families = new Set<QuestionFamily>(o.families ?? REASK_FAMILIES);
  const jobs: Job[] = logs
    .listForReask({
      entityId: entity.id,
      since: o.since,
      until: o.until,
      stage: o.stage,
      limit: o.limit,
    })
    .flatMap((row) => {
      const detail = logs.getLogDetail(row.id);
      if (!detail) throw new Error(`unreachable: judgment log ${row.id} was just listed`);
      const asked = detail.questions.filter(
        (q): q is ReaskQuestion => isReaskFamily(q.family) && families.has(q.family),
      );
      return asked.length === 0 ? [] : [{ detail, asked }];
    });

  const view = viewOf(entity);
  const viewBuilder = new MessageViewBuilder(o.handle, viewOptions);
  const ctx: InputContext = {
    handle: o.handle,
    view,
    persona,
    media: o.media,
    messages: new MessageRepository(o.handle),
    viewBuilder,
    builder: new JudgmentInputBuilder(viewBuilder),
    timeZone: settings.timeZone,
    maxOcrChars: settings.media.maxOcrChars,
  };
  // Nothing cancels a reask run; the client still needs a signal.
  const signal = new AbortController().signal;
  const scored = (
    await mapConcurrent(jobs, o.concurrency, (job) => reaskLog(o, ctx, scope, signal, job))
  ).flat();

  return {
    rows: scored,
    families: familyStats(scored, persona.config, o.near),
  };
}

function fixed(value: number, digits = 3): string {
  return value.toFixed(digits);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** The report as a tab-separated table for the terminal. */
export function formatReaskSummary(report: ReaskReport): string {
  const lines = [
    ['题目', '条数', '旧均值', '新均值', '平均差', '门槛', '旧放行', '新放行', '等比例门槛'].join(
      '\t',
    ),
  ];
  for (const f of report.families) {
    lines.push(
      [
        f.family,
        String(f.n),
        fixed(f.meanOld),
        fixed(f.meanNew),
        fixed(f.meanAbsDiff),
        fixed(f.baseThreshold, 2),
        percent(f.passRateOld),
        percent(f.passRateNew),
        fixed(f.equalRateThreshold),
      ].join('\t'),
    );
    if (f.nearThreshold.length > 0) {
      lines.push(
        `\t等比例门槛附近：${f.nearThreshold.map((b) => `${b.score}×${b.count}`).join(' ')}`,
      );
    }
  }
  const skipped = (reason: ReaskSkip) => report.rows.filter((r) => r.skipped === reason).length;
  lines.push(
    `共 ${report.rows.length} 题；跳过：图片已清理 ${skipped('media_missing')}，输入原文已清理 ${skipped('input_pruned')}，请求失败 ${skipped('failed')}，合并后编号已变 ${skipped('renumbered')}`,
  );
  return lines.join('\n');
}
