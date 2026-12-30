import {
  encodeMentionToken,
  type MemberEvent,
  type MemberRole,
  stripMentionDelimiters,
} from '@eku-pi/shared';
import { z } from 'zod';
import { type ForwardedRecord, isOpenableFile } from '../../messages/forwarded-record.js';
import { oneLine } from '../../util/text.js';
import type {
  InboundAttachment,
  InboundMention,
  InboundMessageEvent,
  MessageContent,
  QuotedContent,
} from '../platform.js';
import {
  type ListedContent,
  parseRecord,
  quotedMessage,
  readableRecord,
} from './forwarded-record.js';
import { contentIdOf } from './picture-name.js';

/** A QQ dispatch is missing a field the bot needs, or a field has an unexpected type. */
export class QqPayloadError extends Error {
  override name = 'QqPayloadError';
}

export const QQ_MESSAGE_EVENT_TYPES = [
  'GROUP_AT_MESSAGE_CREATE',
  'GROUP_MESSAGE_CREATE',
  'C2C_MESSAGE_CREATE',
] as const;

export type QqMessageEventType = (typeof QQ_MESSAGE_EVENT_TYPES)[number];

const MEMBER_EVENTS = {
  GROUP_MEMBER_ADD: 'join',
  GROUP_MEMBER_REMOVE: 'leave',
} as const satisfies Record<string, MemberEvent>;

/** Bracketed like the attachments of a message: not words the member wrote. */
const MEMBER_EVENT_TEXT: Record<MemberEvent, string> = {
  join: '[加入了群聊]',
  leave: '[退出了群聊]',
};

/** What a group member event reports; null for any other event. */
export function qqMemberEventOf(eventType: string): MemberEvent | null {
  return Object.hasOwn(MEMBER_EVENTS, eventType)
    ? MEMBER_EVENTS[eventType as keyof typeof MEMBER_EVENTS]
    : null;
}

export function isQqMessageEventType(eventType: string): eventType is QqMessageEventType {
  return (QQ_MESSAGE_EVENT_TYPES as readonly string[]).includes(eventType);
}

// QQ leaves optional fields out, or sends "" / 0 / null for them; all of these mean "not given".
const optionalText = z
  .string()
  .nullish()
  .transform((v) => (v ? v : undefined));
const optionalCount = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .transform((v) => (v ? v : undefined));
const optionalFlag = z
  .boolean()
  .nullish()
  .transform((v) => v ?? undefined);

// Loose objects: QQ adds fields over time, and only the fields read here are validated.
const authorSchema = z.looseObject({
  member_openid: optionalText,
  user_openid: optionalText,
  union_openid: optionalText,
  username: optionalText,
  member_nickname: optionalText,
  member_role: optionalText,
  avatar: optionalText,
  bot: optionalFlag,
});

const mentionSchema = z.looseObject({
  id: optionalText,
  member_openid: optionalText,
  user_openid: optionalText,
  username: optionalText,
  member_nickname: optionalText,
  member_role: optionalText,
  bot: optionalFlag,
  is_you: optionalFlag,
  scope: optionalText,
});

const attachmentSchema = z.looseObject({
  url: optionalText,
  filename: optionalText,
  size: optionalCount,
  width: optionalCount,
  height: optionalCount,
  content_type: optionalText,
  voice_wav_url: optionalText,
  asr_refer_text: optionalText,
});

const arkSchema = z.looseObject({
  title: optionalText,
  content: optionalText,
  desc: optionalText,
  ark_type: optionalText,
  // A mini-program card's own parts: the app it opens, its title and its cover picture.
  fields: z
    .looseObject({ source: optionalText, title: optionalText, preview: optionalText })
    .nullish(),
});

const messageSchema = z.looseObject({
  id: z.string().min(1),
  content: z.string().nullish(),
  timestamp: z.string().min(1),
  group_openid: optionalText,
  author: authorSchema,
  mentions: z.array(mentionSchema).nullish(),
  attachments: z.array(attachmentSchema).nullish(),
  message_scene: z.looseObject({ ext: z.array(z.string()).nullish() }).nullish(),
  msg_elements: z
    .array(
      z.looseObject({
        content: z.string().nullish(),
        text_element: z.looseObject({ content: z.string().nullish() }).nullish(),
        // These only help to find the quoted message: a malformed one must not lose this message.
        attachments: z
          .array(z.looseObject({ filename: optionalText }))
          .nullish()
          .catch(undefined),
        ark_data: arkSchema.nullish().catch(undefined),
      }),
    )
    .nullish(),
  ark_data: arkSchema.nullish(),
});

type QqMessagePayload = z.infer<typeof messageSchema>;
type QqMentionPayload = z.infer<typeof mentionSchema>;
type QqQuotedElement = NonNullable<QqMessagePayload['msg_elements']>[number];

// One pass over all tag kinds, so text decoded from one of them can never be read as another. The
// last kind is a link that QQ draws as a card, such as a file sent with 闪传: the layout of the
// card is part of its address, thousands of characters long.
const TAG_RE =
  /<@!?([A-Za-z0-9_-]{1,120})>|<faceType=(\d+),faceId="([^"]*)",ext="([^"]*)">|\[([^\][<>\n]+)\]\(mqqapi:\/\/markdown\/node\?([^()\s]*)\)/g;

// faceType 4: a store sticker that arrives as its name only. faceType 6: a saved sticker whose
// picture arrives as an attachment of the same message, so its tag adds nothing.
const FACE_MALL = '4';
const FACE_SAVED_STICKER = '6';

/** Receives each optional detail that was left out because it was malformed. */
type IgnoreDetail = (detail: string) => void;

function parseMemberRole(raw: string | undefined, ignore: IgnoreDetail): MemberRole | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'owner' || raw === 'admin' || raw === 'member') return raw;
  ignore(`Unknown member_role ${JSON.stringify(raw)}`);
  return undefined;
}

function decodeFaceLabel(extB64: string): string {
  if (!extB64) return '';
  try {
    const json = JSON.parse(Buffer.from(extB64, 'base64').toString('utf8')) as { text?: unknown };
    if (typeof json.text !== 'string') return '';
    return stripMentionDelimiters(json.text).replace(/^\[|\]$/g, '');
  } catch {
    // An unreadable face label still renders as a generic face.
    return '';
  }
}

/** The title in the layout of a drawn link; empty when it shows none. */
function drawnTitle(query: string): string {
  let layout: unknown;
  try {
    layout = JSON.parse(new URLSearchParams(query).get('json') ?? '');
  } catch {
    return '';
  }
  // The list grows while it is walked, so a deeply nested layout needs no deep stack.
  const parts = [layout];
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue;
    const { viewId, text } = part as { viewId?: unknown; text?: unknown };
    if (viewId === 'title' && typeof text === 'string' && text.trim() !== '') {
      return oneLine(stripMentionDelimiters(text));
    }
    for (const child of Object.values(part)) parts.push(child);
  }
  return '';
}

/** What a reader sees of a drawn link: its name and its title, such as [闪传：课程表.pdf]. */
function drawnLinkText(name: string, query: string): string {
  const title = drawnTitle(query);
  return title === '' ? `[${name}]` : `[${name}：${title}]`;
}

/**
 * Text quoted or forwarded from other messages, which come without their mentions and stickers:
 * each tag becomes what a reader would see, and none of them counts as an @ in this message.
 */
function withPlainTags(text: string, isSelfId: (id: string) => boolean): string {
  return text.replace(
    TAG_RE,
    (_tag, id?: string, _type?: string, _faceId?: string, ext = '', link?: string, query = '') => {
      if (link !== undefined) return drawnLinkText(link, query);
      if (id === undefined) return `[${decodeFaceLabel(ext) || '表情'}]`;
      if (id === 'all') return encodeMentionToken('all');
      return isSelfId(id) ? encodeMentionToken('self') : '[@某人]';
    },
  );
}

/** The forwarded chat record a message's raw content is; null for any other message. */
export function parseForwardedRecord(
  rawContent: string,
  knownSelfIds: ReadonlySet<string>,
): ForwardedRecord | null {
  const record = parseRecord(stripMentionDelimiters(rawContent));
  if (record === null) return null;
  const plain = (text: string) => withPlainTags(text, (id) => knownSelfIds.has(id));
  return {
    ...record,
    messages: record.messages.map((m) => ({ ...m, text: plain(m.text), quote: plain(m.quote) })),
  };
}

/**
 * Older pushes give scheme-relative URLs. Anything that is not https afterwards is left out, and
 * the attachment is kept without a download.
 */
function downloadUrlOf(raw: string | undefined, ignore: IgnoreDetail): string | undefined {
  if (raw === undefined) return undefined;
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw;
  return httpsUrlOf(absolute, 'Attachment URL', ignore) ?? undefined;
}

// How QQ names the Bilibili app in a mini-program card.
const BILIBILI_CARD_SOURCE = '哔哩哔哩';

/** Reported to onIgnoredDetail when QQ's summary of a Bilibili card is left out of the body. */
export const CARD_SUMMARY_DETAIL = 'card_summary_text';

/** `raw` when it is an absolute https URL; anything else is reported as `what` and left out. */
function httpsUrlOf(raw: string, what: string, ignore: IgnoreDetail): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    ignore(`${what} is not an absolute URL: ${JSON.stringify(raw)}`);
    return null;
  }
  if (parsed.protocol !== 'https:') {
    ignore(`${what} is not https: ${JSON.stringify(raw)}`);
    return null;
  }
  return raw;
}

/** The card's cover picture; only an absolute https URL is kept. */
function cardPreviewUrlOf(raw: string | undefined, ignore: IgnoreDetail): string | null {
  if (raw === undefined) {
    ignore('Card without a preview URL');
    return null;
  }
  return httpsUrlOf(raw, 'Card preview URL', ignore);
}

/**
 * A Bilibili video shared as a QQ mini-program card: the card names the video by its title only,
 * with no link or id. Null for every other ark, which keeps the generic card label.
 */
function bilibiliCard(
  ark: QqMessagePayload['ark_data'],
  ignore: IgnoreDetail,
): InboundAttachment | null {
  if (ark?.ark_type !== 'miniapp' || ark.fields?.source !== BILIBILI_CARD_SOURCE) return null;
  const title = stripMentionDelimiters(ark.fields.title ?? '');
  if (title.trim() === '') return null;
  return {
    kind: 'card',
    label: title,
    card: { app: 'bilibili', title, previewUrl: cardPreviewUrlOf(ark.fields.preview, ignore) },
  };
}

function parseExtKv(extList: readonly string[] | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of extList ?? []) {
    const eq = entry.indexOf('=');
    if (eq > 0) map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return map;
}

function parseAttachments(payload: QqMessagePayload, ignore: IgnoreDetail): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  for (const att of payload.attachments ?? []) {
    const ct = att.content_type?.toLowerCase() ?? '';
    const common = {
      // The file name is kept as the label: QQ names images by their MD5, which the download
      // cross-checks, and a file's name is what the model sees.
      ...(att.filename !== undefined ? { label: stripMentionDelimiters(att.filename) } : {}),
      ...(att.size !== undefined ? { declaredSize: att.size } : {}),
    };
    if (ct === 'voice' || ct.startsWith('audio/') || att.asr_refer_text !== undefined) {
      const downloadUrl = downloadUrlOf(att.voice_wav_url ?? att.url, ignore);
      out.push({
        kind: 'audio',
        ...common,
        ...(att.asr_refer_text !== undefined
          ? { asrText: stripMentionDelimiters(att.asr_refer_text) }
          : {}),
        ...(downloadUrl !== undefined ? { downloadUrl } : {}),
      });
      continue;
    }
    const kind: InboundAttachment['kind'] =
      ct === 'image/gif'
        ? 'gif'
        : ct.startsWith('image/')
          ? 'image'
          : ct.startsWith('video/')
            ? 'video'
            : 'file';
    const downloadUrl = downloadUrlOf(att.url, ignore);
    out.push({
      kind,
      ...common,
      ...(downloadUrl !== undefined ? { downloadUrl } : {}),
      ...(kind !== 'file' && att.width !== undefined ? { width: att.width } : {}),
      ...(kind !== 'file' && att.height !== undefined ? { height: att.height } : {}),
    });
  }
  return out;
}

const quotedTextOf = (el: QqQuotedElement): string => el.content ?? el.text_element?.content ?? '';

/** A message from a quote in the form its own push was stored in. */
function storedForm(
  listed: ListedContent,
  isSelfId: (id: string) => boolean,
  otherLabels: readonly string[] = [],
): MessageContent {
  if ('record' in listed) {
    return { text: withPlainTags(listed.record, isSelfId), attachments: [] };
  }
  const labels: string[] = [];
  const text = listed.text.replace(
    TAG_RE,
    (_tag, id?: string, type?: string, _faceId?: string, ext = '', link?: string, query = '') => {
      if (link !== undefined) return drawnLinkText(link, query);
      if (id !== undefined || type === FACE_SAVED_STICKER) return '';
      const label = decodeFaceLabel(ext);
      if (type !== FACE_MALL) return `[${label || '表情'}]`;
      labels.push(label);
      return '';
    },
  );
  return {
    text: text.trim(),
    attachments: [...labels, ...listed.fileNames, ...otherLabels]
      .filter((label) => label !== '')
      .map((label) => ({ label, contentId: contentIdOf(label) })),
  };
}

function quotedContentOf(
  element: QqQuotedElement | undefined,
  isSelfId: (id: string) => boolean,
): QuotedContent | undefined {
  if (element === undefined) return undefined;
  const card = bilibiliCard(element.ark_data, () => {});
  if (card) {
    return { text: '', attachments: [{ label: card.label ?? '', contentId: null }] };
  }
  const quoted = quotedMessage(stripMentionDelimiters(quotedTextOf(element)));
  if (quoted === null) return undefined;
  const { own, quotes } = quoted;
  const names = (element.attachments ?? []).map((a) => stripMentionDelimiters(a.filename ?? ''));
  const content = storedForm(own, isSelfId, names);
  if (quotes) return { ...content, quotes: storedForm(quotes, isSelfId) };
  if (content.text === '' && content.attachments.length === 0) return undefined;
  return quotes === null ? { ...content, quotes } : content;
}

// 96 bytes in base64: 16 for the message, 32 for its sender, 32 for whom it went to, 16 for the
// chat. The stretches hold the characters that carry no bits of a neighbour.
const MSG_IDX_RE =
  /^REFIDX_[A-Za-z0-9+/]{22}([A-Za-z0-9+/]{42})[A-Za-z0-9+/]{43}([A-Za-z0-9+/]{21})$/;
const SENDER_AT = 'REFIDX_'.length + 22;

/**
 * QQ does not document what its indexes are made of, so the sender is only read from one that
 * agrees with the index of the quoting message on the chat both stand in.
 */
function quotedAuthorMarkOf(
  msgIdx: string | undefined,
  refMsgIdx: string | undefined,
): { at: number; text: string } | undefined {
  const [, , chat] = MSG_IDX_RE.exec(msgIdx ?? '') ?? [];
  const [, sender, quotedChat] = MSG_IDX_RE.exec(refMsgIdx ?? '') ?? [];
  return sender !== undefined && chat === quotedChat ? { at: SENDER_AT, text: sender } : undefined;
}

interface MentionLookup {
  byId: Map<string, QqMentionPayload>;
  untagged: Set<QqMentionPayload>;
}

function mentionIds(m: QqMentionPayload): string[] {
  return [m.member_openid, m.id, m.user_openid].filter((v): v is string => v !== undefined);
}

/** An entry that cannot be read is left out; a tag in the content still names its id. */
function buildMentionLookup(
  mentions: readonly QqMentionPayload[],
  ignore: IgnoreDetail,
): MentionLookup {
  const byId = new Map<string, QqMentionPayload>();
  const untagged = new Set<QqMentionPayload>();
  for (const m of mentions) {
    if (m.scope !== undefined && m.scope !== 'all' && m.scope !== 'single') {
      ignore(`Unknown mention scope ${JSON.stringify(m.scope)}`);
      continue;
    }
    const ids = mentionIds(m);
    if (ids.length === 0 && m.scope !== 'all' && m.is_you !== true) {
      ignore('Mention entry without an id');
      continue;
    }
    for (const id of ids) byId.set(id, m);
    untagged.add(m);
  }
  return { byId, untagged };
}

function singleMention(
  platformUserId: string,
  entry: QqMentionPayload | undefined,
  ignore: IgnoreDetail,
): InboundMention {
  const memberRole = parseMemberRole(entry?.member_role, ignore);
  return {
    platformUserId,
    scope: 'single',
    isSelf: false,
    ...(entry?.username !== undefined ? { username: entry.username } : {}),
    ...(entry?.member_nickname !== undefined ? { groupNickname: entry.member_nickname } : {}),
    ...(memberRole !== undefined ? { memberRole } : {}),
    ...(entry?.bot !== undefined ? { isBot: entry.bot } : {}),
  };
}

const memberEventSchema = z.looseObject({
  group_openid: z.string().min(1),
  member_openid: z.string().min(1),
  union_openid: z.string().nullish(),
  /** Unix seconds. */
  timestamp: z.number().int().positive(),
});

/**
 * Turns GROUP_MEMBER_ADD or GROUP_MEMBER_REMOVE into an event of that member. QQ sends no name
 * and no message id with it, so the id is made from what identifies the notice.
 */
export function parseQqMemberEvent(input: {
  accountId: string;
  eventType: string;
  payload: unknown;
}): InboundMessageEvent {
  const { eventType } = input;
  const memberEvent = qqMemberEventOf(eventType);
  if (memberEvent === null) throw new QqPayloadError(`Not a member event: ${eventType}`);
  const parsed = memberEventSchema.safeParse(input.payload);
  if (!parsed.success) {
    throw new QqPayloadError(`Invalid ${eventType} payload: ${z.prettifyError(parsed.error)}`);
  }
  const { group_openid, member_openid, union_openid, timestamp } = parsed.data;
  return {
    accountId: input.accountId,
    eventType,
    chatType: 'group',
    platformGroupId: group_openid,
    platformMsgId: `${eventType}:${group_openid}:${member_openid}:${timestamp}`,
    platformUserId: member_openid,
    ...(union_openid ? { unionOpenid: union_openid } : {}),
    // Whoever comes back is no longer the admin they may have been.
    ...(memberEvent === 'join' ? { memberRole: 'member' } : {}),
    isAtBot: false,
    rawContent: '',
    normalizedContent: MEMBER_EVENT_TEXT[memberEvent],
    mentions: [],
    selfMentionIds: [],
    attachments: [],
    memberEvent,
    timestamp: timestamp * 1000,
  };
}

/**
 * Turns a QQ message dispatch into the platform-neutral event. Throws QqPayloadError when a
 * required field is missing or malformed; nothing is filled in with a placeholder id. A malformed
 * optional detail (attachment URL, member role, mention entry) is left out and reported to
 * onIgnoredDetail, so the rest of the message is still kept.
 */
export function parseQqMessage(input: {
  accountId: string;
  eventType: string;
  payload: unknown;
  knownSelfIds: ReadonlySet<string>;
  onIgnoredDetail?: (detail: string) => void;
}): InboundMessageEvent {
  const { eventType } = input;
  const ignore: IgnoreDetail = input.onIgnoredDetail ?? (() => {});
  if (!isQqMessageEventType(eventType)) {
    throw new QqPayloadError(`Not a message event: ${eventType}`);
  }
  const parsed = messageSchema.safeParse(input.payload);
  if (!parsed.success) {
    throw new QqPayloadError(`Invalid ${eventType} payload: ${z.prettifyError(parsed.error)}`);
  }
  const payload = parsed.data;
  const isGroup = eventType !== 'C2C_MESSAGE_CREATE';

  let platformUserId: string;
  let platformGroupId: string;
  if (isGroup) {
    if (payload.group_openid === undefined) {
      throw new QqPayloadError(`${eventType} without group_openid`);
    }
    if (payload.author.member_openid === undefined) {
      throw new QqPayloadError(`${eventType} without author.member_openid`);
    }
    platformUserId = payload.author.member_openid;
    platformGroupId = payload.group_openid;
  } else {
    if (payload.author.user_openid === undefined) {
      throw new QqPayloadError(`${eventType} without author.user_openid`);
    }
    platformUserId = payload.author.user_openid;
    platformGroupId = `dm:${platformUserId}`;
  }

  const timestamp = Date.parse(payload.timestamp);
  if (Number.isNaN(timestamp)) {
    throw new QqPayloadError(`Invalid timestamp ${JSON.stringify(payload.timestamp)}`);
  }

  const rawContent = payload.content ?? '';
  const lookup = buildMentionLookup(payload.mentions ?? [], ignore);
  const selfMentionIds = new Set<string>();
  for (const m of payload.mentions ?? []) {
    if (m.is_you === true) for (const id of mentionIds(m)) selfMentionIds.add(id);
  }
  const isSelfId = (id: string) => input.knownSelfIds.has(id) || selfMentionIds.has(id);

  const attachments: InboundAttachment[] = [];
  const mentions = new Map<string, InboundMention>();
  let isAtBot =
    eventType === 'GROUP_AT_MESSAGE_CREATE' || (payload.mentions ?? []).some((m) => m.is_you);
  const card = bilibiliCard(payload.ark_data, ignore);
  // A member cannot add text to a card share: the content is QQ's own summary of the card, which
  // would repeat the card line in other words.
  if (card && rawContent !== '') ignore(CARD_SUMMARY_DETAIL);
  // Untrusted text loses the private-use delimiters first, so mention tokens cannot be forged.
  const received = card ? '' : stripMentionDelimiters(rawContent);
  const record = readableRecord(received);
  const forwardedFiles = (parseRecord(received)?.messages ?? [])
    .flatMap((m) => m.files)
    .filter(isOpenableFile);
  const content = record === null ? received : '';
  let text = record === null ? '' : withPlainTags(record, isSelfId);
  let last = 0;
  for (const match of content.matchAll(TAG_RE)) {
    text += content.slice(last, match.index);
    last = match.index + match[0].length;
    const link = match[5];
    if (link !== undefined) {
      text += drawnLinkText(link, match[6] ?? '');
      continue;
    }
    const tagId = match[1];
    if (tagId === undefined) {
      const faceType = match[2] ?? '';
      const label = decodeFaceLabel(match[4] ?? '');
      if (faceType === FACE_MALL) {
        attachments.push({ kind: 'mall_face', ...(label ? { label } : {}) });
      } else if (faceType !== FACE_SAVED_STICKER) {
        text += label ? `[${label}]` : '[表情]';
      }
      continue;
    }
    const entry = lookup.byId.get(tagId);
    if (entry) lookup.untagged.delete(entry);
    if (tagId === 'all' || entry?.scope === 'all') {
      text += encodeMentionToken('all');
      if (!mentions.has('all')) {
        mentions.set('all', { platformUserId: 'all', scope: 'all', isSelf: false });
      }
      continue;
    }
    if (entry?.is_you === true || isSelfId(tagId)) {
      isAtBot = true;
      text += encodeMentionToken('self');
      if (!mentions.has('self')) {
        mentions.set('self', { platformUserId: tagId, scope: 'single', isSelf: true });
      }
      continue;
    }
    const targetId = entry?.member_openid ?? tagId;
    text += encodeMentionToken(`p:${targetId}`);
    if (!mentions.has(targetId)) mentions.set(targetId, singleMention(targetId, entry, ignore));
  }
  text += content.slice(last);

  // Entries QQ listed without a tag in the content still say who the message mentions.
  for (const entry of lookup.untagged) {
    if (entry.scope === 'all') {
      if (!mentions.has('all')) {
        mentions.set('all', { platformUserId: 'all', scope: 'all', isSelf: false });
      }
    } else if (entry.is_you === true) {
      const id = mentionIds(entry)[0];
      if (id !== undefined && !mentions.has('self')) {
        mentions.set('self', { platformUserId: id, scope: 'single', isSelf: true });
      }
    } else {
      const id = mentionIds(entry)[0];
      if (id !== undefined && !mentions.has(id)) mentions.set(id, singleMention(id, entry, ignore));
    }
  }

  if (card) {
    attachments.push(card);
  } else if (payload.ark_data) {
    const parts = [payload.ark_data.title, payload.ark_data.content, payload.ark_data.desc].filter(
      (s): s is string => s !== undefined && s.trim().length > 0,
    );
    if (parts.length > 0) {
      attachments.push({ kind: 'card', label: stripMentionDelimiters(parts.join('｜')) });
    }
  }
  attachments.push(...parseAttachments(payload, ignore));

  const extKv = parseExtKv(payload.message_scene?.ext);
  const msgIdx = extKv.get('msg_idx');
  const refMsgIdx = extKv.get('ref_msg_idx');
  const refFallbackParts = (payload.msg_elements ?? [])
    .map(quotedTextOf)
    .filter((s) => s.trim().length > 0)
    .map((s) => {
      const quoted = stripMentionDelimiters(s);
      return withPlainTags(readableRecord(quoted) ?? quoted, isSelfId).trim();
    });
  const refFallbackText = refFallbackParts.length > 0 ? refFallbackParts.join(' ') : undefined;
  const quotedContent = quotedContentOf(payload.msg_elements?.[0], isSelfId);
  const quotedAuthorMark = quotedAuthorMarkOf(msgIdx, refMsgIdx);

  const author = payload.author;
  const memberRole = isGroup ? parseMemberRole(author.member_role, ignore) : undefined;
  const avatarUrl =
    author.avatar !== undefined ? httpsUrlOf(author.avatar, 'Avatar URL', ignore) : null;

  return {
    accountId: input.accountId,
    eventType,
    chatType: isGroup ? 'group' : 'dm',
    platformGroupId,
    platformMsgId: payload.id,
    platformUserId,
    ...(author.union_openid !== undefined ? { unionOpenid: author.union_openid } : {}),
    ...(author.username !== undefined ? { platformUsername: author.username } : {}),
    ...(avatarUrl !== null ? { avatarUrl } : {}),
    ...(author.member_nickname !== undefined ? { groupNickname: author.member_nickname } : {}),
    ...(memberRole !== undefined ? { memberRole } : {}),
    ...(author.bot !== undefined ? { isBotPlatform: author.bot } : {}),
    isAtBot,
    ...(msgIdx !== undefined ? { msgIdx } : {}),
    ...(refMsgIdx !== undefined ? { refMsgIdx } : {}),
    ...(refFallbackText !== undefined ? { refFallbackText } : {}),
    ...(quotedContent !== undefined ? { quotedContent } : {}),
    ...(quotedAuthorMark !== undefined ? { quotedAuthorMark } : {}),
    rawContent,
    normalizedContent: text.trim(),
    mentions: [...mentions.values()],
    selfMentionIds: [...selfMentionIds],
    attachments,
    ...(record !== null ? { forwardedFiles } : {}),
    timestamp,
  };
}
