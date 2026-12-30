import { MENTION_TOKEN_RE, type TriggerKind } from '@eku-pi/shared';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { MessageContent, QuotedContent } from '../adapters/platform.js';
import type { DatabaseHandle } from './database.js';
import { groups, messageMedia, messages, turnSnapshots } from './schema.js';

/** The rows an entity sees: its group, as observed by its account. */
export interface EntityViewKey {
  groupId: string;
  accountId: string;
}

export function viewOf(row: EntityViewKey): EntityViewKey {
  return { groupId: row.groupId, accountId: row.accountId };
}

export type MessageRow = typeof messages.$inferSelect;
export type MessageMediaRow = typeof messageMedia.$inferSelect;
export type NewMessage = Omit<typeof messages.$inferInsert, 'pk' | 'seq'> & {
  groupId: string;
  accountId: string;
};
export type NewMessageMedia = Omit<
  typeof messageMedia.$inferInsert,
  'messageId' | 'groupId' | 'accountId'
>;
export type InsertMessageResult =
  | { inserted: true; id: string; seq: number }
  | { inserted: false; id: string; seq: number; existing: MessageRow };

export interface PassiveReplyToken {
  messageId: string;
  platformMsgId: string;
  msgSeq: number;
}

export interface AcquirePassiveTokenInput {
  view: EntityViewKey;
  triggerMessageId: string | null;
  triggerUserId: string | null;
  allowAnySender: boolean;
  now: number;
}

export interface ChatSearchParams {
  view: EntityViewKey;
  query?: string;
  userId?: string;
  /** Only what the bot said. */
  own?: boolean;
  fromTime?: number;
  toTime?: number;
  /** Only rows older than this one, neighbours of a hit included. */
  beforeSeq?: number;
  limit: number;
}

export interface ChatsSearchParams {
  /** Where to look: what the turns of an entity sent, and all from one message of its chat on. */
  chats: ReadonlyArray<EntityViewKey & { entityId: string; fromSeq: number | null }>;
  query: string;
  /** Only rows stored before this one. */
  beforePk?: number;
  limit: number;
}

/** Whether the content still has a file is for MediaFiles.locate to say. */
export type MediaPrefixResolution =
  | { kind: 'found'; contentId: string }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; count: number };

export function viewWhere(view: EntityViewKey): SQL {
  const where = and(eq(messages.groupId, view.groupId), eq(messages.accountId, view.accountId));
  if (!where) throw new Error('unreachable: and() of two conditions');
  return where;
}

/** A search finds the user ids in the mention tokens too, which nobody reads. */
function saysInMentionsOnly(text: string, query: string): boolean {
  const says = (words: string) => words.toLowerCase().includes(query.toLowerCase());
  // A voice message is found by its transcript, which `text` lacks.
  return says(text) && !says(text.replace(MENTION_TOKEN_RE, '\n'));
}

/** The fewest rows a search in a view reads at a time. */
const SEARCH_PAGE_ROWS = 50;

/** How far back a message is looked for by what it says. */
const CONTENT_SEARCH_ROWS = 2000;

/** The words alone: a quote gives its message without the mentions and with other spacing. */
function wordsOf(text: string): string {
  return text.replace(MENTION_TOKEN_RE, '').replace(/\s+/g, '');
}

function requireNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${value}`);
  }
}

export class MessageRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * IMMEDIATE transaction (a savepoint when the caller already holds one): dedupe on
   * (account_id, platform_msg_id) first, then bump groups.last_message_seq and insert the message
   * and its media rows. A duplicate inserts nothing and consumes no seq.
   */
  insertMessage(row: NewMessage, media: readonly NewMessageMedia[]): InsertMessageResult {
    return this.handle.db.transaction(
      (tx): InsertMessageResult => {
        if (row.platformMsgId !== undefined && row.platformMsgId !== null) {
          const existing = tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.accountId, row.accountId),
                eq(messages.platformMsgId, row.platformMsgId),
              ),
            )
            .get();
          if (existing) {
            return { inserted: false, id: existing.id, seq: existing.seq, existing };
          }
        }
        const bumped = tx
          .update(groups)
          .set({ lastMessageSeq: sql`${groups.lastMessageSeq} + 1` })
          .where(eq(groups.id, row.groupId))
          .returning({ seq: groups.lastMessageSeq })
          .get();
        if (!bumped) {
          throw new Error(`Unknown group ${row.groupId}`);
        }
        tx.insert(messages)
          .values({ ...row, seq: bumped.seq })
          .run();
        if (media.length > 0) {
          tx.insert(messageMedia)
            .values(
              media.map((m) => ({
                ...m,
                messageId: row.id,
                groupId: row.groupId,
                accountId: row.accountId,
              })),
            )
            .run();
        }
        return { inserted: true, id: row.id, seq: bumped.seq };
      },
      { behavior: 'immediate' },
    );
  }

  /** Duplicate-push update: writes is_at_bot and trigger_kind as computed by the gateway. */
  updateTriggerState(
    messageId: string,
    patch: { isAtBot: boolean; triggerKind: TriggerKind | null },
  ): void {
    const res = this.handle.db
      .update(messages)
      .set({ isAtBot: patch.isAtBot, triggerKind: patch.triggerKind })
      .where(eq(messages.id, messageId))
      .run();
    if (res.changes === 0) throw new Error(`Unknown message ${messageId}`);
  }

  getById(id: string): MessageRow | undefined {
    return this.handle.db.select().from(messages).where(eq(messages.id, id)).get();
  }

  findInViewBySeq(view: EntityViewKey, seq: number): MessageRow | undefined {
    return this.handle.db
      .select()
      .from(messages)
      .where(and(viewWhere(view), eq(messages.seq, seq)))
      .get();
  }

  findInViewByMsgIdx(view: EntityViewKey, msgIdx: string): MessageRow | undefined {
    return this.handle.db
      .select()
      .from(messages)
      .where(and(viewWhere(view), eq(messages.msgIdx, msgIdx)))
      .orderBy(desc(messages.seq))
      .limit(1)
      .get();
  }

  /** Who wrote the messages of the view whose index has that text at that place. */
  findAuthorInView(
    view: EntityViewKey,
    mark: { at: number; text: string },
  ): Pick<MessageRow, 'direction' | 'userId'> | undefined {
    return this.handle.db
      .select({ direction: messages.direction, userId: messages.userId })
      .from(messages)
      .where(
        and(
          viewWhere(view),
          sql`substr(${messages.msgIdx}, ${mark.at + 1}, ${mark.text.length}) = ${mark.text}`,
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(1)
      .get();
  }

  /** The recent rows that say what the quoted message says, newest first. */
  listInViewByContent(view: EntityViewKey, quoted: QuotedContent): MessageRow[] {
    const words = wordsOf(quoted.text);
    const ids = this.handle.db
      .select({ id: messages.id, text: messages.normalizedContent })
      .from(messages)
      .where(viewWhere(view))
      .orderBy(desc(messages.seq))
      .limit(CONTENT_SEARCH_ROWS)
      .all()
      .filter((row) => wordsOf(row.text) === words)
      .map((row) => row.id);
    const found = this.withContent(view, ids, quoted).reverse();
    if (quoted.quotes === undefined) return found;
    const replies = found.filter((row) => row.refMsgIdx !== null);
    if (quoted.quotes === null) return replies;
    const targets = replies.flatMap((row) => row.refMessageId ?? []);
    const fitting = this.withContent(view, targets, quoted.quotes).map((row) => row.id);
    // Whatever a reply quotes that is not in the view may be the right one too.
    return replies.filter((row) => row.refMessageId === null || fitting.includes(row.refMessageId));
  }

  /** Those of the rows with the same words and attachments, oldest first. */
  private withContent(
    view: EntityViewKey,
    ids: readonly string[],
    content: MessageContent,
  ): MessageRow[] {
    const words = wordsOf(content.text);
    const media = this.listMedia(ids);
    return this.listInViewByIds(view, ids).filter((row) => {
      const own = media.get(row.id) ?? [];
      return (
        wordsOf(row.normalizedContent) === words &&
        own.length === content.attachments.length &&
        content.attachments.every(({ label, contentId }) =>
          // What she sent herself has no file name of the platform as its label.
          own.some((m) => m.label === label || (contentId !== null && m.contentId === contentId)),
        )
      );
    });
  }

  /** 0 when the view is empty. */
  maxSeqInView(view: EntityViewKey): number {
    const row = this.handle.db
      .select({ max: sql<number | null>`max(${messages.seq})` })
      .from(messages)
      .where(viewWhere(view))
      .get();
    return row?.max ?? 0;
  }

  /** Inbound rows only; 0 when there are none. */
  maxInboundSeqInView(view: EntityViewKey): number {
    const row = this.handle.db
      .select({ max: sql<number | null>`max(${messages.seq})` })
      .from(messages)
      .where(and(viewWhere(view), eq(messages.direction, 'in')))
      .get();
    return row?.max ?? 0;
  }

  /**
   * Rows with afterSeq < seq <= toSeq (no lower bound when afterSeq is null), without outbound
   * rows when excludeOutbound. Returns the newest `limit` rows in ascending seq order and the
   * number of matching rows left out.
   */
  listInView(
    view: EntityViewKey,
    q: { afterSeq: number | null; toSeq: number; limit: number; excludeOutbound: boolean },
  ): { rows: MessageRow[]; omitted: number } {
    requireNonNegativeInt('limit', q.limit);
    const conds: SQL[] = [viewWhere(view), lte(messages.seq, q.toSeq)];
    if (q.afterSeq !== null) conds.push(gt(messages.seq, q.afterSeq));
    if (q.excludeOutbound) conds.push(eq(messages.direction, 'in'));
    const where = and(...conds);
    const total =
      this.handle.db.select({ n: sql<number>`count(*)` }).from(messages).where(where).get()?.n ?? 0;
    const rows = this.handle.db
      .select()
      .from(messages)
      .where(where)
      .orderBy(desc(messages.seq))
      .limit(q.limit)
      .all()
      .reverse();
    return { rows, omitted: total - rows.length };
  }

  /**
   * The text of the newest `limit` outbound rows up to toSeq that have any, ascending, without
   * the mentions.
   */
  recentOutboundTexts(view: EntityViewKey, q: { toSeq: number; limit: number }): string[] {
    requireNonNegativeInt('limit', q.limit);
    return this.handle.db
      .select({ text: messages.normalizedContent })
      .from(messages)
      .where(
        and(
          viewWhere(view),
          lte(messages.seq, q.toSeq),
          eq(messages.direction, 'out'),
          ne(messages.normalizedContent, ''),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(q.limit)
      .all()
      .map((r) => r.text.replace(MENTION_TOKEN_RE, '').trim())
      .reverse();
  }

  /** The bot's own rows up to toSeq created at or after sinceCreatedAt and not recalled, ascending. */
  listOwnSince(
    view: EntityViewKey,
    q: { sinceCreatedAt: number; toSeq: number },
  ): Array<{ seq: number; createdAt: number }> {
    return this.handle.db
      .select({ seq: messages.seq, createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          viewWhere(view),
          lte(messages.seq, q.toSeq),
          eq(messages.direction, 'out'),
          gte(messages.createdAt, q.sinceCreatedAt),
          isNull(messages.recalledAt),
        ),
      )
      .orderBy(asc(messages.seq))
      .all();
  }

  /** Rows with fromSeq <= seq <= toSeq, ascending; no lower bound when fromSeq is null. */
  listRangeInView(view: EntityViewKey, q: { fromSeq: number | null; toSeq: number }): MessageRow[] {
    const conds: SQL[] = [viewWhere(view), lte(messages.seq, q.toSeq)];
    if (q.fromSeq !== null) conds.push(gte(messages.seq, q.fromSeq));
    return this.handle.db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(asc(messages.seq))
      .all();
  }

  /** The newest `limit` rows from `fromTime` to `toTime`, both included, ascending. */
  listInViewByTime(
    view: EntityViewKey,
    q: { fromTime: number | null; toTime: number | null; limit: number },
  ): MessageRow[] {
    requireNonNegativeInt('limit', q.limit);
    return this.handle.db
      .select()
      .from(messages)
      .where(
        and(
          viewWhere(view),
          q.fromTime === null ? undefined : gte(messages.createdAt, q.fromTime),
          q.toTime === null ? undefined : lte(messages.createdAt, q.toTime),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(q.limit)
      .all()
      .reverse();
  }

  /** The oldest `limit` rows with afterSeq < seq <= toSeq, ascending. */
  listAfterInView(
    view: EntityViewKey,
    q: { afterSeq: number; toSeq: number; limit: number },
  ): MessageRow[] {
    requireNonNegativeInt('limit', q.limit);
    return this.handle.db
      .select()
      .from(messages)
      .where(and(viewWhere(view), gt(messages.seq, q.afterSeq), lte(messages.seq, q.toSeq)))
      .orderBy(asc(messages.seq))
      .limit(q.limit)
      .all();
  }

  /** The lowest-seq row with afterSeq < seq <= toSeq created at or after sinceCreatedAt. */
  firstCreatedSinceInView(
    view: EntityViewKey,
    q: { afterSeq: number; toSeq: number; sinceCreatedAt: number },
  ): MessageRow | undefined {
    return this.handle.db
      .select()
      .from(messages)
      .where(
        and(
          viewWhere(view),
          gt(messages.seq, q.afterSeq),
          lte(messages.seq, q.toSeq),
          gte(messages.createdAt, q.sinceCreatedAt),
        ),
      )
      .orderBy(asc(messages.seq))
      .limit(1)
      .get();
  }

  /** Rows with afterSeq < seq <= toSeq. */
  countInView(view: EntityViewKey, q: { afterSeq: number; toSeq: number }): number {
    const row = this.handle.db
      .select({ n: sql<number>`count(*)` })
      .from(messages)
      .where(and(viewWhere(view), gt(messages.seq, q.afterSeq), lte(messages.seq, q.toSeq)))
      .get();
    return row?.n ?? 0;
  }

  /** Seq of the n-th row before `seq` in the view (n >= 1); null when fewer rows precede it. */
  seqBefore(view: EntityViewKey, seq: number, n: number): number | null {
    if (!Number.isInteger(n) || n < 1) throw new Error(`n must be a positive integer, got ${n}`);
    const row = this.handle.db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(viewWhere(view), lt(messages.seq, seq)))
      .orderBy(desc(messages.seq))
      .limit(1)
      .offset(n - 1)
      .get();
    return row?.seq ?? null;
  }

  /** The user's newest inbound row of the view with seq <= toSeq. */
  newestInboundFrom(view: EntityViewKey, userId: string, toSeq: number): MessageRow | undefined {
    return this.handle.db
      .select()
      .from(messages)
      .where(
        and(
          viewWhere(view),
          eq(messages.direction, 'in'),
          eq(messages.userId, userId),
          lte(messages.seq, toSeq),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(1)
      .get();
  }

  /** Rows of the view with these ids, ascending seq; ids outside the view are ignored. */
  listInViewByIds(view: EntityViewKey, ids: readonly string[]): MessageRow[] {
    if (ids.length === 0) return [];
    return this.handle.db
      .select()
      .from(messages)
      .where(and(viewWhere(view), inArray(messages.id, [...ids])))
      .orderBy(asc(messages.seq))
      .all();
  }

  /** Inbound rows above afterSeq created at or after sinceCreatedAt, ascending seq. */
  listInboundSince(
    view: EntityViewKey,
    q: { afterSeq: number | null; sinceCreatedAt: number },
  ): MessageRow[] {
    const conds: SQL[] = [
      viewWhere(view),
      eq(messages.direction, 'in'),
      gte(messages.createdAt, q.sinceCreatedAt),
    ];
    if (q.afterSeq !== null) conds.push(gt(messages.seq, q.afterSeq));
    return this.handle.db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(asc(messages.seq))
      .all();
  }

  /**
   * One transaction: picks the trigger message, else the newest message from triggerUserId,
   * else (when allowAnySender) the newest message from anyone, among inbound rows with a platform
   * id, budget left and an unexpired token. Spends one use and returns msgSeq = the new
   * seq_used. Null means the caller has to send an active message.
   */
  acquirePassiveReplyToken(input: AcquirePassiveTokenInput): PassiveReplyToken | null {
    return this.handle.db.transaction(
      (tx): PassiveReplyToken | null => {
        const usable = and(
          viewWhere(input.view),
          eq(messages.direction, 'in'),
          isNotNull(messages.platformMsgId),
          gt(messages.passiveReplyRemaining, 0),
          gt(messages.passiveReplyExpiresAt, input.now),
        );
        const pick = (extra: SQL | undefined) =>
          tx
            .select({ pk: messages.pk, id: messages.id, platformMsgId: messages.platformMsgId })
            .from(messages)
            .where(extra ? and(usable, extra) : usable)
            .orderBy(desc(messages.seq))
            .limit(1)
            .get();

        let candidate =
          input.triggerMessageId !== null
            ? pick(eq(messages.id, input.triggerMessageId))
            : undefined;
        if (!candidate && input.triggerUserId !== null) {
          candidate = pick(eq(messages.userId, input.triggerUserId));
        }
        if (!candidate && input.allowAnySender) {
          candidate = pick(undefined);
        }
        if (!candidate || candidate.platformMsgId === null) return null;

        const spent = tx
          .update(messages)
          .set({
            passiveReplyRemaining: sql`${messages.passiveReplyRemaining} - 1`,
            passiveReplySeqUsed: sql`${messages.passiveReplySeqUsed} + 1`,
          })
          .where(eq(messages.pk, candidate.pk))
          .returning({ seqUsed: messages.passiveReplySeqUsed })
          .get();
        if (!spent) throw new Error(`Message ${candidate.id} vanished inside a transaction`);
        return {
          messageId: candidate.id,
          platformMsgId: candidate.platformMsgId,
          msgSeq: spent.seqUsed,
        };
      },
      { behavior: 'immediate' },
    );
  }

  /** Bumps seq_used only, for a retry that needs a fresh msg_seq on the same token. */
  allocatePassiveSeq(messageId: string): number {
    const row = this.handle.db
      .update(messages)
      .set({ passiveReplySeqUsed: sql`${messages.passiveReplySeqUsed} + 1` })
      .where(eq(messages.id, messageId))
      .returning({ seqUsed: messages.passiveReplySeqUsed })
      .get();
    if (!row) throw new Error(`Unknown message ${messageId}`);
    return row.seqUsed;
  }

  /** QQ refused this token: no further passive replies on it. */
  markPassiveRejected(messageId: string): void {
    const res = this.handle.db
      .update(messages)
      .set({ passiveReplyRemaining: 0 })
      .where(eq(messages.id, messageId))
      .run();
    if (res.changes === 0) throw new Error(`Unknown message ${messageId}`);
  }

  /**
   * Whether a row says `query`: full-text search for 3+ characters (trigram), LIKE for shorter
   * ones and for what voice messages say, which can be left to those of one group.
   */
  private saying(query: string, groupId?: string): SQL {
    const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const phrase = `"${query.replace(/"/g, '""')}"`;
    // trigram cannot match fewer than 3 characters.
    const written =
      Array.from(query).length >= 3
        ? sql`${messages.pk} IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${phrase})`
        : sql`${messages.normalizedContent} LIKE ${pattern} ESCAPE '\\'`;
    const spoken = this.handle.db
      .select({ id: messageMedia.messageId })
      .from(messageMedia)
      .where(
        and(
          groupId === undefined ? undefined : eq(messageMedia.groupId, groupId),
          sql`${messageMedia.asrText} LIKE ${pattern} ESCAPE '\\'`,
        ),
      );
    return sql`(${written} OR ${inArray(messages.id, spoken)})`;
  }

  /** The messages of several chats that say the query, newest first. */
  searchInChats({ chats, query, beforePk, limit }: ChatsSearchParams): MessageRow[] {
    if (chats.length === 0) return [];
    const inChats = or(
      ...chats.map(({ entityId, fromSeq, ...view }) => {
        const turns = this.handle.db
          .select({ id: turnSnapshots.id })
          .from(turnSnapshots)
          .where(eq(turnSnapshots.entityId, entityId));
        return and(
          viewWhere(view),
          or(
            fromSeq === null ? undefined : gte(messages.seq, fromSeq),
            inArray(messages.turnId, turns),
          ),
        );
      }),
    );
    const found: MessageRow[] = [];
    let before = beforePk;
    while (found.length < limit) {
      const rows = this.handle.db
        .select()
        .from(messages)
        .where(
          and(
            inChats,
            before === undefined ? undefined : lt(messages.pk, before),
            this.saying(query),
          ),
        )
        .orderBy(desc(messages.pk))
        .limit(limit)
        .all();
      found.push(...rows.filter((row) => !saysInMentionsOnly(row.normalizedContent, query)));
      before = rows.at(-1)?.pk;
      if (rows.length < limit) break;
    }
    return found.slice(0, limit);
  }

  /**
   * The rows of a view that say the query; no query lists the newest rows. Each hit brings the
   * previous and next row of the view by seq (seq has gaps across views, so never seq ± 1). The
   * result is ascending by seq and capped at `limit` rows, dropping the oldest first.
   */
  searchInView(params: ChatSearchParams): MessageRow[] {
    const { view, limit } = params;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`limit must be a positive integer, got ${limit}`);
    }
    const inRange =
      params.beforeSeq === undefined
        ? viewWhere(view)
        : (and(viewWhere(view), lt(messages.seq, params.beforeSeq)) as SQL);
    const conds: SQL[] = [inRange];
    if (params.userId !== undefined) conds.push(eq(messages.userId, params.userId));
    if (params.own) conds.push(eq(messages.direction, 'out'));
    if (params.fromTime !== undefined) conds.push(gte(messages.createdAt, params.fromTime));
    if (params.toTime !== undefined) conds.push(lte(messages.createdAt, params.toTime));

    const query = params.query ?? '';
    if (query.length === 0) {
      return this.handle.db
        .select()
        .from(messages)
        .where(and(...conds))
        .orderBy(desc(messages.seq))
        .limit(limit)
        .all()
        .reverse();
    }

    conds.push(this.saying(query, view.groupId));
    const found: MessageRow[] = [];
    // A small limit still reads whole pages, or each row left out would cost a query.
    const page = Math.max(limit, SEARCH_PAGE_ROWS);
    let before: number | undefined;
    while (found.length < limit) {
      const rows = this.handle.db
        .select()
        .from(messages)
        .where(and(...conds, before === undefined ? undefined : lt(messages.seq, before)))
        .orderBy(desc(messages.seq))
        .limit(page)
        .all();
      found.push(...rows.filter((row) => !saysInMentionsOnly(row.normalizedContent, query)));
      before = rows.at(-1)?.seq;
      if (rows.length < page) break;
    }
    const hits = found.slice(0, limit);
    if (hits.length === 0) return [];

    const byPk = new Map<number, MessageRow>(hits.map((h) => [h.pk, h]));
    const neighbourPks = new Set<number>();
    for (const hit of hits) {
      const prev = this.handle.db
        .select({ pk: messages.pk })
        .from(messages)
        .where(and(viewWhere(view), lt(messages.seq, hit.seq)))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      const next = this.handle.db
        .select({ pk: messages.pk })
        .from(messages)
        .where(and(inRange, gt(messages.seq, hit.seq)))
        .orderBy(asc(messages.seq))
        .limit(1)
        .get();
      for (const n of [prev, next]) {
        if (n && !byPk.has(n.pk)) neighbourPks.add(n.pk);
      }
    }
    if (neighbourPks.size > 0) {
      const rows = this.handle.db
        .select()
        .from(messages)
        .where(inArray(messages.pk, [...neighbourPks]))
        .all();
      for (const r of rows) byPk.set(r.pk, r);
    }
    return [...byPk.values()].sort((a, b) => a.seq - b.seq).slice(-limit);
  }

  /** Media rows per message id, in ordinal order. */
  listMedia(messageIds: readonly string[]): Map<string, MessageMediaRow[]> {
    const out = new Map<string, MessageMediaRow[]>();
    if (messageIds.length === 0) return out;
    const rows = this.handle.db
      .select()
      .from(messageMedia)
      .where(inArray(messageMedia.messageId, [...messageIds]))
      .orderBy(asc(messageMedia.messageId), asc(messageMedia.ordinal))
      .all();
    for (const r of rows) {
      const list = out.get(r.messageId);
      if (list) list.push(r);
      else out.set(r.messageId, [r]);
    }
    return out;
  }

  /** The bot took one of its messages back; the row stays, and renders as recalled. */
  markRecalled(messageId: string, now: number): void {
    this.handle.db
      .update(messages)
      .set({ recalledAt: now })
      .where(and(eq(messages.id, messageId), eq(messages.direction, 'out')))
      .run();
  }

  /**
   * Resolves a content-id prefix among the media seen in the view only, so one group can never
   * address another group's media.
   */
  resolveMediaPrefixInView(view: EntityViewKey, prefix: string): MediaPrefixResolution {
    if (!/^[0-9a-f]{1,64}$/.test(prefix)) {
      throw new Error(`Invalid media prefix: ${JSON.stringify(prefix)}`);
    }
    // Content ids are lowercase hex, so every id starting with the prefix sorts below
    // prefix + 'g'; the range keeps idx_message_media_view_content usable.
    const ids = this.handle.db
      .selectDistinct({ contentId: messageMedia.contentId })
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.groupId, view.groupId),
          eq(messageMedia.accountId, view.accountId),
          gte(messageMedia.contentId, prefix),
          lt(messageMedia.contentId, `${prefix}g`),
        ),
      )
      .all()
      .map((r) => r.contentId)
      .filter((id): id is string => id !== null);
    if (ids.length === 0) return { kind: 'not_found' };
    const exact = ids.find((id) => id === prefix);
    if (!exact && ids.length > 1) return { kind: 'ambiguous', count: ids.length };
    const contentId = exact ?? ids[0];
    if (contentId === undefined) return { kind: 'not_found' };
    return { kind: 'found', contentId };
  }

  /** The newest attachment of the view with this content. */
  newestMediaInView(view: EntityViewKey, contentId: string): MessageMediaRow | undefined {
    return this.handle.db
      .select(getTableColumns(messageMedia))
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(
        and(
          eq(messageMedia.groupId, view.groupId),
          eq(messageMedia.accountId, view.accountId),
          eq(messageMedia.contentId, contentId),
        ),
      )
      .orderBy(desc(messages.seq), desc(messageMedia.ordinal))
      .limit(1)
      .get();
  }
}
