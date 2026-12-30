/** Reads the chat XML of a session back into messages, for display only. */

import { SELF_UID } from '@eku-pi/shared';

export interface MediaPart {
  type: 'media';
  /** What it is, as the chat text calls it: 图片, 表情, 卡片. */
  noun: string;
  /** The 8 characters behind its `#`; null when the text gives no id. */
  ref: string | null;
  text: string;
}

export type BodyPart = { type: 'text'; text: string } | MediaPart;

export interface ChatMessage {
  /** Such as `m58`. */
  id: string;
  time: string;
  from: string;
  /** Such as `u3`; SELF_UID for her own. */
  uid: string;
  isBot: boolean;
  callAs: string | null;
  atYou: boolean;
  recalled: boolean;
  /**
   * Its messageId, such as `m5`, is null when the chat does not have the quoted message, and its
   * author when it is not known who wrote that one.
   */
  quote: { messageId: string | null; author: string | null; text: string } | null;
  body: BodyPart[];
}

export interface Wakeup {
  id: string;
  at: string;
  by: string;
  late: string | null;
  prompt: string;
}

/** A memory of hers that came to mind. */
export interface RecalledMemory {
  text: string;
  /** How people in it are called now, if that changed, and the date it is from. */
  source: string;
}

export interface ChatBatch {
  /** Descriptions of attachments that earlier messages carried. */
  mediaUpdates: Array<{ messageId: string; body: BodyPart[] }>;
  /** Messages from before the first one to answer. */
  context: ChatMessage[];
  messages: ChatMessage[];
  replyTargets: ReadonlySet<string>;
  wakeups: Wakeup[];
  memories: RecalledMemory[];
  /** Text outside the elements: what the owner wrote outside the chat. */
  rest: string;
}

const NOUNS = '图片|动图|视频|表情|商城表情|语音|文件|卡片|B站视频卡片';
// A space comes before each attachment; the brackets inside a forwarded record follow a name.
const MEDIA_START_RE = new RegExp(
  `(?<=^| )\\[(${NOUNS})(?: #([0-9a-f]{8}))?(?= [^\\]\\s：]{1,8}：|：|\\])`,
);
const QUOTE_RE = /^<quote((?: [^>]*)?)>([^<]*)<\/quote>/;
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (all, name: string) => ENTITIES[name] ?? all);
}

function attributesOf(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const [, name, value] of source.matchAll(/([a-z_]+)="([^"]*)"/g)) {
    if (name !== undefined) attrs[name] = unescapeXml(value ?? '');
  }
  return attrs;
}

/** Where the bracket opened at `start` closes; picture text may hold brackets of its own. */
function closingBracket(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '[') depth += 1;
    else if (text[i] === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.indexOf(']', start);
}

/** Splits a message body into its text and its attachments. */
export function parseBody(body: string): BodyPart[] {
  const parts: BodyPart[] = [];
  const addText = (text: string) => {
    if (text.trim() !== '') parts.push({ type: 'text', text: text.trim() });
  };
  let rest = body;
  for (let match = MEDIA_START_RE.exec(rest); match; match = MEDIA_START_RE.exec(rest)) {
    const end = closingBracket(rest, match.index);
    if (end === -1) break;
    addText(rest.slice(0, match.index));
    parts.push({
      type: 'media',
      noun: match[1] ?? '',
      ref: match[2] ?? null,
      text: rest
        .slice(match.index + match[0].length, end)
        .replace(/^：/, '')
        .trim(),
    });
    rest = rest.slice(end + 1);
  }
  addText(rest);
  return parts;
}

/** The words on a picture, or in a video. */
const OCR_MARK_RE = /｜(?:图上)?文字：/;

/** The text of a picture or video as the model reads it: what it shows, and the words in it. */
export function splitDescription(text: string): { description: string; ocr: string } {
  const mark = OCR_MARK_RE.exec(text);
  return mark
    ? { description: text.slice(0, mark.index), ocr: text.slice(mark.index + mark[0].length) }
    : { description: text, ocr: '' };
}

const MESSAGE_RE = /<msg ([^>]*)>([\s\S]*?)<\/msg>/g;

/** Splits the quote a message opens with from the message's own words. */
function splitQuote(content: string): Pick<ChatMessage, 'quote' | 'body'> {
  const [element, source = '', excerpt = ''] = QUOTE_RE.exec(content) ?? [];
  if (element !== undefined) {
    const { id = null, from = null } = attributesOf(source);
    return {
      quote: { messageId: id, author: from, text: unescapeXml(excerpt) },
      body: parseBody(unescapeXml(content.slice(element.length))),
    };
  }
  return { quote: null, body: parseBody(unescapeXml(content)) };
}

function parseMessages(xml: string): ChatMessage[] {
  return [...xml.matchAll(MESSAGE_RE)].map(([, source, content]) => {
    const attrs = attributesOf(source ?? '');
    return {
      id: attrs.id ?? '',
      time: attrs.time ?? '',
      from: attrs.from ?? '',
      // What sessions before 0.1.5 call her.
      uid: attrs.uid === 'self' ? SELF_UID : (attrs.uid ?? ''),
      isBot: attrs.bot === 'yes',
      callAs: attrs.call_as ?? null,
      atYou: attrs.at_you === 'yes',
      recalled: attrs.recalled === 'yes',
      ...splitQuote(content ?? ''),
    };
  });
}

/** A tool result that shows messages, such as a chat lookup, and the text around them. */
export function parseResult(result: string): { messages: ChatMessage[]; text: string } {
  const messages = parseMessages(result);
  if (messages.length === 0) return { messages, text: result };
  const text = result
    .replace(MESSAGE_RE, '')
    // The elements the messages stood in.
    .replace(/<\/?(?:chat|context|history)(?: [^>]*)?>/g, '')
    .replace(/\n\s*\n/g, '\n');
  return { messages, text: unescapeXml(text).trim() };
}

// The memory turns 「」 of its own into 『』, so the first 」 ends it.
const MEMORY_RE = /^- 「([^」]*)」（(.*)）$/gm;

const ELEMENT_RE =
  /^\s*<(media_update|context|chat|reply_target|wakeup|memories)((?: [^>]*?)?)(?: \/>|>([\s\S]*?)<\/\1>)/;

export function parseBatch(xml: string): ChatBatch {
  let rest = xml;
  const elements: Array<{ tag: string; attrs: Record<string, string>; content: string }> = [];
  // Only from the start: the text behind the elements may hold tags of its own.
  for (let match = ELEMENT_RE.exec(rest); match; match = ELEMENT_RE.exec(rest)) {
    const [all, tag = '', attrs = '', content = ''] = match;
    elements.push({ tag, attrs: attributesOf(attrs), content });
    rest = rest.slice(all.length);
  }
  const take = (tag: string) => elements.filter((e) => e.tag === tag);
  const messagesIn = (tag: string) => take(tag).flatMap((e) => parseMessages(e.content));

  const mediaUpdates = take('media_update').flatMap((e) =>
    [...e.content.matchAll(/<media msg="([^"]*)">([\s\S]*?)<\/media>/g)].map(
      ([, messageId, content]) => ({
        messageId: messageId ?? '',
        body: parseBody(unescapeXml(content ?? '')),
      }),
    ),
  );
  return {
    mediaUpdates,
    context: messagesIn('context'),
    messages: messagesIn('chat'),
    replyTargets: new Set(take('reply_target').flatMap((e) => e.content.split(','))),
    wakeups: take('wakeup').map(({ attrs, content }) => ({
      id: attrs.id ?? '',
      at: attrs.at ?? '',
      by: attrs.by ?? '',
      late: attrs.late ?? null,
      prompt: unescapeXml(content),
    })),
    memories: take('memories').flatMap((e) =>
      [...e.content.matchAll(MEMORY_RE)].map(([, text = '', source = '']) => ({
        text: unescapeXml(text),
        source: unescapeXml(source),
      })),
    ),
    rest: rest.trim(),
  };
}
