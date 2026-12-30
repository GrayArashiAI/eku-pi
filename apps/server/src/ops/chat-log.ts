import {
  cutText,
  renderMentionText,
  type SerializableMessage,
  sanitizeDisplayName,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRow } from '../db/entities.js';
import { MessageRepository, viewOf } from '../db/messages.js';
import { personas } from '../db/schema.js';
import { reasonTextsOf } from '../judgment/reasons.js';
import { formatMessageId, type MessageViewBuilder } from '../messages/message-view.js';
import { messageText } from '../messages/preview.js';
import { opsTime } from './time.js';
import { readTurns, type TurnSummary } from './turns.js';

const MAX_TURNS = 200;
const MAX_TEXT_CHARS = 500;
const MAX_QUOTE_CHARS = 100;

export interface LoggedMessage {
  /** Its number in the chat, such as `m58`. */
  id: string;
  at: string;
  /** The number of its sender in the chat, such as `u3`; the character is `u0`. */
  uid: string;
  from: string;
  /** The character said it. */
  self: boolean;
  /** Whom and what it quotes. */
  quote: string | null;
  text: string;
  /** The character took it back. */
  recalled: boolean;
  /** Why she answers it or leaves it; null where nothing was judged. */
  reason: string | null;
  /** The turn that answers it, or that sent it. */
  turnId: string | null;
}

export interface ChatLog {
  messages: LoggedMessage[];
  /** Older messages of the range were left out. */
  more: boolean;
  turns: TurnSummary[];
}

/** The newest `limit` messages of a chat in a range of time, with what became of each, oldest first. */
export function readChatLog(
  deps: { handle: DatabaseHandle; viewBuilder: MessageViewBuilder },
  entity: EntityRow,
  { limit, ...range }: { fromTime: number | null; toTime: number | null; limit: number },
  timeZone: string,
): ChatLog {
  const { handle } = deps;
  const view = viewOf(entity);
  const found = new MessageRepository(handle).listInViewByTime(view, {
    ...range,
    limit: limit + 1,
  });
  const more = found.length > limit;
  const rows = found.slice(-limit);
  const persona = handle.db
    .select({ name: personas.name })
    .from(personas)
    .where(eq(personas.id, entity.personaId))
    .get();
  const name = persona?.name ?? '';
  const reasons = reasonTextsOf(
    handle,
    rows.map((row) => row.id),
  );
  const built = deps.viewBuilder.build({ view, selfDisplayName: name }, rows);
  const messages = built.map((message, i): LoggedMessage => {
    const row = rows[i];
    if (!row) throw new Error('unreachable: one view per row');
    const judged = reasons.get(row.id);
    return {
      id: formatMessageId(row.seq),
      at: opsTime(row.createdAt, timeZone),
      uid: message.uid,
      from: sanitizeDisplayName(message.displayName),
      self: message.isSelf,
      quote: quoteText(message, name),
      text: cutText(messageText(message, name), MAX_TEXT_CHARS),
      recalled: message.recalled === true,
      reason: judged?.text ?? null,
      turnId: judged?.turnId ?? row.turnId,
    };
  });

  const since = more ? rows[0]?.createdAt : (range.fromTime ?? rows[0]?.createdAt);
  return {
    messages,
    more,
    turns:
      since === undefined
        ? []
        : readTurns(
            handle,
            {
              entityId: entity.id,
              fromTime: since,
              ...(range.toTime === null ? {} : { toTime: range.toTime }),
              // One that answers the last messages of the range can end after it.
              ids: messages.flatMap(({ turnId }) => (turnId === null ? [] : [turnId])),
              limit: MAX_TURNS,
            },
            timeZone,
          ),
  };
}

function quoteText({ quote }: SerializableMessage, name: string): string | null {
  if (!quote) return null;
  const author = quote.isSelf ? name : sanitizeDisplayName(quote.authorName ?? '不知道是谁');
  const text = renderMentionText(quote.text, quote.mentions, name);
  return cutText(`${author}：${text}`, MAX_QUOTE_CHARS);
}
