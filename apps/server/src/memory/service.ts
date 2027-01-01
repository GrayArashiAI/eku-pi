import type { ExitReason, PersonaMemoryConfig } from '@eku-pi/shared';
import { eq, inArray } from 'drizzle-orm';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { type EntityViewKey, MessageRepository, viewOf } from '../db/messages.js';
import { entities } from '../db/schema.js';
import type {
  ConversationScope,
  MemoryExtractionHook,
  MemoryExtractionRequest,
} from '../pi/hooks.js';
import type { TimerHandle } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { type ExtractorOptions, forgetFadedEntries, MemoryExtractor } from './extractor.js';
import type { TurnMemory } from './note.js';
import { OwnerEntries } from './owner-entries.js';
import { MemoryPersonas } from './personas.js';
import { seqBelowNewest } from './positions.js';
import { RecallService, type TurnMemoryInput } from './recall-service.js';
import { MemoryRepository, type MemorySpanRow } from './repository.js';
import { MemoryScheduler } from './scheduler.js';
import type { MemoryBookKey } from './types.js';

export type MemoryServiceOptions = ExtractorOptions & { repo?: MemoryRepository };

export interface GatewayMemoryPort {
  /** Backlog check after an inbound row is stored; never throws. */
  noteInbound(entity: EntityRow, seq: number): void;
  /** What memory adds to a turn; null when it is off. Throws only on a DB failure. */
  turnMemory(input: TurnMemoryInput): TurnMemory | null;
}

/** A span as the book status shows it. */
export interface SpanState {
  span: MemorySpanRow;
  /** Rows of the span above its cursor. */
  pendingRows: number;
  /** The entity of the span's view, whose model group extracts it. */
  entity: EntityRow | undefined;
}

/** Where a book stands, for the owner. */
export interface BookState {
  memoryEnabled: boolean;
  /** The group's entities that use the book's persona. */
  entities: EntityRow[];
  /** Open spans, and closed spans with rows left. */
  spans: SpanState[];
  /** A usable memory_extract or main step on an entity that extracts the book. */
  extractConfigured: boolean;
  /** A usable memory_recall or main step on an entity that uses the persona. */
  recallConfigured: boolean;
  activeCount: number;
  keptCount: number;
  cap: number;
  running: boolean;
}

/** Why 立即整理 did not queue a run. */
export type ManualRunRefusal = 'disabled' | 'unconfigured' | 'nothing';

/**
 * Releases without a context exit. The newest rows can still be in her context and stay
 * unreleased, so no batch ends in the middle of a conversation that goes on. At every other reason
 * the reported rows have left her context for good and are released whatever their age.
 */
const KEEPS_NEWEST_ROWS: ReadonlySet<ExitReason> = new Set<ExitReason>(['backlog', 'manual']);

function viewKey(view: EntityViewKey): string {
  return JSON.stringify([view.groupId, view.accountId]);
}

/**
 * Long-term memory behind the session manager's hook and the gateway: which persona reads each
 * view, how far the chat log has left her context, and the extraction runs that fill her books.
 * Positions are stored on the view's spans, so a run that never happened is caught up later.
 */
export class MemoryService implements MemoryExtractionHook, GatewayMemoryPort {
  /** What she reads from her books, and what she keeps on request. */
  readonly recall: RecallService;
  /** The owner's own changes to entries. */
  readonly owner: OwnerEntries;
  private readonly repo: MemoryRepository;
  private readonly personas: MemoryPersonas;
  private readonly messages: MessageRepository;
  private readonly scheduler: MemoryScheduler;
  /**
   * Per view, the seq below which no backlog check can release anything. Held in memory only:
   * after a restart the first check runs one count query.
   */
  private readonly recheckAtSeq = new Map<string, number>();
  private sweepTimer: TimerHandle | null = null;
  private started = false;
  private stopped = false;

  constructor(private readonly opts: MemoryServiceOptions) {
    this.repo = opts.repo ?? new MemoryRepository(opts.handle);
    this.messages = new MessageRepository(opts.handle);
    this.personas = new MemoryPersonas(opts.handle, opts.memoryTuning);
    this.recall = new RecallService({ ...opts, repo: this.repo, personas: this.personas });
    this.owner = new OwnerEntries({
      handle: opts.handle,
      settings: opts.settings,
      repo: this.repo,
    });
    this.scheduler = new MemoryScheduler({
      extractor: new MemoryExtractor({ ...opts, repo: this.repo }),
      repo: this.repo,
      settings: opts.settings,
      clock: opts.clock,
      logger: opts.logger,
    });
  }

  /**
   * Makes the session's persona the reader of the view at its newest row. A span of another
   * persona closes there, released to its end, so its book extracts it whole and the new book
   * never reads a row from before its own first session.
   */
  sessionStarting(scope: ConversationScope): void {
    const reader = this.readerOf(scope.personaId);
    const key = this.changeReader(viewOf(scope), reader, scope.entityId, 'persona_change');
    if (key !== null && this.personas.isEnabled(key.personaId)) this.requestRun(key);
  }

  /**
   * Who reads what is said in a chat of the persona: she does while her memory is on, otherwise
   * nobody. Rows said while it is off therefore never belong to her, whatever becomes of the chat
   * before it is on again.
   */
  private readerOf(personaId: string): string | null {
    return this.personas.isEnabled(personaId) ? personaId : null;
  }

  /** Makes `reader` read the view from its newest row on; returns the book whose span closed. */
  private changeReader(
    view: EntityViewKey,
    reader: string | null,
    entityId: string | null,
    reason: 'persona_change' | 'memory_off',
  ): MemoryBookKey | null {
    const now = this.opts.clock.now();
    this.recheckAtSeq.delete(viewKey(view));
    // The close and its log commit together, so no span ends without the position that ended it.
    return this.opts.handle.db.transaction(
      (tx): MemoryBookKey | null => {
        // A group merge moves an empty view's span above its rows, of which there are none.
        const releasedTo = this.repo.getOpenSpan(view)?.releaseToSeq ?? 0;
        const atSeq = Math.max(this.messages.maxSeqInView(view), releasedTo);
        const closed = this.repo.switchPersona(tx, view, reader, atSeq, now);
        // Nobody, or a deleted persona, has no book to fill.
        if (closed === null || closed.personaId === null) return null;
        const book: MemoryBookKey = { groupId: closed.groupId, personaId: closed.personaId };
        this.repo.insertLog(tx, {
          key: book,
          entityId,
          detail: {
            action: 'position',
            spanId: closed.id,
            accountId: closed.accountId,
            reason,
            leftToSeq: atSeq,
            releaseToSeq: closed.releaseToSeq,
          },
          now,
        });
        return book;
      },
      { behavior: 'immediate' },
    );
  }

  /**
   * Releases the rows that left her context on the view's open span, whatever persona the scope
   * names: a reset after a persona change but before the new persona's first session releases
   * rows of the old persona's span, which is where they belong.
   */
  extract(req: MemoryExtractionRequest): void {
    this.release(
      viewOf(req.scope),
      req.scope.personaId,
      req.scope.entityId,
      req.leftToSeq,
      req.reason,
    );
  }

  /**
   * Releases each entity's view: up to its newest row after an account switch, which drops every
   * session of the moved chats, and below the rows that can still be in her context for 立即整理.
   */
  releaseForEntities(entityIds: readonly string[], reason: 'account_switch' | 'manual'): void {
    if (entityIds.length === 0) return;
    const rows = this.opts.handle.db
      .select()
      .from(entities)
      .where(inArray(entities.id, [...entityIds]))
      .all();
    if (rows.length !== new Set(entityIds).size) {
      const found = new Set(rows.map((r) => r.id));
      throw new Error(`Unknown entity ${entityIds.find((id) => !found.has(id))}`);
    }
    for (const entity of rows) {
      const view = viewOf(entity);
      this.release(view, entity.personaId, entity.id, this.messages.maxSeqInView(view), reason);
    }
  }

  /**
   * After the owner switched the persona's memory. Her spans close when it goes off, so what was
   * said until then is still read once it is back; what is said while it is off is never read, as
   * the page promises. A chat given to another persona may still have the span of the one before,
   * see personaAssigned: whichever of the two goes off, the chat's own persona decides who reads
   * on.
   */
  memorySwitched(personaId: string, enabled: boolean): void {
    const views = this.opts.handle.db
      .select()
      .from(entities)
      .where(eq(entities.personaId, personaId))
      .all()
      .map(viewOf);
    if (!enabled) {
      const now = this.opts.clock.now();
      for (const view of views) {
        // A chat she has not answered yet has no span, but was hers to read until now.
        const open = this.repo.ensureOpenSpan(view, personaId, now);
        const reason = open.personaId === personaId ? 'memory_off' : 'persona_change';
        const key = this.changeReader(view, null, null, reason);
        if (key !== null && this.personas.isEnabled(key.personaId)) this.requestRun(key);
      }
      const entityRepo = new EntityRepository(this.opts.handle);
      for (const { groupId, accountId } of this.repo.listOpenSpans(personaId)) {
        const entity = entityRepo.findByView(accountId, groupId);
        const reader = entity ? this.readerOf(entity.personaId) : null;
        this.changeReader({ groupId, accountId }, reader, null, 'memory_off');
      }
      return;
    }
    for (const view of views) this.takeBack(view, personaId);
    // Also her books in chats that have another persona by now.
    for (const key of this.repo.listBooks()) {
      if (key.personaId === personaId) this.scheduler.requestIfReleased(key);
    }
  }

  /** Lets the persona read a view on that nobody read; another persona's span is left alone. */
  private takeBack(view: EntityViewKey, personaId: string): void {
    const open = this.repo.ensureOpenSpan(view, null, this.opts.clock.now());
    if (open.personaId === null) this.changeReader(view, personaId, null, 'persona_change');
  }

  /**
   * After an entity was created or given another persona. With her memory off nobody reads the
   * chat from now on; with it on she takes over a chat nobody read. The span of another persona
   * whose memory is on goes on until the new one's first session, see sessionStarting.
   */
  personaAssigned(entityId: string): void {
    const entity = new EntityRepository(this.opts.handle).get(entityId);
    if (!entity) throw new Error(`Entity ${entityId} not found`);
    const view = viewOf(entity);
    if (this.personas.isEnabled(entity.personaId)) {
      if (this.repo.getOpenSpan(view)) this.takeBack(view, entity.personaId);
      return;
    }
    this.repo.ensureOpenSpan(view, null, this.opts.clock.now());
    const key = this.changeReader(view, null, entityId, 'persona_change');
    if (key !== null && this.personas.isEnabled(key.personaId)) this.requestRun(key);
  }

  /**
   * Brings the readers in line with the memory switches. They differ after a crash right behind a
   * change. When the change was is not known then, so everything after the release is left. A chat
   * that fails is reported and does not keep the server from starting.
   */
  private alignReaders(): void {
    const personaOf = new Map(
      this.opts.handle.db
        .select()
        .from(entities)
        .all()
        .map((e) => [viewKey(viewOf(e)), e.personaId]),
    );
    const align = (view: EntityViewKey, run: () => void) => {
      try {
        run();
      } catch (err) {
        const { groupId, accountId } = view;
        this.opts.logger.error({ err, groupId, accountId }, 'Memory reader not aligned');
        this.opts.alerts.record({
          code: 'MEMORY_POSITION_FAILED',
          severity: 'warn',
          source: 'memory',
          title: '记录记忆整理位置失败',
          detail: { groupId, accountId, error: errorText(err) },
          now: this.opts.clock.now(),
        });
      }
    };
    for (const span of this.repo.listOpenSpans()) {
      align(span, () => {
        const current = personaOf.get(viewKey(span)) ?? span.personaId;
        if (!this.personas.isEnabled(span.personaId) || !this.personas.isEnabled(current)) {
          this.repo.closeAtRelease(span.id, this.opts.clock.now());
        }
      });
    }
    for (const entity of this.opts.handle.db.select().from(entities).all()) {
      const view = viewOf(entity);
      align(view, () => {
        if (this.personas.isEnabled(entity.personaId) && this.repo.getOpenSpan(view)) {
          this.takeBack(view, entity.personaId);
        }
      });
    }
  }

  turnMemory(input: TurnMemoryInput): TurnMemory | null {
    return this.recall.turnMemory(input);
  }

  /**
   * Releases the view's open span below the newest keepRecentUnextracted rows once more than
   * backlogMessages rows above every position she reached pile up beyond those: rows of a chat
   * she is not called for would otherwise never leave a context and never be read.
   */
  noteInbound(entity: EntityRow, seq: number): void {
    try {
      this.checkBacklog(entity, seq);
    } catch (err) {
      this.opts.logger.error({ err, entityId: entity.id, seq }, 'Memory backlog check failed');
    }
  }

  /** Asks for an extraction run of the book; the scheduler queues it once. */
  requestRun(key: MemoryBookKey): void {
    this.scheduler.request(key);
  }

  isRunning(key: MemoryBookKey): boolean {
    return this.scheduler.isRunning(key);
  }

  /**
   * Runs `fn` with no extraction run of the group's books in progress: a group merge moves their
   * spans and entries to other books, which a run under the old key must not go on with.
   */
  async quiesceGroup<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.scheduler.quiesceGroup(groupId, fn);
    } finally {
      // fn may have moved the rows and spans these seqs were counted from.
      this.recheckAtSeq.clear();
    }
  }

  /**
   * Requests every book of the group whose persona has memory on and that has released rows
   * waiting: spans a group merge moved in can be released as far as their view goes already.
   */
  requestReleased(groupId: string): void {
    for (const key of this.repo.listBooks()) {
      if (key.groupId !== groupId || !this.personas.isEnabled(key.personaId)) continue;
      this.scheduler.requestIfReleased(key);
    }
  }

  /** Resolves once no extraction run is queued or running. */
  whenIdle(): Promise<void> {
    return this.scheduler.whenIdle();
  }

  isExtractConfigured(entity: EntityRow): boolean {
    return this.opts.oneShot.isConfigured(entity.modelGroupId, 'memory_extract');
  }

  /** The book's spans, counts and configuration as the owner sees them. DB only. */
  bookState(key: MemoryBookKey): BookState {
    const entityRepo = new EntityRepository(this.opts.handle);
    const users = entityRepo.listByGroup(key.groupId).filter((e) => e.personaId === key.personaId);
    const spans: SpanState[] = [];
    for (const span of this.repo.listSpans(key)) {
      const view = viewOf(span);
      const toSeq = span.endSeq ?? this.messages.maxSeqInView(view);
      const pendingRows =
        toSeq > span.extractedToSeq
          ? this.messages.countInView(view, { afterSeq: span.extractedToSeq, toSeq })
          : 0;
      if (span.endSeq !== null && pendingRows === 0) continue;
      spans.push({
        span,
        pendingRows,
        entity: entityRepo.findByView(span.accountId, span.groupId),
      });
    }
    // A closed span is extracted on its view's entity, whatever persona that entity uses now.
    const extractors = new Map<string, EntityRow>();
    for (const e of [...users, ...spans.flatMap((s) => (s.entity ? [s.entity] : []))]) {
      extractors.set(e.id, e);
    }
    const counts = this.repo.countActive(key);
    return {
      memoryEnabled: this.personas.isEnabled(key.personaId),
      entities: users,
      spans,
      extractConfigured: [...extractors.values()].some((e) => this.isExtractConfigured(e)),
      recallConfigured: users.some((e) => this.recall.isRecallConfigured(e)),
      activeCount: counts.active,
      keptCount: counts.kept,
      cap: this.personas.config(key.personaId).maxEntriesPerNotebook,
      running: this.scheduler.isRunning(key),
    };
  }

  /**
   * 立即整理: releases the view of every entity of the group that uses the persona, except the
   * rows that can still be in her context, clears the retry wait of the book's spans and
   * requests a run of the book.
   * Refused when memory is off, when no entity that would extract it has a memory_extract model,
   * or when after the release no span has rows a run would extract now.
   */
  runNow(key: MemoryBookKey): ManualRunRefusal | null {
    const state = this.bookState(key);
    if (!state.memoryEnabled) return 'disabled';
    if (state.entities.length === 0 && !state.spans.some((s) => s.pendingRows > 0)) {
      return 'nothing';
    }
    if (!state.extractConfigured) return 'unconfigured';
    this.releaseForEntities(
      state.entities.map((e) => e.id),
      'manual',
    );
    const spans = this.repo.listSpans(key);
    if (!spans.some((span) => this.hasRowsToExtract(span))) return 'nothing';
    // The owner asks for a run now, so a span waiting to retry a failed request goes at once; a
    // run that fails again sets a new wait. A run starts on a later tick, so one the release
    // already queued reads the cleared wait too.
    const now = this.opts.clock.now();
    this.opts.handle.db.transaction(
      (tx) => {
        for (const span of spans) {
          if (span.nextAttemptAt !== null) {
            this.repo.setRunState(tx, span.id, { nextAttemptAt: null }, now);
          }
        }
      },
      { behavior: 'immediate' },
    );
    this.requestRun(key);
    return null;
  }

  /**
   * Whether a run would extract rows of the span now, whatever its retry wait: rows of its view
   * between its cursor and its release, and an entity on that view with a usable memory_extract
   * step to read them.
   */
  private hasRowsToExtract(span: MemorySpanRow): boolean {
    const target = span.releaseToSeq;
    if (span.extractedToSeq >= target) return false;
    const entity = new EntityRepository(this.opts.handle).findByView(span.accountId, span.groupId);
    if (!entity || !this.isExtractConfigured(entity)) return false;
    const view = viewOf(span);
    return this.messages.countInView(view, { afterSeq: span.extractedToSeq, toSeq: target }) > 0;
  }

  /** Requests the books left with work by the last process, then sweeps the books periodically. */
  start(): void {
    if (this.stopped || this.started) throw new Error('The memory service starts once');
    this.started = true;
    this.alignReaders();
    this.scheduler.recoverOnStart();
    this.scheduleSweep();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.sweepTimer?.cancel();
    this.sweepTimer = null;
    await this.scheduler.stop();
  }

  /**
   * For every book whose persona has memory on: ends its faded entries and requests a run when
   * released rows wait for one, which also picks up spans that waited for an entity, a
   * memory_extract step or memory to be turned on. A failing book is skipped.
   */
  private sweepBooks(): void {
    const now = this.opts.clock.now();
    const configs = new Map<string, PersonaMemoryConfig | null>();
    for (const key of this.repo.listBooks()) {
      try {
        let cfg = configs.get(key.personaId);
        if (cfg === undefined) {
          cfg = this.personas.isEnabled(key.personaId) ? this.personas.config(key.personaId) : null;
          configs.set(key.personaId, cfg);
        }
        if (cfg === null) continue;
        forgetFadedEntries(this.repo, this.opts.handle, key, cfg, now);
        this.scheduler.requestIfReleased(key);
      } catch (err) {
        this.opts.logger.error({ err, ...key }, 'Failed to sweep a memory book');
      }
    }
  }

  private scheduleSweep(): void {
    const minutes = this.opts.settings.get().memory.forgetSweepIntervalMin;
    this.sweepTimer = this.opts.clock.setTimeout(() => {
      this.sweepTimer = null;
      if (this.stopped) return;
      try {
        this.sweepBooks();
      } catch (err) {
        this.opts.logger.error({ err }, 'Memory sweep failed');
      }
      this.scheduleSweep();
    }, minutes * 60_000);
  }

  private checkBacklog(entity: EntityRow, seq: number): void {
    const view = viewOf(entity);
    const id = viewKey(view);
    const recheck = this.recheckAtSeq.get(id);
    if (recheck !== undefined && recheck > seq) return;
    const now = this.opts.clock.now();
    const span = this.repo.ensureOpenSpan(view, this.readerOf(entity.personaId), now);
    const personaId = span.personaId;
    if (personaId === null || !this.personas.isEnabled(personaId)) return;
    const cfg = this.personas.config(personaId);
    const base = Math.max(span.extractedToSeq, span.releaseToSeq, entity.lastDeliveredSeq ?? 0);
    const need = cfg.backlogMessages + cfg.keepRecentUnextracted;
    // Seq differences bound the row count from above, so no query runs below the bound.
    if (seq - base < need) {
      this.recheckAtSeq.set(id, base + need);
      return;
    }
    const n = this.messages.countInView(view, { afterSeq: base, toSeq: seq });
    if (n < need) {
      this.recheckAtSeq.set(id, seq + (need - n));
      return;
    }
    this.recheckAtSeq.delete(id);
    this.release(view, personaId, entity.id, seq, 'backlog');
  }

  /**
   * Raises the open span's release with its position log in one transaction, then requests a run
   * when it rose. A run reads everything up to the release, so what must wait is held back here.
   * Does nothing while nobody reads the view.
   */
  private release(
    view: EntityViewKey,
    personaId: string,
    entityId: string,
    leftToSeq: number,
    reason: ExitReason,
  ): void {
    const now = this.opts.clock.now();
    const span = this.repo.ensureOpenSpan(view, this.readerOf(personaId), now);
    const spanPersona = span.personaId;
    if (spanPersona === null || !this.personas.isEnabled(spanPersona)) return;
    const key: MemoryBookKey = { groupId: span.groupId, personaId: spanPersona };
    const toSeq = KEEPS_NEWEST_ROWS.has(reason)
      ? Math.min(
          leftToSeq,
          seqBelowNewest(
            this.messages,
            view,
            this.personas.config(spanPersona).keepRecentUnextracted,
          ),
        )
      : leftToSeq;
    // The release and its log commit together: a release without its log would hide the
    // position for good, since a later report at or below it changes nothing.
    const rose = this.opts.handle.db.transaction(
      (tx) => {
        const raised = this.repo.raiseRelease(tx, span.id, toSeq, now);
        if (raised.releaseToSeq <= span.releaseToSeq) return false;
        this.repo.insertLog(tx, {
          key,
          entityId,
          detail: {
            action: 'position',
            spanId: span.id,
            accountId: span.accountId,
            reason,
            leftToSeq,
            releaseToSeq: raised.releaseToSeq,
          },
          now,
        });
        return true;
      },
      { behavior: 'immediate' },
    );
    if (rose) this.requestRun(key);
  }
}
