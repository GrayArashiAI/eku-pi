import fs from 'node:fs';
import path from 'node:path';
import {
  type AnswerRecord,
  type ChimeEnd,
  type JudgmentRequestStatus,
  type PersonaJudgmentConfig,
  type PointDecision,
  parsePersonaJudgmentConfig,
  type TriggerType,
} from '@eku-pi/shared';
import { and, asc, desc, eq, gte, inArray, lt, lte } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { type DatabaseHandle, openDatabase, openExistingDatabase } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  type MessageMediaRow,
  MessageRepository,
  type MessageRow,
  type NewMessage,
  type NewMessageMedia,
  viewOf,
} from '../db/messages.js';
import * as schema from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import { WakeupRepository } from '../db/wakeups.js';
import { Gateway, type GatewayOptions } from '../gateway/gateway.js';
import type {
  IdleCompactionResult,
  PreparedSession,
  RunEntityTurnInput,
  RunEntityTurnResult,
  SteerDisposition,
  SteerInput,
  TurnRunner,
} from '../gateway/types.js';
import { JudgmentEngine } from '../judgment/engine.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import { NO_DESCRIBER, StoredMediaSource } from '../judgment/media.js';
import { PACE_READ_HALF_LIVES } from '../judgment/pacing.js';
import { MediaFiles } from '../media/media-files.js';
import { TurnMediaGate } from '../media/turn-media.js';
import type { MediaIngestService, MediaStore } from '../media/types.js';
import { visualMatchConfig } from '../media/visual-match.js';
import { formatMessageId, MessageViewBuilder } from '../messages/message-view.js';
import {
  type DecisionAnswer,
  type DecisionClient,
  DecisionFailedError,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  type DecisionScope,
  prepareDecisionRequest,
} from '../providers/decision/types.js';
import { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { copyRows, removeDatabaseFiles } from './clone.js';
import { REPLAY_PLAN } from './replay-tables.js';

/** Builds a decision client over the clone, so its usage rows and alerts never reach the source. */
export type ReplayClientFactory = (
  clone: DatabaseHandle,
  settings: AppSettingsService,
) => DecisionClient;

/** The settings `handle` stores, with the replay's gateway overrides on top. */
function overriddenSettings(
  handle: DatabaseHandle,
  o: Pick<ReplayOptions, 'settingsOverrides'>,
  clock?: Clock,
): AppSettingsService {
  const service = new AppSettingsService(handle, clock);
  const settings = service.get();
  service.override({ ...settings, gateway: { ...settings.gateway, ...o.settingsOverrides } });
  return service;
}

export interface ReplayOptions {
  /** The live database. Opened read-only and never written. */
  sourcePath: string;
  /** Where the clone is built; must not exist. Deleted afterwards unless keepDb. */
  clonePath: string;
  /** The live media store; raw_image judgments read the stored images from it. */
  mediaStore: MediaStore;
  logger: Logger;
  entityId: string;
  /** Inclusive bounds on the created_at of the replayed inbound rows. */
  from: number;
  to: number;
  oracle:
    | { kind: 'logged'; fill: ReplayClientFactory | null }
    | { kind: 'client'; client: ReplayClientFactory };
  configOverrides: Partial<PersonaJudgmentConfig>;
  settingsOverrides: Partial<RuntimeSettings['gateway']>;
  /** Simulated reply: how long a turn runs and how many outbound rows it sends. */
  turnMs: number;
  replySegments: number;
  keepDb: boolean;
}

/** Inbound rows are reported with their original message id and original seq. */
export type ReplayTimelineItem =
  | {
      at: number;
      kind: 'point';
      messageId: string;
      seq: number;
      decision: PointDecision;
      /** By question id with original seqs: noul probabilities and 1 − p(lowest level). */
      scores: Record<string, number>;
      /** Effective thresholds of the questions that have one. */
      thresholds: Record<string, number>;
    }
  | { at: number; kind: 'turn'; turn: number; mode: TriggerType; triggerSeqs: number[] }
  | { at: number; kind: 'chime_end'; messageId: string; end: ChimeEnd; still: number | null }
  | { at: number; kind: 'steer'; turn: number; triggerSeqs: number[] };

export interface ReplaySummary {
  /** Replayed inbound rows from members who are not bots. */
  memberMessages: number;
  per100: { called: number; follow: number; chime: number };
  held: { follow: number; chime: number };
  /** Called or followed messages the persona's own messages had already answered. */
  covered: number;
  abandoned: number;
  failedRequests: number;
  /** Logged oracle: questions the original logs lack, by family (read as not asked unless filled). */
  unanswered: Record<string, number>;
  filled: Record<string, number>;
}

export interface ReplayReport {
  timeline: ReplayTimelineItem[];
  summary: ReplaySummary;
}

/** Text of every simulated outbound row. */
export const REPLAY_REPLY_TEXT = '（回放模拟的回复）';
/** Provider and model of simulated turns, and the system prompt they are stored with. */
export const REPLAY_MODEL_ID = 'replay';
/** Provider and model the logged oracle reports for answers it took from the original logs. */
const LOGGED_ORACLE_MODEL_ID = 'replay-log';

interface OriginalLog {
  status: JudgmentRequestStatus;
  answers: Readonly<Record<string, AnswerRecord>>;
}

interface ReplayedRow {
  row: MessageRow;
  media: MessageMediaRow[];
}

interface PreparedClone {
  entity: EntityRow;
  view: EntityViewKey;
  config: PersonaJudgmentConfig;
  /** The view's last seq before `from`; rows above it in the clone are replayed or simulated. */
  s0: number;
  replayed: ReplayedRow[];
  /** By the original seq of the judged message. */
  originalLogs: Map<number, OriginalLog>;
}

const ON_MESSAGE_QUESTION_ID =
  /^(to\.self|to\.u[1-9][0-9]*|done|follow|chime|still)\.m([1-9][0-9]*)$/;

interface OnMessageQuestionRef {
  family: string;
  seq: number;
  withSeq(seq: number): string;
}

function parseOnMessageQuestionId(id: string): OnMessageQuestionRef {
  const match = ON_MESSAGE_QUESTION_ID.exec(id);
  const prefix = match?.[1];
  const seq = Number(match?.[2]);
  if (prefix === undefined || !Number.isSafeInteger(seq)) {
    throw new Error(`Question ${id} is not an on_message question`);
  }
  return {
    family: prefix === 'to.self' ? 'to_self' : prefix.startsWith('to.') ? 'to_user' : prefix,
    seq,
    withSeq: (s) => `${prefix}.${formatMessageId(s)}`,
  };
}

/**
 * Clone seqs to original seqs. Rows at or below s0 were copied with their seqs; replayed rows got
 * new seqs from the group counter, interleaved with the simulated replies.
 */
class SeqTranslator {
  readonly replayed = new Map<number, number>();

  constructor(private readonly s0: number) {}

  toOriginal(seq: number): number {
    if (seq <= this.s0) return seq;
    const original = this.replayed.get(seq);
    if (original === undefined) throw new Error(`m${seq} is not a replayed member message`);
    return original;
  }

  questionId(id: string): string {
    const ref = parseOnMessageQuestionId(id);
    return ref.withSeq(this.toOriginal(ref.seq));
  }
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function sortedRecord(counts: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries([...counts].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

/** A logged answer must still fit the question the current catalog asks. */
function loggedAnswer(
  id: string,
  question: DecisionQuestion,
  answer: AnswerRecord,
): DecisionAnswer {
  if (answer.type !== question.type) {
    throw new Error(`The original answer to ${id} is a ${answer.type}, asked a ${question.type}`);
  }
  if (
    question.type === 'score' &&
    answer.type === 'score' &&
    answer.levels.length !== question.levels.length
  ) {
    throw new Error(
      `The original answer to ${id} has ${answer.levels.length} levels, asked ${question.levels.length}`,
    );
  }
  return answer;
}

/**
 * Answers each question from the original log that judged its message (still.m{c}: the log that
 * judged the request's newest judged message). A question the logs lack is left out, which the
 * engine reads as not asked, or asked of `fill` with the same input. When none of the questions
 * has an answer because the original request failed, the request fails again.
 */
class LoggedDecisionOracle implements DecisionClient {
  readonly unanswered = new Map<string, number>();
  readonly filled = new Map<string, number>();

  constructor(
    private readonly seqs: SeqTranslator,
    private readonly logs: ReadonlyMap<number, OriginalLog>,
    private readonly fill: DecisionClient | null,
  ) {}

  /** Without fill every answer comes from the logs; with it, fill must be able to answer. */
  isConfigured(scope: DecisionScope): boolean {
    return this.fill?.isConfigured(scope) ?? true;
  }

  async decide(
    request: DecisionRequest,
    scope: DecisionScope,
    signal: AbortSignal,
  ): Promise<DecisionResult> {
    prepareDecisionRequest(request);
    signal.throwIfAborted();
    const asked = request.questions.map((q) => ({ ...q, ref: parseOnMessageQuestionId(q.id) }));
    const judged = asked.filter((q) => q.ref.family !== 'still').map((q) => q.ref.seq);
    if (judged.length === 0) throw new Error('An on_message request judged no message');
    const newest = Math.max(...judged);

    const answers = new Map<string, DecisionAnswer>();
    const missing: typeof asked = [];
    let originalFailed = false;
    for (const q of asked) {
      const log = this.logs.get(
        this.seqs.toOriginal(q.ref.family === 'still' ? newest : q.ref.seq),
      );
      if (log?.status === 'failed') originalFailed = true;
      const answer = log?.answers[q.ref.withSeq(this.seqs.toOriginal(q.ref.seq))];
      if (answer === undefined) missing.push(q);
      else answers.set(q.id, loggedAnswer(q.id, q.question, answer));
    }
    if (answers.size === 0 && originalFailed && this.fill === null) {
      throw new DecisionFailedError('The original request failed', []);
    }
    for (const q of missing) bump(this.unanswered, q.ref.family);

    let filledBy: DecisionResult | null = null;
    if (this.fill !== null && missing.length > 0) {
      filledBy = await this.fill.decide(
        { input: request.input, questions: missing.map(({ id, question }) => ({ id, question })) },
        scope,
        signal,
      );
      for (const q of missing) {
        const answer = filledBy.answers.get(q.id);
        if (answer === undefined) throw new Error(`The fill client did not answer ${q.id}`);
        answers.set(q.id, answer);
        bump(this.filled, q.ref.family);
      }
    }
    return {
      answers,
      providerId: filledBy?.providerId ?? LOGGED_ORACLE_MODEL_ID,
      modelId: filledBy?.modelId ?? LOGGED_ORACLE_MODEL_ID,
      inputTokens: filledBy?.inputTokens ?? 0,
      durationMs: filledBy?.durationMs ?? 0,
      attempts: filledBy?.attempts ?? [],
    };
  }
}

function sleepOn(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = clock.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      timer.cancel();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface RunningTurn {
  turn: number;
  abort: AbortController;
  mode: TriggerType;
  triggerSeqs: Set<number>;
  steers: Array<{ steerId: string; delivered: boolean }>;
  steered: Array<{ steerId: string; toSeq: number; triggerSeqs: number[]; turnNote: string }>;
}

/**
 * Stands in for the agent: a turn takes `turnMs` of virtual time, then sends `replySegments`
 * outbound rows and stores a turn snapshot, so later pace reads and cadences see it like a real
 * turn. It has no tools and no thinking, so pre_reply asks nothing and nothing reaches pre_send.
 */
class ReplayTurnRunner implements TurnRunner {
  /** In start order; the report numbers turns by their index + 1. */
  readonly turns: Array<{ at: number; mode: TriggerType; triggerSeqs: number[] }> = [];
  readonly steers: Array<{ at: number; turn: number; triggerSeqs: number[] }> = [];
  private readonly running = new Map<string, RunningTurn>();
  private readonly messages: MessageRepository;
  private readonly snapshots: TurnSnapshotRepository;
  private readonly promptHash: string;

  constructor(
    private readonly o: {
      handle: DatabaseHandle;
      clock: Clock;
      view: EntityViewKey;
      turnMs: number;
      replySegments: number;
    },
  ) {
    this.messages = new MessageRepository(o.handle);
    this.snapshots = new TurnSnapshotRepository(o.handle);
    this.promptHash = this.snapshots.ensureSystemPrompt(REPLAY_MODEL_ID, o.clock.now());
  }

  async prepareSession(): Promise<PreparedSession> {
    return {
      restarted: false,
      toolNames: new Set<string>(),
      webSearch: null,
      thinkingSupported: false,
      autoVision: false,
    };
  }

  async runTurn(input: RunEntityTurnInput): Promise<RunEntityTurnResult> {
    if (this.running.has(input.entityId)) {
      throw new Error(`A replay turn of entity ${input.entityId} is already running`);
    }
    const startedAt = this.o.clock.now();
    const triggerSeqs = input.triggers.map((t) => t.seq);
    this.turns.push({ at: startedAt, mode: input.triggerType, triggerSeqs });
    const run: RunningTurn = {
      turn: this.turns.length,
      abort: new AbortController(),
      mode: input.triggerType,
      triggerSeqs: new Set(triggerSeqs),
      steers: [],
      steered: [],
    };
    this.running.set(input.entityId, run);
    try {
      await sleepOn(this.o.clock, this.o.turnMs, run.abort.signal);
    } catch (err) {
      if (!run.abort.signal.aborted) throw err;
      return {
        ...emptyResult('aborted'),
        steers: run.steers.map((s) => ({ ...s, delivered: false })),
      };
    } finally {
      this.running.delete(input.entityId);
    }

    const now = this.o.clock.now();
    const sent: string[] = [];
    for (let i = 0; i < this.o.replySegments; i += 1) {
      const res = this.messages.insertMessage(
        {
          id: newId('msg'),
          groupId: this.o.view.groupId,
          accountId: this.o.view.accountId,
          userId: null,
          direction: 'out',
          isAtBot: false,
          rawContent: REPLAY_REPLY_TEXT,
          normalizedContent: REPLAY_REPLY_TEXT,
          replyMode: run.mode,
          turnId: input.turnId,
          createdAt: now,
        },
        [],
      );
      sent.push(res.id);
    }
    this.snapshots.insert({
      id: input.turnId,
      entityId: input.entityId,
      groupId: this.o.view.groupId,
      triggerType: input.triggerType,
      outcome: 'completed',
      providerId: REPLAY_MODEL_ID,
      modelId: REPLAY_MODEL_ID,
      systemPromptHash: this.promptHash,
      deliveredFromSeq: input.delivered?.fromSeq ?? null,
      deliveredToSeq: input.delivered?.toSeq ?? null,
      turnEntriesJson: '[]',
      turnNote: input.turnNote,
      steeredJson: JSON.stringify(run.steered),
      sentMessageIdsJson: JSON.stringify(sent),
      durationMs: now - startedAt,
      createdAt: now,
    });
    return {
      ...emptyResult('completed'),
      snapshotId: input.turnId,
      steers: run.steers,
    };
  }

  async steer(entityId: string, input: SteerInput): Promise<SteerDisposition> {
    const run = this.running.get(entityId);
    if (!run) return 'not_taken';
    const seqs = input.triggers.map((t) => t.seq);
    const fresh = seqs.filter((seq) => !run.triggerSeqs.has(seq));
    for (const seq of fresh) run.triggerSeqs.add(seq);
    run.mode = input.triggerType;
    run.steers.push({ steerId: input.steerId, delivered: true });
    run.steered.push({
      steerId: input.steerId,
      toSeq: input.toSeq,
      triggerSeqs: seqs,
      turnNote: input.turnNote,
    });
    this.steers.push({ at: this.o.clock.now(), turn: run.turn, triggerSeqs: fresh });
    return 'queued';
  }

  async abortTurn(entityId: string): Promise<void> {
    this.running.get(entityId)?.abort.abort();
  }

  async resetEntitySession(): Promise<void> {}

  /** A replay turn keeps no session, so there is nothing to compact. */
  async compactIdle(): Promise<IdleCompactionResult> {
    return 'skipped';
  }
}

function emptyResult(outcome: 'completed' | 'aborted'): RunEntityTurnResult {
  return {
    outcome,
    snapshotId: null,
    error: null,
    steers: [],
    idleCompactAfterMs: null,
  };
}

/** Replayed rows keep their stored media states, so nothing is downloaded. */
const REPLAY_DOWNLOADS: MediaIngestService = {
  enqueueMessage() {
    throw new Error('judgment:replay ingests no new messages');
  },
  async waitForMessages() {},
  async recoverPending() {
    throw new Error('judgment:replay recovers no downloads');
  },
  async stop() {},
};

/** Replayed cards keep their stored resolution, so nothing is searched. */
const REPLAY_CARDS: GatewayOptions['cards'] = {
  enqueueMessage() {
    throw new Error('judgment:replay ingests no new messages');
  },
  async waitForMessages() {},
};

function validate(o: ReplayOptions): void {
  for (const [name, value] of [
    ['from', o.from],
    ['to', o.to],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer, got ${value}`);
    }
  }
  if (o.from > o.to) throw new Error('from must not be after to');
  if (!Number.isSafeInteger(o.turnMs) || o.turnMs < 1) {
    throw new Error(`turnMs must be a positive integer, got ${o.turnMs}`);
  }
  if (!Number.isSafeInteger(o.replySegments) || o.replySegments < 0) {
    throw new Error(`replySegments must be a non-negative integer, got ${o.replySegments}`);
  }
  if (path.resolve(o.sourcePath) === path.resolve(o.clonePath)) {
    throw new Error('The clone path is the source database');
  }
  if (fs.existsSync(o.clonePath)) throw new Error(`The clone path ${o.clonePath} already exists`);
}

/**
 * Copies the source into the clone (replay-tables.ts), applies the overrides and reads what the
 * replay feeds in. Everything is read in one transaction, so a live gateway writing meanwhile
 * cannot leave the copy and the replayed rows out of step.
 */
function prepareClone(
  source: DatabaseHandle,
  clone: DatabaseHandle,
  o: ReplayOptions,
): PreparedClone {
  return source.sqlite.transaction((): PreparedClone => {
    const entity = new EntityRepository(source).get(o.entityId);
    if (!entity) throw new Error(`Unknown entity ${o.entityId}`);
    if (entity.chatType !== 'group') throw new Error(`Entity ${entity.id} is not a group chat`);
    // The gateway routes none of a disabled entity's rows, so the replay would judge nothing.
    if (!entity.enabled) throw new Error(`Entity ${entity.id} is disabled`);
    const view = viewOf(entity);

    const persona = source.db
      .select({ judgmentConfigJson: schema.personas.judgmentConfigJson })
      .from(schema.personas)
      .where(eq(schema.personas.id, entity.personaId))
      .get();
    if (!persona) throw new Error(`Persona ${entity.personaId} of entity ${entity.id} is missing`);
    const config = parsePersonaJudgmentConfig(persona.judgmentConfigJson, o.configOverrides);
    const settings = overriddenSettings(source, o);

    // As far back as any read of the replay reaches: pace, judgment input, in-conversation
    // window and a first turn's context.
    const lookBack = Math.max(
      PACE_READ_HALF_LIVES * config.paceMemorySteps,
      config.inputContextMessages,
      config.inConversationWindowMessages,
      settings.get().gateway.initialContextMessages,
      1,
    );
    const inView = and(
      eq(schema.messages.groupId, view.groupId),
      eq(schema.messages.accountId, view.accountId),
    );
    // By time rather than by seq: a row stored late has a higher seq than rows created after it,
    // and every row created before `from` must stay out of the replayed rows' way.
    const context = source.db
      .select({ pk: schema.messages.pk, seq: schema.messages.seq, at: schema.messages.createdAt })
      .from(schema.messages)
      .where(and(inView, lt(schema.messages.createdAt, o.from)))
      .orderBy(desc(schema.messages.seq))
      .limit(lookBack)
      .all();
    const s0 = context[0]?.seq ?? 0;
    const contextFrom = context.reduce((min, c) => Math.min(min, c.at), o.from);
    const contextPks = JSON.stringify(context.map((c) => c.pk));

    clone.sqlite.transaction(() => {
      // Checked when the copy commits, so self-references need no particular row order.
      clone.sqlite.pragma('defer_foreign_keys = ON');
      for (const table of REPLAY_PLAN.whole) copyRows(source.sqlite, clone.sqlite, table, null);
      copyRows(source.sqlite, clone.sqlite, schema.messages, {
        sql: '"pk" IN (SELECT value FROM json_each(?))',
        params: [contextPks],
      });
      copyRows(source.sqlite, clone.sqlite, schema.messageMedia, {
        sql: '"message_id" IN (SELECT "id" FROM "messages" WHERE "pk" IN (SELECT value FROM json_each(?)))',
        params: [contextPks],
      });
      // Turns at or after `from` are not copied: from then on cadences see the simulated turns.
      copyRows(source.sqlite, clone.sqlite, schema.turnSnapshots, {
        sql: '"entity_id" = ? AND "created_at" >= ? AND "created_at" < ?',
        params: [entity.id, contextFrom, o.from],
      });
      clone.db
        .update(schema.groups)
        .set({ lastMessageSeq: s0 })
        .where(eq(schema.groups.id, view.groupId))
        .run();
      clone.db
        .update(schema.entities)
        .set({ lastDeliveredSeq: s0 })
        .where(eq(schema.entities.id, entity.id))
        .run();
    })();

    const replayedWhere = and(
      inView,
      eq(schema.messages.direction, 'in'),
      gte(schema.messages.createdAt, o.from),
      lte(schema.messages.createdAt, o.to),
    );
    const rows = source.db
      .select()
      .from(schema.messages)
      .where(replayedWhere)
      .orderBy(asc(schema.messages.createdAt), asc(schema.messages.seq))
      .all();
    const replayedIds = source.db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(replayedWhere);
    const media = new Map<string, MessageMediaRow[]>();
    for (const m of source.db
      .select()
      .from(schema.messageMedia)
      .where(inArray(schema.messageMedia.messageId, replayedIds))
      .orderBy(asc(schema.messageMedia.messageId), asc(schema.messageMedia.ordinal))
      .all()) {
      const list = media.get(m.messageId);
      if (list) list.push(m);
      else media.set(m.messageId, [m]);
    }

    const originalLogs = new Map<number, OriginalLog>();
    if (o.oracle.kind === 'logged') {
      const seqOf = new Map(rows.map((r) => [r.id, r.seq]));
      const logs = new JudgmentLogRepository(source);
      const details = new Map<string, OriginalLog>();
      for (const p of source.db
        .select({ messageId: schema.judgmentPoints.messageId, logId: schema.judgmentPoints.logId })
        .from(schema.judgmentPoints)
        .where(inArray(schema.judgmentPoints.messageId, replayedIds))
        .all()) {
        if (p.logId === null) continue;
        let log = details.get(p.logId);
        if (!log) {
          const detail = logs.getLogDetail(p.logId);
          if (!detail) throw new Error(`Judgment log ${p.logId} is missing`);
          log = { status: detail.status, answers: detail.answers };
          details.set(p.logId, log);
        }
        const seq = seqOf.get(p.messageId);
        if (seq === undefined) throw new Error(`unreachable: point of unlisted ${p.messageId}`);
        originalLogs.set(seq, log);
      }
    }

    return {
      entity,
      view,
      config,
      s0,
      replayed: rows.map((row) => ({ row, media: media.get(row.id) ?? [] })),
      originalLogs,
    };
  })();
}

function toNewMessage(row: MessageRow, view: EntityViewKey): NewMessage {
  const { pk: _pk, seq: _seq, inferredToJson: _inferred, ...rest } = row;
  // Marks come from the replay's own judgments.
  return { ...rest, groupId: view.groupId, accountId: view.accountId, inferredToJson: null };
}

function toNewMedia(m: MessageMediaRow): NewMessageMedia {
  const { messageId: _m, groupId: _g, accountId: _a, ...rest } = m;
  return rest;
}

const chimeDetailSchema = z.strictObject({
  score: z.number(),
  effective: z.number(),
  excess: z.number(),
  pauseMs: z.number(),
  stills: z.array(z.strictObject({ logId: z.string(), score: z.number(), at: z.number() })),
  newMessages: z.number().int(),
  endedAt: z.number().nullable(),
});
const questionIdsSchema = z.array(z.string());
const pointDecisionSchema = z.enum([
  'called',
  'follow',
  'follow_held',
  'chime',
  'chime_held',
  'silent',
  'covered',
]);
const chimeEndSchema = z.enum([
  'spoke',
  'abandoned',
  'upgraded',
  'superseded',
  'interrupted',
  'cancelled',
]);

/** Same-time items: judgments before what they caused. */
const KIND_RANK: Record<ReplayTimelineItem['kind'], number> = {
  point: 0,
  chime_end: 1,
  turn: 2,
  steer: 3,
};

function buildReport(
  clone: DatabaseHandle,
  p: PreparedClone,
  seqs: SeqTranslator,
  runner: ReplayTurnRunner,
  oracle: LoggedDecisionOracle | null,
): ReplayReport {
  const logs = new JudgmentLogRepository(clone);
  const details = new Map<string, ReturnType<JudgmentLogRepository['getLogDetail']>>();
  const detailOf = (logId: string) => {
    if (!details.has(logId)) details.set(logId, logs.getLogDetail(logId));
    const detail = details.get(logId);
    if (!detail) throw new Error(`Judgment log ${logId} is missing`);
    return detail;
  };

  const points = clone.db
    .select({ point: schema.judgmentPoints, seq: schema.messages.seq })
    .from(schema.judgmentPoints)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.judgmentPoints.messageId))
    .where(eq(schema.judgmentPoints.entityId, p.entity.id))
    .all();
  // `order`: the original seq for points and chime ends, the turn number otherwise; ties keep
  // the push order.
  const entries: Array<{ item: ReplayTimelineItem; order: number }> = [];
  const push = (item: ReplayTimelineItem, order: number) => entries.push({ item, order });
  const decisions: PointDecision[] = [];
  let abandoned = 0;
  for (const { point, seq } of points) {
    const original = seqs.toOriginal(seq);
    const decision = pointDecisionSchema.parse(point.decision);
    decisions.push(decision);
    const scores: Record<string, number> = {};
    const thresholds: Record<string, number> = {};
    if (point.logId !== null) {
      const detail = detailOf(point.logId);
      for (const id of questionIdsSchema.parse(JSON.parse(point.questionIdsJson))) {
        const key = seqs.questionId(id);
        const answer = detail.answers[id];
        if (answer?.type === 'noul') scores[key] = answer.probability;
        else if (answer?.type === 'score') scores[key] = answer.notLowest;
        const threshold = detail.thresholds[id];
        if (threshold) thresholds[key] = threshold.effective;
      }
    }
    push(
      {
        at: point.createdAt,
        kind: 'point',
        messageId: point.messageId,
        seq: original,
        decision,
        scores,
        thresholds,
      },
      original,
    );
    if (point.chimeEnd !== null) {
      const end = chimeEndSchema.parse(point.chimeEnd);
      if (end === 'abandoned') abandoned += 1;
      const detail =
        point.chimeDetailJson === null
          ? null
          : chimeDetailSchema.parse(JSON.parse(point.chimeDetailJson));
      push(
        {
          at: detail?.endedAt ?? point.updatedAt,
          kind: 'chime_end',
          messageId: point.messageId,
          end,
          still: point.chimeStillScore,
        },
        original,
      );
    }
  }
  runner.turns.forEach((t, i) => {
    const turn = i + 1;
    const triggerSeqs = t.triggerSeqs.map((s) => seqs.toOriginal(s));
    push({ at: t.at, kind: 'turn', turn, mode: t.mode, triggerSeqs }, turn);
  });
  for (const s of runner.steers) {
    const triggerSeqs = s.triggerSeqs.map((seq) => seqs.toOriginal(seq));
    push({ at: s.at, kind: 'steer', turn: s.turn, triggerSeqs }, s.turn);
  }
  // Array.prototype.sort is stable, so equal keys keep the push order.
  entries.sort(
    (a, b) =>
      a.item.at - b.item.at || KIND_RANK[a.item.kind] - KIND_RANK[b.item.kind] || a.order - b.order,
  );
  const timeline = entries.map((e) => e.item);

  const identity = new IdentityRepository(clone);
  const memberMessages = p.replayed.filter(
    ({ row }) => row.userId !== null && !identity.isBotUser(row.userId),
  ).length;
  const count = (d: PointDecision) => decisions.filter((x) => x === d).length;
  const per100 = (n: number) => (memberMessages === 0 ? 0 : (n * 100) / memberMessages);
  const failedRequests = clone.db
    .select({ id: schema.judgmentLogs.id })
    .from(schema.judgmentLogs)
    .where(
      and(
        eq(schema.judgmentLogs.entityId, p.entity.id),
        eq(schema.judgmentLogs.stage, 'on_message'),
        eq(schema.judgmentLogs.outcome, 'failed'),
      ),
    )
    .all().length;

  return {
    timeline,
    summary: {
      memberMessages,
      per100: {
        called: per100(count('called')),
        follow: per100(count('follow')),
        chime: per100(count('chime')),
      },
      held: { follow: count('follow_held'), chime: count('chime_held') },
      covered: count('covered'),
      abandoned,
      failedRequests,
      unanswered: sortedRecord(oracle?.unanswered ?? new Map()),
      filled: sortedRecord(oracle?.filled ?? new Map()),
    },
  };
}

async function drive(
  clone: DatabaseHandle,
  p: PreparedClone,
  o: ReplayOptions,
): Promise<ReplayReport> {
  const clock = new VirtualClock(o.from);
  const settings = overriddenSettings(clone, o, clock);
  const seqs = new SeqTranslator(p.s0);
  let oracle: LoggedDecisionOracle | null = null;
  let client: DecisionClient;
  if (o.oracle.kind === 'logged') {
    oracle = new LoggedDecisionOracle(
      seqs,
      p.originalLogs,
      o.oracle.fill?.(clone, settings) ?? null,
    );
    client = oracle;
  } else {
    client = o.oracle.client(clone, settings);
  }
  const engine = new JudgmentEngine({
    handle: clone,
    client,
    settings,
    clock,
    logger: o.logger,
    // The clone has the source's media_links, so sheets built before are found; nothing is
    // written to the live store.
    media: new StoredMediaSource(
      new MediaFiles({ handle: clone, store: o.mediaStore, settings, clock, logger: o.logger }),
      { createRenditions: false },
    ),
    descriptions: NO_DESCRIBER,
    downloads: REPLAY_DOWNLOADS,
    judgmentTuning: o.configOverrides,
  });
  // An entity the engine cannot judge runs explicit-only and writes no points.
  if (!engine.isConfigured(p.entity)) {
    throw new Error(`No usable decision step for entity ${p.entity.id}`);
  }
  const runner = new ReplayTurnRunner({
    handle: clone,
    clock,
    view: p.view,
    turnMs: o.turnMs,
    replySegments: o.replySegments,
  });
  const gateway = new Gateway({
    handle: clone,
    runner,
    media: REPLAY_DOWNLOADS,
    // Nothing is downloaded or described during a replay, so the reply wait ends at once.
    turnMedia: new TurnMediaGate({
      handle: clone,
      describer: { waiter: () => NO_DESCRIBER },
      downloads: REPLAY_DOWNLOADS,
      settings,
      clock,
      viewBuilder: new MessageViewBuilder(clone, {
        visualMatch: () => visualMatchConfig(settings.get().media),
      }),
    }),
    cards: REPLAY_CARDS,
    // The clone copies no wakeup, so nothing fires during a replay.
    wakeups: new WakeupRepository(clone),
    settings,
    logger: o.logger,
    clock,
    judgment: engine,
    judgmentTuning: o.configOverrides,
  });
  const settle = () => gateway.settled();
  const messages = new MessageRepository(clone);
  try {
    for (const { row, media } of p.replayed) {
      await clock.advanceTo(row.createdAt, settle);
      const res = messages.insertMessage(toNewMessage(row, p.view), media.map(toNewMedia));
      if (!res.inserted) throw new Error(`Message ${row.id} is already in the clone`);
      seqs.replayed.set(res.seq, row.seq);
      gateway.routeStored(row.id);
      await gateway.settled();
    }
    // Long enough for the last chime wait and the last batch to end on their own.
    await clock.advanceBy(
      Math.ceil((p.config.chimeMaxWaitSec + p.config.waitMaxSec) * 1000),
      settle,
    );
    // A turn that started late may still be running; let it finish.
    for (;;) {
      const state = gateway.getState(p.entity.id);
      if (state.phase === 'idle' && !state.judging) break;
      const next = clock.nextTimerAt();
      if (next === null) {
        throw new Error(`The replayed entity stays ${state.phase} with no timer pending`);
      }
      await clock.advanceTo(next, settle);
    }
    await gateway.whenIdle(p.entity.id);
  } finally {
    await gateway.stop();
  }
  return buildReport(clone, p, seqs, runner, oracle);
}

/**
 * Replays a time range of the entity's group through the production gateway and judgment engine
 * on a clone of the source database, with simulated turns, and reports what would have happened.
 */
export async function runReplay(o: ReplayOptions): Promise<ReplayReport> {
  validate(o);
  // A second connection rather than ATTACH: better-sqlite3 takes no URI filename there, so the
  // source could not be attached read-only.
  const source = openExistingDatabase(o.sourcePath, { readonly: true });
  let clone: DatabaseHandle | null = null;
  try {
    clone = openDatabase(o.clonePath);
    const prepared = prepareClone(source, clone, o);
    return await drive(clone, prepared, o);
  } finally {
    clone?.close();
    source.close();
    if (!o.keepDb) removeDatabaseFiles(o.clonePath);
  }
}

function fixed(value: number): string {
  return value.toFixed(1);
}

function counts(record: Record<string, number>): string {
  const entries = Object.entries(record);
  return entries.length === 0 ? '无' : entries.map(([k, v]) => `${k} ${v}`).join('，');
}

/** The summary for the terminal. */
export function formatReplaySummary(report: ReplayReport): string {
  const s = report.summary;
  const turns = report.timeline.filter((t) => t.kind === 'turn').length;
  return [
    `群友消息 ${s.memberMessages} 条，角色开口 ${turns} 轮`,
    `每百条：唤醒 ${fixed(s.per100.called)}，继续对话 ${fixed(s.per100.follow)}，插话 ${fixed(s.per100.chime)}`,
    `超出份额：继续对话 ${s.held.follow}，插话 ${s.held.chime}；已回应 ${s.covered}；插话跳过 ${s.abandoned}；判断失败 ${s.failedRequests}`,
    `原日志缺的题：${counts(s.unanswered)}；补问：${counts(s.filled)}`,
  ].join('\n');
}
