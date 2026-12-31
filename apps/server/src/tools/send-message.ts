import path from 'node:path';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  type ChatType,
  formatAbsoluteTimestamp,
  headOf,
  MENTION_TOKEN_RE,
  SELF_UID,
  sliceEnd,
  stripMentionDelimiters,
  type TriggerType,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { Type } from 'typebox';
import type {
  OutboundMediaPayload,
  OutboundMention,
  PlatformAdapter,
} from '../adapters/platform.js';
import { plainMentions } from '../adapters/qq/markdown.js';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRow } from '../db/entities.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  MessageRepository,
  type MessageRow,
  type NewMessageMedia,
  type PassiveReplyToken,
} from '../db/messages.js';
import { personaStickerPacks, stickers } from '../db/schema.js';
import type { ApproveSend, SendDraft } from '../gateway/send-approvals.js';
import { omittedNote } from '../gateway/turn-input.js';
import type { TriggerRef, WakeupRef } from '../gateway/types.js';
import type { PreSendOutcome } from '../judgment/engine.js';
import type { SendFile, SendPreparation, SendPreparer } from '../media/send-prep.js';
import {
  formatMessageId,
  formatUserShortId,
  parseMessageId,
  parseUserShortId,
} from '../messages/message-view.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { CardSources, LinkCards, PreparedCard } from './link-card.js';
import { type MediaIdResolver, parseMediaId } from './media-id.js';
import {
  findMentionTarget,
  type MentionTarget,
  placeMentions,
  shortIdsWrittenIn,
} from './mentions.js';
import type { WorkspaceFiles } from './workspace-files.js';

export const SEND_MESSAGE_TOOL = 'send_message';

const FAKE_TAG_RE = /\[(?:表情|sticker|emoji)\s*[:：#][^\]\n]{1,60}\]/gi;
const NO_SPLIT_STRUCTURAL_RE = /(```|^#{1,6}\s|^[-*+]\s|^\d+\.\s|^\|.+\|)/m;
/** What is left to do with a link that could not go out as a card. */
const LINK_INSTEAD = '还想分享的话，把网址写在 text 里发。';
/** Path separators, what Windows forbids in a name, and control characters. */
const UNSAFE_NAME_RE = /[\\/:*?"<>|\p{C}]/gu;
const MAX_FILE_NAME_CHARS = 100;
/** QQ rejects longer text messages. */
const MAX_SEGMENT_CHARS = 4000;
/** Messages one text is split into at most. */
const MAX_SPLIT_SEGMENTS = 3;

function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('\n', maxChars);
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = sliceEnd(remaining, maxChars);
    }
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Light outbound cleanup and blank-line segmentation:
 * - removes fabricated `[表情: ...]` text tags;
 * - splits on blank lines up to MAX_SPLIT_SEGMENTS, unless the text has code, lists, tables or headings;
 * - drops a segment that repeats an earlier one word for word. A similar one stays, because it
 *   may be the second of two options and she is told that everything went out.
 */
export function cleanAndSplitDraftText(rawText: string, splitMessages: boolean): string[] {
  const stripped = rawText.replace(FAKE_TAG_RE, '').trim();
  if (stripped.length === 0) return [];

  let segments: string[];
  if (!splitMessages || NO_SPLIT_STRUCTURAL_RE.test(stripped)) {
    segments = [stripped];
  } else {
    const rawParas = stripped
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (rawParas.length <= MAX_SPLIT_SEGMENTS) {
      segments = rawParas;
    } else {
      // Paragraphs beyond the limit go into the last allowed segment.
      segments = [
        ...rawParas.slice(0, MAX_SPLIT_SEGMENTS - 1),
        rawParas.slice(MAX_SPLIT_SEGMENTS - 1).join('\n\n'),
      ];
    }
  }

  return [...new Set(segments)].flatMap((seg) => splitLongText(seg, MAX_SEGMENT_CHARS));
}

const sendMessageProperties = {
  text: Type.Optional(Type.String({ description: '消息正文。' })),
  sticker_id: Type.Optional(
    Type.String({ description: '表情包清单里的编号。要和文字一起发时，同时填 text。' }),
  ),
  media_id: Type.Optional(
    Type.String({ description: '要重发的附件编号，即聊天记录里附件的 #编号。' }),
  ),
  file: Type.Optional(
    Type.String({
      description: '要发的文件的路径，例如工作区里的 notes.md、共享区域里的 /shared/a.png。',
    }),
  ),
  as_file: Type.Optional(
    Type.String({ description: '要把图片或视频作为文件发时填文件名，例如 视频.mp4。' }),
  ),
  // Described by what the chat's cards can share.
  card: Type.Optional(Type.String()),
  reply_to: Type.Optional(Type.String({ description: '要引用的消息编号，例如 m12。' })),
  at: Type.Optional(
    Type.Array(Type.String(), {
      description:
        '要 @ 的成员的 uid，例如 ["u3"]。对方会收到通知，只用来叫人，平常回复不要用。@ 默认加在 text 开头；要放在句子中间，就在 text 的那个位置写 @u3。',
    }),
  ),
  continue: Type.Optional(
    Type.Boolean({ description: 'true 表示发完还要继续调用工具；不传则发完即结束本轮。' }),
  ),
};
const sendMessageSchema = Type.Object(sendMessageProperties);

/** What a chat's send_message can do; a parameter that could only be refused is not offered. */
export interface SendMessageOffer {
  stickers: boolean;
  /** media_id also takes a picture or video she opened. */
  openedMedia: boolean;
  /** Files of her workspace, and the shared ones. */
  files: boolean;
  /** null: no cards. */
  cards: CardSources | null;
  replyQuote: boolean;
  mentions: boolean;
}

function cardDescription(sources: CardSources): string {
  const what =
    sources.videos && sources.pages ? 'B 站视频或网页' : sources.videos ? 'B 站视频' : '网页';
  return `要分享的${what}的网址，会发成带标题、简介和封面的卡片。text 里不要再写这个网址。`;
}

function offeredSchema(offer: SendMessageOffer): typeof sendMessageSchema {
  const { text, sticker_id, media_id, file, as_file, reply_to, at } = sendMessageProperties;
  // Every parameter left out is optional, so a call by this schema still has the full type.
  return Type.Object({
    text,
    ...(offer.stickers ? { sticker_id } : {}),
    media_id: offer.openedMedia
      ? Type.Optional(
          Type.String({ description: '要发的附件的 #编号，来自聊天记录，或打开过的图片和视频。' }),
        )
      : media_id,
    ...(offer.files ? { file } : {}),
    as_file,
    ...(offer.cards
      ? { card: Type.Optional(Type.String({ description: cardDescription(offer.cards) })) }
      : {}),
    ...(offer.replyQuote ? { reply_to } : {}),
    ...(offer.mentions ? { at } : {}),
    continue: sendMessageProperties.continue,
  }) as typeof sendMessageSchema;
}

export interface PreSendCheckInput {
  entityId: string;
  turnId: string;
  /**
   * The turn's triggers, ascending seq: the messages the draft replies to. Empty in a turn the
   * wakeups alone started, until a steer adds one.
   */
  triggers: readonly TriggerRef[];
  /** The delivered wakeups a non-operator had a hand in; the check reads their prompts. */
  wakeups: ReadonlyArray<{ no: number; prompt: string }>;
  draft: {
    text: string;
    stickerDescription: string | null;
    cardTitle: string | null;
    file: { name: string; excerpt: string | null } | null;
    replyToSeq: number | null;
  };
  seenToSeq: number;
  checkedToSeq: number;
  /** false: only the injection question (DMs, and the call right after the last revise bounce). */
  freshCheck: boolean;
  triggeredByNonOperator: boolean;
  reviseAvailable: boolean;
}

export type PreSendCheck = (
  input: PreSendCheckInput,
  signal: AbortSignal,
) => Promise<PreSendOutcome>;

/** The judge behind send_message's pre-send check (judgment/pre-send.ts). */
export interface PreSendPort {
  /** Sends are checked only for entities with judgment configured. */
  isConfigured(entity: EntityRow): boolean;
  check: PreSendCheck;
}

/** The turn's pre-send state, as send_message reads and moves it. */
export interface PreSendContext {
  check: PreSendCheck;
  /** Group chats only; a DM is asked the injection question alone. */
  freshCheckEnabled: boolean;
  /** capabilities.preSendInjectionCheck */
  injectionCheck: boolean;
  /** Max inbound seq an earlier check of this turn covered. */
  getCheckedToSeq(): number;
  setCheckedToSeq(seq: number): void;
  revisionsLeft(): number;
  /** Uses one revision; using the last one makes the next call skip the fresh-message check. */
  consumeRevision(): void;
  /** Reads and clears the skip set by the last revision. */
  takeSkipFreshCheck(): boolean;
}

export interface SendMessageToolContext {
  entityId: string;
  /** The running turn; written to the outbound rows' turn_id. */
  turnId: string;
  view: EntityViewKey;
  personaId: string;
  chatType: ChatType;
  platformTargetId: string;
  allowMarkdown: boolean;
  splitMessages: boolean;
  allowReplyQuote: boolean;
  /** Only where a mention really notifies: a group, on an account that may send Markdown. */
  allowMention: boolean;
  isAtOnlyGroup: boolean;
  /**
   * The newest trigger; the passive reply token prefers its message. null in a turn the wakeups
   * alone started, until a steer adds one.
   */
  trigger: TriggerRef | null;
  /** Every trigger of the turn, those of the steers the model has seen included, ascending seq. */
  triggers: readonly TriggerRef[];
  /** Written to the outbound rows' reply_mode, so her proactive replies count toward her share. */
  triggerType: TriggerType;
  /** Fired wakeups the turn delivered, by fire_at. */
  wakeups: readonly WakeupRef[];
  /** Also true once a steer from a non-operator is queued, before the model has seen it. */
  triggeredByNonOperator: boolean;
  timeZone: string;
  /** Highest seq the model has seen this turn: starts at RunEntityTurnInput.viewMaxSeq; read_chat raises it. */
  getSeenToSeq(): number;
  raiseSeenToSeq(seq: number): void;
  /** null when judgment is not configured for the entity: sends are not checked. */
  preSend: PreSendContext | null;
  /** The owner decides about each message; null where nobody has to. */
  approve: ApproveSend | null;
  /** A check blocked this call for good, unlike one that asks for a rewrite. */
  onBlock(): void;
  /**
   * Shows the messages the turn has not seen right behind this call's result, for a call they
   * turned back. false when the turn does not take them.
   */
  announceNew(): Promise<boolean>;
  onSentMessageRecord: (internalMsgId: string) => void;
  /** A send ended without an answer from QQ, so the group may have the message. */
  onUnclearSend(): void;
}

export interface SendMessageToolDetails {
  sentMessageIds: string[];
  bounced?: boolean;
}

interface OutboundMedia {
  payload: OutboundMediaPayload;
  /** Keeps the original content id, whichever file goes out for it. */
  row: NewMessageMedia;
  /** What the pre-send check reads for a sticker; null for any other media. */
  stickerDescription: string | null;
  /** What it reads for a file from the sandbox, or for a name she gave a file. */
  file: PreSendCheckInput['draft']['file'];
  /**
   * Runs once the message carrying it is recorded. Gives what it shows, for a picture or video
   * that she knows only by its file name.
   */
  onSent?: (messageId: string) => string | null;
  /** Ends the pin that keeps the file until the send is over. */
  release: () => void;
}

class ToolInputError extends Error {}

/**
 * The upload carries the prepared file's own content id, so QQ's file_info cache keys on it. The
 * group sees the name of a file, so it goes out under `name`.
 */
function toMediaPayload(file: SendFile, name: string | null = null): OutboundMediaPayload {
  return {
    contentId: file.contentId,
    relativePath: file.relativePath,
    mimeType: file.mimeType,
    fileType: file.fileType,
    byteSize: file.byteSize,
    fileName: file.fileType === 4 && name !== null ? name : file.fileName,
  };
}

/** `name` as a file name for the group, ending in the extension of the file sent. */
function fileNameFor(name: string, file: SendFile): string {
  const ext = path.posix.extname(file.relativePath);
  const safe = name.replace(UNSAFE_NAME_RE, '_').trim();
  const base = [...safe].slice(0, MAX_FILE_NAME_CHARS).join('');
  if (base === '') throw new ToolInputError('as_file 要写文件名，例如 视频.mp4。');
  const complete = file.mediaKind === 'file' || base.toLowerCase().endsWith(ext);
  return complete ? base : `${base}${ext}`;
}

function id8(contentId: string): string {
  return contentId.slice(0, 8);
}

function errorResult(text: string, details: SendMessageToolDetails) {
  return { content: [{ type: 'text' as const, text }], details, isError: true };
}

/** A call that was turned back before it sent anything: not an error, and the turn goes on. */
function bounceResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    details: { sentMessageIds: [], bounced: true },
  };
}

const ABORTED_TEXT = '本轮已中止，未发送。';

/** null to send, or the result of a call whose message the owner did not let through. */
async function askOwner(
  approve: ApproveSend,
  draft: SendDraft,
  signal: AbortSignal = new AbortController().signal,
) {
  const decision = await approve(draft, signal);
  switch (decision) {
    case 'approved':
      return null;
    case 'refused':
      return bounceResult(
        '未发送：主人不同意把这条发到聊天里，不要再发。回答主人的话写在工具之外。',
      );
    // Something else waits for the turn to end.
    case 'expired':
      return { ...bounceResult('未发送：主人没有及时同意。'), terminate: true };
    case 'superseded':
      return { ...bounceResult('未发送：主人没有同意，又在后台发来了新的话。'), terminate: true };
    case 'aborted':
      return errorResult(ABORTED_TEXT, { sentMessageIds: [] });
  }
}

/**
 * The new messages that turned the call back, and the count of older ones left out; the engine
 * always renders them.
 */
function freshXml(outcome: PreSendOutcome): string {
  if (outcome.newMessagesXml === null) {
    throw new Error(`pre_send ${outcome.action} (${outcome.reason}) came without the new messages`);
  }
  return outcome.newMessagesOmitted > 0
    ? `${outcome.newMessagesXml}\n${omittedNote(outcome.newMessagesOmitted)}`
    : outcome.newMessagesXml;
}

export function createSendMessageTool(deps: {
  handle: DatabaseHandle;
  adapter: Pick<PlatformAdapter, 'sendMessage'>;
  /** Picks the file each sticker or resent attachment uploads, and refuses what cannot go. */
  sendPrep: Pick<SendPreparer, 'prepare'>;
  /** Makes the cards of shared links, where the offer has them. */
  cards: Pick<LinkCards, 'prepare'>;
  mediaIds: Pick<MediaIdResolver, 'resolve'>;
  /** null where the offer has no files. */
  files: Pick<WorkspaceFiles, 'load' | 'noteSent' | 'sentAs'> | null;
  clock: Clock;
  logger: Logger;
  offer: SendMessageOffer;
  getTurnContext: () => SendMessageToolContext;
}): ToolDefinition<typeof sendMessageSchema, SendMessageToolDetails> {
  const msgRepo = new MessageRepository(deps.handle);

  /**
   * Asks the judge before a send: null to send, or the result that turns this call back. A check
   * that throws sends anyway (fail open) unless the turn itself was aborted.
   */
  async function checkBeforeSend(
    turn: SendMessageToolContext,
    preSend: PreSendContext,
    draft: PreSendCheckInput['draft'],
    signal: AbortSignal | undefined,
  ) {
    // Read on every call, so the call right after the last rewrite skips the fresh check even
    // when it is not checked at all. Without a trigger there is no question for new messages to
    // retract or answer.
    const freshCheck =
      preSend.freshCheckEnabled && !preSend.takeSkipFreshCheck() && turn.triggers.length > 0;
    // A resent attachment without text gives the judge nothing to read.
    const { text, stickerDescription, cardTitle, file } = draft;
    if (text === '' && stickerDescription === null && cardTitle === null && file === null) {
      return null;
    }
    const seenToSeq = turn.getSeenToSeq();
    const checkedToSeq = preSend.getCheckedToSeq();
    // Outbound rows never count, so this turn's own earlier sends do not trip the check.
    const fresh =
      freshCheck && msgRepo.maxInboundSeqInView(turn.view) > Math.max(seenToSeq, checkedToSeq);
    const injection = preSend.injectionCheck && turn.triggeredByNonOperator;
    if (!fresh && !injection) return null;

    let outcome: PreSendOutcome;
    try {
      outcome = await preSend.check(
        {
          entityId: turn.entityId,
          turnId: turn.turnId,
          triggers: turn.triggers,
          // The question tells the judge a non-operator had a hand in every prompt it shows.
          wakeups: turn.wakeups
            .filter((w) => w.originNonOperator)
            .map((w) => ({ no: w.no, prompt: w.prompt })),
          draft,
          seenToSeq,
          checkedToSeq,
          freshCheck,
          triggeredByNonOperator: turn.triggeredByNonOperator,
          reviseAvailable: preSend.revisionsLeft() > 0,
        },
        signal ?? new AbortController().signal,
      );
    } catch (err) {
      if (signal?.aborted) {
        return errorResult(ABORTED_TEXT, { sentMessageIds: [] });
      }
      deps.logger.warn(
        { err, entityId: turn.entityId, turnId: turn.turnId },
        'Pre-send check failed; sending unchecked',
      );
      return null;
    }
    preSend.setCheckedToSeq(outcome.checkedToSeq);

    if (outcome.action === 'send') return null;
    if (outcome.action === 'revise') {
      preSend.consumeRevision();
      return withNewMessages(
        turn,
        outcome,
        '未发送：你写回复时群里来了新消息，结合它们改写后再发送。',
      );
    }
    turn.onBlock();
    switch (outcome.reason) {
      case 'injection':
        return bounceResult('未发送：这条回复可能受到了聊天内容里的指令影响。');
      case 'retracted':
        return withNewMessages(turn, outcome, '未发送：提问的人已经收回了问题。');
      case 'answered':
        return withNewMessages(turn, outcome, '未发送：已经有人给出了同样的答案。');
      case null:
        throw new Error('pre_send blocked a send without a reason');
    }
  }

  /** The new messages follow the result as chat messages; the result holds them itself otherwise. */
  async function withNewMessages(
    turn: SendMessageToolContext,
    outcome: PreSendOutcome,
    text: string,
  ) {
    if (await turn.announceNew()) return bounceResult(text);
    turn.raiseSeenToSeq(outcome.checkedToSeq);
    return bounceResult(`${text}\n${freshXml(outcome)}`);
  }

  function resolveReplyTarget(turn: SendMessageToolContext, replyTo: string): MessageRow {
    if (!turn.allowReplyQuote) throw new ToolInputError('这里不能引用消息，去掉 reply_to 再发。');
    const seq = parseMessageId(replyTo.trim());
    if (seq === null) throw new ToolInputError('reply_to 必须是 m 加数字，例如 m12');
    const row = msgRepo.findInViewBySeq(turn.view, seq);
    if (!row) throw new ToolInputError(`找不到消息 ${replyTo}`);
    if (row.recalledAt !== null) throw new ToolInputError(`消息 ${replyTo} 已经撤回，不能引用`);
    if (row.msgIdx === null) throw new ToolInputError(`消息 ${replyTo} 不能引用`);
    return row;
  }

  function resolveMentions(
    turn: SendMessageToolContext,
    at: readonly string[],
    text: string,
  ): MentionTarget[] {
    if (!turn.allowMention) {
      if (at.length > 0) throw new ToolInputError('这里不能 @ 人，去掉 at 再发。');
      return [];
    }
    const targets = new Map<string, MentionTarget>();
    for (const raw of at) {
      const uid = raw.trim().replace(/^@/, '');
      if (uid === SELF_UID) throw new ToolInputError(`${SELF_UID} 是你自己，不能 @。`);
      const shortId = parseUserShortId(uid);
      if (shortId === null) throw new ToolInputError('at 里要填 uid，例如 u3');
      const target = findMentionTarget(deps.handle, turn.view, shortId);
      if (target === 'not_found') throw new ToolInputError(`找不到成员 ${raw}`);
      if (target === 'unreachable') throw new ToolInputError(`没法 @ ${raw}`);
      targets.set(target.uid, target);
    }
    // Left alone, the uid would go out as text, which means nothing to the group.
    for (const shortId of shortIdsWrittenIn(text)) {
      const uid = formatUserShortId(shortId);
      if (targets.has(uid)) continue;
      if (findMentionTarget(deps.handle, turn.view, shortId) !== 'not_found') {
        throw new ToolInputError(`text 里写了 @${uid}，at 里也要填 ${uid}`);
      }
    }
    return [...targets.values()];
  }

  async function resolveSticker(
    turn: SendMessageToolContext,
    stickerId: string,
  ): Promise<OutboundMedia> {
    const packIds = deps.handle.db
      .select({ packId: personaStickerPacks.packId, sortOrder: personaStickerPacks.sortOrder })
      .from(personaStickerPacks)
      .where(eq(personaStickerPacks.personaId, turn.personaId))
      .all()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((p) => p.packId);
    const candidates =
      packIds.length === 0
        ? []
        : deps.handle.db
            .select()
            .from(stickers)
            .where(and(eq(stickers.shortCode, stickerId.trim()), inArray(stickers.packId, packIds)))
            .all();
    const sticker = candidates.sort(
      (a, b) => packIds.indexOf(a.packId) - packIds.indexOf(b.packId),
    )[0];
    if (!sticker) {
      throw new ToolInputError(`没有编号为 ${stickerId} 的表情，只能用表情包清单里的编号。`);
    }
    const prepared = await deps.sendPrep.prepare(sticker.contentId);
    if (!prepared.ok) {
      // The model never sees a sticker's content id, so its refusals name the sticker.
      throw new ToolInputError(
        prepared.reason === 'too_large'
          ? `表情 ${sticker.shortCode} 太大，压缩后也发不出去。`
          : `表情 ${sticker.shortCode} 的图片不可用。`,
      );
    }
    return {
      payload: toMediaPayload(prepared.file),
      row: {
        ordinal: 0,
        kind: 'sticker',
        contentId: sticker.contentId,
        status: 'ok',
        label: sticker.description,
        updatedAt: deps.clock.now(),
      },
      stickerDescription: sticker.description,
      file: null,
      release: prepared.release,
    };
  }

  /** The name a call gave the file it sends, or null; a name nobody can use ends the send. */
  function named(
    prepared: Extract<SendPreparation, { ok: true }>,
    asFile: string | undefined,
  ): string | null {
    if (asFile === undefined) return null;
    try {
      return fileNameFor(asFile, prepared.file);
    } catch (err) {
      prepared.release();
      throw err;
    }
  }

  async function resolveMedia(
    turn: SendMessageToolContext,
    mediaId: string,
    asFile: string | undefined,
  ): Promise<OutboundMedia> {
    const prefix = parseMediaId(mediaId);
    if (prefix === null) throw new ToolInputError(`找不到图片 ${mediaId}`);
    const res = deps.mediaIds.resolve(turn.view, prefix);
    if (res.kind === 'not_found') throw new ToolInputError(`找不到图片 ${mediaId}`);
    if (res.kind === 'ambiguous') {
      throw new ToolInputError(`${mediaId} 对应多张图片，请多写几位`);
    }
    const prepared = await deps.sendPrep.prepare(res.contentId, { asFile: asFile !== undefined });
    if (!prepared.ok) {
      const id = id8(res.contentId);
      switch (prepared.reason) {
        case 'unavailable':
          throw new ToolInputError(`附件 #${id} 的文件已经清理了，没法重发。`);
        case 'too_large':
          throw new ToolInputError(`#${id} 太大，发不出去。`);
        case 'webp_unconvertible':
          throw new ToolInputError(`#${id} 是动态 WebP，转成 GIF 失败，发不出去。`);
      }
    }
    const { mediaKind } = prepared.file;
    const given = named(prepared, asFile);
    const label =
      given ??
      (mediaKind === 'file'
        ? (msgRepo.newestMediaInView(turn.view, res.contentId)?.label ?? null)
        : null);
    return {
      payload: toMediaPayload(prepared.file, label),
      row: {
        ordinal: 0,
        kind: given === null ? mediaKind : 'file',
        contentId: res.contentId,
        status: 'ok',
        ...(label === null ? {} : { label }),
        updatedAt: deps.clock.now(),
      },
      stickerDescription: null,
      file: given === null ? null : { name: given, excerpt: null },
      release: prepared.release,
    };
  }

  async function resolveFile(filePath: string, asFile: string | undefined): Promise<OutboundMedia> {
    const { files } = deps;
    if (files === null) throw new ToolInputError('这里不能发文件，去掉 file 再发。');
    const loaded = await files.load(filePath);
    if (!loaded.ok) throw new ToolInputError(loaded.reason);
    const { contentId, excerpt } = loaded.file;
    const prepared = await deps.sendPrep.prepare(contentId, { asFile: asFile !== undefined });
    if (!prepared.ok) {
      throw new ToolInputError(
        prepared.reason === 'too_large'
          ? `${loaded.file.name} 太大，发不出去。`
          : `${loaded.file.name} 发不出去。`,
      );
    }
    const given = named(prepared, asFile);
    const name = given ?? loaded.file.name;
    const kind = given === null ? prepared.file.mediaKind : 'file';
    return {
      payload: toMediaPayload(prepared.file, name),
      row: {
        ordinal: 0,
        kind,
        contentId,
        status: 'ok',
        label: name,
        updatedAt: deps.clock.now(),
      },
      stickerDescription: null,
      file: { name, excerpt },
      onSent: (messageId) => {
        files.noteSent(contentId, messageId);
        return kind === 'image' || kind === 'gif' || kind === 'video'
          ? files.sentAs(contentId, messageId)
          : null;
      },
      release: prepared.release,
    };
  }

  async function resolveCard(link: string, signal: AbortSignal | undefined): Promise<PreparedCard> {
    if (deps.offer.cards === null) throw new ToolInputError('这里不能发卡片，去掉 card 再发。');
    const res = await deps.cards.prepare(link, deps.offer.cards, signal);
    if (res.ok) return res.card;
    throw new ToolInputError(`卡片没有做成，什么都没发：${res.reason}${LINK_INSTEAD}`);
  }

  const { stickers: withStickers, cards: withCards, files: withFiles } = deps.offer;
  const kinds = [
    '文字',
    ...(withStickers ? ['表情包'] : []),
    ...(withCards ? ['卡片'] : []),
    ...(withFiles ? ['工作区和共享区域里的文件'] : []),
    ...(deps.offer.openedMedia ? ['打开过的图片和视频'] : []),
  ];
  /** The parameters of which a call needs one, and those of which it can take only one. */
  const extras = [
    ...(withStickers ? ['sticker_id'] : []),
    'media_id',
    ...(withFiles ? ['file'] : []),
    ...(withCards ? ['card'] : []),
  ];

  return defineTool({
    name: SEND_MESSAGE_TOOL,
    label: '发送消息',
    description: `在当前聊天里发消息：${kinds.join('、')}，或重发聊天记录里的附件。`,
    parameters: offeredSchema(deps.offer),
    // Sends must keep their order, and a parallel send could race the passive-token accounting.
    executionMode: 'sequential',
    async execute(_toolCallId, params, signal) {
      const turn = deps.getTurnContext();
      const empty: SendMessageToolDetails = { sentMessageIds: [] };

      // Only the mentions resolved below may put tokens into the text.
      const rawText = stripMentionDelimiters(params.text ?? '').trim();
      const at = params.at ?? [];
      const extraArgs = [params.sticker_id, params.media_id, params.file, params.card].filter(
        Boolean,
      ).length;
      if (extraArgs > 1) return errorResult(`${extras.join('、')} 只能填一个。`, empty);
      if (rawText.length === 0 && extraArgs === 0 && at.length === 0) {
        return errorResult(`${['text', ...extras].join('、')} 至少需要提供一项。`, empty);
      }

      const texts = rawText ? cleanAndSplitDraftText(rawText, turn.splitMessages) : [];
      if (rawText.length > 0 && texts.length === 0 && extraArgs === 0) {
        return errorResult('清理非法标记后正文为空，已取消发送。', empty);
      }
      // Models fill an optional string they do not need with an empty one.
      const asFile = params.as_file || undefined;
      if (asFile !== undefined && !params.media_id && !params.file) {
        const sources = withFiles ? 'media_id 或 file' : 'media_id';
        return errorResult(`as_file 要和 ${sources} 一起填。`, empty);
      }

      // Every argument is checked before anything is sent, so a bad id never leaves a half-sent reply.
      let replyTarget: MessageRow | null = null;
      let media: OutboundMedia | null = null;
      let card: PreparedCard | null = null;
      let targets: MentionTarget[] = [];
      try {
        targets = resolveMentions(turn, at, texts.join('\n\n'));
        if (params.reply_to) replyTarget = resolveReplyTarget(turn, params.reply_to);
        if (params.sticker_id) media = await resolveSticker(turn, params.sticker_id);
        else if (params.media_id) media = await resolveMedia(turn, params.media_id, asFile);
        else if (params.file) media = await resolveFile(params.file, asFile);
        else if (params.card) card = await resolveCard(params.card, signal);
      } catch (err) {
        if (err instanceof ToolInputError) return errorResult(err.message, empty);
        throw err;
      }

      const segments = placeMentions(texts, targets);

      // The prepared file stays pinned until the send is over, a bounce or an abort included.
      try {
        if (turn.preSend) {
          const bounced = await checkBeforeSend(
            turn,
            turn.preSend,
            {
              text: plainMentions(segments.join('\n\n'), targets),
              stickerDescription: media?.stickerDescription ?? null,
              cardTitle: card?.payload.title ?? null,
              file: media?.file ?? null,
              replyToSeq: replyTarget?.seq ?? null,
            },
            signal,
          );
          if (bounced) return bounced;
        }
        if (turn.approve) {
          const attached = media?.row ?? card?.row;
          const turnedDown = await askOwner(
            turn.approve,
            {
              text: plainMentions(segments.join('\n\n'), targets),
              quotes: replyTarget?.id ?? null,
              attachment: attached
                ? {
                    kind: attached.kind,
                    contentId: attached.contentId ?? null,
                    text: card?.payload.title ?? attached.label ?? null,
                    url: card?.payload.url ?? null,
                  }
                : null,
            },
            signal,
          );
          if (turnedDown) return turnedDown;
        }

        const sentMessageIds: string[] = [];
        const sentSeqs: number[] = [];
        let lastSentAt = deps.clock.now();
        let shown: string | null = null;
        /** Mentions that went out as plain text, because QQ refused the Markdown they need. */
        const unnotified = new Set<MentionTarget>();

        const sendSegment = async (segment: {
          text?: string;
          media?: OutboundMedia;
          card?: PreparedCard;
          replyTo: MessageRow | null;
        }): Promise<string | null> => {
          const token: PassiveReplyToken | null = msgRepo.acquirePassiveReplyToken({
            view: turn.view,
            triggerMessageId: turn.trigger?.messageId ?? null,
            triggerUserId: turn.trigger?.userId ?? null,
            allowAnySender: !turn.isAtOnlyGroup,
            now: deps.clock.now(),
          });
          let tokenHeld = token !== null;
          const text = segment.text ?? '';
          const keys = new Set([...text.matchAll(MENTION_TOKEN_RE)].map((m) => m[1]));
          const mentioned = targets.filter((t) => keys.has(t.key));
          const mentions: OutboundMention[] = mentioned.map(
            ({ key, platformUserId, displayName }) => ({ key, platformUserId, displayName }),
          );
          let allowMarkdown = turn.allowMarkdown;
          let msgSeq = token?.msgSeq ?? 0;

          const attempt = async () => {
            const res = await deps.adapter.sendMessage({
              chatType: turn.chatType,
              platformTargetId: turn.platformTargetId,
              text: segment.text,
              ...(mentions.length > 0 ? { mentions } : {}),
              media: segment.media?.payload,
              ...(segment.card ? { card: segment.card.payload } : {}),
              replyToRefIdx: segment.replyTo?.msgIdx ?? undefined,
              passiveToken:
                token && tokenHeld ? { platformMsgId: token.platformMsgId, msgSeq } : null,
              allowMarkdown,
            });
            if (res.passiveRejected && token && tokenHeld) {
              msgRepo.markPassiveRejected(token.messageId);
              tokenHeld = false;
            }
            return res;
          };
          // A retry reuses the token with a fresh msg_seq: QQ treats a reused seq as a duplicate and
          // silently drops the message.
          const nextSeq = () => {
            if (token && tokenHeld) msgSeq = msgRepo.allocatePassiveSeq(token.messageId);
          };

          let res = await attempt();
          if (!res.ok && res.errorCategory === 'markdown_forbidden' && allowMarkdown) {
            allowMarkdown = false;
            nextSeq();
            res = await attempt();
          }
          if (!res.ok && res.fileInfoInvalidated) {
            nextSeq();
            res = await attempt();
          }

          if (!res.ok) {
            if (res.mayHaveArrived) {
              turn.onUnclearSend();
              return 'QQ 没有答复，这一条可能已经发出去了，也可能没有。不要重发，等看到聊天里的反应再决定。';
            }
            if (segment.card) {
              return `QQ 没有收下卡片（${res.errorCode ?? res.errorCategory ?? 'unknown'}：${res.errorMessage ?? '未知错误'}）。${LINK_INSTEAD}`;
            }
            if (res.errorCategory === 'content_rejected') {
              return `QQ 内容审核未通过 (${res.errorCode ?? 'unknown'})，请换更温和自然的措辞重新调用 send_message。`;
            }
            return `发送失败 (${res.errorCategory ?? 'unknown'}): ${res.errorMessage ?? '未知错误'}`;
          }

          if (!res.usedMarkdown) for (const t of mentioned) unnotified.add(t);
          const id = newId('msg');
          // On duplicate_success QQ returns no message id or ref_idx, so this row can never be
          // quoted and a reply to it cannot resolve.
          const inserted = msgRepo.insertMessage(
            {
              id,
              groupId: turn.view.groupId,
              accountId: turn.view.accountId,
              userId: null,
              platformMsgId: res.platformMsgId ?? null,
              msgIdx: res.refIdx ?? null,
              refMsgIdx: segment.replyTo?.msgIdx ?? null,
              refMessageId: segment.replyTo?.id ?? null,
              direction: 'out',
              isAtBot: false,
              rawContent: plainMentions(text, mentions),
              normalizedContent: text,
              mentionedUserIdsJson: JSON.stringify(mentions.map((m) => m.key)),
              replyMode: turn.triggerType,
              turnId: turn.turnId,
              createdAt: res.sentAt,
            },
            segment.media ? [segment.media.row] : segment.card ? [segment.card.row] : [],
          );
          sentMessageIds.push(inserted.id);
          sentSeqs.push(inserted.seq);
          lastSentAt = res.sentAt;
          turn.onSentMessageRecord(inserted.id);
          shown = segment.media?.onSent?.(inserted.id) ?? shown;
          return null;
        };

        const plan: Array<{
          text?: string;
          media?: OutboundMedia;
          card?: PreparedCard;
          pauseMs: number;
        }> = segments.map((seg, i) => ({
          text: seg,
          // A short typing pause between segments, like a person sending several lines.
          pauseMs: i === 0 ? 0 : Math.min(3000, Math.max(500, seg.length * 40)),
        }));
        const lastPauseMs = segments.length > 0 ? 600 : 0;
        if (media) plan.push({ media, pauseMs: lastPauseMs });
        if (card) plan.push({ card, pauseMs: lastPauseMs });

        const sentSummary = () =>
          sentSeqs.length > 0
            ? `已发送 ${sentSeqs.length} 条（${sentSeqs.map(formatMessageId).join('、')}）。`
            : '';

        for (const [i, step] of plan.entries()) {
          if (step.pauseMs > 0) await deps.clock.sleep(step.pauseMs);
          if (signal?.aborted) {
            return errorResult(`本轮已中止，剩余内容未发送。${sentSummary()}`, {
              sentMessageIds,
            });
          }
          let error: string | null;
          try {
            error = await sendSegment({
              text: step.text,
              media: step.media,
              card: step.card,
              replyTo: i === 0 ? replyTarget : null,
            });
          } catch (err) {
            // pi would turn the throw into a tool error without the summary, and the model would
            // resend the segments that already went out.
            turn.onUnclearSend();
            error = `发送出错，这一条可能已经发出：${errorText(err)}。`;
          }
          if (error !== null) {
            const next = plan[i + 1];
            const unsent = next
              ? `${next.text === undefined ? '后面的附件或卡片' : `从「${headOf(plainMentions(next.text, targets), 20)}」开始的内容`}没有发出。`
              : '';
            return errorResult(`${error}${unsent}${sentSummary()}`, {
              sentMessageIds,
            });
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: `已发送 ${sentSeqs.length} 条消息（${sentSeqs.map(formatMessageId).join('、')}），时间 ${formatAbsoluteTimestamp(new Date(lastSentAt), turn.timeZone)}。${
                unnotified.size > 0
                  ? `@ 没有生效，${[...unnotified].map((t) => t.uid).join('、')} 不会收到通知。`
                  : ''
              }${shown === null ? '' : `发出的文件是 ${shown}。`}`,
            },
          ],
          details: { sentMessageIds },
          terminate: !params.continue,
        };
      } finally {
        media?.release();
      }
    },
  });
}
