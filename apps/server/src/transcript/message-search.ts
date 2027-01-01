import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  escapeXmlText,
  formatAbsoluteTimestamp,
  MENTION_TOKEN_RE,
  renderMentionText,
  type TranscriptHit,
  type TranscriptHitPlace,
  type TranscriptSearchPage,
} from '@eku-pi/shared';
import { and, eq, gte, isNotNull, type SQL } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { MessageRepository, type MessageRow } from '../db/messages.js';
import { entities, messages, turnSnapshots } from '../db/schema.js';
import { formatMessageId, type MessageViewBuilder } from '../messages/message-view.js';
import { stepsOf } from './session-steps.js';
import { REACHED_SEQ, SELF } from './transcript.js';

/** A message is in one of the first turns that end after it came in, unless it had to wait. */
const TURNS_TO_READ = 5;
/** The start of a message tells it from the others of a turn, and long ones are cut there. */
const COMPARED_CHARS = 40;
/** A message of a chat text: its number, its time and what it says behind its quote. */
const SHOWN_RE =
  /<msg id="(m\d+)" time="([^"]*)"[^>]*>(?:<quote[^>]*>[^<]*<\/quote>)?([^<]*)<\/msg>/g;

export interface MessageSearchDeps {
  handle: DatabaseHandle;
  viewBuilder: MessageViewBuilder;
  timeZone: () => string;
}

export interface MessageQuery {
  query: string;
  /** Every chat when it is left out. */
  entityId?: string;
  /** The cursor of the page before. */
  before?: number;
  limit: number;
}

/** Finds messages by what they say, and where the 对话记录 page shows them. */
export class MessageSearch {
  private readonly entityRepo: EntityRepository;
  private readonly messageRepo: MessageRepository;

  constructor(private readonly deps: MessageSearchDeps) {
    this.entityRepo = new EntityRepository(deps.handle);
    this.messageRepo = new MessageRepository(deps.handle);
  }

  /** Newest first. Messages from before the chat's first turn are left out, as no turn has them. */
  search({ query, entityId, before, limit }: MessageQuery): TranscriptSearchPage {
    const chats = this.deps.handle.db
      .select()
      .from(entities)
      .where(entityId === undefined ? undefined : eq(entities.id, entityId))
      .all();
    // One row more than the page tells whether anything follows.
    const rows = this.messageRepo.searchInChats({
      chats: chats.map((chat) => ({
        entityId: chat.id,
        groupId: chat.groupId,
        accountId: chat.accountId,
        fromSeq: this.firstDelivered(chat.id),
      })),
      query,
      beforePk: before,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const hits = new Map<string, TranscriptHit>();
    for (const { id, groupId, accountId } of chats) {
      const own = page.filter((r) => r.groupId === groupId && r.accountId === accountId);
      const context = { view: { groupId, accountId }, selfDisplayName: SELF };
      for (const [i, message] of this.deps.viewBuilder.build(context, own).entries()) {
        const row = own[i];
        if (!row) continue;
        const written = renderMentionText(message.text, message.mentions, SELF);
        const spoken = message.attachments.map((a) => a.asrText ?? '');
        hits.set(row.id, {
          id: row.id,
          entityId: id,
          at: row.createdAt,
          authorName: message.isSelf ? null : message.displayName,
          text: [written, ...spoken].filter((part) => part !== '').join(' '),
        });
      }
    }
    return {
      hits: page.flatMap((row) => hits.get(row.id) ?? []),
      cursor: rows.length > limit ? (page.at(-1)?.pk ?? null) : null,
    };
  }

  /** The first message any turn got; null when none got one. */
  private firstDelivered(entityId: string): number | null {
    const first = this.deps.handle.db
      .select({ seq: turnSnapshots.deliveredFromSeq })
      .from(turnSnapshots)
      .where(and(eq(turnSnapshots.entityId, entityId), isNotNull(turnSnapshots.deliveredFromSeq)))
      .orderBy(turnSnapshots.createdAt)
      .limit(1)
      .get();
    return first?.seq ?? null;
  }

  /** undefined for a message that is gone, or whose chat is. */
  placeOf(messageId: string): TranscriptHitPlace | undefined {
    const { db } = this.deps.handle;
    const row = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!row?.accountId) return undefined;
    const entity = this.entityRepo.findByView(row.accountId, row.groupId);
    if (!entity) return undefined;
    const turnsAfter = (limit: number, reached?: SQL) =>
      db
        .select({ id: turnSnapshots.id, entriesJson: turnSnapshots.turnEntriesJson })
        .from(turnSnapshots)
        .where(
          and(
            eq(turnSnapshots.entityId, entity.id),
            gte(turnSnapshots.createdAt, row.createdAt),
            reached,
          ),
        )
        .orderBy(turnSnapshots.createdAt)
        .limit(limit)
        .all();
    const turns = turnsAfter(TURNS_TO_READ);
    // The chat went past it with this one, or has it waiting at its end. The owner's turns go
    // first, so any number of turns can end before it.
    const [passed] = turnsAfter(1, gte(REACHED_SEQ, row.seq));
    if (passed && !turns.some((turn) => turn.id === passed.id)) turns.push(passed);
    for (const turn of turns) {
      const shownAs = this.shownIn(turn.entriesJson, row);
      if (shownAs !== null) return { turnId: turn.id, messageId: shownAs };
    }
    return { turnId: passed?.id ?? null, messageId: null };
  }

  private shownIn(entriesJson: string, row: MessageRow): string | null {
    // Written by the session manager from the session's own entries.
    const steps = stepsOf(JSON.parse(entriesJson) as SessionEntry[]);
    if (steps.some((s) => s.kind === 'chat' && s.messageId === row.id)) {
      return formatMessageId(row.seq);
    }
    const media = this.messageRepo.listMedia([row.id]).get(row.id) ?? [];
    return numberIn(steps.flatMap((s) => (s.kind === 'input' ? [s.text] : [])).join('\n'), {
      messageId: formatMessageId(row.seq),
      time: formatAbsoluteTimestamp(new Date(row.createdAt), this.deps.timeZone()),
      text: row.normalizedContent || (media.find((m) => m.asrText)?.asrText ?? ''),
    });
  }
}

/**
 * The number that a chat text gives a message; null when it does not show it. The message can have
 * got another number since, when its chat was merged or moved to another account, so what it says
 * decides, and the time and the number only between messages that say the same.
 */
export function numberIn(
  chatText: string,
  message: { messageId: string; time: string; text: string },
): string | null {
  // The names in mentions change, so only the words around them count.
  const start = message.text
    .replace(MENTION_TOKEN_RE, '\n')
    .split('\n')
    .map((part) => renderMentionText(part, [], '').trim())
    .find((part) => part !== '');
  if (start === undefined) return null;
  const words = escapeXmlText([...start].slice(0, COMPARED_CHARS).join(''));
  let best: { id: string; fit: number } | null = null;
  for (const [, id = '', time, body = ''] of chatText.matchAll(SHOWN_RE)) {
    if (!body.includes(words)) continue;
    const fit = (time === message.time ? 2 : 0) + (id === message.messageId ? 1 : 0);
    if (!best || fit > best.fit) best = { id, fit };
  }
  return best?.id ?? null;
}
