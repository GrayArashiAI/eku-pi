import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { UserMessage } from '@earendil-works/pi-ai';
import { hasTools, isRecord } from './tool-choice.js';

function appendText(content: UserMessage['content'], text: string): UserMessage['content'] {
  if (typeof content === 'string') return `${content}\n${text}`;
  const last = content[content.length - 1];
  if (last?.type === 'text') {
    return [...content.slice(0, -1), { ...last, text: `${last.text}\n${text}` }];
  }
  return [...content, { type: 'text', text }];
}

/**
 * Puts the turn note at the end of one request. pi passes the `context` event a copy of the
 * transcript, so the note never reaches the session file.
 *
 * On the turn's first request the last message is the turn's user message, and the note joins
 * it. After tool results the note follows them as a user message of its own; the request up to
 * the note then matches the previous request, and the next turn's request matches this one up to
 * the note, so only the note's tokens miss the provider cache.
 */
export function appendTurnNote(
  messages: readonly AgentMessage[],
  note: string,
  timestamp: number,
): AgentMessage[] {
  if (note.length === 0) return [...messages];
  const last = messages[messages.length - 1];
  if (last?.role === 'user') {
    return [...messages.slice(0, -1), { ...last, content: appendText(last.content, note) }];
  }
  const own: UserMessage = { role: 'user', content: [{ type: 'text', text: note }], timestamp };
  return [...messages, own];
}

const isPart = (part: unknown, type: string): boolean => isRecord(part) && part.type === type;

function lastTextIndex(parts: readonly unknown[]): number {
  return parts.findLastIndex((p) => isPart(p, 'text'));
}

/** The parts with `mark` on the last text; null when they have none to carry it. */
function withCacheMark(content: unknown, mark: unknown): unknown[] | null {
  if (typeof content === 'string') {
    return content.length === 0 ? null : [{ type: 'text', text: content, cache_control: mark }];
  }
  if (!Array.isArray(content)) return null;
  return markedAt(content, lastTextIndex(content), mark);
}

function markedAt(parts: readonly unknown[], at: number, mark: unknown): unknown[] | null {
  const part = parts[at];
  return isRecord(part) ? parts.with(at, { ...part, cache_control: mark }) : null;
}

/**
 * Moves the cache mark pi puts on the end of a Chat Completions conversation to where a later
 * request can use it. Claude stores the request up to a marked block, and a later request finds
 * that only if it repeats the block. pi marks the last text, which is the turn note, and no later
 * request carries this note; so the mark goes to the last text before it, and a note that joined a
 * message becomes a block of its own. Pictures and their labels are gone from later requests as
 * well, so of a batch with pictures its own text gets the mark, which comes first (see
 * injectTurnImages). Nothing repeats a request without tools, such as a summary or an extraction,
 * so its conversation gets no mark: storing costs more than plain input.
 */
export function markBeforeTurnNote(payload: unknown): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
  const messages: unknown[] = [...payload.messages];
  const at = messages.length - 1;
  const last = messages[at];
  if (!isRecord(last) || last.role === 'system' || !Array.isArray(last.content)) return payload;
  const textAt = lastTextIndex(last.content);
  const marked: unknown = last.content[textAt];
  if (!isRecord(marked) || typeof marked.text !== 'string' || !marked.cache_control) return payload;

  const { cache_control: mark, ...plain } = marked;
  const noteAt = marked.text.endsWith('</turn_note>') ? marked.text.lastIndexOf('<turn_note>') : -1;
  if (noteAt === -1) {
    if (hasTools(payload.tools)) return payload;
    messages[at] = { ...last, content: last.content.with(textAt, plain) };
    return { ...payload, messages };
  }

  const before = last.content.slice(0, textAt);
  // appendTurnNote put a line break between the two.
  if (noteAt > 0) before.push({ ...plain, text: marked.text.slice(0, noteAt - 1) });
  const after = [{ ...plain, text: marked.text.slice(noteAt) }, ...last.content.slice(textAt + 1)];
  const carrying = before.some((p) => isPart(p, 'image_url'))
    ? markedAt(
        before,
        before.findIndex((p) => isPart(p, 'text')),
        mark,
      )
    : withCacheMark(before, mark);
  messages[at] = { ...last, content: [...(carrying ?? before), ...after] };
  for (let i = at - 1, done = carrying !== null; !done && i >= 0; i -= 1) {
    const message = messages[i];
    if (!isRecord(message) || message.role === 'system') break;
    const content = withCacheMark(message.content, mark);
    if (!content) continue;
    messages[i] = { ...message, content };
    done = true;
  }
  return { ...payload, messages };
}
