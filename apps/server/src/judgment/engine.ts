import {
  type AlertCode,
  type AlertSeverity,
  type AnswerRecord,
  chatTypeSchema,
  type DecisionAttemptRecord,
  escapeXmlText,
  type JudgmentConfigSnapshot,
  type JudgmentStage,
  type JudgmentTuning,
  type ModelGroupOptions,
  type PaceSnapshot,
  type PersonaCapabilities,
  type PersonaJudgmentConfig,
  type PreReplyDecision,
  type PreSendDecision,
  parsePersonaAliases,
  parsePersonaCapabilities,
  parsePersonaJudgmentConfig,
  sanitizeUntrustedText,
  serializeChatMessages,
  type ThinkingLevel,
  type ThresholdRecord,
  type TriggerKind,
  type TriggerReason,
} from '@eku-pi/shared';
import { eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { newId } from '../db/ids.js';
import { MessageRepository, type MessageRow, viewOf } from '../db/messages.js';
import { personas, users } from '../db/schema.js';
import type { MediaIngestService } from '../media/types.js';
import { visualMatchConfig } from '../media/visual-match.js';
import type { RecallCandidateSource, RecallCandidates } from '../memory/candidates.js';
import {
  formatMessageId,
  MessageViewBuilder,
  type MessageViewContext,
} from '../messages/message-view.js';
import {
  assignApiKeys,
  type DecisionClient,
  DecisionFailedError,
  type DecisionResult,
  type DecisionScope,
  MAX_DECISION_QUESTIONS,
} from '../providers/decision/types.js';
import { readGroupOptions } from '../providers/role-chain.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { untilAborted } from '../util/abort.js';
import type { Clock, ClockWait } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { wakeupLabel } from '../wakeup/service.js';
import {
  evaluateOnMessage,
  evaluatePreReply,
  evaluatePreSend,
  type MessageVerdict,
  type PreSendAction,
  type PreSendIds,
  type PreSendReason,
} from './evaluate.js';
import {
  type InputImage,
  type JudgmentInput,
  JudgmentInputBuilder,
  selectJudgmentRows,
  selectWindow,
  shownPictures,
} from './input.js';
import {
  JudgmentLogRepository,
  type NewJudgmentLog,
  type NewJudgmentPoint,
} from './log-repository.js';
import type { DescriptionWaiter, JudgmentMediaSource } from './media.js';
import { loadPaceInput } from './pace-data.js';
import {
  type Cadence,
  computePace,
  effectiveMergeWindowMs,
  isInConversation,
  PACE_READ_HALF_LIVES,
} from './pacing.js';
import {
  type AddresseeCandidate,
  addresseeCandidates,
  type OnMessagePlan,
  type PlanMessage,
  planOnMessage,
  type ViewMessage,
} from './plan.js';
import { buildQuestion, ID_LIST_SEPARATOR, type PlannedQuestion } from './questions.js';

/** The stored persona cannot drive judgment: its config or aliases fail validation. */
export class JudgmentConfigError extends Error {
  override name = 'JudgmentConfigError';
}

/**
 * The judged messages need more questions than one decision request takes. Thrown before
 * anything is sent or written; `fits` of the oldest messages fit in one request (0 when the
 * oldest alone does not).
 */
export class JudgmentRequestTooLargeError extends Error {
  override name = 'JudgmentRequestTooLargeError';
  constructor(
    readonly fits: number,
    questions: number,
  ) {
    super(
      `${questions} questions exceed the ${MAX_DECISION_QUESTIONS} of one decision request; the oldest ${fits} messages fit`,
    );
  }
}

// The engine's inputs are its own minimal types, so it does not depend on the gateway's; the
// gateway's TriggerRef and PreparedSession are structurally assignable to them.

export interface JudgmentTrigger {
  messageId: string;
  seq: number;
  reason: TriggerReason;
}

/**
 * Why a message may turn out to need no reply because she has just spoken. A real @ and a quote
 * always get one, and a chime has its own still question.
 */
export const COVERABLE_REASONS: ReadonlySet<TriggerReason> = new Set(['wake', 'follow']);

/** The most of her messages a covered question names, newest first in choosing. */
const MAX_COVERING_MESSAGES = 5;

/** With the web_search tool, or by a search inside the chat model's own requests. */
export type WebSearchWay = 'tool' | 'native';

export interface ReplyTools {
  /** Tools the runtime registered, e.g. 'recall_memory'. */
  toolNames: ReadonlySet<string>;
  /** How she can search the web; null when she cannot. */
  webSearch: WebSearchWay | null;
  /** Any main step's model supports thinking. */
  thinkingSupported: boolean;
}

export interface JudgmentPersona {
  id: string;
  name: string;
  aliases: string[];
  judgmentRules: string;
  config: PersonaJudgmentConfig;
  capabilities: PersonaCapabilities;
  /** The options of the entity's model group. */
  modelOptions: ModelGroupOptions;
}

export interface JudgmentEngineOptions {
  handle: DatabaseHandle;
  client: DecisionClient;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
  media: JudgmentMediaSource;
  descriptions: DescriptionWaiter;
  downloads: Pick<MediaIngestService, 'waitForMessages'>;
  /** Long-term memory entries pre_reply asks about; without it no recall question is asked. */
  recall?: RecallCandidateSource;
  /** Judgment numbers of a replay or a test, over every persona's own. */
  judgmentTuning?: JudgmentTuning;
}

export interface OnMessageRequest {
  entity: EntityRow;
  /** Human messages, ascending. */
  messages: ReadonlyArray<{ row: MessageRow; signal: TriggerKind | null }>;
  /** The message of an active chime wait; adds the still question. */
  chime: { messageId: string; seq: number } | null;
  allowChime: boolean;
  recovered: boolean;
  runningTurnStartedAt: number | null;
  /** Runs the media wait, which a clock timer ends at the latest. */
  clockWait: ClockWait;
}

export interface OnMessageOutcome {
  /** null only when writing the log failed. */
  logId: string | null;
  verdicts: ReadonlyMap<string, MessageVerdict & { pointId: string | null }>;
  still: number | null;
  /** Message id of the one chime verdict that may start a chime wait; the others are superseded. */
  chimeChoice: string | null;
  /** By user id: the senders of the judged messages and of the chime message. */
  cadences: ReadonlyMap<string, Cadence>;
}

export interface PreReplyRequest {
  entity: EntityRow;
  turnId: string;
  triggers: readonly JudgmentTrigger[];
  toSeq: number;
  tools: ReplyTools;
}

export interface PreReplyOutcome {
  lookupHint: boolean;
  thinkingLevel: ThinkingLevel | null;
  /** Memory ids for the turn note, most relevant first. */
  recall: readonly string[];
  /** Message ids of the triggers her own messages already answered. */
  covered: readonly string[];
}

export interface PreSendRequest {
  entityId: string;
  turnId: string;
  /** Empty in a turn the wakeups alone started, until a steer adds one. */
  triggers: readonly JudgmentTrigger[];
  /**
   * The delivered wakeups a non-operator had a hand in. A planted request lives in their prompts,
   * which the chat window may no longer show, so the injection check reads them.
   */
  wakeups: ReadonlyArray<{ no: number; prompt: string }>;
  draft: {
    text: string;
    stickerDescription: string | null;
    cardTitle: string | null;
    /** A file of her workspace; the excerpt is how a text file starts. */
    file: { name: string; excerpt: string | null } | null;
    replyToSeq: number | null;
  };
  seenToSeq: number;
  checkedToSeq: number;
  /** false: only the injection question (DMs, and the call right after the last revise bounce). */
  freshCheck: boolean;
  triggeredByNonOperator: boolean;
  reviseAvailable: boolean;
}

export interface PreSendOutcome {
  action: PreSendAction;
  reason: PreSendReason;
  /** Max inbound seq covered by this check. */
  checkedToSeq: number;
  /**
   * Shown to the model on block (retracted, answered) and revise: the newest inbound rows after
   * seenToSeq, at most maxDeliveredMessages.
   */
  newMessagesXml: string | null;
  /** The older rows after seenToSeq that newMessagesXml leaves out; 0 without it. */
  newMessagesOmitted: number;
}

const judgmentRulesSchema = z.string().max(2000);
const directionSchema = z.enum(['in', 'out']);

interface Asked {
  result: DecisionResult | null;
  failure: DecisionFailedError | null;
  startedAt: number;
}

function scopeOf(entity: EntityRow): DecisionScope {
  return { entityId: entity.id, groupId: entity.groupId, modelGroupId: entity.modelGroupId };
}

function sortedTriggers(triggers: readonly JudgmentTrigger[]): JudgmentTrigger[] {
  if (triggers.length === 0) throw new Error('A reply needs at least one trigger');
  return [...triggers].sort((a, b) => a.seq - b.seq);
}

function draftElement(draft: PreSendRequest['draft']): string {
  const parts: string[] = [];
  if (draft.text.length > 0) parts.push(escapeXmlText(draft.text));
  if (draft.stickerDescription !== null) {
    parts.push(escapeXmlText(`[表情：${draft.stickerDescription}]`));
  }
  if (draft.cardTitle !== null) parts.push(escapeXmlText(`[卡片：${draft.cardTitle}]`));
  if (draft.file !== null) {
    const { name, excerpt } = draft.file;
    parts.push(escapeXmlText(excerpt === null ? `[文件：${name}]` : `[文件：${name}\n${excerpt}]`));
  }
  if (parts.length === 0) throw new Error('The draft has no text, sticker, card or file');
  const replyTo =
    draft.replyToSeq === null ? '' : ` reply_to="${formatMessageId(draft.replyToSeq)}"`;
  return `<draft${replyTo}>${parts.join(' ')}</draft>`;
}

/**
 * What a judgment input says about a persona: the name line and the first-person rules. Throws
 * JudgmentConfigError for invalid stored aliases or rules.
 */
export function judgmentPersonaText(
  row: Pick<typeof personas.$inferSelect, 'id' | 'name' | 'aliasesJson' | 'judgmentRules'>,
): { name: string; aliases: string[]; judgmentRules: string } {
  try {
    return {
      name: row.name,
      aliases: parsePersonaAliases(row.aliasesJson),
      judgmentRules: judgmentRulesSchema.parse(row.judgmentRules),
    };
  } catch (err) {
    throw new JudgmentConfigError(
      `Persona ${row.id} cannot be used for judgment: ${errorText(err)}`,
      { cause: err },
    );
  }
}

/**
 * The entity's persona as judgment reads it; throws JudgmentConfigError for an invalid stored
 * config or aliases.
 */
export function loadJudgmentPersona(
  handle: DatabaseHandle,
  entity: EntityRow,
  tuning?: JudgmentTuning,
): JudgmentPersona {
  const row = handle.db.select().from(personas).where(eq(personas.id, entity.personaId)).get();
  if (!row) throw new Error(`Persona ${entity.personaId} of entity ${entity.id} is missing`);
  const text = judgmentPersonaText(row);
  try {
    return {
      id: row.id,
      ...text,
      config: parsePersonaJudgmentConfig(row.judgmentConfigJson, tuning),
      capabilities: parsePersonaCapabilities(row.capabilitiesJson),
      modelOptions: readGroupOptions(handle, entity.modelGroupId),
    };
  } catch (err) {
    throw new JudgmentConfigError(
      `Persona ${row.id} cannot be used for judgment: ${errorText(err)}`,
      { cause: err },
    );
  }
}

/** How many of the oldest judged messages fit in one request, the still question included. */
function fittingMessages(plan: OnMessagePlan, judgedIds: readonly string[]): number {
  let total = plan.still === null ? 0 : 1;
  let fits = 0;
  for (const id of judgedIds) {
    const q = plan.perMessage.get(id);
    if (!q) throw new Error(`unreachable: ${id} has a plan`);
    total +=
      [q.wake, q.done, q.follow, q.chime].filter((x) => x !== null).length + q.addressees.length;
    if (total > MAX_DECISION_QUESTIONS) break;
    fits += 1;
  }
  return fits;
}

/** At-only groups compute no share; their snapshot keeps the pause and zeroes the rest. */
function withoutShare(snapshot: PaceSnapshot): PaceSnapshot {
  return {
    ...snapshot,
    effectivePeople: 0,
    typicalAmount: 0,
    herAmount: 0,
    ratio: 0,
    allowed: 0,
    excess: 0,
    shareOffset: 0,
  };
}

/**
 * Asks the decision model at the three moments: each judged batch of inbound messages
 * (on_message), before a reply (pre_reply) and before each send (pre_send). One request per
 * moment; every request is logged. Decision failures never throw: the failure is logged with its
 * attempts, and JUDGMENT_UNAVAILABLE is raised once per entity per failure streak. Only
 * programming errors and aborts throw.
 */
export class JudgmentEngine {
  private readonly messages: MessageRepository;
  private readonly entities: EntityRepository;
  private readonly logs: JudgmentLogRepository;
  private readonly alerts: AlertRepository;
  private readonly viewBuilder: MessageViewBuilder;
  private readonly inputBuilder: JudgmentInputBuilder;
  /** Entities whose last request failed. */
  private readonly failing = new Set<string>();

  constructor(private readonly opts: JudgmentEngineOptions) {
    this.messages = new MessageRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
    const view = { visualMatch: () => visualMatchConfig(opts.settings.get().media) };
    this.logs = new JudgmentLogRepository(opts.handle);
    this.alerts = new AlertRepository(opts.handle);
    this.viewBuilder = new MessageViewBuilder(opts.handle, view);
    this.inputBuilder = new JudgmentInputBuilder(this.viewBuilder);
  }

  /** At least one usable decision step; reads the DB, no network. */
  isConfigured(entity: EntityRow): boolean {
    return this.opts.client.isConfigured(scopeOf(entity));
  }

  /** Throws JudgmentConfigError for an invalid stored config or aliases. */
  loadPersona(entity: EntityRow): JudgmentPersona {
    return loadJudgmentPersona(this.opts.handle, entity, this.opts.judgmentTuning);
  }

  async judgeMessages(req: OnMessageRequest, signal: AbortSignal): Promise<OnMessageOutcome> {
    signal.throwIfAborted();
    const { entity } = req;
    if (entity.chatType !== 'group') throw new Error(`Entity ${entity.id} is not a group chat`);
    const judged = req.messages;
    const newest = judged[judged.length - 1]?.row;
    if (!newest) throw new Error('No messages to judge');
    const persona = this.loadPersona(entity);
    const cfg = persona.config;
    const settings = this.opts.settings.get();
    const view = viewOf(entity);
    for (const { row } of judged) {
      if (row.groupId !== view.groupId || row.accountId !== view.accountId) {
        throw new Error(`Message ${row.id} is outside the view of entity ${entity.id}`);
      }
      if (row.direction !== 'in' || row.userId === null) {
        throw new Error(`Judged message ${row.id} is not a member's message`);
      }
    }
    const judgedSeqs = judged.map((m) => m.row.seq);
    // The still question asks about the chime message, so it is shown in full like the judged
    // messages, pictures included.
    const fullRows = judged.map((m) => m.row);
    let chimeRow: MessageRow | null = null;
    if (req.chime) {
      chimeRow = this.messages.getById(req.chime.messageId) ?? null;
      if (
        chimeRow?.seq !== req.chime.seq ||
        chimeRow.groupId !== view.groupId ||
        chimeRow.accountId !== view.accountId
      ) {
        throw new Error(`Chime message m${req.chime.seq} is not ${req.chime.messageId}`);
      }
      if (!judgedSeqs.includes(chimeRow.seq)) fullRows.push(chimeRow);
    }
    const fullIds = fullRows.map((r) => r.id);

    // Downloads and descriptions settle before anything is rendered. An abort ends the wait at
    // once: stop and reset wait for this request, and must not sit out a describe call.
    const mediaWaitMs = settings.gateway.judgmentMediaWaitMs;
    const rawImages = persona.modelOptions.judgmentImageMode === 'raw_image';
    await req.clockWait(() =>
      untilAborted(
        rawImages
          ? this.opts.downloads.waitForMessages(fullIds, mediaWaitMs)
          : this.opts.descriptions.waitForDescriptions(fullIds, mediaWaitMs),
        signal,
      ),
    );
    signal.throwIfAborted();

    const { contextRows, inputRows } = selectJudgmentRows(
      this.messages,
      view,
      judgedSeqs,
      cfg.inputContextMessages,
      cfg.inConversationWindowMessages,
      req.chime ? [req.chime.seq] : [],
    );
    const ctx: MessageViewContext = { view, selfDisplayName: persona.name };
    const rendered = this.viewBuilder.build(ctx, contextRows);
    const viewMessages: ViewMessage[] = contextRows.map((row, i) => {
      const message = rendered[i];
      if (!message) throw new Error('unreachable: one rendering per row');
      return { row, message };
    });
    const indexOf = new Map(contextRows.map((r, i) => [r.id, i]));
    // Read after rendering, because the rendering decides which pictures the lines show as
    // pictures.
    const images = rawImages
      ? await this.readImages(
          fullRows.map((row) => {
            const target = viewMessages[indexOf.get(row.id) ?? -1];
            if (!target) throw new Error(`m${row.seq} is not in the read rows`);
            return target;
          }),
        )
      : [];
    signal.throwIfAborted();

    const now = this.opts.clock.now();
    const pace = computePace(
      loadPaceInput(this.opts.handle, {
        view,
        entityId: entity.id,
        upToSeq: newest.seq,
        limit: PACE_READ_HALF_LIVES * cfg.paceMemorySteps,
        now,
        runningTurnStartedAt: req.runningTurnStartedAt,
      }),
      cfg,
    );
    const atOnly = entity.isAtOnlyGroup;

    const inputStart = contextRows.length - inputRows.length;
    const inputMessages = viewMessages.slice(inputStart);
    const visible = this.visibleMembers(inputMessages);
    const multipliers = this.loadMultipliers(judged.map((m) => m.row.userId as string));
    // Cadences go to the senders of the judged messages and of the chime message.
    const senders = judged.map((m) => m.row.userId as string);
    if (chimeRow !== null && chimeRow.userId !== null) senders.push(chimeRow.userId);

    const planMessages: PlanMessage[] = judged.map(({ row, signal: kind }) => {
      const index = indexOf.get(row.id);
      const target = index === undefined ? undefined : viewMessages[index];
      if (index === undefined || !target) throw new Error(`m${row.seq} is not in the read rows`);
      const conversation = contextRows
        .slice(Math.max(0, index - cfg.inConversationWindowMessages + 1), index + 1)
        .map((r) => ({ direction: directionSchema.parse(r.direction), createdAt: r.createdAt }));
      const multiplier = multipliers.get(row.userId as string);
      if (multiplier === undefined) throw new Error(`User ${row.userId} is missing`);
      return {
        row,
        signal: kind,
        senderUid: target.message.uid,
        senderMultiplier: multiplier,
        inConversation: isInConversation(conversation, now, cfg.inConversationWindowSec),
        candidates: addresseeCandidates(
          viewMessages.slice(Math.max(0, index - cfg.inputContextMessages + 1), index + 1),
          target,
          this.quotedAuthor(row, contextRows, visible),
          target.message.mentions.flatMap((m) =>
            m.key !== 'all' && m.key !== 'self' && m.uid !== null
              ? [{ userId: m.key, uid: m.uid, name: m.displayName }]
              : [],
          ),
          new Set([...visible.values()].map((c) => c.uid)),
          cfg.addresseeCandidates,
        ),
      };
    });

    const plan = planOnMessage({
      messages: planMessages,
      personaName: persona.name,
      chimeSeq: req.chime?.seq ?? null,
      allowChime: req.allowChime,
      atOnly,
      recovered: req.recovered,
    });
    if (plan.questions.length > MAX_DECISION_QUESTIONS) {
      throw new JudgmentRequestTooLargeError(
        fittingMessages(
          plan,
          judged.map((m) => m.row.id),
        ),
        plan.questions.length,
      );
    }
    const input = this.inputBuilder.build({
      persona,
      chatType: entity.chatType,
      ctx,
      rows: inputRows,
      rendered: inputMessages.map((m) => m.message),
      fullSeqs: new Set(fullRows.map((r) => r.seq)),
      truncateChars: cfg.inputTruncateChars,
      timeZone: settings.timeZone,
      maxOcrChars: settings.media.maxOcrChars,
      now: new Date(now),
      images,
      tail: null,
    });
    const asked = await this.ask(entity, plan.questions, input, signal);
    const evaluation = evaluateOnMessage({
      plan,
      messages: planMessages,
      answers: asked.result?.answers ?? null,
      share: atOnly ? null : pace.share,
      cfg,
    });
    const snapshot = atOnly ? withoutShare(pace.snapshot) : pace.snapshot;

    const logId = newId('jlog');
    const points: NewJudgmentPoint[] = planMessages.map((pm) => {
      const v = evaluation.verdicts.get(pm.row.id);
      const q = plan.perMessage.get(pm.row.id);
      if (!v || !q) throw new Error(`unreachable: ${pm.row.id} has a verdict and a plan`);
      return {
        id: newId('jpt'),
        entityId: entity.id,
        messageId: pm.row.id,
        questionIds: [q.wake, ...q.addressees.map((a) => a.id), q.done, q.follow, q.chime].filter(
          (id): id is string => id !== null,
        ),
        signal: pm.signal,
        route: v.route,
        decision: v.decision,
        // Only one chime may start per request; the others are recorded as overtaken.
        chimeEnd:
          v.decision === 'chime' && v.messageId !== evaluation.chimeChoice ? 'superseded' : null,
        createdAt: now,
      };
    });
    const marks = new Map<string, readonly string[]>();
    if (asked.result) {
      for (const [id, v] of evaluation.verdicts) marks.set(id, v.marks);
    }
    const written = this.write(
      'on_message',
      entity.id,
      this.logRecord({
        id: logId,
        entity,
        stage: 'on_message',
        anchor: newest.id,
        turnId: null,
        questions: plan.questions,
        input,
        asked,
        thresholds: evaluation.thresholds,
        pace: snapshot,
        persona,
        decision: null,
        createdAt: now,
      }),
      (log) => this.logs.insertOnMessage(log, points, marks),
    );

    const cadences = new Map<string, Cadence>();
    for (const userId of senders) cadences.set(userId, pace.cadence(userId));

    const pointIds = new Map(points.map((p) => [p.messageId, p.id]));
    return {
      logId: written ? logId : null,
      verdicts: new Map(
        [...evaluation.verdicts].map(([id, v]) => [
          id,
          { ...v, pointId: written ? (pointIds.get(id) ?? null) : null },
        ]),
      ),
      still: evaluation.still,
      chimeChoice: evaluation.chimeChoice,
      cadences,
    };
  }

  async preReply(req: PreReplyRequest, signal: AbortSignal): Promise<PreReplyOutcome> {
    signal.throwIfAborted();
    const { entity } = req;
    const persona = this.loadPersona(entity);
    const cfg = persona.config;
    const triggers = sortedTriggers(req.triggers);
    const targets = triggers.map((t) => formatMessageId(t.seq));
    const questions: PlannedQuestion[] = [];
    const lookup = req.tools.webSearch
      ? buildQuestion({ family: 'lookup', targets }, persona.name)
      : null;
    if (lookup) questions.push(lookup);
    const levels = persona.modelOptions.thinkingChoiceLevels;
    const think =
      levels.length >= 2 && req.tools.thinkingSupported
        ? buildQuestion({ family: 'think', targets, levels }, persona.name)
        : null;
    if (think) questions.push(think);
    const recall = this.recallQuestions(req, triggers, targets, persona.name);
    questions.push(...recall.questions);
    const covered = this.coveredQuestions(req, triggers, persona);
    questions.push(...covered.questions);
    if (questions.length === 0) {
      return { lookupHint: false, thinkingLevel: null, recall: [], covered: [] };
    }

    const settings = this.opts.settings.get();
    const view = viewOf(entity);
    const seqs = triggers.map((t) => t.seq);
    const rows = selectWindow(this.messages, view, req.toSeq, cfg.inputContextMessages, [
      ...seqs,
      ...covered.ownSeqs,
    ]);
    const now = this.opts.clock.now();
    const input = this.inputBuilder.build({
      persona,
      chatType: chatTypeSchema.parse(entity.chatType),
      ctx: { view, selfDisplayName: persona.name },
      rows,
      fullSeqs: new Set(seqs),
      truncateChars: cfg.inputTruncateChars,
      timeZone: settings.timeZone,
      maxOcrChars: settings.media.maxOcrChars,
      now: new Date(now),
      images: [],
      tail: `我要回复的消息：${targets.join(ID_LIST_SEPARATOR)}。`,
    });
    const asked = await this.ask(entity, questions, input, signal);
    const evaluation = asked.result
      ? evaluatePreReply({
          answers: asked.result.answers,
          lookupId: lookup?.id ?? null,
          thinkId: think?.id ?? null,
          recall: { questionIds: recall.questionIds, maxItems: recall.maxItems },
          covered: covered.questionIds,
          cfg,
        })
      : { lookupHint: false, thinkingLevel: null, recallIds: [], coveredIds: [], thresholds: {} };
    const decision: PreReplyDecision = {
      lookupHint: evaluation.lookupHint,
      thinkingLevel: evaluation.thinkingLevel,
      recallIds: evaluation.recallIds,
      coveredIds: evaluation.coveredIds,
    };
    this.write(
      'pre_reply',
      entity.id,
      this.logRecord({
        id: newId('jlog'),
        entity,
        stage: 'pre_reply',
        anchor: triggers[triggers.length - 1]?.messageId ?? null,
        turnId: req.turnId,
        questions,
        input,
        asked,
        thresholds: evaluation.thresholds,
        pace: null,
        persona,
        decision,
        createdAt: now,
      }),
      (log) => this.logs.insertLog(log),
    );
    return {
      lookupHint: decision.lookupHint,
      thinkingLevel: decision.thinkingLevel,
      recall: decision.recallIds,
      covered: decision.coveredIds,
    };
  }

  /**
   * One covered question per trigger that may need no reply: those whose reason allows it, in a
   * group chat, when she spoke after them or up to coveredWindowSec before.
   */
  private coveredQuestions(
    req: PreReplyRequest,
    triggers: readonly JudgmentTrigger[],
    persona: JudgmentPersona,
  ): { questions: PlannedQuestion[]; questionIds: Map<string, string>; ownSeqs: number[] } {
    const questions: PlannedQuestion[] = [];
    const questionIds = new Map<string, string>();
    const ownSeqs = new Set<number>();
    const { entity } = req;
    const coverable = triggers.filter((t) => COVERABLE_REASONS.has(t.reason));
    if (entity.chatType === 'group' && coverable.length > 0) {
      const view = viewOf(entity);
      const rows = this.messages.listInViewByIds(
        view,
        coverable.map((t) => t.messageId),
      );
      const windowMs = persona.config.coveredWindowSec * 1000;
      const mine = this.messages.listOwnSince(view, {
        sinceCreatedAt: Math.min(...rows.map((r) => r.createdAt)) - windowMs,
        toSeq: req.toSeq,
      });
      for (const row of rows) {
        const own = mine
          .filter((m) => m.createdAt >= row.createdAt - windowMs)
          .slice(-MAX_COVERING_MESSAGES);
        if (own.length === 0) continue;
        const question = buildQuestion(
          {
            family: 'covered',
            m: formatMessageId(row.seq),
            own: own.map((m) => formatMessageId(m.seq)),
          },
          persona.name,
        );
        questions.push(question);
        questionIds.set(question.id, row.id);
        for (const m of own) ownSeqs.add(m.seq);
      }
    }
    return { questions, questionIds, ownSeqs: [...ownSeqs] };
  }

  /**
   * One recall question per memory candidate, by question id → memory id. A failing candidate
   * source leaves them out with an alert; the request goes on with its other questions.
   */
  private recallQuestions(
    req: PreReplyRequest,
    triggers: readonly JudgmentTrigger[],
    targets: readonly string[],
    personaName: string,
  ): { questions: PlannedQuestion[]; questionIds: Map<string, string>; maxItems: number } {
    const questions: PlannedQuestion[] = [];
    const questionIds = new Map<string, string>();
    const source = this.opts.recall;
    if (!source) return { questions, questionIds, maxItems: 0 };
    let candidates: RecallCandidates;
    try {
      candidates = source.candidatesFor({ entity: req.entity, triggers, toSeq: req.toSeq });
    } catch (err) {
      this.opts.logger.warn({ err, entityId: req.entity.id }, 'Failed to read recall candidates');
      this.alert('MEMORY_CANDIDATES_FAILED', 'warn', '读取回忆候选失败，本轮不带回忆', {
        entityId: req.entity.id,
        error: String(err),
      });
      return { questions, questionIds, maxItems: 0 };
    }
    for (const item of candidates.items) {
      const question = buildQuestion(
        { family: 'recall', memoryId: item.memoryId, text: item.text, targets: [...targets] },
        personaName,
      );
      questions.push(question);
      questionIds.set(question.id, item.memoryId);
    }
    return { questions, questionIds, maxItems: candidates.maxItems };
  }

  async preSend(req: PreSendRequest, signal: AbortSignal): Promise<PreSendOutcome> {
    signal.throwIfAborted();
    const entity = this.entities.get(req.entityId);
    if (!entity) throw new Error(`Unknown entity ${req.entityId}`);
    const persona = this.loadPersona(entity);
    const cfg = persona.config;
    const view = viewOf(entity);
    // A turn of wakeups alone replies to no message, so it has no fresh-message questions.
    if (req.triggers.length === 0 && req.freshCheck) {
      throw new Error('A reply to no message has no fresh-message check');
    }
    const triggers = req.triggers.length === 0 ? [] : sortedTriggers(req.triggers);
    const targets = triggers.map((t) => formatMessageId(t.seq));
    const maxInbound = this.messages.maxInboundSeqInView(view);
    const settings = this.opts.settings.get();
    const coveredTo = Math.max(req.seenToSeq, req.checkedToSeq);
    // A bounce shows the model every inbound row it has not seen, an earlier check's included,
    // capped like a steer; the questions ask about those no earlier check covered.
    const unseen =
      req.freshCheck && maxInbound > coveredTo
        ? this.messages.listInView(view, {
            afterSeq: req.seenToSeq,
            toSeq: maxInbound,
            limit: settings.gateway.maxDeliveredMessages,
            excludeOutbound: true,
          })
        : { rows: [], omitted: 0 };
    const freshRows = unseen.rows.filter((r) => r.seq > coveredTo);
    // Without the fresh-message check the cursor stays, so a later call still checks what
    // arrived meanwhile.
    const checkedToSeq = req.freshCheck ? Math.max(req.checkedToSeq, maxInbound) : req.checkedToSeq;

    const questions: PlannedQuestion[] = [];
    const ids: PreSendIds = {
      retracted: null,
      answered: null,
      revise: null,
      injection: null,
      injectionWakeup: null,
    };
    const fresh = freshRows.map((r) => formatMessageId(r.seq));
    const seen = formatMessageId(req.seenToSeq);
    if (freshRows.length > 0) {
      const families = req.reviseAvailable
        ? (['presend_retracted', 'presend_answered', 'presend_revise'] as const)
        : (['presend_retracted', 'presend_answered'] as const);
      for (const family of families) {
        const q = buildQuestion({ family, targets, seen, fresh }, persona.name);
        questions.push(q);
        if (family === 'presend_retracted') ids.retracted = q.id;
        else if (family === 'presend_answered') ids.answered = q.id;
        else ids.revise = q.id;
      }
    }
    // A stranger's request can reach the draft through a message it replies to or through a
    // wakeup's prompt, so each source present gets its own question. With neither (a stranger's
    // steer queued into a turn of trusted wakeups, unseen yet) the draft cannot follow one.
    if (persona.capabilities.preSendInjectionCheck && req.triggeredByNonOperator) {
      if (targets.length > 0) {
        const q = buildQuestion({ family: 'presend_injection', targets }, persona.name);
        questions.push(q);
        ids.injection = q.id;
      }
      if (req.wakeups.length > 0) {
        const q = buildQuestion(
          {
            family: 'presend_injection_wakeup',
            wakeups: req.wakeups.map((w) => wakeupLabel(w.no)),
          },
          persona.name,
        );
        questions.push(q);
        ids.injectionWakeup = q.id;
      }
    }
    if (questions.length === 0) {
      return {
        action: 'send',
        reason: null,
        checkedToSeq,
        newMessagesXml: null,
        newMessagesOmitted: 0,
      };
    }

    const freshSeqs = freshRows.map((r) => r.seq);
    const triggerSeqs = triggers.map((t) => t.seq);
    const rows = selectWindow(this.messages, view, maxInbound, cfg.inputContextMessages, [
      ...triggerSeqs,
      ...freshSeqs,
    ]);
    const ctx: MessageViewContext = { view, selfDisplayName: persona.name };
    const now = this.opts.clock.now();
    const targetsLine = `我要回复的消息：${targets.join(ID_LIST_SEPARATOR)}。`;
    const freshLine =
      fresh.length > 0
        ? `我写回复时看到 ${seen} 为止，之后的新消息：${fresh.join(ID_LIST_SEPARATOR)}。`
        : '';
    const lead = [
      ...(targets.length > 0 ? [`${targetsLine}${freshLine}`] : []),
      ...(ids.injectionWakeup === null
        ? []
        : req.wakeups.map(
            (w) =>
              `<wakeup id="w${w.no}">${escapeXmlText(sanitizeUntrustedText(w.prompt))}</wakeup>`,
          )),
    ];
    const input = this.inputBuilder.build({
      persona,
      chatType: chatTypeSchema.parse(entity.chatType),
      ctx,
      rows,
      fullSeqs: new Set([...triggerSeqs, ...freshSeqs]),
      truncateChars: cfg.inputTruncateChars,
      timeZone: settings.timeZone,
      maxOcrChars: settings.media.maxOcrChars,
      now: new Date(now),
      images: [],
      tail: [...lead, draftElement(req.draft)].join('\n'),
    });
    const asked = await this.ask(entity, questions, input, signal);
    const evaluation = asked.result
      ? evaluatePreSend({
          answers: asked.result.answers,
          ids,
          reviseAvailable: req.reviseAvailable,
          cfg,
        })
      : { action: 'send' as const, reason: null, thresholds: {} };
    // A failed check sends (fail open) and covers nothing, so the next call asks again. An
    // injection block outranks the fresh-message answers and shows the model none of those
    // messages, so it covers nothing either: the rewrite's call asks about them again.
    const covered =
      asked.result && evaluation.reason !== 'injection' ? checkedToSeq : req.checkedToSeq;
    const showFresh =
      evaluation.action === 'revise' ||
      evaluation.reason === 'retracted' ||
      evaluation.reason === 'answered';
    const newMessagesXml = showFresh
      ? serializeChatMessages(this.viewBuilder.build(ctx, unseen.rows), {
          rootTag: 'chat',
          rootNow: new Date(now),
          timeZone: settings.timeZone,
          maxOcrChars: settings.media.maxOcrChars,
          selfDisplayName: persona.name,
          fullMessageSeqs: new Set(unseen.rows.map((r) => r.seq)),
        })
      : null;
    const decision: PreSendDecision = {
      action: evaluation.action,
      reason: evaluation.reason,
      checkedToSeq: covered,
      freshSeqs,
    };
    this.write(
      'pre_send',
      entity.id,
      this.logRecord({
        id: newId('jlog'),
        entity,
        stage: 'pre_send',
        anchor: triggers[triggers.length - 1]?.messageId ?? null,
        turnId: req.turnId,
        questions,
        input,
        asked,
        thresholds: evaluation.thresholds,
        pace: null,
        persona,
        decision,
        createdAt: now,
      }),
      (log) => this.logs.insertLog(log),
    );
    return {
      action: evaluation.action,
      reason: evaluation.reason,
      checkedToSeq: covered,
      newMessagesXml,
      newMessagesOmitted: showFresh ? unseen.omitted : 0,
    };
  }

  /** One request; a DecisionFailedError becomes a failed result, an abort rethrows. */
  private async ask(
    entity: EntityRow,
    questions: readonly PlannedQuestion[],
    input: JudgmentInput,
    signal: AbortSignal,
  ): Promise<Asked> {
    const startedAt = this.opts.clock.now();
    try {
      const result = await this.opts.client.decide(
        {
          input: input.blocks,
          questions: questions.map((q) => ({ id: q.id, question: q.question })),
        },
        scopeOf(entity),
        signal,
      );
      const planned = new Set(questions.map((q) => q.id));
      for (const id of result.answers.keys()) {
        if (!planned.has(id)) throw new Error(`Decision client answered unasked question ${id}`);
      }
      this.failing.delete(entity.id);
      return { result, failure: null, startedAt };
    } catch (err) {
      signal.throwIfAborted();
      if (!(err instanceof DecisionFailedError)) throw err;
      this.opts.logger.warn({ entityId: entity.id, error: err.message }, 'Judgment request failed');
      if (!this.failing.has(entity.id)) {
        this.failing.add(entity.id);
        this.alert(
          'JUDGMENT_UNAVAILABLE',
          'warn',
          '判断请求失败，暂时只回应 @、回复和以名字开头的消息',
          {
            entityId: entity.id,
            error: err.message,
            attempts: err.attempts.length,
          },
        );
      }
      return { result: null, failure: err, startedAt };
    }
  }

  private logRecord(r: {
    id: string;
    entity: EntityRow;
    stage: JudgmentStage;
    anchor: string | null;
    turnId: string | null;
    questions: readonly PlannedQuestion[];
    input: JudgmentInput;
    asked: Asked;
    thresholds: Record<string, ThresholdRecord>;
    pace: PaceSnapshot | null;
    persona: JudgmentPersona;
    decision: PreReplyDecision | PreSendDecision | null;
    createdAt: number;
  }): NewJudgmentLog {
    const { result, failure } = r.asked;
    const idToKey = new Map(
      Object.entries(assignApiKeys(r.questions.map((q) => q.id))).map(([key, id]) => [id, key]),
    );
    const answers: Record<string, AnswerRecord> = {};
    if (result) {
      for (const q of r.questions) {
        const a = result.answers.get(q.id);
        if (!a) continue;
        answers[q.id] =
          a.type === 'noul'
            ? { type: 'noul', probability: a.probability }
            : a.type === 'score'
              ? { type: 'score', levels: [...a.levels], notLowest: a.notLowest }
              : { type: 'choice', choice: a.choice, probabilities: { ...a.probabilities } };
      }
    }
    const attempts: DecisionAttemptRecord[] = (result?.attempts ?? failure?.attempts ?? []).map(
      (a) => ({ ...a }),
    );
    const last = attempts[attempts.length - 1];
    const settings = this.opts.settings.get();
    const config: JudgmentConfigSnapshot = {
      personaName: r.persona.name,
      aliases: r.persona.aliases,
      judgmentRules: r.persona.judgmentRules,
      config: r.persona.config,
      imageMode: r.persona.modelOptions.judgmentImageMode,
      mergeWindowMs: effectiveMergeWindowMs(
        settings.gateway.judgmentMergeWindowMs,
        r.persona.config.waitMinSec * 1000,
      ),
      mediaWaitMs: settings.gateway.judgmentMediaWaitMs,
    };
    return {
      id: r.id,
      entityId: r.entity.id,
      messageId: r.anchor,
      stage: r.stage,
      turnId: r.turnId,
      providerId: result?.providerId ?? last?.providerId ?? null,
      modelId: result?.modelId ?? last?.modelId ?? null,
      serializedInput: r.input.text,
      inputMedia: r.input.media,
      questions: r.questions.map((q) => {
        const key = idToKey.get(q.id);
        if (key === undefined) throw new Error(`unreachable: ${q.id} has an API key`);
        return { id: q.id, key, params: q.params, template: q.template };
      }),
      answers,
      thresholds: r.thresholds,
      pace: r.pace,
      attempts,
      config,
      decision: r.decision,
      status: result ? 'ok' : 'failed',
      durationMs: result
        ? result.durationMs
        : Math.max(0, this.opts.clock.now() - r.asked.startedAt),
      inputTokens: result?.inputTokens ?? 0,
      error: failure?.message ?? null,
      createdAt: r.createdAt,
    };
  }

  /** Writing a log never changes behaviour: a failure is reported and the verdicts still apply. */
  private write(
    stage: JudgmentStage,
    entityId: string,
    log: NewJudgmentLog,
    insert: (log: NewJudgmentLog) => void,
  ): boolean {
    try {
      insert(log);
      return true;
    } catch (err) {
      this.opts.logger.error({ err, entityId, stage }, 'Failed to write a judgment log');
      this.alert('JUDGMENT_LOG_FAILED', 'error', '判断记录写入失败', {
        entityId,
        stage,
        error: String(err),
      });
      return false;
    }
  }

  /** The stored pictures the judged messages' lines show as pictures, in ordinal order. */
  private async readImages(messages: readonly ViewMessage[]): Promise<InputImage[]> {
    const out: InputImage[] = [];
    for (const { row, message } of messages) {
      for (const { ordinal, contentId } of shownPictures(message)) {
        // Evicted bytes read as null and the line still shows the picture as text; anything the
        // source throws is a data or programming error and fails the request.
        const image = await this.opts.media.readImage(contentId);
        if (image === null) continue;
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

  /** Members whose uid the input shows, by user id: senders of input rows and mentioned users. */
  private visibleMembers(rows: readonly ViewMessage[]): Map<string, AddresseeCandidate> {
    const out = new Map<string, AddresseeCandidate>();
    for (const { row, message } of rows) {
      if (!message.isSelf && row.userId !== null && !out.has(row.userId)) {
        out.set(row.userId, { userId: row.userId, uid: message.uid, name: message.displayName });
      }
      for (const m of message.mentions) {
        if (m.key === 'all' || m.key === 'self' || m.uid === null || out.has(m.key)) continue;
        out.set(m.key, { userId: m.key, uid: m.uid, name: m.displayName });
      }
    }
    return out;
  }

  /** The member whose message the row quotes, when the input shows them. */
  private quotedAuthor(
    row: MessageRow,
    contextRows: readonly MessageRow[],
    visible: ReadonlyMap<string, AddresseeCandidate>,
  ): AddresseeCandidate | null {
    if (row.refMessageId === null) return null;
    const quoted =
      contextRows.find((r) => r.id === row.refMessageId) ?? this.messages.getById(row.refMessageId);
    if (quoted?.direction !== 'in' || quoted.userId === null) return null;
    return visible.get(quoted.userId) ?? null;
  }

  private loadMultipliers(userIds: readonly string[]): Map<string, number> {
    const ids = [...new Set(userIds)];
    return new Map(
      this.opts.handle.db
        .select({ id: users.id, multiplier: users.decisionOddsMultiplier })
        .from(users)
        .where(inArray(users.id, ids))
        .all()
        .map((u) => [u.id, u.multiplier]),
    );
  }

  private alert(
    code: AlertCode,
    severity: AlertSeverity,
    title: string,
    detail: Record<string, unknown>,
  ): void {
    try {
      this.alerts.record({
        code,
        severity,
        source: 'judgment',
        title,
        detail,
        now: this.opts.clock.now(),
      });
    } catch (err) {
      this.opts.logger.error({ err, code }, 'Failed to record an alert');
    }
  }
}
