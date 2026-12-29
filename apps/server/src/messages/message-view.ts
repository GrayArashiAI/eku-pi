import {
  MENTION_TOKEN_RE,
  resolveMemberDisplayName,
  SELF_UID,
  type SerializableAttachment,
  type SerializableMention,
  type SerializableMessage,
  type SerializableQuote,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { cardResolutionSchema } from '../bilibili/cards.js';
import type { DatabaseHandle } from '../db/database.js';
import {
  type EntityViewKey,
  type MessageMediaRow,
  MessageRepository,
  type MessageRow,
} from '../db/messages.js';
import { groupMemberProfiles, messages, userMappings, users } from '../db/schema.js';
import {
  describeStatusSchema,
  MediaItemRepository,
  type MediaItemWithFile,
  visualKindSchema,
} from '../media/repository.js';
import {
  type DescribedCandidate,
  loadManualCandidates,
  loadStickerCandidates,
  matchSticker,
  nearestDescribed,
  type StickerCandidate,
  type VisualMatchConfig,
  visualSigOf,
} from '../media/visual-match.js';

export interface MessageViewContext {
  view: EntityViewKey;
  selfDisplayName: string;
}

const MESSAGE_ID_RE = /^m([1-9][0-9]{0,15})$/;
const USER_SHORT_ID_RE = /^u([1-9][0-9]{0,9})$/;

export function formatMessageId(seq: number): string {
  return `m${seq}`;
}

/** Strict: 'm' plus a positive integer without leading zeros; anything else is null. */
export function parseMessageId(id: string): number | null {
  const match = MESSAGE_ID_RE.exec(id);
  if (!match?.[1]) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

export function formatUserShortId(n: number): string {
  return `u${n}`;
}

/**
 * Strict: 'u' plus a positive integer without leading zeros; anything else is null, SELF_UID too,
 * since the bot is no member.
 */
export function parseUserShortId(id: string): number | null {
  const match = USER_SHORT_ID_RE.exec(id);
  if (!match?.[1]) return null;
  return Number(match[1]);
}

const idListSchema = z.array(z.string());
const memberRoleSchema = z.enum(['owner', 'admin', 'member']);
export const attachmentKindSchema = z.enum([
  'image',
  'gif',
  'video',
  'audio',
  'file',
  'mall_face',
  'card',
  'sticker',
]);
/** message_media.status */
export const attachmentStatusSchema = z.enum([
  'pending',
  'ok',
  'failed',
  'too_large',
  'expired',
  'skipped',
]);
const cardStatusSchema = z.enum(['pending', 'resolved', 'unresolved', 'failed', 'skipped']);

type UserRow = typeof users.$inferSelect;
type ProfileRow = typeof groupMemberProfiles.$inferSelect;
type MappingRow = typeof userMappings.$inferSelect;
type VisualAttachmentKind = 'image' | 'gif' | 'video';
type AttachmentStatus = z.infer<typeof attachmentStatusSchema>;
type DescriptionFields = Pick<
  SerializableAttachment,
  'description' | 'describedBy' | 'ocrText' | 'visualKind' | 'describeState'
>;

/**
 * A member's name as one account sees them. The mapping of that account names the user as its
 * bot sees them; another account's mapping is only a fallback for users linked across accounts,
 * and with no account (a book-wide prompt) the newest mapping names them.
 */
export function memberDisplayName(input: {
  user: UserRow | undefined;
  profile: ProfileRow | undefined;
  mappings: readonly MappingRow[];
  accountId: string | null;
}): string {
  const own = input.mappings.find((m) => m.accountId === input.accountId);
  const newest = [...input.mappings].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
  return resolveMemberDisplayName({
    manualName: input.user?.displayName,
    groupNickname: input.profile?.nickname,
    platformUsername: (own ?? newest)?.platformUsername,
    fallbackId: null,
  });
}

/** Sticker and manual-description candidates with the thresholds, loaded once per build. */
interface Matching {
  cfg: VisualMatchConfig;
  stickers: StickerCandidate[];
  manuals: DescribedCandidate[];
}

export const ATTACHMENT_NAMES: Record<SerializableAttachment['kind'], string> = {
  image: '图片',
  gif: '动图',
  video: '视频',
  audio: '语音',
  file: '文件',
  mall_face: '商城表情',
  card: '卡片',
  sticker: '表情',
};

/** An attachment by its kind, and by its label unless that is a file name nobody sees. */
function attachmentName(media: MessageMediaRow): string {
  const kind = attachmentKindSchema.parse(media.kind);
  const named = ['card', 'file', 'mall_face', 'sticker'].includes(kind);
  return `[${ATTACHMENT_NAMES[kind]}${named && media.label ? `：${media.label}` : ''}]`;
}

/** Everything one build needs, loaded with one query per table. */
interface Lookup {
  ctx: MessageViewContext;
  users: Map<string, UserRow>;
  profiles: Map<string, ProfileRow>;
  mappings: Map<string, MappingRow[]>;
  quoted: Map<string, MessageRow>;
  media: Map<string, MessageMediaRow[]>;
  mediaItems: Map<string, MediaItemWithFile>;
  /** null when no stored picture of the build could match anything. */
  matching: Matching | null;
}

export interface MessageViewOptions {
  visualMatch: () => VisualMatchConfig;
}

/**
 * The one conversion from stored rows to SerializableMessage, shared by the gateway, read_chat,
 * judgment and memory, so every prompt shows the same ids, names, attributes and descriptions.
 */
export class MessageViewBuilder {
  private readonly messagesRepo: MessageRepository;
  private readonly mediaRepo: MediaItemRepository;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly opts: MessageViewOptions,
  ) {
    this.messagesRepo = new MessageRepository(handle);
    this.mediaRepo = new MediaItemRepository(handle);
  }

  /** Rows must belong to ctx.view. Loads related rows in batched queries, never per row. */
  build(ctx: MessageViewContext, rows: readonly MessageRow[]): SerializableMessage[] {
    for (const row of rows) {
      if (row.groupId !== ctx.view.groupId || row.accountId !== ctx.view.accountId) {
        throw new Error(`Message ${row.id} is outside the requested view`);
      }
    }
    if (rows.length === 0) return [];
    const lookup = this.load(ctx, rows);
    return rows.map((row) => this.toMessage(lookup, row));
  }

  /** A stored picture or video that came with no message, as an attachment of one would read. */
  storedVisual(contentId: string): SerializableAttachment {
    const mediaItems = this.mediaRepo.listWithFiles([contentId]);
    const item = mediaItems.get(contentId);
    if (!item) throw new Error(`Media item ${contentId} is missing`);
    const kind = attachmentKindSchema.parse(item.mediaKind);
    if (kind !== 'image' && kind !== 'gif' && kind !== 'video') {
      throw new Error(`Media item ${contentId} is ${kind}, not a picture or video`);
    }
    return {
      kind,
      contentId,
      ...(item.hasFile ? {} : { fileGone: true }),
      ...this.descriptionOf({ mediaItems, matching: this.matching() }, kind, 'ok', contentId),
    };
  }

  private matching(): Matching {
    return {
      cfg: this.opts.visualMatch(),
      stickers: loadStickerCandidates(this.handle),
      manuals: loadManualCandidates(this.handle),
    };
  }

  private load(ctx: MessageViewContext, rows: readonly MessageRow[]): Lookup {
    const db = this.handle.db;
    const refIds = unique(rows.map((r) => r.refMessageId));
    const quotedRows =
      refIds.length > 0 ? db.select().from(messages).where(inArray(messages.id, refIds)).all() : [];
    const quoted = new Map(quotedRows.map((r) => [r.id, r]));

    const userIds = unique([
      ...[...rows, ...quotedRows].flatMap((r) => [
        r.userId,
        ...parseIdList(r.mentionedUserIdsJson),
      ]),
      ...rows.flatMap((r) => marksOf(r).filter((id) => id !== SELF_MARK)),
    ]);
    const userRows =
      userIds.length > 0 ? db.select().from(users).where(inArray(users.id, userIds)).all() : [];
    const profileRows =
      userIds.length > 0
        ? db
            .select()
            .from(groupMemberProfiles)
            .where(
              and(
                eq(groupMemberProfiles.groupId, ctx.view.groupId),
                inArray(groupMemberProfiles.userId, userIds),
              ),
            )
            .all()
        : [];
    const mappingRows =
      userIds.length > 0
        ? db.select().from(userMappings).where(inArray(userMappings.userId, userIds)).all()
        : [];
    const mappings = new Map<string, MappingRow[]>();
    for (const m of mappingRows) {
      const list = mappings.get(m.userId);
      if (list) list.push(m);
      else mappings.set(m.userId, [m]);
    }

    const media = this.messagesRepo.listMedia([...rows, ...quotedRows].map((r) => r.id));
    const shown = rows.flatMap((r) => media.get(r.id) ?? []);
    const contentIds = unique(shown.map((m) => (m.status === 'ok' ? m.contentId : null)));
    const items = this.mediaRepo.listWithFiles(contentIds);
    // Stickers and manual descriptions are matched at render time, so an edit or a changed
    // threshold shows at once; both sets are small and only loaded when a picture could match.
    const matchable = shown.some(
      (m) =>
        (m.kind === 'image' || m.kind === 'gif') &&
        m.status === 'ok' &&
        m.contentId !== null &&
        (items.get(m.contentId)?.manualDescription ?? null) === null,
    );

    return {
      ctx,
      users: new Map(userRows.map((u) => [u.id, u])),
      profiles: new Map(profileRows.map((p) => [p.userId, p])),
      mappings,
      quoted,
      media,
      mediaItems: items,
      matching: matchable ? this.matching() : null,
    };
  }

  private toMessage(lookup: Lookup, row: MessageRow): SerializableMessage {
    const base = {
      seq: row.seq,
      isAtBot: row.isAtBot,
      mentions: this.mentionsOf(lookup, row),
      timestamp: new Date(row.createdAt),
      text: row.normalizedContent,
      attachments: this.attachmentsOf(lookup, row),
      ...this.quoteOf(lookup, row),
    };
    if (row.direction === 'out') {
      if (row.inferredToJson !== null) {
        throw new Error(`Outbound message ${row.id} has judgment marks`);
      }
      return {
        ...base,
        uid: SELF_UID,
        displayName: lookup.ctx.selfDisplayName,
        isSelf: true,
        isOperator: false,
        memberRole: 'member',
        isBot: true,
        ...(row.recalledAt !== null ? { recalled: true } : {}),
      };
    }
    if (row.direction !== 'in') {
      throw new Error(`Message ${row.id} has unknown direction ${row.direction}`);
    }
    if (row.userId === null) {
      throw new Error(`Inbound message ${row.id} has no user`);
    }
    const user = lookup.users.get(row.userId);
    const profile = lookup.profiles.get(row.userId);
    if (!user || !profile) {
      // Ingest creates the profile with the message, so this is an invariant violation.
      throw new Error('member profile missing');
    }
    return {
      ...base,
      uid: formatUserShortId(profile.shortId),
      displayName: this.displayName(lookup, row.userId),
      salutation: user.salutation,
      isSelf: false,
      isOperator: user.isOperator,
      memberRole: memberRoleSchema.parse(profile.memberRole),
      isBot: user.isBotManual || (lookup.mappings.get(user.id) ?? []).some((m) => m.isBotPlatform),
      ...this.inferredToOf(lookup, row),
    };
  }

  /** Stored marks as uids; null (never judged) adds nothing. */
  private inferredToOf(lookup: Lookup, row: MessageRow): { inferredTo?: string[] } {
    if (row.inferredToJson === null) return {};
    return {
      inferredTo: marksOf(row).map((id) => {
        if (id === SELF_MARK) return SELF_UID;
        const profile = lookup.profiles.get(id);
        if (!profile) {
          throw new Error(`Message ${row.id} marks user ${id}, who has no member profile`);
        }
        return formatUserShortId(profile.shortId);
      }),
    };
  }

  private displayName(lookup: Lookup, userId: string): string {
    return memberDisplayName({
      user: lookup.users.get(userId),
      profile: lookup.profiles.get(userId),
      mappings: lookup.mappings.get(userId) ?? [],
      accountId: lookup.ctx.view.accountId,
    });
  }

  /** Mentions in the order their tokens appear; '@all' is listed, the self mention is not. */
  private mentionsOf(lookup: Lookup, row: MessageRow): SerializableMention[] {
    const ids = parseIdList(row.mentionedUserIdsJson);
    const tokenKeys = [...row.normalizedContent.matchAll(MENTION_TOKEN_RE)].map((m) => m[1]);
    const ordered = unique([
      ...tokenKeys.filter((k) => k === 'all' || ids.includes(k ?? '')),
      ...ids,
    ]);
    const out: SerializableMention[] = [];
    for (const key of ordered) {
      if (key === 'all') {
        out.push({ key: 'all', uid: null, displayName: '全体成员' });
        continue;
      }
      // A user missing from the DB is left out, so its token renders as a generic name.
      if (!lookup.users.has(key)) continue;
      const profile = lookup.profiles.get(key);
      out.push({
        key,
        uid: profile ? formatUserShortId(profile.shortId) : null,
        displayName: this.displayName(lookup, key),
      });
    }
    return out;
  }

  private quoteOf(lookup: Lookup, row: MessageRow): { quote?: SerializableQuote } {
    const ref = row.refMessageId !== null ? lookup.quoted.get(row.refMessageId) : undefined;
    if (ref) {
      const isSelf = ref.direction === 'out';
      const author = isSelf ? null : ref.userId;
      const profile = author !== null ? lookup.profiles.get(author) : undefined;
      return {
        quote: {
          seq: ref.seq,
          authorName: isSelf
            ? lookup.ctx.selfDisplayName
            : author !== null
              ? this.displayName(lookup, author)
              : null,
          uid: profile ? formatUserShortId(profile.shortId) : null,
          isSelf,
          text: [ref.normalizedContent, ...(lookup.media.get(ref.id) ?? []).map(attachmentName)]
            .filter((part) => part !== '')
            .join(' '),
          mentions: this.mentionsOf(lookup, ref),
        },
      };
    }
    if (row.refFallbackText !== null) {
      return {
        quote: {
          seq: null,
          authorName: null,
          uid: null,
          isSelf: false,
          text: row.refFallbackText,
          mentions: [],
        },
      };
    }
    return {};
  }

  private attachmentsOf(lookup: Lookup, row: MessageRow): SerializableAttachment[] {
    return (lookup.media.get(row.id) ?? []).map((m) => {
      const kind = attachmentKindSchema.parse(m.kind);
      const status = attachmentStatusSchema.parse(m.status);
      if (m.cardApp !== null && kind !== 'card') {
        throw new Error(`Attachment ${m.messageId}#${m.ordinal} of kind ${kind} has a card app`);
      }
      const att: SerializableAttachment = { kind };
      const stored = status === 'ok' && m.contentId !== null ? m.contentId : null;
      if (stored !== null) {
        att.contentId = stored;
        if (!lookup.mediaItems.get(stored)?.hasFile) att.fileGone = true;
      }
      if (kind === 'sticker') {
        // Own stickers carry the description they were sent with.
        if (m.label !== null) att.description = m.label;
        return att;
      }
      if (m.asrText !== null) att.asrText = m.asrText;
      if (m.label !== null) att.label = m.label;
      if (kind === 'image' || kind === 'gif' || kind === 'video') {
        Object.assign(att, this.descriptionOf(lookup, kind, status, stored));
      }
      if (m.cardApp !== null) att.bilibili = bilibiliCardOf(m);
      return att;
    });
  }

  /**
   * First match wins: the item's own manual description or (pictures) a near-identical item's,
   * a sticker match (pictures), the auto description; otherwise the state, where 看不了 is kept
   * for content that cannot be read at all, and a describer failure reads like a pending one
   * while the file is there.
   */
  private descriptionOf(
    lookup: Pick<Lookup, 'mediaItems' | 'matching'>,
    kind: VisualAttachmentKind,
    status: AttachmentStatus,
    stored: string | null,
  ): DescriptionFields {
    const item = stored !== null ? lookup.mediaItems.get(stored) : undefined;
    if (item?.manualDescription != null) {
      return { describedBy: 'manual', description: item.manualDescription };
    }
    const picture = kind !== 'video';
    if (picture && stored !== null && lookup.matching !== null) {
      const { cfg, stickers, manuals } = lookup.matching;
      const sig = item ? visualSigOf(item) : { dhashHex: null, avgRgb: null, greyStdev: null };
      const manual = nearestDescribed({ contentId: stored, ...sig }, manuals, cfg);
      if (manual) return { describedBy: 'manual', description: manual.text };
      const sticker = matchSticker({ contentId: stored, ...sig }, stickers, cfg);
      if (sticker) return { describedBy: 'sticker', description: sticker.description };
    }
    if (item?.autoDescription != null) {
      const auto: DescriptionFields = { describedBy: 'auto', description: item.autoDescription };
      if (item.autoOcrText) auto.ocrText = item.autoOcrText;
      if (picture && item.autoKind !== null) {
        auto.visualKind = visualKindSchema.parse(item.autoKind);
      }
      return auto;
    }
    switch (status) {
      case 'failed':
      case 'expired':
      case 'too_large':
        return { describeState: 'unavailable' };
      case 'skipped':
        return {};
      case 'pending':
        return { describeState: 'pending' };
      case 'ok': {
        if (!item?.hasFile) return { describeState: 'unavailable' };
        const describeStatus = describeStatusSchema.parse(item.describeStatus);
        switch (describeStatus) {
          case 'unsupported':
            return { describeState: 'unavailable' };
          case 'failed':
            return { describeState: 'failed' };
          case 'none':
            return { describeState: 'pending' };
          case 'ok':
            throw new Error(`Media item ${item.contentId} is described but has no description`);
        }
      }
    }
  }
}

/**
 * A Bilibili card as the model sees it: the video it resolved to, or until then (and when it
 * never does) the card's own title.
 */
function bilibiliCardOf(m: MessageMediaRow): NonNullable<SerializableAttachment['bilibili']> {
  const where = `Card ${m.messageId}#${m.ordinal}`;
  if (m.cardApp !== 'bilibili') throw new Error(`${where} names an unknown app ${m.cardApp}`);
  if (m.label === null) throw new Error(`${where} has no title`);
  if (cardStatusSchema.parse(m.cardStatus) !== 'resolved') {
    return { title: m.label, uploader: null, url: null };
  }
  const result = cardResolutionSchema.parse(JSON.parse(m.cardResultJson ?? 'null'));
  if (result.status !== 'resolved') throw new Error(`${where} is resolved without a video`);
  return { title: result.title, uploader: result.uploader, url: result.url };
}

function parseIdList(json: string): string[] {
  return idListSchema.parse(JSON.parse(json));
}

/** The mark for her own persona in messages.inferred_to_json; every other entry is a users.id. */
export const SELF_MARK = 'self';

function marksOf(row: MessageRow): string[] {
  return row.inferredToJson === null ? [] : parseIdList(row.inferredToJson);
}

function unique<T>(values: ReadonlyArray<T | null | undefined>): T[] {
  const out: T[] = [];
  const seen = new Set<T>();
  for (const v of values) {
    if (v === null || v === undefined || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}
