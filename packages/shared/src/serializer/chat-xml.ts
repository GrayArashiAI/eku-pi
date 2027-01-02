import { cutText, headOf } from '../text.js';
import {
  type MemberRole,
  type SerializableAttachment,
  VISUAL_KIND_LABELS,
} from '../types/domain.js';

// Mention tokens: private-use delimiters around a key (internal user id, 'all' or 'self').
// Platform text never contains them, because adapters strip both characters from user input.
export const MENTION_TOKEN_START = '\uE000';
export const MENTION_TOKEN_END = '\uE001';
export const MENTION_TOKEN_RE = /\uE000([^\uE000\uE001]{1,128})\uE001/g;

const MENTION_DELIMITERS_RE = /[\uE000\uE001]/g;
const MENTION_KEY_RE = /^[^\uE000\uE001]{1,128}$/;

export function encodeMentionToken(key: string): string {
  if (!MENTION_KEY_RE.test(key)) {
    throw new Error(`Invalid mention key: ${JSON.stringify(key)}`);
  }
  return `${MENTION_TOKEN_START}${key}${MENTION_TOKEN_END}`;
}

/** Removes U+E000/U+E001 from untrusted text so it cannot forge a mention token. */
export function stripMentionDelimiters(text: string): string {
  return text.replace(MENTION_DELIMITERS_RE, '');
}

export interface SerializableMention {
  /** Internal user id, 'all' or 'self'; matches the key inside the text's mention token. */
  key: string;
  /** 'u{n}' for a single user; null for 'all' and 'self'. */
  uid: string | null;
  displayName: string;
}

const QUOTE_MAX_CHARS = 120;
const NAME_MAX_CHARS = 64;

export interface SerializableQuote {
  /** Seq of the quoted row; null when only the platform's fallback text is known. */
  seq: number | null;
  /** null when it is not known who wrote the quoted message. */
  authorName: string | null;
  /** 'u{n}'; null for her own and for an unknown author. */
  uid: string | null;
  /** A quote of one of her own messages; the author renders as 我. */
  isSelf: boolean;
  text: string;
  mentions: readonly SerializableMention[];
}

/** The bot's own uid in every chat; the members count from u1. */
export const SELF_UID = 'u0';

export interface SerializableMessage {
  /** Rendered as id="m{seq}". */
  seq: number;
  /** 'u{n}'; SELF_UID for own messages. */
  uid: string;
  displayName: string;
  salutation?: string | null;
  isSelf: boolean;
  isOperator: boolean;
  memberRole: MemberRole;
  isBot: boolean;
  isAtBot: boolean;
  mentions: readonly SerializableMention[];
  /** The bot took its own message back; the others no longer see it. */
  recalled?: boolean;
  /** Main-session marks, from on_message judgment, as uids. */
  inferredTo?: readonly string[];
  timestamp: Date;
  /** May contain mention tokens. */
  text: string;
  quote?: SerializableQuote;
  attachments: readonly SerializableAttachment[];
}

export interface ResolveMemberDisplayNameInput {
  manualName?: string | null;
  groupNickname?: string | null;
  platformUsername?: string | null;
  fallbackId?: string | null;
}

/**
 * Resolve a member's effective display name.
 * Priority: 用户名 (platformUsername) < 群昵称 (groupNickname) < 备注名 (manualName).
 */
export function resolveMemberDisplayName(input: ResolveMemberDisplayNameInput): string {
  const manual = input.manualName?.trim();
  if (manual) return manual;
  const nick = input.groupNickname?.trim();
  if (nick) return nick;
  const username = input.platformUsername?.trim();
  if (username) return username;
  const fb = input.fallbackId?.replace(/^usr_/, '').trim();
  return fb ? `用户 ${fb.slice(0, 6)}` : '群友';
}

/**
 * Resolve a group's effective display name.
 * Priority: 平台获取群名 (platformGroupName) < 手动指定 (manualName).
 */
export function resolveGroupDisplayName(input: {
  manualName?: string | null;
  platformGroupName?: string | null;
  platformGroupId?: string | null;
}): string {
  const manual = input.manualName?.trim();
  if (manual) return manual;
  const platformName = input.platformGroupName?.trim();
  if (platformName) return platformName;
  const rawId = input.platformGroupId?.replace(/^dm:/, '').trim();
  return rawId ? `群 ${rawId.slice(0, 8)}` : '已删除账号的聊天';
}

export type ChatRootTag = 'chat' | 'context' | 'history' | 'before' | 'batch' | 'after' | 'recent';

export interface SerializeChatOptions {
  /** Invalid zones throw a RangeError from Intl. */
  timeZone: string;
  rootTag: ChatRootTag;
  /** Renders now="YYYY-MM-DD HH:mm" on the root element. */
  rootNow?: Date;
  /** Replaces the 'self' mention token. */
  selfDisplayName: string;
  includeInferredAddressees?: boolean;
  /** Default true; false renders attachments without their #id (judgment inputs). */
  includeAttachmentIds?: boolean;
  maxCharsPerMessage?: number;
  /** Seqs exempt from maxCharsPerMessage. */
  fullMessageSeqs?: ReadonlySet<number>;
  /** Picture and video text past this length is cut (settings.media.maxOcrChars). */
  maxOcrChars: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of untrusted control chars
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// Bracket markers and mention delimiters: neither may come from untrusted text.
const FORBIDDEN_MARKERS_RE = /[⟦⟧\uE000\uE001]/g;

/**
 * Sanitize untrusted display names / memory strings so users cannot spoof system markers.
 */
export function sanitizeDisplayName(raw: string): string {
  const cleaned = raw
    .replace(FORBIDDEN_MARKERS_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? headOf(cleaned, NAME_MAX_CHARS) : '群友';
}

export function sanitizeOptionalLabel(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(FORBIDDEN_MARKERS_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? headOf(cleaned, NAME_MAX_CHARS) : null;
}

/**
 * Sanitize untrusted chat or memory body text while preserving legitimate line breaks.
 */
export function sanitizeUntrustedText(raw: string): string {
  return raw.replace(FORBIDDEN_MARKERS_RE, '').replace(CONTROL_CHARS_RE, '');
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
}

export function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface DateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    // Throws RangeError for an unknown zone, which is the documented failure mode.
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getDatePartsInTz(date: Date, timeZone: string): DateParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string => {
    const value = parts.find((p) => p.type === type)?.value;
    if (value === undefined) {
      throw new Error(`Intl.DateTimeFormat returned no ${type} part`);
    }
    return value;
  };
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
  };
}

/** 'YYYY-MM-DD HH:mm' (24-hour) in the given zone; unambiguous across days. */
export function formatAbsoluteTimestamp(date: Date, timeZone: string): string {
  const p = getDatePartsInTz(date, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

function attachmentShortId(att: SerializableAttachment, includeIds: boolean): string {
  return includeIds && att.contentId && !att.fileGone ? ` #${att.contentId.slice(0, 8)}` : '';
}

const VISUAL_NOUNS = { image: '图片', gif: '动图', video: '视频' } as const;

/**
 * The description fields of a picture or video come from one source each, so a combination no
 * source produces is a bug of the caller and is refused rather than rendered half-way.
 */
function checkVisualAttachment(att: SerializableAttachment): void {
  const where = `${att.kind} attachment`;
  if ((att.describedBy === undefined) !== (att.description === undefined)) {
    throw new Error(`${where}: description and describedBy go together`);
  }
  if (att.describedBy !== undefined && att.describeState !== undefined) {
    throw new Error(`${where}: a described attachment has no describeState`);
  }
  if (att.ocrText !== undefined && att.describedBy !== 'auto') {
    throw new Error(`${where}: ocrText comes only with an auto description`);
  }
  if (att.visualKind !== undefined && (att.describedBy !== 'auto' || att.kind === 'video')) {
    throw new Error(`${where}: visualKind comes only with an auto picture description`);
  }
  if (att.describedBy === 'sticker' && att.kind === 'video') {
    throw new Error(`${where}: only pictures match stickers`);
  }
}

function renderVisualAttachment(
  att: SerializableAttachment & { kind: 'image' | 'gif' | 'video' },
  maxOcrChars: number,
  shortId: string,
): string {
  checkVisualAttachment(att);
  const noun = VISUAL_NOUNS[att.kind];
  const description = att.description ?? '';
  switch (att.describedBy) {
    case 'sticker':
      return `[表情${shortId}：${description}]`;
    case 'manual':
      return `[${noun}${shortId}：${description}]`;
    case 'auto': {
      const ocr = att.ocrText ? cutText(att.ocrText, maxOcrChars) : '';
      if (att.kind === 'video') {
        return `[视频${shortId}：${description}${ocr ? `｜文字：${ocr}` : ''}]`;
      }
      const kindLabel =
        att.visualKind !== undefined && att.visualKind !== 'other'
          ? ` ${VISUAL_KIND_LABELS[att.visualKind]}`
          : '';
      return `[${noun}${shortId}${kindLabel}：${description}${ocr ? `｜图上文字：${ocr}` : ''}]`;
    }
    case undefined:
      return att.describeState === 'unavailable'
        ? `[${noun}${shortId}：看不了]`
        : `[${noun}${shortId}]`;
  }
}

/** A Bilibili card: the video once it is known, otherwise the card's title alone. */
function renderBilibiliCard(card: NonNullable<SerializableAttachment['bilibili']>): string {
  const parts = [
    stripMentionDelimiters(card.title),
    card.uploader ? `UP主 ${stripMentionDelimiters(card.uploader)}` : '',
    card.url ?? '',
  ].filter((part) => part !== '');
  return `[B站视频卡片${parts.length > 0 ? `：${parts.join('｜')}` : ''}]`;
}

function renderAttachment(
  att: SerializableAttachment,
  maxOcrChars: number,
  includeIds: boolean,
): string {
  if (att.bilibili !== undefined && att.kind !== 'card') {
    throw new Error(`${att.kind} attachment: only a card shares a Bilibili video`);
  }
  const shortId = attachmentShortId(att, includeIds);
  switch (att.kind) {
    case 'sticker':
      // Own stickers carry no id: the model picks stickers from its list, never by code.
      return att.description ? `[表情：${att.description}]` : '[表情]';
    case 'mall_face':
      return `[商城表情${att.label ? `：${att.label}` : ''}]`;
    case 'card':
      if (att.bilibili !== undefined) return renderBilibiliCard(att.bilibili);
      return `[卡片${att.label ? `：${att.label}` : ''}]`;
    case 'audio':
      return att.asrText ? `[语音${shortId}：${att.asrText}]` : `[语音${shortId}]`;
    case 'video':
    case 'gif':
    case 'image':
      return renderVisualAttachment({ ...att, kind: att.kind }, maxOcrChars, shortId);
    case 'file':
      return att.label ? `[文件${shortId}：${att.label}]` : `[文件${shortId}]`;
  }
}

function requireMaxOcrChars(maxOcrChars: number): void {
  if (!Number.isInteger(maxOcrChars) || maxOcrChars < 1) {
    throw new Error(`maxOcrChars must be a positive integer, got ${maxOcrChars}`);
  }
}

/**
 * One attachment as it appears in a message body: sanitized like the body and XML-escaped, ready
 * to go inside an element.
 */
export function renderAttachmentText(
  att: SerializableAttachment,
  opts: { maxOcrChars: number; includeId: boolean },
): string {
  requireMaxOcrChars(opts.maxOcrChars);
  return escapeXmlText(
    sanitizeUntrustedText(renderAttachment(att, opts.maxOcrChars, opts.includeId)),
  );
}

/**
 * Renders text that may hold mention tokens. Text between tokens is sanitized, so stray
 * delimiters and forbidden markers never reach the output; each token becomes "@name".
 */
export function renderMentionText(
  text: string,
  mentions: readonly SerializableMention[],
  selfDisplayName: string,
): string {
  const byKey = new Map(mentions.map((m) => [m.key, m]));
  let out = '';
  let last = 0;
  for (const match of text.matchAll(MENTION_TOKEN_RE)) {
    out += sanitizeUntrustedText(text.slice(last, match.index));
    const key = match[1] ?? '';
    if (key === 'all') {
      out += '@全体成员';
    } else if (key === 'self') {
      out += `@${sanitizeDisplayName(selfDisplayName)}`;
    } else {
      const mention = byKey.get(key);
      out += mention ? `@${sanitizeDisplayName(mention.displayName)}` : '@群友';
    }
    last = match.index + match[0].length;
  }
  out += sanitizeUntrustedText(text.slice(last));
  return out;
}

/** uids of single-user mentions plus 'all'; the self mention is carried by at_you instead. */
function mentionAttribute(mentions: readonly SerializableMention[]): string[] {
  const out: string[] = [];
  for (const m of mentions) {
    const value = m.key === 'self' ? null : m.key === 'all' ? 'all' : m.uid;
    if (value !== null && !out.includes(value)) out.push(value);
  }
  return out;
}

/** An excerpt of what a message quotes, as an element ahead of the message's own words. */
function renderQuote(quote: SerializableQuote, selfDisplayName: string): string {
  const attrs: string[] = [];
  if (quote.seq !== null) attrs.push(` id="m${quote.seq}"`);
  if (quote.isSelf) {
    attrs.push(' from="我"');
  } else if (quote.authorName !== null) {
    attrs.push(` from="${escapeXmlAttr(sanitizeDisplayName(quote.authorName))}"`);
  }
  const uid = quote.isSelf ? SELF_UID : quote.uid;
  if (uid !== null) attrs.push(` uid="${escapeXmlAttr(uid)}"`);
  const text = renderMentionText(quote.text, quote.mentions, selfDisplayName)
    .replace(/\s+/g, ' ')
    .trim();
  return `<quote${attrs.join('')}>${escapeXmlText(cutText(text, QUOTE_MAX_CHARS))}</quote>`;
}

/**
 * Single source of truth for serializing chat messages across:
 * Main Session, Judgment Layer, Memory Extraction, and Active Recall.
 */
export function serializeChatMessages(
  messages: readonly SerializableMessage[],
  options: SerializeChatOptions,
): string {
  const { timeZone, rootTag, selfDisplayName } = options;
  const includeInferredAddressees = options.includeInferredAddressees ?? true;
  const includeAttachmentIds = options.includeAttachmentIds ?? true;
  const maxOcrChars = options.maxOcrChars;
  requireMaxOcrChars(maxOcrChars);
  // Validate the zone up front so an empty list fails the same way as a full one.
  getFormatter(timeZone);

  const lines: string[] = [];
  for (const msg of messages) {
    const attrs = [
      `id="m${msg.seq}"`,
      `time="${escapeXmlAttr(formatAbsoluteTimestamp(msg.timestamp, timeZone))}"`,
    ];

    const fromLabel = msg.isSelf ? '我' : sanitizeDisplayName(msg.displayName);
    attrs.push(`from="${escapeXmlAttr(fromLabel)}"`);

    if (!msg.isSelf) {
      const callAs = sanitizeOptionalLabel(msg.salutation);
      if (callAs) {
        attrs.push(`call_as="${escapeXmlAttr(callAs)}"`);
      }
    }
    attrs.push(`uid="${escapeXmlAttr(msg.isSelf ? SELF_UID : msg.uid)}"`);
    if (msg.isOperator) {
      attrs.push('operator="yes"');
    }
    if (msg.memberRole === 'owner' || msg.memberRole === 'admin') {
      attrs.push(`role="${msg.memberRole}"`);
    }
    if (msg.isBot && !msg.isSelf) {
      attrs.push('bot="yes"');
    }
    if (msg.isAtBot) {
      attrs.push('at_you="yes"');
    }
    if (msg.recalled) {
      attrs.push('recalled="yes"');
    }
    const mentioned = mentionAttribute(msg.mentions);
    if (mentioned.length > 0) {
      attrs.push(`mentions="${escapeXmlAttr(mentioned.join(','))}"`);
    }
    if (includeInferredAddressees && msg.inferredTo && msg.inferredTo.length > 0) {
      attrs.push(`inferred_to="${escapeXmlAttr(msg.inferredTo.join(','))}"`);
    }

    const bodyParts: string[] = [];
    const cleanText = renderMentionText(msg.text, msg.mentions, selfDisplayName).trim();
    if (cleanText.length > 0) {
      bodyParts.push(cleanText);
    }

    for (const att of msg.attachments) {
      bodyParts.push(
        sanitizeUntrustedText(renderAttachment(att, maxOcrChars, includeAttachmentIds)),
      );
    }

    let combinedBody = bodyParts.join(' ');
    if (options.maxCharsPerMessage !== undefined && !options.fullMessageSeqs?.has(msg.seq)) {
      combinedBody = cutText(combinedBody, options.maxCharsPerMessage);
    }

    const quote = msg.quote ? renderQuote(msg.quote, selfDisplayName) : '';
    lines.push(`<msg ${attrs.join(' ')}>${quote}${escapeXmlText(combinedBody)}</msg>`);
  }

  const rootAttrs = options.rootNow
    ? ` now="${escapeXmlAttr(formatAbsoluteTimestamp(options.rootNow, timeZone))}"`
    : '';
  return lines.length === 0
    ? `<${rootTag}${rootAttrs} />`
    : `<${rootTag}${rootAttrs}>\n${lines.join('\n')}\n</${rootTag}>`;
}
