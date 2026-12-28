import type { ChatType, MemberEvent, MemberRole } from '@eku-pi/shared';
import type { ForwardedRecord, OpenableForwardedFile } from '../messages/forwarded-record.js';

export interface InboundMention {
  /** member_openid (group), or the tag id when no mentions[] entry matches. */
  platformUserId: string;
  scope: 'single' | 'all';
  /** mentions[].username */
  username?: string;
  /** mentions[].member_nickname */
  groupNickname?: string;
  memberRole?: MemberRole;
  isBot?: boolean;
  isSelf: boolean;
}

export interface InboundAttachment {
  kind: 'image' | 'gif' | 'video' | 'audio' | 'file' | 'mall_face' | 'card';
  label?: string;
  asrText?: string;
  /**
   * Absolute https URL; absent for mall_face and card, and when the platform's URL is not https.
   * It must come from the platform itself, never from message text: it is downloaded without the
   * check for private addresses that SafeFetcher makes.
   */
  downloadUrl?: string;
  declaredSize?: number;
  width?: number;
  height?: number;
  /**
   * A mini-program card the app can resolve (kind 'card' only). It names the video by its title;
   * previewUrl is the card's cover picture, null when the card's was not an absolute https URL.
   */
  card?: { app: 'bilibili'; title: string; previewUrl: string | null };
}

export interface InboundMessageEvent {
  accountId: string;
  eventType: string;
  chatType: ChatType;
  /** Group openid, or exactly `dm:${user_openid}` for direct messages. */
  platformGroupId: string;
  platformMsgId: string;
  platformUserId: string;
  unionOpenid?: string;
  platformUsername?: string;
  /** The sender's avatar picture, an absolute https URL. */
  avatarUrl?: string;
  groupNickname?: string;
  /** Absent when the event does not carry it, so a stored role is kept. */
  memberRole?: MemberRole;
  /** Absent when the event does not carry it, like memberRole. */
  isBotPlatform?: boolean;
  isAtBot: boolean;
  msgIdx?: string;
  refMsgIdx?: string;
  refFallbackText?: string;
  /** Finds the quoted message where refMsgIdx is the index of no known one. */
  quotedContent?: QuotedContent;
  /** The stretch of refMsgIdx that is the same in every msgIdx of one author in this chat. */
  quotedAuthorMark?: { at: number; text: string };
  rawContent: string;
  /**
   * Mention placeholders: U+E000 p:<platformUserId> U+E001 for users, U+E000 all U+E001 and
   * U+E000 self U+E001. Both delimiters are stripped from user text first, so they cannot be forged.
   */
  normalizedContent: string;
  /** Distinct, in content order. */
  mentions: InboundMention[];
  /** Ids seen with is_you=true; the gateway persists them on the account. */
  selfMentionIds: string[];
  attachments: InboundAttachment[];
  /** The pictures and videos of the chat record it forwards; absent for any other message. */
  forwardedFiles?: OpenableForwardedFile[];
  /** The platform's notice that the user came or left. No reply can be tied to it. */
  memberEvent?: MemberEvent;
  timestamp: number;
}

/** What a message says, as far as a quote of it tells. */
export interface MessageContent {
  /** As in normalizedContent, but without its mentions. */
  text: string;
  /** Each by its label, and by its content id where the platform's file name gives it away. */
  attachments: Array<{ label: string; contentId: string | null }>;
}

export interface QuotedContent extends MessageContent {
  /** What the quoted message quotes in turn, null where that cannot be told; absent for no reply. */
  quotes?: MessageContent | null;
}

/** Synchronous: stores the message before returning and throws when that fails. */
export type InboundMessageHandler = (event: InboundMessageEvent) => void;

export interface OutboundMediaPayload {
  contentId: string;
  /** Relative to the media directory. */
  relativePath: string;
  mimeType: string;
  /** QQ file_type: 1 image, 2 video, 3 voice, 4 file. */
  fileType: 1 | 2 | 3 | 4;
  byteSize: number;
  /** `${contentId}${ext}` */
  fileName: string;
}

/** Whom a mention token of an outbound text stands for. */
export interface OutboundMention {
  /** The key inside the token. */
  key: string;
  platformUserId: string;
  /** Written after an @ where the platform cannot make a real mention. */
  displayName: string;
}

/** A link shown as a card. The platform fetches the cover itself and refuses the card without it. */
export interface OutboundCard {
  /** 1 to 50 characters. */
  title: string;
  /** 1 to 200 characters. */
  description: string;
  /** Like coverUrl an https URL of at most 1024 characters. */
  url: string;
  coverUrl: string;
}

export interface OutboundSendRequest {
  chatType: ChatType;
  platformTargetId: string;
  /** Holds a mention token for each @ of `mentions`, and no other. */
  text?: string;
  mentions?: readonly OutboundMention[];
  media?: OutboundMediaPayload;
  /** A message of its own: neither text nor media goes with it. */
  card?: OutboundCard;
  replyToRefIdx?: string;
  passiveToken: {
    platformMsgId: string;
    msgSeq: number;
  } | null;
  allowMarkdown: boolean;
}

export type SendErrorCategory =
  | 'passive_expired'
  | 'duplicate_success'
  | 'content_rejected'
  | 'markdown_forbidden'
  | 'too_long'
  | 'unsupported_media_format'
  | 'media_too_large'
  | 'retryable'
  | 'permanent_reject';

export interface OutboundSendResult {
  ok: boolean;
  platformMsgId?: string;
  refIdx?: string;
  sentAt: number;
  usedMarkdown: boolean;
  /** QQ refused the passive token; the active fallback may still have succeeded. */
  passiveRejected?: boolean;
  /**
   * The send used a cached file_info, QQ rejected it with a code that may mean the file_info has
   * expired, and the entry was deleted. The caller resends once with a new msg_seq,
   * because only it can allocate one.
   */
  fileInfoInvalidated?: boolean;
  /**
   * The send failed without the platform saying that it refused the message (no answer, a server
   * error), so the message may be in the chat all the same.
   */
  mayHaveArrived?: boolean;
  errorCategory?: SendErrorCategory;
  errorCode?: number;
  errorMessage?: string;
}

export interface GroupInfoResult {
  ok: boolean;
  groupName?: string;
  /** What the owner wrote about the group. */
  description?: string;
  /** The platform's category of the group. */
  category?: string;
  tags?: readonly string[];
  memberNum?: number;
  /** The platform refuses the request to this bot whatever the group. */
  denied?: boolean;
  error?: string;
}

export interface GroupAnnouncement {
  /** 'instruction' is the note shown to new members. */
  kind: 'announcement' | 'instruction';
  text: string;
  /** null when the platform gave no readable time. */
  publishedAt: number | null;
  publisherName: string | null;
  pinned: boolean;
  /** Absolute https URLs. */
  images: readonly string[];
}

export type GroupAnnouncementsResult =
  | { ok: true; announcements: readonly GroupAnnouncement[]; hasMore: boolean }
  | { ok: false; denied: boolean; code?: number; error: string };

/**
 * Which group messages the platform delivers to the bot: all of them, only those that @ it, or a
 * setting whose deliveries are not known.
 */
export type GroupReceiveScope = 'all' | 'at_only' | 'unclear';

export type GroupReceiveScopeResult =
  { ok: true; scope: GroupReceiveScope } | { ok: false; code?: number; error: string };

/**
 * What an adapter learned about the receive scope of its groups:
 * - changed: the platform reported the group's new scope;
 * - recheck: a change may have gone unreported, in one group or (null) in any of them.
 */
export type ReceiveScopeNotice =
  | { kind: 'changed'; platformGroupId: string; scope: GroupReceiveScope }
  | { kind: 'recheck'; platformGroupId: string | null };

export type RecallRefusal =
  /** The platform's time limit for taking a message back has passed. */
  'too_late' | 'already_recalled' | 'no_permission' | 'failed';

export type RecallResult =
  { ok: true } | { ok: false; reason: RecallRefusal; code?: number; error: string };

export type TypingResult = { ok: true } | { ok: false; code?: number; error: string };

export interface PlatformAdapter {
  readonly accountId: string;
  start(): Promise<void>;
  stop(options?: { preserveStatus?: boolean }): Promise<void>;
  /**
   * Whether a message has a chance to go out: false while the platform cannot be reached and after
   * the adapter gave up. During the first check of start() it waits for the result. A turn is not
   * started without it, so what the turn would deliver waits. Never throws.
   */
  canReach?(): Promise<boolean>;
  sendMessage(req: OutboundSendRequest): Promise<OutboundSendResult>;
  /** Takes back a message the bot sent. */
  recallMessage(req: {
    chatType: ChatType;
    platformTargetId: string;
    platformMsgId: string;
  }): Promise<RecallResult>;
  /**
   * Shows the other side of a direct chat that she is typing, for `seconds` or until her next
   * message, or with 0 takes that back. platformMsgId is the message she is answering. Never
   * throws.
   */
  showTyping?(req: {
    platformUserId: string;
    platformMsgId: string;
    seconds: number;
  }): Promise<TypingResult>;
  fetchGroupInfo?(
    platformGroupId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<GroupInfoResult>;
  /** The group's newest announcements, pinned ones and the note to new members first. */
  fetchGroupAnnouncements?(
    platformGroupId: string,
    limit: number,
  ): Promise<GroupAnnouncementsResult>;
  fetchGroupReceiveScope?(platformGroupId: string): Promise<GroupReceiveScopeResult>;
  /** Where the member's avatar can be downloaded. */
  memberAvatarUrl?(platformUserId: string): string;
  /** The chat record a member forwarded as the message of this raw content; null for any other. */
  readForwardedRecord?(rawContent: string): ForwardedRecord | null;
}
