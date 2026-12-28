import { type ChatType, escapeXmlText } from '@eku-pi/shared';
import { memoryQuotedText, quotedName } from './render.js';

/** The recall tool; the note has a 【记忆】 line only when the turn's runtime has it. */
export const RECALL_MEMORY_TOOL = 'recall_memory';

/** A stored name that differs from the person's current one. */
export interface RenameHint {
  old: string;
  current: string;
  uid: string;
}

/** What long-term memory adds to a turn. */
export interface TurnMemory {
  chatType: ChatType;
  /**
   * Entries pre_reply judged relevant, in its order; content as stored, date YYYY-MM-DD. They go
   * into the turn's user message, so she keeps them as long as her context holds the turn.
   */
  recalled: ReadonlyArray<{ content: string; date: string; renamed: readonly RenameHint[] }>;
  /**
   * Present people she has memories of, and whether the book holds chat-wide ones: a line of the
   * turn note. null without the recall tool, or when there is nobody and nothing chat-wide.
   */
  known: { people: ReadonlyArray<{ uid: string; name: string }>; group: boolean } | null;
}

/** How the turn note and the recall result name a chat-wide entry. */
export function chatLabel(chatType: ChatType): string {
  return chatType === 'dm' ? '这段私聊' : '这个群';
}

// Members and models wrote every name and memory here: each one is quoted and escaped, so it can
// neither close an element nor pass for a line of the turn note.
function quotedPerson(name: string, uid: string): string {
  return `「${escapeXmlText(quotedName(name))}」(${uid})`;
}

/** 「old」现在叫「current」(uid), shared with the recall tool result. */
export function renameText(hint: RenameHint): string {
  return `「${escapeXmlText(quotedName(hint.old))}」现在叫${quotedPerson(hint.current, hint.uid)}`;
}

/** The <memories> element of the turn's user message: one `- 「…」（…）` line per entry. */
export function renderRecalledMemories(recalled: TurnMemory['recalled']): string {
  if (recalled.length === 0) throw new Error('A <memories> element needs an entry');
  const lines = recalled.map((entry) => {
    const tail = [...entry.renamed.map(renameText), entry.date].join('，');
    return `- 「${escapeXmlText(memoryQuotedText(entry.content))}」（${tail}）`;
  });
  return `<memories>\n${lines.join('\n')}\n</memories>`;
}

/**
 * A stored user message without its <memories> element. Everything members and models wrote is
 * escaped in it, so the first tag is the element's own and its lines hold no other.
 */
export function withoutMemories(userMessage: string): string {
  return userMessage.replace(/\n<memories>\n[^<]*\n<\/memories>(?=\n|$)/, '');
}

/** The 【记忆】 line of the turn note; the system prompt says what to do with it. */
export function renderKnownMemoryLine(
  chatType: ChatType,
  known: NonNullable<TurnMemory['known']>,
): string {
  const names = known.people.map((p) => quotedPerson(p.name, p.uid));
  if (known.group) names.push(chatLabel(chatType));
  if (names.length === 0) throw new Error('A known-memory line needs a person or the chat');
  return `【记忆】${names.join('、')}`;
}
