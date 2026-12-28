import {
  type MemoryCategory,
  type MemoryEndReason,
  type MemoryLogAction,
  type MemoryLogDetail,
  type MemoryLogStatus,
  type MemoryOrigin,
  type MemoryStatus,
  memoryIdsOf,
  memoryLogDetailSchema,
} from '@eku-pi/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import type { EntityViewKey } from '../db/messages.js';
import {
  entities,
  memories,
  memoryLogEntries,
  memoryLogs,
  memorySpans,
  turnSnapshots,
} from '../db/schema.js';
import type { ReviewState } from './forgetting.js';
import {
  aboutNamesOf,
  aboutUserIdsOf,
  type MemoryBookKey,
  type MemoryEntryRow,
  SpanCursorMovedError,
  sourceMessageIdsOf,
} from './types.js';

export type Tx = Parameters<Parameters<DatabaseHandle['db']['transaction']>[0]>[0];
type Db = DatabaseHandle['db'] | Tx;

export type MemorySpanRow = typeof memorySpans.$inferSelect;

/** A new entry is always active; ids are assigned here. */
export type NewMemoryEntry = Omit<
  typeof memories.$inferInsert,
  | 'id'
  | 'category'
  | 'origin'
  | 'status'
  | 'mergedIntoId'
  | 'endedAt'
  | 'endReason'
  | 'aboutUserIdsJson'
  | 'aboutNamesJson'
  | 'sourceMessageIdsJson'
> & {
  category: MemoryCategory;
  origin: MemoryOrigin;
  aboutUserIdsJson: string;
  /** The current name of every about person, by users.id. */
  aboutNamesJson: string;
  sourceMessageIdsJson: string;
};

/** What an extraction rewrite changes on an entry. */
export type EntryRewrite = Pick<
  NewMemoryEntry,
  | 'category'
  | 'content'
  | 'aboutGroup'
  | 'aboutUserIdsJson'
  | 'aboutNamesJson'
  | 'sourceMessageIdsJson'
  | 'sourceLastMsgAt'
  | 'lastReviewedAt'
  | 'halfLifeFactor'
  | 'reviewCount'
>;

/** Distinct about ids, a name for exactly those people, distinct source ids. */
function checkEntryJson(
  row: Pick<NewMemoryEntry, 'aboutUserIdsJson' | 'aboutNamesJson' | 'sourceMessageIdsJson'>,
): void {
  const ids = aboutUserIdsOf(row);
  const named = Object.keys(aboutNamesOf(row));
  const sources = sourceMessageIdsOf(row);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate about user ids');
  if (named.length !== ids.length || !named.every((id) => ids.includes(id))) {
    throw new Error('about_names_json must name exactly the about users');
  }
  if (new Set(sources).size !== sources.length) throw new Error('Duplicate source message ids');
}

export interface NewMemoryLog {
  key: MemoryBookKey;
  entityId: string | null;
  detail: MemoryLogDetail;
  /** Default 'ok'. */
  status?: MemoryLogStatus;
  error?: string | null;
  turnId?: string | null;
  model?: { used: string; durationMs: number; inputTokens: number; outputTokens: number } | null;
  now: number;
}

/** A log row with its detail parsed. */
export type MemoryLogRow = Omit<
  typeof memoryLogs.$inferSelect,
  'action' | 'status' | 'detailJson'
> & {
  action: MemoryLogAction;
  status: MemoryLogStatus;
  detail: MemoryLogDetail;
};

/** Pages run newest first by (created_at, id); created_at never changes, so pages never shift. */
export interface PageCursor {
  createdAt: number;
  id: string;
}

export interface EntryQuery {
  key: MemoryBookKey;
  status?: MemoryStatus;
  category?: MemoryCategory;
  aboutUserId?: string;
  aboutGroup?: boolean;
  /** Substring of the content. */
  q?: string;
  before?: PageCursor;
  limit: number;
}

export interface LogQuery {
  key: MemoryBookKey;
  action?: MemoryLogAction;
  memoryId?: string;
  before?: PageCursor;
  limit: number;
}

export const PAGE_CURSOR_RE = /^(0|[1-9][0-9]{0,15}):([A-Za-z0-9_-]{1,64})$/;

export function formatPageCursor(c: PageCursor): string {
  return `${c.createdAt}:${c.id}`;
}

/** Strict "{createdAt}:{id}"; throws on anything else. */
export function parsePageCursor(text: string): PageCursor {
  const match = PAGE_CURSOR_RE.exec(text);
  if (!match?.[1] || !match[2]) throw new Error(`Invalid page cursor ${JSON.stringify(text)}`);
  return { createdAt: Number(match[1]), id: match[2] };
}

const memoryLogStatusSchema = z.enum([
  'ok',
  'failed',
  'skipped',
]) satisfies z.ZodType<MemoryLogStatus>;
const idListSchema = z.array(z.string().min(1));

function requireSeq(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${value}`);
  }
}

function requireLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`limit must be a positive integer, got ${limit}`);
  }
}

function viewSpans(view: EntityViewKey): SQL | undefined {
  return and(eq(memorySpans.groupId, view.groupId), eq(memorySpans.accountId, view.accountId));
}

function beforeCursor(
  createdAt: typeof memories.createdAt | typeof memoryLogs.createdAt,
  id: typeof memories.id | typeof memoryLogs.id,
  c: PageCursor,
): SQL | undefined {
  return or(lt(createdAt, c.createdAt), and(eq(createdAt, c.createdAt), lt(id, c.id)));
}

function parseLog(row: typeof memoryLogs.$inferSelect): MemoryLogRow {
  const { detailJson, action, status, ...rest } = row;
  const detail = memoryLogDetailSchema.parse(JSON.parse(detailJson));
  if (detail.action !== action) {
    throw new Error(`Memory log ${row.id} is ${action} but its detail is ${detail.action}`);
  }
  return { ...rest, action: detail.action, status: memoryLogStatusSchema.parse(status), detail };
}

/**
 * Spans, entries and logs of the memory books. Writes that belong to a larger unit of work take
 * the caller's transaction (null: their own).
 */
export class MemoryRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  getOpenSpan(view: EntityViewKey): MemorySpanRow | undefined {
    return this.openSpanIn(this.handle.db, view);
  }

  /**
   * The view's open span; one is opened for personaId (null: nobody reads the view) when the view
   * has none, starting after the end of the view's newest span (0 for a view without spans).
   */
  ensureOpenSpan(view: EntityViewKey, personaId: string | null, now: number): MemorySpanRow {
    return this.handle.db.transaction(
      (tx) => this.openSpanIn(tx, view) ?? this.openNewSpan(tx, view, personaId, null, now),
      { behavior: 'immediate' },
    );
  }

  /**
   * Makes personaId the reader of the view (null: nobody, while her memory is off), in one
   * transaction (the caller's, or its own). When the open span belongs to another reader, closes
   * it at atSeq (end = release = atSeq; atSeq below its release throws) and opens a span for
   * personaId with start = cursor = release = atSeq. A view without an open span gets one as
   * ensureOpenSpan opens it. Returns the closed span, or null when no span was closed.
   */
  switchPersona(
    tx: Tx | null,
    view: EntityViewKey,
    personaId: string | null,
    atSeq: number,
    now: number,
  ): MemorySpanRow | null {
    requireSeq('atSeq', atSeq);
    const write = (db: Db): MemorySpanRow | null => {
      const open = this.openSpanIn(db, view);
      if (!open) {
        this.openNewSpan(db, view, personaId, null, now);
        return null;
      }
      if (open.personaId === personaId) return null;
      if (atSeq < open.releaseToSeq) {
        throw new Error(
          `Cannot close span ${open.id} at m${atSeq}: it is released up to m${open.releaseToSeq}`,
        );
      }
      const closed = db
        .update(memorySpans)
        .set({ endSeq: atSeq, releaseToSeq: atSeq, updatedAt: now })
        .where(eq(memorySpans.id, open.id))
        .returning()
        .get();
      if (!closed) throw new Error(`Span ${open.id} vanished inside a transaction`);
      this.openNewSpan(db, view, personaId, atSeq, now);
      return closed;
    };
    if (tx) return write(tx);
    return this.handle.db.transaction((t) => write(t), { behavior: 'immediate' });
  }

  /**
   * Leaves the open span's rows after its release to nobody: the span closes where its release
   * stands, and an open span without a persona goes on from there.
   */
  closeAtRelease(spanId: string, now: number): void {
    this.handle.db.transaction(
      (tx) => {
        const { endSeq, releaseToSeq, groupId, accountId } = this.requireSpan(tx, spanId);
        if (endSeq !== null) throw new Error(`Span ${spanId} is closed`);
        tx.update(memorySpans)
          .set({ endSeq: releaseToSeq, updatedAt: now })
          .where(eq(memorySpans.id, spanId))
          .run();
        this.openNewSpan(tx, { groupId, accountId }, null, releaseToSeq, now);
      },
      { behavior: 'immediate' },
    );
  }

  /** The open spans that have a persona, or those of one persona. */
  listOpenSpans(personaId?: string): Array<MemorySpanRow & { personaId: string }> {
    return this.handle.db
      .select()
      .from(memorySpans)
      .where(
        and(
          personaId === undefined
            ? isNotNull(memorySpans.personaId)
            : eq(memorySpans.personaId, personaId),
          isNull(memorySpans.endSeq),
        ),
      )
      .all()
      .flatMap((s) => (s.personaId === null ? [] : [{ ...s, personaId: s.personaId }]));
  }

  /**
   * release_to_seq = max(old, toSeq), capped at end_seq for a closed span, in the caller's
   * transaction or its own.
   */
  raiseRelease(tx: Tx | null, spanId: string, toSeq: number, now: number): MemorySpanRow {
    requireSeq('toSeq', toSeq);
    const write = (db: Db): MemorySpanRow => {
      const span = this.requireSpan(db, spanId);
      const capped = span.endSeq === null ? toSeq : Math.min(toSeq, span.endSeq);
      if (capped <= span.releaseToSeq) return span;
      const raised = db
        .update(memorySpans)
        .set({ releaseToSeq: capped, updatedAt: now })
        .where(eq(memorySpans.id, spanId))
        .returning()
        .get();
      if (!raised) throw new Error(`Span ${spanId} vanished inside a transaction`);
      return raised;
    };
    if (tx) return write(tx);
    return this.handle.db.transaction((t) => write(t), { behavior: 'immediate' });
  }

  getSpan(spanId: string): MemorySpanRow | undefined {
    return this.handle.db.select().from(memorySpans).where(eq(memorySpans.id, spanId)).get();
  }

  /** The book's spans, of every account, ordered by start_after_seq. */
  listSpans(key: MemoryBookKey): MemorySpanRow[] {
    return this.handle.db
      .select()
      .from(memorySpans)
      .where(and(eq(memorySpans.groupId, key.groupId), eq(memorySpans.personaId, key.personaId)))
      .orderBy(asc(memorySpans.startAfterSeq), asc(memorySpans.createdAt), asc(memorySpans.id))
      .all();
  }

  /**
   * Every (group, persona) with an entity that currently uses the persona, a span or an entry,
   * so a chat has a book before anything was extracted.
   */
  listBooks(): MemoryBookKey[] {
    const db = this.handle.db;
    const books = new Map<string, MemoryBookKey>();
    const add = (groupId: string, personaId: string | null) => {
      if (personaId !== null)
        books.set(JSON.stringify([groupId, personaId]), { groupId, personaId });
    };
    for (const r of db
      .selectDistinct({ groupId: entities.groupId, personaId: entities.personaId })
      .from(entities)
      .all()) {
      add(r.groupId, r.personaId);
    }
    for (const r of db
      .selectDistinct({ groupId: memorySpans.groupId, personaId: memorySpans.personaId })
      .from(memorySpans)
      .all()) {
      add(r.groupId, r.personaId);
    }
    for (const r of db
      .selectDistinct({ groupId: memories.groupId, personaId: memories.personaId })
      .from(memories)
      .all()) {
      add(r.groupId, r.personaId);
    }
    return [...books.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, k]) => k);
  }

  /** Whether the book exists: a chat whose entity uses the persona, a span or an entry. */
  hasBook(key: MemoryBookKey): boolean {
    return this.listBooks().some((k) => k.groupId === key.groupId && k.personaId === key.personaId);
  }

  /** In the caller's transaction, or on its own. */
  setRunState(
    tx: Tx | null,
    spanId: string,
    patch: Partial<
      Pick<
        MemorySpanRow,
        'batchFailures' | 'failureStreak' | 'nextAttemptAt' | 'lastRunAt' | 'lastError'
      >
    >,
    now: number,
  ): void {
    const res = (tx ?? this.handle.db)
      .update(memorySpans)
      .set({ ...patch, updatedAt: now })
      .where(eq(memorySpans.id, spanId))
      .run();
    if (res.changes === 0) throw new Error(`Unknown span ${spanId}`);
  }

  /** Moves the cursor from → to inside the caller's transaction; throws SpanCursorMovedError. */
  advanceCursor(tx: Tx, spanId: string, from: number, to: number, now: number): void {
    requireSeq('from', from);
    requireSeq('to', to);
    if (to <= from) throw new Error(`A cursor only moves forward: m${from} → m${to}`);
    const res = tx
      .update(memorySpans)
      .set({ extractedToSeq: to, updatedAt: now })
      .where(and(eq(memorySpans.id, spanId), eq(memorySpans.extractedToSeq, from)))
      .run();
    if (res.changes === 0) {
      throw new SpanCursorMovedError(`Span ${spanId} is no longer at m${from}`);
    }
  }

  /** The book's active entries, kept ones included, oldest first. */
  listActive(key: MemoryBookKey): MemoryEntryRow[] {
    return this.handle.db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.groupId, key.groupId),
          eq(memories.personaId, key.personaId),
          eq(memories.status, 'active'),
        ),
      )
      .orderBy(asc(memories.createdAt), asc(memories.id))
      .all();
  }

  /** Active entries that count toward the book's cap: every one but the kept. */
  countCapped(key: MemoryBookKey): number {
    const row = this.handle.db
      .select({ n: count() })
      .from(memories)
      .where(
        and(
          eq(memories.groupId, key.groupId),
          eq(memories.personaId, key.personaId),
          eq(memories.status, 'active'),
          eq(memories.isKept, false),
        ),
      )
      .get();
    return row?.n ?? 0;
  }

  /** The book's active entries, and how many of them are kept. */
  countActive(key: MemoryBookKey): { active: number; kept: number } {
    const rows = this.handle.db
      .select({ isKept: memories.isKept, n: count() })
      .from(memories)
      .where(
        and(
          eq(memories.groupId, key.groupId),
          eq(memories.personaId, key.personaId),
          eq(memories.status, 'active'),
        ),
      )
      .groupBy(memories.isKept)
      .all();
    const kept = rows.find((r) => r.isKept)?.n ?? 0;
    return { active: rows.reduce((sum, r) => sum + r.n, 0), kept };
  }

  /** Entries merged into `id`, oldest first. */
  listMergedInto(id: string): MemoryEntryRow[] {
    return this.handle.db
      .select()
      .from(memories)
      .where(eq(memories.mergedIntoId, id))
      .orderBy(asc(memories.createdAt), asc(memories.id))
      .all();
  }

  /**
   * Pins or unpins an active entry in the caller's transaction; an unpinned entry's curve starts
   * again at `now`, since it was not fading while pinned. Throws unless the entry is active.
   */
  setKept(tx: Tx, id: string, isKept: boolean, now: number): MemoryEntryRow {
    const updated = tx
      .update(memories)
      .set({ isKept, ...(isKept ? {} : { lastReviewedAt: now }), updatedAt: now })
      .where(and(eq(memories.id, id), eq(memories.status, 'active')))
      .returning()
      .get();
    if (!updated) throw new Error(`Entry ${id} is not active`);
    return updated;
  }

  /** Newest first by creation, `limit` per page. */
  listEntries(q: EntryQuery): { items: MemoryEntryRow[]; nextBefore: string | null } {
    requireLimit(q.limit);
    const conds: Array<SQL | undefined> = [
      eq(memories.groupId, q.key.groupId),
      eq(memories.personaId, q.key.personaId),
    ];
    if (q.status !== undefined) conds.push(eq(memories.status, q.status));
    if (q.category !== undefined) conds.push(eq(memories.category, q.category));
    if (q.aboutGroup !== undefined) conds.push(eq(memories.aboutGroup, q.aboutGroup));
    if (q.aboutUserId !== undefined) {
      conds.push(
        sql`EXISTS (SELECT 1 FROM json_each(${memories.aboutUserIdsJson}) WHERE value = ${q.aboutUserId})`,
      );
    }
    if (q.q !== undefined) {
      const pattern = `%${q.q.replace(/[\\%_]/g, '\\$&')}%`;
      conds.push(sql`${memories.content} LIKE ${pattern} ESCAPE '\\'`);
    }
    if (q.before !== undefined) conds.push(beforeCursor(memories.createdAt, memories.id, q.before));
    const rows = this.handle.db
      .select()
      .from(memories)
      .where(and(...conds))
      .orderBy(desc(memories.createdAt), desc(memories.id))
      .limit(q.limit + 1)
      .all();
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return {
      items,
      nextBefore: rows.length > q.limit && last ? formatPageCursor(last) : null,
    };
  }

  get(id: string): MemoryEntryRow | undefined {
    return this.handle.db.select().from(memories).where(eq(memories.id, id)).get();
  }

  /**
   * Inserts an active entry. Its JSON columns are checked first: distinct about ids, a name for
   * exactly those people, distinct source ids.
   */
  insertEntry(tx: Tx | null, row: NewMemoryEntry): MemoryEntryRow {
    checkEntryJson(row);
    const inserted = (tx ?? this.handle.db)
      .insert(memories)
      .values({ ...row, id: newId('mem'), status: 'active' })
      .returning()
      .get();
    if (!inserted) throw new Error('Memory insert returned no row');
    return inserted;
  }

  /**
   * Ends active entries at `now`; a merged entry names the entry it went into. Throws unless
   * every id was active, so an entry is never ended twice.
   */
  markEnded(
    tx: Tx | null,
    ids: readonly string[],
    status: Exclude<MemoryStatus, 'active'>,
    reason: MemoryEndReason,
    now: number,
    mergedIntoId?: string,
  ): void {
    if ((status === 'merged') !== (reason === 'merged')) {
      throw new Error(`Status ${status} does not go with end reason ${reason}`);
    }
    if ((status === 'merged') !== (mergedIntoId !== undefined)) {
      throw new Error('A merged entry, and only a merged entry, names the entry it went into');
    }
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    // The throw rolls back the update, inside the caller's transaction or this one.
    const end = (db: Db) => {
      const res = db
        .update(memories)
        .set({
          status,
          endReason: reason,
          endedAt: now,
          mergedIntoId: mergedIntoId ?? null,
          updatedAt: now,
        })
        .where(and(inArray(memories.id, unique), eq(memories.status, 'active')))
        .run();
      if (res.changes !== unique.length) {
        throw new Error(`Only ${res.changes} of ${unique.length} entries were active`);
      }
    };
    if (tx) end(tx);
    else this.handle.db.transaction((t) => end(t), { behavior: 'immediate' });
  }

  /**
   * Rewrites an active entry in the caller's transaction: what it says and whom it is about,
   * its sources and its curve. The JSON columns are checked as insertEntry checks them; throws
   * unless the entry is active.
   */
  rewriteEntry(tx: Tx, id: string, patch: EntryRewrite, now: number): MemoryEntryRow {
    checkEntryJson(patch);
    const updated = tx
      .update(memories)
      .set({ ...patch, updatedAt: now })
      .where(and(eq(memories.id, id), eq(memories.status, 'active')))
      .returning()
      .get();
    if (!updated) throw new Error(`Entry ${id} is not active`);
    return updated;
  }

  /**
   * Moves an active entry's curve after it was recalled and counts the review, in the caller's
   * transaction; throws unless the entry is active.
   */
  reviewEntry(tx: Tx, id: string, reviewed: ReviewState, now: number): MemoryEntryRow {
    const updated = tx
      .update(memories)
      .set({
        lastReviewedAt: reviewed.lastReviewedAt,
        halfLifeFactor: reviewed.halfLifeFactor,
        reviewCount: sql`${memories.reviewCount} + 1`,
        updatedAt: now,
      })
      .where(and(eq(memories.id, id), eq(memories.status, 'active')))
      .returning()
      .get();
    if (!updated) throw new Error(`Entry ${id} is not active`);
    return updated;
  }

  /**
   * Ends an active entry that faded, dated when its clarity crossed the forget line rather than
   * when the sweep noticed; throws unless it was active.
   */
  markForgotten(tx: Tx, id: string, forgetAt: number, now: number): void {
    const res = tx
      .update(memories)
      .set({ status: 'forgotten', endReason: 'faded', endedAt: forgetAt, updatedAt: now })
      .where(and(eq(memories.id, id), eq(memories.status, 'active')))
      .run();
    if (res.changes !== 1) throw new Error(`Entry ${id} is not active`);
  }

  /**
   * Writes one log row with its detail checked against the shared schema, and a
   * memory_log_entries row for every memory id the detail names, in one transaction.
   */
  insertLog(tx: Tx | null, log: NewMemoryLog): void {
    const detail = memoryLogDetailSchema.parse(log.detail);
    const id = newId('mlog');
    const write = (db: Db) => {
      db.insert(memoryLogs)
        .values({
          id,
          entityId: log.entityId,
          groupId: log.key.groupId,
          personaId: log.key.personaId,
          action: detail.action,
          detailJson: JSON.stringify(detail),
          modelUsed: log.model?.used ?? null,
          durationMs: log.model?.durationMs ?? 0,
          inputTokens: log.model?.inputTokens ?? 0,
          outputTokens: log.model?.outputTokens ?? 0,
          turnId: log.turnId ?? null,
          status: log.status ?? 'ok',
          error: log.error ?? null,
          createdAt: log.now,
        })
        .run();
      const memoryIds = memoryIdsOf(detail);
      if (memoryIds.length > 0) {
        db.insert(memoryLogEntries)
          .values(memoryIds.map((memoryId) => ({ logId: id, memoryId })))
          .run();
      }
    };
    if (tx) write(tx);
    else this.handle.db.transaction((t) => write(t), { behavior: 'immediate' });
  }

  /** The book's logs, newest first; `memoryId` keeps the logs that name that entry. */
  listLogs(q: LogQuery): { items: MemoryLogRow[]; nextBefore: string | null } {
    requireLimit(q.limit);
    const db = this.handle.db;
    const conds: Array<SQL | undefined> = [
      eq(memoryLogs.groupId, q.key.groupId),
      eq(memoryLogs.personaId, q.key.personaId),
    ];
    if (q.action !== undefined) conds.push(eq(memoryLogs.action, q.action));
    if (q.memoryId !== undefined) {
      conds.push(
        inArray(
          memoryLogs.id,
          db
            .select({ id: memoryLogEntries.logId })
            .from(memoryLogEntries)
            .where(eq(memoryLogEntries.memoryId, q.memoryId)),
        ),
      );
    }
    if (q.before !== undefined)
      conds.push(beforeCursor(memoryLogs.createdAt, memoryLogs.id, q.before));
    const rows = db
      .select()
      .from(memoryLogs)
      .where(and(...conds))
      .orderBy(desc(memoryLogs.createdAt), desc(memoryLogs.id))
      .limit(q.limit + 1)
      .all();
    const items = rows.slice(0, q.limit).map(parseLog);
    const last = items.at(-1);
    return {
      items,
      nextBefore: rows.length > q.limit && last ? formatPageCursor(last) : null,
    };
  }

  /**
   * Memory ids in recalled_memory_ids_json of the entity's snapshots created at or after `since`,
   * each with the newest of those snapshots: from the start of her context on, what she can still
   * read there, and as of when.
   */
  recalledSince(entityId: string, since: number): Map<string, number> {
    const rows = this.handle.db
      .select({ json: turnSnapshots.recalledMemoryIdsJson, at: turnSnapshots.createdAt })
      .from(turnSnapshots)
      .where(and(eq(turnSnapshots.entityId, entityId), gte(turnSnapshots.createdAt, since)))
      .orderBy(asc(turnSnapshots.createdAt))
      .all();
    return new Map(
      rows.flatMap((r) => idListSchema.parse(JSON.parse(r.json)).map((id) => [id, r.at])),
    );
  }

  private openSpanIn(db: Db, view: EntityViewKey): MemorySpanRow | undefined {
    return db
      .select()
      .from(memorySpans)
      .where(and(viewSpans(view), isNull(memorySpans.endSeq)))
      .get();
  }

  /** start: the seq the span starts after; null opens it after the view's newest span end. */
  private openNewSpan(
    db: Db,
    view: EntityViewKey,
    personaId: string | null,
    start: number | null,
    now: number,
  ): MemorySpanRow {
    const from =
      start ??
      db
        .select({ end: max(memorySpans.endSeq) })
        .from(memorySpans)
        .where(viewSpans(view))
        .get()?.end ??
      0;
    const span = db
      .insert(memorySpans)
      .values({
        id: newId('msp'),
        groupId: view.groupId,
        accountId: view.accountId,
        personaId,
        startAfterSeq: from,
        endSeq: null,
        extractedToSeq: from,
        releaseToSeq: from,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    if (!span) throw new Error('Span insert returned no row');
    return span;
  }

  private requireSpan(db: Db, spanId: string): MemorySpanRow {
    const span = db.select().from(memorySpans).where(eq(memorySpans.id, spanId)).get();
    if (!span) throw new Error(`Unknown span ${spanId}`);
    return span;
  }
}
