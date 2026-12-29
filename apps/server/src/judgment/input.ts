import {
  type ChatType,
  type InputMediaRef,
  SELF_UID,
  type SerializableAttachment,
  type SerializableMessage,
  type SerializeChatOptions,
  serializeChatMessages,
} from '@eku-pi/shared';
import type { EntityViewKey, MessageRepository, MessageRow } from '../db/messages.js';
import {
  formatMessageId,
  type MessageViewBuilder,
  type MessageViewContext,
} from '../messages/message-view.js';
import type { DecisionInputBlock } from '../providers/decision/types.js';

export interface InputImage {
  messageId: string;
  seq: number;
  /** message_media.ordinal of the attachment. */
  ordinal: number;
  contentId: string;
  mimeType: string;
  data: Buffer;
}

export interface JudgmentInput {
  blocks: DecisionInputBlock[];
  /** Every text block joined, exactly as sent; stored as judgment_logs.serialized_input. */
  text: string;
  /** Where each image block sits: offset into `text` (UTF-16 code units). */
  media: InputMediaRef[];
}

export interface BuildJudgmentInputArgs {
  persona: { name: string; aliases: readonly string[]; judgmentRules: string };
  chatType: ChatType;
  ctx: MessageViewContext;
  /** Ascending. */
  rows: readonly MessageRow[];
  /**
   * The rows as the same MessageViewBuilder rendered them, when the caller already did (on_message
   * renders its context rows once); rendered here otherwise.
   */
  rendered?: readonly SerializableMessage[];
  /** Judged messages (and triggers or fresh rows), exempt from truncation. */
  fullSeqs: ReadonlySet<number>;
  truncateChars: number;
  timeZone: string;
  /** settings.media.maxOcrChars. */
  maxOcrChars: number;
  now: Date;
  /** raw_image mode only: images of judged messages (their shownPictures), shown after the chat. */
  images: readonly InputImage[];
  /** Stage text after the chat (targets line, draft). */
  tail: string | null;
}

/**
 * The serializer options every judgment input uses. Thresholds are calibrated against this exact
 * rendering, so it is fixed here rather than chosen per call: marks from earlier judgments and
 * attachment ids are left out, her own lines read as 我.
 */
const JUDGMENT_SERIALIZE_OPTIONS = {
  rootTag: 'chat',
  includeInferredAddressees: false,
  includeAttachmentIds: false,
} as const satisfies Partial<SerializeChatOptions>;

const LEGEND_OPENING: Record<ChatType, string> = {
  group: '下面是群聊里最近的消息，按时间顺序排列。',
  dm: '下面是我和对方私聊里最近的消息，按时间顺序排列。',
};

const LEGEND_BODY = `每条消息写成 <msg id="m编号" time="时间" from="显示名" uid="u编号">正文</msg>，from="我" uid="${SELF_UID}" 的是我自己发的。call_as 是我对这个人的称呼，operator="yes" 表示发送者是我的主人，role="owner" 是群主，role="admin" 是群管理员，bot="yes" 表示发送者是机器人，at_you="yes" 表示这条消息真的 @ 了我，mentions="u编号" 是这条消息 @ 到的人（all 是全体成员），正文开头的 <quote id="m编号" from="显示名" uid="u编号">…</quote> 是它引用的消息的节选（没有 from 表示不知道是谁发的），[图片] 这类方括号是附件。`;

function judgmentLegend(chatType: ChatType): string {
  return `${LEGEND_OPENING[chatType]}${LEGEND_BODY}`;
}

function nameLine(name: string, aliases: readonly string[]): string {
  return aliases.length > 0 ? `我是${name}（也叫 ${aliases.join('、')}）。` : `我是${name}。`;
}

/** Builds judgment inputs with the main session's MessageViewBuilder and serializer. */
export class JudgmentInputBuilder {
  constructor(private readonly viewBuilder: MessageViewBuilder) {}

  build(args: BuildJudgmentInputArgs): JudgmentInput {
    const seqs = new Set<number>();
    let prev = -Infinity;
    for (const row of args.rows) {
      if (row.seq <= prev) throw new Error('Judgment input rows must be in ascending seq order');
      prev = row.seq;
      seqs.add(row.seq);
    }
    for (const seq of args.fullSeqs) {
      if (!seqs.has(seq)) throw new Error(`Full message m${seq} is not among the input rows`);
    }
    const messages = args.rendered ?? this.viewBuilder.build(args.ctx, args.rows);
    if (
      messages.length !== args.rows.length ||
      messages.some((m, i) => m.seq !== args.rows[i]?.seq)
    ) {
      throw new Error('Rendered messages do not match the input rows');
    }
    const header = [nameLine(args.persona.name, args.persona.aliases)];
    if (args.persona.judgmentRules.length > 0) header.push(args.persona.judgmentRules);
    header.push(judgmentLegend(args.chatType));
    const chat = serializeChatMessages(messages, {
      ...JUDGMENT_SERIALIZE_OPTIONS,
      timeZone: args.timeZone,
      maxOcrChars: args.maxOcrChars,
      rootNow: args.now,
      selfDisplayName: args.ctx.selfDisplayName,
      maxCharsPerMessage: args.truncateChars,
      fullMessageSeqs: args.fullSeqs,
    });

    const blocks: DecisionInputBlock[] = [];
    const media: InputMediaRef[] = [];
    let text = '';
    const pushText = (piece: string) => {
      text += piece;
      const last = blocks[blocks.length - 1];
      // The API joins adjacent text blocks without a separator, so they are merged here.
      if (last?.type === 'text') last.text += piece;
      else blocks.push({ type: 'text', text: piece });
    };
    pushText([...header, chat].join('\n'));

    const bySeq = new Map(messages.map((m) => [m.seq, m]));
    const images = [...args.images].sort((a, b) => a.seq - b.seq || a.ordinal - b.ordinal);
    for (const image of images) {
      if (!args.fullSeqs.has(image.seq)) {
        throw new Error(`Image of m${image.seq} does not belong to a judged message`);
      }
      const message = bySeq.get(image.seq);
      if (!message) throw new Error(`Image of m${image.seq} has no input row`);
      pushText(`\n${formatMessageId(image.seq)} ${pictureLabel(message, image)}：`);
      media.push({
        offset: text.length,
        messageId: image.messageId,
        seq: image.seq,
        ordinal: image.ordinal,
        contentId: image.contentId,
        mimeType: image.mimeType,
      });
      blocks.push({ type: 'image', mimeType: image.mimeType, data: image.data });
    }
    if (args.tail !== null) pushText(`\n${args.tail}`);
    return { blocks, text, media };
  }
}

/**
 * A picture the line shows as 图片 or 动图. A picture matching a sticker shows as 表情 with the
 * sticker's description, which already says what it is.
 */
function shownAsPicture(attachment: SerializableAttachment): boolean {
  return (
    (attachment.kind === 'image' || attachment.kind === 'gif') &&
    attachment.describedBy !== 'sticker'
  );
}

/**
 * The stored pictures of a rendered message whose bytes a raw_image input shows, by ordinal.
 * Attachments are in ordinal order and ordinals are their indexes.
 */
export function shownPictures(
  message: SerializableMessage,
): Array<{ ordinal: number; contentId: string }> {
  return message.attachments.flatMap((attachment, ordinal) =>
    shownAsPicture(attachment) && attachment.contentId !== undefined
      ? [{ ordinal, contentId: attachment.contentId }]
      : [],
  );
}

/**
 * The picture counted among the message's pictures of its own kind, as the line shows them:
 * 第 n 张图片 matches the n-th 图片 of the line and 第 n 张动图 the n-th 动图, even when an
 * earlier picture has no stored bytes. A line that opens with a quote may name pictures of the
 * quoted message there, which do not count.
 */
function pictureLabel(message: SerializableMessage, image: InputImage): string {
  const attachment = message.attachments[image.ordinal];
  if (attachment?.kind !== 'image' && attachment?.kind !== 'gif') {
    throw new Error(`Attachment ${image.ordinal} of m${image.seq} is not a picture`);
  }
  if (!shownAsPicture(attachment)) {
    throw new Error(`Attachment ${image.ordinal} of m${image.seq} shows as a sticker`);
  }
  const kind = attachment.kind;
  const n =
    message.attachments.slice(0, image.ordinal).filter((a) => a.kind === kind && shownAsPicture(a))
      .length + 1;
  return `${message.quote ? '自己' : ''}的第 ${n} 张${kind === 'gif' ? '动图' : '图片'}`;
}

function requireCount(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
}

/**
 * Last `size` rows ending at `endSeq`, extended back to include every seq in `mustInclude`
 * (pre_reply, pre_send). Every mustInclude seq must be a row of the view at or below endSeq.
 */
export function selectWindow(
  messages: MessageRepository,
  view: EntityViewKey,
  endSeq: number,
  size: number,
  mustInclude: readonly number[],
): MessageRow[] {
  requireCount('size', size);
  const before = size > 1 ? messages.seqBefore(view, endSeq, size - 1) : endSeq;
  const fromSeq = Math.min(before ?? 0, ...mustInclude);
  const rows = messages.listRangeInView(view, {
    fromSeq: fromSeq > 0 ? fromSeq : null,
    toSeq: endSeq,
  });
  const present = new Set(rows.map((r) => r.seq));
  for (const seq of mustInclude) {
    if (!present.has(seq)) throw new Error(`m${seq} is not in the view at or below m${endSeq}`);
  }
  return rows;
}

/**
 * on_message rows, one range read. `contextRows`: from max(inputSize, convSize) − 1 rows before
 * the oldest judged seq through the newest judged seq (data for in-conversation and candidates,
 * never sent). `inputRows`: the suffix of contextRows starting inputSize − 1 rows before the
 * oldest judged seq, extended back to `mustInclude` (the chime message). Every judged message
 * therefore sees the same inputSize rows of context whether it was judged alone or in a merged
 * request.
 */
export function selectJudgmentRows(
  messages: MessageRepository,
  view: EntityViewKey,
  judgedSeqs: readonly number[],
  inputSize: number,
  convSize: number,
  mustInclude: readonly number[],
): { contextRows: MessageRow[]; inputRows: MessageRow[] } {
  requireCount('inputSize', inputSize);
  requireCount('convSize', convSize);
  if (judgedSeqs.length === 0) throw new Error('No judged messages');
  const oldest = Math.min(...judgedSeqs);
  const newest = Math.max(...judgedSeqs);
  for (const seq of mustInclude) {
    if (seq > newest) throw new Error(`m${seq} is newer than the newest judged message`);
  }
  const reach = Math.max(inputSize, convSize) - 1;
  const before = reach > 0 ? messages.seqBefore(view, oldest, reach) : oldest;
  const fromSeq = Math.min(before ?? 0, ...mustInclude);
  const contextRows = messages.listRangeInView(view, {
    fromSeq: fromSeq > 0 ? fromSeq : null,
    toSeq: newest,
  });
  const indexOf = new Map(contextRows.map((r, i) => [r.seq, i]));
  for (const seq of [...judgedSeqs, ...mustInclude]) {
    if (!indexOf.has(seq)) throw new Error(`m${seq} is not in the view`);
  }
  const oldestIndex = indexOf.get(oldest) as number;
  const start = Math.min(
    Math.max(0, oldestIndex - (inputSize - 1)),
    ...mustInclude.map((seq) => indexOf.get(seq) as number),
  );
  return { contextRows, inputRows: contextRows.slice(start) };
}
