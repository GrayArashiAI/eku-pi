import {
  type AppliedOp,
  chatTypeSchema,
  type MemoryTuning,
  type PersonaMemoryConfig,
  parsePersonaCapabilities,
  parsePersonaMemoryConfig,
  type RejectedLine,
} from '@eku-pi/shared';
import { and, eq, gt } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { type EntityViewKey, MessageRepository, type MessageRow, viewOf } from '../db/messages.js';
import { personas, usageLedger } from '../db/schema.js';
import { judgmentPersonaText } from '../judgment/engine.js';
import type { JudgmentInputBuilder } from '../judgment/input.js';
import type { MessageViewBuilder, MessageViewContext } from '../messages/message-view.js';
import { type OneShotAttempt, OneShotFailedError, type OneShotLlm } from '../pi/one-shot.js';
import {
  type DecisionClient,
  DecisionFailedError,
  type DecisionScope,
} from '../providers/decision/types.js';
import type { ProviderErrorCategory } from '../providers/key-pool.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { type ApplyBatchInput, applyBatch, attemptRecords } from './apply.js';
import { type CompactionReport, compactBook } from './compact.js';
import { type ParseRules, parseExtractAnswer } from './extract-parse.js';
import { buildExtractInput, EXTRACT_EXAMPLE_CONTENTS } from './extract-prompt.js';
import { curveOf, forgetAt, hasFaded, MS_PER_DAY } from './forgetting.js';
import { GATE_QUESTION_ID, gateRequest } from './gate.js';
import { MemoryRepository, type MemorySpanRow } from './repository.js';
import { categoryOf, type MemoryBookKey, SpanCursorMovedError } from './types.js';

export interface ExtractorOptions {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
  alerts: AlertRepository;
  oneShot: OneShotLlm;
  /** null: no batch is gated. */
  decision: DecisionClient | null;
  /** Over viewBuilder, for the gate's input. */
  inputBuilder: JudgmentInputBuilder;
  viewBuilder: MessageViewBuilder;
  /** Memory numbers of a test, over every persona's own. */
  memoryTuning?: MemoryTuning;
}

export interface RunLimits {
  maxBatches: number;
  /** Ask the decision model before each extraction request. */
  gate: boolean;
  /** Compact the book after its spans even when it is within its cap. */
  forceCompact: boolean;
}

/** maxBatchesPerRun batches, gated, compacted only over the cap. */
export function productionLimits(settings: RuntimeSettings): RunLimits {
  return { maxBatches: settings.memory.maxBatchesPerRun, gate: true, forceCompact: false };
}

export interface BatchReport {
  spanId: string;
  fromSeq: number;
  toSeq: number;
  /**
   * batch_failed: the request failed in a way the same input repeats, and the span waits;
   * skipped: that happened maxFailuresPerBatch times, so the cursor moved past the batch;
   * failed: the model service failed and the run stopped; age_skipped: rows older than
   * extractMaxAgeDays when the span opened.
   */
  status:
    | 'applied'
    | 'nothing'
    | 'gated_out'
    | 'batch_failed'
    | 'skipped'
    | 'failed'
    | 'age_skipped';
  gate: number | null;
  answer: string | null;
  applied: AppliedOp[];
  rejected: RejectedLine[];
  attempts: OneShotAttempt[];
  error: string | null;
}

export interface RunReport {
  batches: BatchReport[];
  /** Cap compactions, after batches and after the spans, in order. */
  compactions: CompactionReport[];
  /** 'limit': maxBatches reached with work left; the scheduler queues the book again at the back. */
  stoppedBy: 'done' | 'failed' | 'waiting' | 'aborted' | 'limit' | 'disabled';
  /** Spans not run: no entity for the view, or no usable memory_extract step on its model group. */
  idleSpans: Array<{ spanId: string; reason: 'no_entity' | 'unconfigured' }>;
}

interface BookPersona {
  name: string;
  aliases: string[];
  judgmentRules: string;
  cfg: PersonaMemoryConfig;
}

type SpanOutcome = 'finished' | 'waiting' | 'limit' | 'failed' | 'aborted' | 'disabled';

/** What a run has done so far across its spans. */
interface RunState {
  /** Batches sent to the gate or the extraction model. */
  processed: number;
  /** Spans whose lastRunAt the run sets. */
  touched: Set<string>;
  /** The entity of the last span worked on; its model group serves the compaction after the spans. */
  entity: EntityRow | null;
}

/** The gate's probability and the decision step that answered. */
interface GateResult {
  probability: number;
  model: NonNullable<ApplyBatchInput['model']>;
}

/** Failures that come back for the same input on every retry, like an unusable answer. */
const BATCH_FAILURE_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set<ProviderErrorCategory>(
  ['invalid_request', 'content_filter', 'context_overflow'],
);

/**
 * Whether the batch itself made every attempt fail: a bad answer, a provider error that repeats
 * for this input, or a timeout while the attempt's model answered another request, which shows
 * the model was up and this input is what it could not finish. A timeout with no such answer
 * may be an outage, so like any other error it is the service's and never counts toward
 * skipping.
 */
export function isBatchFailure(
  attempts: readonly OneShotAttempt[],
  modelAnswered: (attempt: OneShotAttempt) => boolean,
): boolean {
  return (
    attempts.length > 0 &&
    attempts.every(
      (a) =>
        a.status === 'bad_answer' ||
        (a.status === 'error' &&
          a.category !== null &&
          (BATCH_FAILURE_CATEGORIES.has(a.category) ||
            (a.category === 'timeout' && modelAnswered(a)))),
    )
  );
}

/**
 * Ends the book's active entries that faded below the forget line, each dated when it crossed
 * it, with one forget log per entry. Kept entries never fade.
 */
export function forgetFadedEntries(
  repo: MemoryRepository,
  handle: DatabaseHandle,
  key: MemoryBookKey,
  cfg: PersonaMemoryConfig,
  now: number,
): void {
  const faded = repo.listActive(key).filter((e) => hasFaded(e, now, cfg));
  if (faded.length === 0) return;
  handle.db.transaction(
    (tx) => {
      for (const entry of faded) {
        const curve = curveOf(entry, cfg);
        const at = forgetAt(curve, cfg.forgetClarityThreshold);
        repo.markForgotten(tx, entry.id, at, now);
        repo.insertLog(tx, {
          key,
          entityId: null,
          detail: {
            action: 'forget',
            memoryId: entry.id,
            category: categoryOf(entry),
            halfLifeDays: curve.halfLifeDays,
            lastReviewedAt: entry.lastReviewedAt,
            forgetAt: at,
          },
          now,
        });
      }
    },
    { behavior: 'immediate' },
  );
}

/** What one batch of one span is read with. */
interface BatchContext {
  key: MemoryBookKey;
  persona: BookPersona;
  span: MemorySpanRow;
  entity: EntityRow;
  view: EntityViewKey;
  batch: MessageRow[];
  /** RunLimits.gate. */
  gate: boolean;
  signal: AbortSignal;
}

/**
 * One run over one book: the forget sweep, then each span in start order, batch by batch from
 * its cursor up to its release. Everything a run depends on is in the DB, so a run that dies
 * mid-batch repeats that batch.
 */
export class MemoryExtractor {
  private readonly repo: MemoryRepository;
  private readonly messages: MessageRepository;
  private readonly entities: EntityRepository;
  /** Model groups already alerted for having no model to extract with. */
  private readonly unconfiguredAlerted = new Set<string>();
  /** Books whose last merge request failed; the extractor lives as long as the process. */
  private readonly compactFailing = new Set<string>();

  constructor(private readonly opts: ExtractorOptions & { repo?: MemoryRepository }) {
    this.repo = opts.repo ?? new MemoryRepository(opts.handle);
    this.messages = new MessageRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
  }

  async run(key: MemoryBookKey, limits: RunLimits, signal: AbortSignal): Promise<RunReport> {
    const report: RunReport = {
      batches: [],
      compactions: [],
      stoppedBy: 'done',
      idleSpans: [],
    };
    const persona = this.loadPersona(key.personaId);
    if (persona === null) {
      report.stoppedBy = 'disabled';
      return report;
    }
    forgetFadedEntries(this.repo, this.opts.handle, key, persona.cfg, this.opts.clock.now());

    const state: RunState = { processed: 0, touched: new Set(), entity: null };
    let waiting = false;
    try {
      for (const span of this.repo.listSpans(key)) {
        const outcome = await this.runSpan(span.id, key, persona, limits, signal, report, state);
        if (outcome === 'waiting') waiting = true;
        else if (outcome === 'failed' || outcome === 'aborted' || outcome === 'disabled') {
          report.stoppedBy = outcome;
          return report;
        } else if (outcome === 'limit') {
          report.stoppedBy = 'limit';
          break;
        }
      }
      if (report.stoppedBy !== 'limit') report.stoppedBy = waiting ? 'waiting' : 'done';
      // A book can be over its cap with no batch applied: a lowered cap, remember entries.
      if (limits.forceCompact || this.overCap(key, persona.cfg)) {
        const entity = state.entity ?? this.compactionEntity(key);
        if (
          entity &&
          !(await this.compact(key, persona, entity, limits.forceCompact, signal, report))
        ) {
          report.stoppedBy = 'aborted';
        }
      }
      return report;
    } catch (err) {
      // Only a second writer moves a cursor; that batch is not written and its run ends.
      if (!(err instanceof SpanCursorMovedError)) throw err;
      this.opts.logger.error({ err, ...key }, 'Memory span cursor moved during a run');
      report.stoppedBy = 'failed';
      return report;
    } finally {
      const now = this.opts.clock.now();
      for (const id of state.touched) this.repo.setRunState(null, id, { lastRunAt: now }, now);
    }
  }

  /**
   * More active entries outside the kept ones than the cap of a book whose persona has memory
   * on: a run would compact it.
   */
  isOverCap(key: MemoryBookKey): boolean {
    const row = this.personaRow(key.personaId);
    if (!row) return false;
    if (!parsePersonaCapabilities(row.capabilitiesJson).memoryEnabled) return false;
    return this.overCap(key, this.configOf(row));
  }

  /** The book persona when its memory is on; null when it is off or the persona is gone. */
  private loadPersona(personaId: string): BookPersona | null {
    const row = this.personaRow(personaId);
    if (!row) return null;
    if (!parsePersonaCapabilities(row.capabilitiesJson).memoryEnabled) return null;
    return { ...judgmentPersonaText(row), cfg: this.configOf(row) };
  }

  private configOf(row: { memoryConfigJson: string }): PersonaMemoryConfig {
    return parsePersonaMemoryConfig(row.memoryConfigJson, this.opts.memoryTuning);
  }

  private personaRow(personaId: string) {
    return this.opts.handle.db.select().from(personas).where(eq(personas.id, personaId)).get();
  }

  private overCap(key: MemoryBookKey, cfg: PersonaMemoryConfig): boolean {
    return this.repo.countCapped(key) > cfg.maxEntriesPerNotebook;
  }

  /**
   * The entity whose model group compacts a book the run worked on no span of: the first span's
   * entity, in start order, with a usable memory_extract step. None: the compaction waits.
   */
  private compactionEntity(key: MemoryBookKey): EntityRow | null {
    for (const span of this.repo.listSpans(key)) {
      const entity = this.entities.findByView(span.accountId, span.groupId);
      if (!entity) continue;
      if (this.opts.oneShot.isConfigured(entity.modelGroupId, 'memory_extract')) return entity;
      this.alertUnconfigured(entity);
    }
    return null;
  }

  /** Compacts the book when it is over its cap, or when forced; false when the run was aborted. */
  private async compact(
    key: MemoryBookKey,
    persona: BookPersona,
    entity: EntityRow,
    force: boolean,
    signal: AbortSignal,
    report: RunReport,
  ): Promise<boolean> {
    try {
      const done = await compactBook(
        this.opts,
        key,
        entity,
        persona.cfg,
        force,
        this.compactFailing,
        signal,
      );
      if (done) report.compactions.push(done);
      return true;
    } catch (err) {
      if (signal.aborted) return false;
      throw err;
    }
  }

  private async runSpan(
    spanId: string,
    key: MemoryBookKey,
    persona: BookPersona,
    limits: RunLimits,
    signal: AbortSignal,
    report: RunReport,
    state: RunState,
  ): Promise<SpanOutcome> {
    const { cfg } = persona;
    while (true) {
      if (signal.aborted) return 'aborted';
      // The owner can switch her memory off during the run. What is released stays for later.
      if (this.loadPersona(key.personaId) === null) return 'disabled';
      // Read again each batch, so a release during the run is picked up. A group merge moves the
      // span to another book, whose own run extracts it.
      const span = this.repo.getSpan(spanId);
      if (!span || span.personaId !== key.personaId || span.groupId !== key.groupId) {
        return 'finished';
      }
      const target = span.releaseToSeq;
      if (span.extractedToSeq >= target) return 'finished';
      const now = this.opts.clock.now();
      if (span.nextAttemptAt !== null && span.nextAttemptAt > now) return 'waiting';
      const view = viewOf(span);

      const entity = this.entities.findByView(span.accountId, span.groupId);
      if (!entity) {
        report.idleSpans.push({ spanId, reason: 'no_entity' });
        return 'waiting';
      }
      if (!this.opts.oneShot.isConfigured(entity.modelGroupId, 'memory_extract')) {
        this.alertUnconfigured(entity);
        report.idleSpans.push({ spanId, reason: 'unconfigured' });
        return 'waiting';
      }
      if (state.processed >= limits.maxBatches) return 'limit';
      state.touched.add(span.id);
      state.entity = entity;

      const maxAgeDays = this.opts.settings.get().memory.extractMaxAgeDays;
      const skipped = this.skipOldRows(key, span, entity, target, maxAgeDays, now);
      if (skipped) {
        report.batches.push(skipped);
        continue;
      }
      const cursor = span.extractedToSeq;
      const batch = this.messages.listAfterInView(view, {
        afterSeq: cursor,
        toSeq: target,
        limit: cfg.extractBatchSize,
      });
      if (batch.length === 0) {
        // Only rows of other views lie between the cursor and the target.
        this.opts.handle.db.transaction(
          (tx) => this.repo.advanceCursor(tx, span.id, cursor, target, now),
          { behavior: 'immediate' },
        );
        continue;
      }
      state.processed += 1;
      const done = await this.runBatch({
        key,
        persona,
        span,
        entity,
        view,
        batch,
        gate: limits.gate,
        signal,
      });
      if (done === null) return 'aborted';
      report.batches.push(done);
      if (done.status === 'batch_failed') return 'waiting';
      if (done.status === 'failed') return 'failed';
      // The next batch is sent with the whole notebook, which stays near the cap this way.
      if (
        done.status === 'applied' &&
        !(await this.compact(key, persona, entity, false, signal, report))
      ) {
        return 'aborted';
      }
    }
  }

  /**
   * Moves the cursor past the old history of a chat that was just connected in one step, up to
   * just below the first row new enough. A row's age counts from when the span opened, or from
   * when the chat was connected again after that: whatever was said since then is read, however
   * long the chat was quiet or the model failed.
   */
  private skipOldRows(
    key: MemoryBookKey,
    span: MemorySpanRow,
    entity: EntityRow,
    target: number,
    maxAgeDays: number,
    now: number,
  ): BatchReport | null {
    if (maxAgeDays === 0) return null;
    const view = viewOf(span);
    const cursor = span.extractedToSeq;
    const firstNew = this.messages.firstCreatedSinceInView(view, {
      afterSeq: cursor,
      toSeq: target,
      sinceCreatedAt: Math.max(span.createdAt, entity.createdAt) - maxAgeDays * MS_PER_DAY,
    });
    const to = firstNew ? firstNew.seq - 1 : target;
    if (to <= cursor) return null;
    const rows = this.messages.countInView(view, { afterSeq: cursor, toSeq: to });
    const first = this.messages.listAfterInView(view, { afterSeq: cursor, toSeq: to, limit: 1 })[0];
    if (rows === 0 || !first) return null;
    this.opts.handle.db.transaction(
      (tx) => {
        this.repo.advanceCursor(tx, span.id, cursor, to, now);
        this.repo.insertLog(tx, {
          key,
          entityId: entity.id,
          detail: {
            action: 'age_skipped',
            spanId: span.id,
            fromSeq: first.seq,
            toSeq: to,
            rows,
            maxAgeDays,
          },
          status: 'skipped',
          now,
        });
      },
      { behavior: 'immediate' },
    );
    return {
      spanId: span.id,
      fromSeq: first.seq,
      toSeq: to,
      status: 'age_skipped',
      gate: null,
      answer: null,
      applied: [],
      rejected: [],
      attempts: [],
      error: null,
    };
  }

  /** The gate, the extraction request and its result; null when the run was aborted. */
  private async runBatch(c: BatchContext): Promise<BatchReport | null> {
    const { clock, settings: settingsService } = this.opts;
    const settings = settingsService.get();
    const { cfg } = c.persona;
    const first = c.batch[0];
    const last = c.batch.at(-1);
    if (!first || !last) throw new Error('An extraction batch needs at least one row');
    const cursor = c.span.extractedToSeq;
    const before = this.contextBefore(c.span, cursor, cfg.extractContextBefore);
    // Context never crosses a span boundary, so another persona's rows never read as hers.
    const after = this.messages.listAfterInView(c.view, {
      afterSeq: last.seq,
      toSeq: c.span.endSeq ?? this.messages.maxSeqInView(c.view),
      limit: cfg.extractContextAfter,
    });
    const ctx: MessageViewContext = { view: c.view, selfDisplayName: c.persona.name };
    const base = { spanId: c.span.id, fromSeq: first.seq, toSeq: last.seq };

    let gate: GateResult | null = null;
    try {
      gate = await this.askGate(c, ctx, settings, base);
    } catch (err) {
      if (c.signal.aborted) return null;
      throw err;
    }
    if (gate !== null && gate.probability < cfg.extractDecisionGate) {
      applyBatch(this.repo, this.opts.handle, {
        key: c.key,
        entityId: c.entity.id,
        cursor,
        ...base,
        beforeRows: before.length,
        afterRows: after.length,
        ops: [],
        rejected: [],
        answer: null,
        loaded: new Map(),
        gate: gate.probability,
        attempts: [],
        model: gate.model,
        cfg,
        people: new Map(),
        now: clock.now(),
      });
      return {
        ...base,
        status: 'gated_out',
        gate: gate.probability,
        answer: null,
        applied: [],
        rejected: [],
        attempts: [],
        error: null,
      };
    }
    const probability = gate?.probability ?? null;

    const input = buildExtractInput({
      persona: { name: c.persona.name },
      ctx,
      viewBuilder: this.opts.viewBuilder,
      notebook: this.repo.listActive(c.key),
      before,
      batch: c.batch,
      after,
      maxCharsPerMessage: cfg.extractMaxCharsPerMessage,
      maxOcrChars: settings.media.maxOcrChars,
      timeZone: settings.timeZone,
      handle: this.opts.handle,
    });
    const rules: ParseRules = {
      maxChars: settings.memory.entryMaxChars,
      now: clock.now(),
      forgetting: cfg,
      examples: EXTRACT_EXAMPLE_CONTENTS,
      personaName: c.persona.name,
    };
    const requestedAt = clock.now();
    try {
      const result = await this.opts.oneShot.call({
        role: 'memory_extract',
        modelGroupId: c.entity.modelGroupId,
        entityId: c.entity.id,
        groupId: c.key.groupId,
        systemPrompt: input.systemPrompt,
        userText: input.userText,
        timeoutMs: settings.memory.extractRequestTimeoutSec * 1000,
        // A wholly unusable answer throws, so the next step is tried.
        accept: (text) => {
          parseExtractAnswer(text, input, rules);
        },
        signal: c.signal,
      });
      const parsed = parseExtractAnswer(result.text, input, rules);
      const done = applyBatch(this.repo, this.opts.handle, {
        key: c.key,
        entityId: c.entity.id,
        cursor,
        ...base,
        beforeRows: before.length,
        afterRows: after.length,
        ops: parsed.ops,
        rejected: parsed.rejected,
        answer: result.text,
        loaded: input.loaded,
        gate: probability,
        attempts: result.attempts,
        model: {
          providerId: result.providerId,
          modelId: result.modelId,
          durationMs: result.durationMs,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        },
        cfg,
        people: input.people,
        now: clock.now(),
      });
      return {
        ...base,
        status: parsed.nothing ? 'nothing' : 'applied',
        gate: probability,
        answer: result.text,
        applied: done.applied,
        rejected: done.rejected,
        attempts: result.attempts,
        error: null,
      };
    } catch (err) {
      if (c.signal.aborted) return null;
      if (!(err instanceof OneShotFailedError)) throw err;
      return this.recordFailure(c, err, probability, base, requestedAt);
    }
  }

  /**
   * The gate's probability and the step that answered; null when the batch is not gated or the
   * decision request failed. The gate only saves cost, so a failed request lets the batch through.
   */
  private async askGate(
    c: BatchContext,
    ctx: MessageViewContext,
    settings: RuntimeSettings,
    base: { spanId: string; fromSeq: number; toSeq: number },
  ): Promise<GateResult | null> {
    const { decision } = this.opts;
    const scope: DecisionScope = {
      entityId: c.entity.id,
      groupId: c.entity.groupId,
      modelGroupId: c.entity.modelGroupId,
    };
    if (!c.gate || decision === null || !decision.isConfigured(scope)) return null;
    const { cfg } = c.persona;
    try {
      const result = await decision.decide(
        gateRequest(this.opts.inputBuilder, {
          persona: {
            name: c.persona.name,
            aliases: c.persona.aliases,
            judgmentRules: c.persona.judgmentRules,
          },
          chatType: chatTypeSchema.parse(c.entity.chatType),
          ctx,
          batch: c.batch,
          maxCharsPerMessage: cfg.extractMaxCharsPerMessage,
          maxOcrChars: settings.media.maxOcrChars,
          timeZone: settings.timeZone,
          now: new Date(this.opts.clock.now()),
        }),
        scope,
        c.signal,
      );
      const answer = result.answers.get(GATE_QUESTION_ID);
      if (answer?.type !== 'noul') {
        throw new Error(`The decision client answered the memory gate with ${answer?.type}`);
      }
      return {
        probability: answer.probability,
        model: {
          providerId: result.providerId,
          modelId: result.modelId,
          durationMs: result.durationMs,
          inputTokens: result.inputTokens,
          outputTokens: 0,
        },
      };
    } catch (err) {
      if (!(err instanceof DecisionFailedError)) throw err;
      this.opts.logger.warn({ ...c.key, error: err.message }, 'Memory gate request failed');
      this.repo.insertLog(null, {
        key: c.key,
        entityId: c.entity.id,
        detail: {
          action: 'gate',
          ...base,
          probability: null,
          threshold: cfg.extractDecisionGate,
          passed: true,
        },
        status: 'failed',
        error: err.message,
        now: this.opts.clock.now(),
      });
      return null;
    }
  }

  /** The newest rows of the span at or below the cursor. */
  private contextBefore(span: MemorySpanRow, cursor: number, n: number): MessageRow[] {
    if (n === 0 || cursor <= span.startAfterSeq) return [];
    const view = viewOf(span);
    const from = this.messages.seqBefore(view, cursor + 1, n);
    return this.messages.listRangeInView(view, {
      fromSeq: Math.max(from ?? 0, span.startAfterSeq + 1),
      toSeq: cursor,
    });
  }

  /**
   * Whether the attempt's provider and model answered any request, of any caller, after
   * `since`. Every answer writes a usage ledger row; a chat turn writes one even when it failed,
   * so only a row with output tokens shows the model producing text.
   */
  private modelAnsweredSince(attempt: OneShotAttempt, since: number): boolean {
    const row = this.opts.handle.db
      .select({ id: usageLedger.id })
      .from(usageLedger)
      .where(
        and(
          eq(usageLedger.providerId, attempt.providerId),
          eq(usageLedger.modelId, attempt.modelId),
          gt(usageLedger.createdAt, since),
          gt(usageLedger.outputTokens, 0),
        ),
      )
      .limit(1)
      .get();
    return row !== undefined;
  }

  /**
   * A failure the same input repeats counts against the batch, which is skipped once it reaches
   * maxFailuresPerBatch; any other failure is the service's, stops the run and never counts
   * toward a skip. Either way the span waits retryDelaySec before its next request.
   */
  private recordFailure(
    c: BatchContext,
    err: OneShotFailedError,
    gate: number | null,
    base: { spanId: string; fromSeq: number; toSeq: number },
    requestedAt: number,
  ): BatchReport {
    const { clock, handle, settings } = this.opts;
    const memory = settings.get().memory;
    const now = clock.now();
    const span = this.repo.getSpan(c.span.id);
    if (!span) throw new Error(`Span ${c.span.id} vanished during a run`);
    const attempts = [...err.attempts];
    const report: BatchReport = {
      ...base,
      status: 'failed',
      gate,
      answer: null,
      applied: [],
      rejected: [],
      attempts,
      error: err.message,
    };
    const failedLog = (kind: 'batch' | 'service', failures: number) => ({
      key: c.key,
      entityId: c.entity.id,
      detail: {
        action: 'extract_failed' as const,
        ...base,
        gate,
        kind,
        failures,
        attempts: attemptRecords(attempts),
      },
      status: 'failed' as const,
      error: err.message,
      now,
    });
    const retryAt = now + memory.retryDelaySec * 1000;

    if (isBatchFailure(attempts, (a) => this.modelAnsweredSince(a, requestedAt))) {
      const failures = span.batchFailures + 1;
      if (failures < memory.maxFailuresPerBatch) {
        handle.db.transaction(
          (tx) => {
            this.repo.setRunState(
              tx,
              span.id,
              { batchFailures: failures, nextAttemptAt: retryAt, lastError: err.message },
              now,
            );
            this.repo.insertLog(tx, failedLog('batch', failures));
          },
          { behavior: 'immediate' },
        );
        return { ...report, status: 'batch_failed' };
      }
      handle.db.transaction(
        (tx) => {
          this.repo.insertLog(tx, failedLog('batch', failures));
          this.repo.advanceCursor(tx, span.id, c.span.extractedToSeq, base.toSeq, now);
          this.repo.setRunState(
            tx,
            span.id,
            { batchFailures: 0, nextAttemptAt: null, lastError: null },
            now,
          );
          this.repo.insertLog(tx, {
            key: c.key,
            entityId: c.entity.id,
            detail: { action: 'batch_skipped', ...base, failures },
            status: 'skipped',
            now,
          });
        },
        { behavior: 'immediate' },
      );
      this.opts.alerts.record({
        code: 'MEMORY_BATCH_SKIPPED',
        severity: 'warn',
        source: `entity:${c.entity.id}`,
        title: '有一批聊天记录多次整理失败，已跳过',
        detail: { ...c.key, ...base, failures, error: err.message },
        now,
      });
      return { ...report, status: 'skipped' };
    }

    const streak = span.failureStreak + 1;
    handle.db.transaction(
      (tx) => {
        this.repo.setRunState(
          tx,
          span.id,
          { failureStreak: streak, nextAttemptAt: retryAt, lastError: err.message },
          now,
        );
        this.repo.insertLog(tx, failedLog('service', streak));
      },
      { behavior: 'immediate' },
    );
    if (streak === 1) {
      this.opts.alerts.record({
        code: 'MEMORY_EXTRACTION_FAILED',
        severity: 'warn',
        source: `entity:${c.entity.id}`,
        title: '记忆整理失败，稍后会重试',
        detail: { ...c.key, spanId: span.id, error: err.message },
        now,
      });
    }
    return report;
  }

  private alertUnconfigured(entity: EntityRow): void {
    if (this.unconfiguredAlerted.has(entity.modelGroupId)) return;
    this.unconfiguredAlerted.add(entity.modelGroupId);
    this.opts.alerts.record({
      code: 'MEMORY_EXTRACT_UNCONFIGURED',
      severity: 'warn',
      source: `entity:${entity.id}`,
      title: '没有可用的记忆整理模型，记忆不会更新',
      detail: { entityId: entity.id, modelGroupId: entity.modelGroupId },
      now: this.opts.clock.now(),
    });
  }
}
