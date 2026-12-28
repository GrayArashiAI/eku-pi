import {
  type ChatType,
  chatTypeSchema,
  type MemoryCategory,
  type PersonaMemoryConfig,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { EntityRow } from '../db/entities.js';
import { type EntityViewKey, MessageRepository, type MessageRow, viewOf } from '../db/messages.js';
import { groupMemberProfiles } from '../db/schema.js';
import type { JudgmentTrigger } from '../judgment/engine.js';
import { parseUserShortId } from '../messages/message-view.js';
import { OneShotFailedError, type OneShotResult } from '../pi/one-shot.js';
import { aboutColumns, attemptRecords } from './apply.js';
import {
  presentPeople,
  type RecallCandidateSource,
  type RecallCandidates,
  rankCandidates,
  topicTerms,
} from './candidates.js';
import type { ExtractorOptions } from './extractor.js';
import { hasFaded, NEW_ENTRY_FACTOR, review } from './forgetting.js';
import type { RenameHint, TurnMemory } from './note.js';
import type { MemoryPersonas } from './personas.js';
import { buildRecallInput, parseRecallAnswer } from './recall.js';
import {
  loadPeople,
  memoryDate,
  memoryQuotedText,
  personOf,
  rememberedContent,
  renameHints,
  sanitizeMemoryText,
} from './render.js';
import type { MemoryRepository } from './repository.js';
import { aboutUserIdsOf, bookId, bookOf, type MemoryEntryRow } from './types.js';

export interface TurnMemoryInput {
  entity: EntityRow;
  toSeq: number;
  triggers: ReadonlyArray<{ seq: number; userId: string | null }>;
  /** pre_reply's picks, most relevant first. */
  recallIds: readonly string[];
  recallToolAvailable: boolean;
}

/** An entry as the recall tool returns it. */
export interface RecalledMemory {
  /** YYYY-MM-DD of its newest source. */
  date: string;
  /** null: about the whole chat; otherwise the people as they are named now. */
  about: Array<{ name: string; uid: string }> | null;
  /** As stored. */
  content: string;
}

export type RecallToolResult =
  | { kind: 'bad_query'; reason: 'empty' | 'too_long'; maxChars: number }
  | { kind: 'empty_book' }
  | { kind: 'failed' }
  | {
      kind: 'recalled';
      chatType: ChatType;
      /** Most useful first; empty when nothing relevant came up. */
      memories: RecalledMemory[];
      renamed: RenameHint[];
      /** The returned entries' ids. */
      memoryIds: string[];
    };

export type RememberToolResult =
  | { kind: 'unknown_uid'; uid: string }
  | { kind: 'silent'; uid: string }
  | { kind: 'empty' }
  /** maxChars: what the text may hold beside the 「…让我记下：」 prefix. */
  | { kind: 'too_long'; maxChars: number }
  | { kind: 'remembered'; memoryId: string };

/** What the recall_memory and remember tools ask of the memory service. */
export interface MemoryToolsPort {
  /** The entity's model group has a usable memory_recall step. DB only. */
  isRecallConfigured(entity: EntityRow): boolean;
  recall(
    input: { entity: EntityRow; turnId: string; seenToSeq: number; query: string },
    signal: AbortSignal,
  ): Promise<RecallToolResult>;
  remember(input: {
    entity: EntityRow;
    turnId: string;
    seenToSeq: number;
    /** The first row the turn's batch delivered; null when it delivered none. */
    deliveredFromSeq: number | null;
    uid: string;
    category: MemoryCategory;
    text: string;
  }): RememberToolResult;
}

/** Reads a book for a turn or for recall_memory, and writes what remember keeps. */
export class RecallService implements RecallCandidateSource, MemoryToolsPort {
  private readonly repo: MemoryRepository;
  private readonly personas: MemoryPersonas;
  private readonly messages: MessageRepository;
  /**
   * Books whose last recall request failed: a failure streak raises one alert, and the next
   * answered request ends it. Held in memory, so a restart may raise it once more.
   */
  private readonly recallFailing = new Set<string>();

  constructor(
    private readonly opts: Pick<
      ExtractorOptions,
      'handle' | 'settings' | 'clock' | 'logger' | 'alerts' | 'oneShot' | 'viewBuilder'
    > & { repo: MemoryRepository; personas: MemoryPersonas },
  ) {
    this.repo = opts.repo;
    this.personas = opts.personas;
    this.messages = new MessageRepository(opts.handle);
  }

  /**
   * pre_reply's recall candidates: the book's unfaded entries, without those her context still
   * holds, ranked by whom they are about and the topic of the triggers. An entry changed since it
   * came into her context counts as not held, because she reads its old text there.
   */
  candidatesFor(input: {
    entity: EntityRow;
    triggers: readonly JudgmentTrigger[];
    toSeq: number;
  }): RecallCandidates {
    const { entity } = input;
    if (!this.personas.isEnabled(entity.personaId)) return { items: [], maxItems: 0 };
    const cfg = this.personas.config(entity.personaId);
    const maxItems = cfg.proactiveRecallMaxItems;
    if (cfg.proactiveRecallCandidates === 0 || maxItems === 0) return { items: [], maxItems };
    const entries = this.repo.listActive(bookOf(entity));
    if (entries.length === 0) return { items: [], maxItems };
    const view = viewOf(entity);
    const ids = [...new Set(input.triggers.map((t) => t.messageId))];
    const triggerRows = this.messages.listInViewByIds(view, ids);
    if (triggerRows.length !== ids.length) {
      throw new Error(`A trigger row of entity ${entity.id} is not in its view`);
    }
    const people = presentPeople(this.presentWindow(view, input.toSeq, cfg), triggerRows);
    const terms = new Set(triggerRows.flatMap((r) => [...topicTerms(r.normalizedContent)]));
    const recalledAt = this.repo.recalledSince(entity.id, entity.contextStartedAt);
    const held = entries.filter((e) => (recalledAt.get(e.id) ?? -1) >= e.updatedAt);
    const ranked = rankCandidates(entries, {
      triggerSenders: new Set(people.triggerSenders),
      present: new Set(people.present),
      topicTerms: terms,
      excluded: new Set(held.map((e) => e.id)),
      now: this.opts.clock.now(),
      cfg,
    });
    // The question template quotes the text; display names stay out of every question.
    return {
      items: ranked.map((e) => ({ memoryId: e.id, text: memoryQuotedText(e.content) })),
      maxItems,
    };
  }

  turnMemory(input: TurnMemoryInput): TurnMemory | null {
    const { entity } = input;
    if (!this.personas.isEnabled(entity.personaId)) return null;
    const cfg = this.personas.config(entity.personaId);
    const { timeZone } = this.opts.settings.get();
    const now = this.opts.clock.now();
    const chatType = chatTypeSchema.parse(entity.chatType);
    const view = viewOf(entity);
    const recalled = input.recallIds
      .map((id) => {
        const row = this.repo.get(id);
        if (!row) throw new Error(`Recalled memory ${id} does not exist`);
        return row;
      })
      // Ended since pre_reply chose it (an owner delete, a merge).
      .filter((row) => row.status === 'active');

    let known: TurnMemory['known'] = null;
    let knownIds: string[] = [];
    let group = false;
    if (input.recallToolAvailable) {
      const active = this.repo.listActive(bookOf(entity)).filter((e) => !hasFaded(e, now, cfg));
      const withMemories = new Set(active.flatMap((e) => (e.aboutGroup ? [] : aboutUserIdsOf(e))));
      const { present } = presentPeople(this.presentWindow(view, input.toSeq, cfg), input.triggers);
      knownIds = present.filter((id) => withMemories.has(id)).slice(0, cfg.noteKnownPeopleMax);
      group = active.some((e) => e.aboutGroup);
    }
    const people = loadPeople(this.opts.handle, viewOf(entity), knownIds, recalled);
    if (knownIds.length > 0 || group) {
      known = {
        people: knownIds.map((id) => {
          const person = personOf(people, id);
          return { uid: person.uid, name: person.name };
        }),
        group,
      };
    }
    return {
      chatType,
      recalled: recalled.map((row) => ({
        content: row.content,
        date: memoryDate(row, timeZone),
        renamed: renameHints(row, people),
      })),
      known,
    };
  }

  isRecallConfigured(entity: EntityRow): boolean {
    return this.opts.oneShot.isConfigured(entity.modelGroupId, 'memory_recall');
  }

  /**
   * recall_memory: the memory_recall model picks entries of the book for the query, within
   * recallTimeoutSec for the whole call. Picked entries that are not kept are reviewed now.
   */
  async recall(
    input: { entity: EntityRow; turnId: string; seenToSeq: number; query: string },
    signal: AbortSignal,
  ): Promise<RecallToolResult> {
    const { entity } = input;
    const { handle, clock, settings, logger } = this.opts;
    const { memory, media, timeZone } = settings.get();
    const maxChars = memory.entryMaxChars;
    const query = sanitizeMemoryText(input.query);
    if (query.length === 0) return { kind: 'bad_query', reason: 'empty', maxChars };
    if (query.length > maxChars) return { kind: 'bad_query', reason: 'too_long', maxChars };
    const key = bookOf(entity);
    const cfg = this.personas.config(entity.personaId);
    const startedAt = clock.now();
    const notebook = this.repo.listActive(key).filter((e) => !hasFaded(e, startedAt, cfg));
    if (notebook.length === 0) return { kind: 'empty_book' };

    const view = viewOf(entity);
    const personaName = this.personas.name(entity.personaId);
    const recallInput = buildRecallInput({
      personaName,
      maxItems: cfg.recallToolMaxItems,
      ctx: { view, selfDisplayName: personaName },
      viewBuilder: this.opts.viewBuilder,
      notebook,
      recent: this.newestRows(view, input.seenToSeq, cfg.recallToolContextMessages),
      query,
      maxCharsPerMessage: cfg.extractMaxCharsPerMessage,
      maxOcrChars: media.maxOcrChars,
      timeZone,
      handle,
    });
    const valid = new Set(recallInput.numbering.keys());
    const timeoutMs = memory.recallTimeoutSec * 1000;
    const book = bookId(key);

    let result: OneShotResult;
    try {
      result = await this.opts.oneShot.call({
        role: 'memory_recall',
        modelGroupId: entity.modelGroupId,
        entityId: entity.id,
        groupId: entity.groupId,
        systemPrompt: recallInput.systemPrompt,
        userText: recallInput.userText,
        timeoutMs,
        deadlineAt: startedAt + timeoutMs,
        // A malformed answer throws, so the next step is tried.
        accept: (text) => {
          parseRecallAnswer(text, valid, cfg.recallToolMaxItems);
        },
        signal,
      });
    } catch (err) {
      if (signal.aborted || !(err instanceof OneShotFailedError)) throw err;
      const now = clock.now();
      logger.warn({ ...key, entityId: entity.id, error: err.message }, 'Memory recall failed');
      this.repo.insertLog(null, {
        key,
        entityId: entity.id,
        turnId: input.turnId,
        detail: {
          action: 'recall_tool',
          query,
          picked: [],
          answer: null,
          attempts: attemptRecords(err.attempts),
        },
        status: 'failed',
        error: err.message,
        now,
      });
      if (!this.recallFailing.has(book)) {
        this.recallFailing.add(book);
        this.opts.alerts.record({
          code: 'MEMORY_RECALL_FAILED',
          severity: 'warn',
          source: `entity:${entity.id}`,
          title: '记忆检索模型调用失败',
          detail: { ...key, entityId: entity.id, error: err.message },
          now,
        });
      }
      return { kind: 'failed' };
    }
    this.recallFailing.delete(book);

    const picked = parseRecallAnswer(result.text, valid, cfg.recallToolMaxItems).map((n) => {
      const id = recallInput.numbering.get(n);
      if (id === undefined) throw new Error(`Entry ${n} was not numbered`);
      return id;
    });
    const now = clock.now();
    const returned = handle.db.transaction(
      (tx) => {
        const rows: MemoryEntryRow[] = [];
        for (const id of picked) {
          const row = this.repo.get(id);
          // Ended while the request ran (an owner delete, a merge): nothing to return.
          if (row?.status !== 'active') continue;
          rows.push(
            row.isKept
              ? row
              : this.repo.reviewEntry(tx, id, review(row, now, cfg.reviewFactorRecall, cfg), now),
          );
        }
        this.repo.insertLog(tx, {
          key,
          entityId: entity.id,
          turnId: input.turnId,
          detail: {
            action: 'recall_tool',
            query,
            picked,
            answer: result.text,
            attempts: attemptRecords(result.attempts),
          },
          model: {
            used: `${result.providerId}/${result.modelId}`,
            durationMs: result.durationMs,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
          },
          now,
        });
        return rows;
      },
      { behavior: 'immediate' },
    );
    // Named from the rows as returned: a batch may have rewritten whom an entry is about
    // while the request ran, so the request's people need not cover them.
    const people = loadPeople(handle, viewOf(entity), [], returned);
    const renamed = new Map<string, RenameHint>();
    for (const row of returned) {
      for (const hint of renameHints(row, people)) {
        renamed.set(JSON.stringify([hint.old, hint.uid]), hint);
      }
    }
    return {
      kind: 'recalled',
      chatType: chatTypeSchema.parse(entity.chatType),
      memories: returned.map((row) => ({
        date: memoryDate(row, timeZone),
        about: row.aboutGroup
          ? null
          : aboutUserIdsOf(row).map((id) => {
              const person = personOf(people, id);
              return { name: person.name, uid: person.uid };
            }),
        content: row.content,
      })),
      renamed: [...renamed.values()],
      memoryIds: returned.map((row) => row.id),
    };
  }

  /**
   * remember: a new entry about one member, sourced from their newest message of the turn she has
   * seen, its curve starting at that message. It fades, merges and can be rewritten like an
   * extracted one.
   */
  remember(input: Parameters<MemoryToolsPort['remember']>[0]): RememberToolResult {
    const { entity } = input;
    const { handle, clock, settings } = this.opts;
    const userId = this.memberByUid(entity.groupId, input.uid);
    if (userId === null) return { kind: 'unknown_uid', uid: input.uid };
    const view = viewOf(entity);
    const source = this.messages.newestInboundFrom(view, userId, input.seenToSeq);
    // Whoever asks her to keep something has just spoken: a source older than the turn's batch
    // would date the entry to a message that asked nothing.
    if (!source || input.deliveredFromSeq === null || source.seq < input.deliveredFromSeq) {
      return { kind: 'silent', uid: input.uid };
    }
    const cfg = this.personas.config(entity.personaId);
    const now = clock.now();
    const curve = {
      category: input.category,
      lastReviewedAt: source.createdAt,
      halfLifeFactor: NEW_ENTRY_FACTOR,
    };
    // A batch can carry old rows; an entry faded when written could never be read.
    if (hasFaded({ ...curve, isKept: false }, now, cfg)) {
      return { kind: 'silent', uid: input.uid };
    }
    const text = sanitizeMemoryText(input.text);
    if (text.length === 0) return { kind: 'empty' };
    const people = loadPeople(handle, viewOf(entity), [userId], []);
    const content = rememberedContent(personOf(people, userId).name, text);
    const maxChars = settings.get().memory.entryMaxChars;
    if (content.length > maxChars) {
      return { kind: 'too_long', maxChars: Math.max(0, maxChars - (content.length - text.length)) };
    }
    const key = bookOf(entity);
    const entry = handle.db.transaction(
      (tx) => {
        const added = this.repo.insertEntry(tx, {
          groupId: key.groupId,
          personaId: key.personaId,
          content,
          ...aboutColumns({ group: false, userIds: [userId] }, people),
          sourceMessageIdsJson: JSON.stringify([source.id]),
          sourceLastMsgAt: source.createdAt,
          ...curve,
          origin: 'remember_tool',
          createdAt: now,
          updatedAt: now,
        });
        this.repo.insertLog(tx, {
          key,
          entityId: entity.id,
          turnId: input.turnId,
          detail: { action: 'remember', memoryId: added.id, sourceMessageId: source.id },
          now,
        });
        return added;
      },
      { behavior: 'immediate' },
    );
    return { kind: 'remembered', memoryId: entry.id };
  }

  /** The newest presentWindowMessages rows of the view up to toSeq, both directions. */
  private presentWindow(view: EntityViewKey, toSeq: number, cfg: PersonaMemoryConfig) {
    return this.newestRows(view, toSeq, cfg.presentWindowMessages);
  }

  /**
   * The newest n rows of the view up to toSeq, both directions, ascending. Bounded by n on both
   * reads: these run on every turn, and the view's whole history keeps growing.
   */
  private newestRows(view: EntityViewKey, toSeq: number, n: number): MessageRow[] {
    if (n === 0) return [];
    const from = this.messages.seqBefore(view, toSeq + 1, n);
    return this.messages.listRangeInView(view, { fromSeq: from, toSeq });
  }

  /** users.id of the group member with this uid; null for an unknown or malformed uid. */
  private memberByUid(groupId: string, uid: string): string | null {
    const shortId = parseUserShortId(uid);
    if (shortId === null) return null;
    const row = this.opts.handle.db
      .select({ userId: groupMemberProfiles.userId })
      .from(groupMemberProfiles)
      .where(
        and(eq(groupMemberProfiles.groupId, groupId), eq(groupMemberProfiles.shortId, shortId)),
      )
      .get();
    return row?.userId ?? null;
  }
}
