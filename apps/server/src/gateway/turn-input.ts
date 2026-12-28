import {
  escapeXmlAttr,
  escapeXmlText,
  MENTION_TOKEN_RE,
  type OwnerMessage,
  type SerializableAttachment,
  type SerializableMessage,
  type SerializeChatOptions,
  sanitizeUntrustedText,
  serializeChatMessages,
  type TriggerReason,
} from '@eku-pi/shared';
import type { MessageRow } from '../db/messages.js';
import type { WebSearchWay } from '../judgment/engine.js';
import type { MediaUpdate, PendingMediaRef, VisibleMediaRef } from '../media/turn-media.js';
import { renderKnownMemoryLine, renderRecalledMemories, type TurnMemory } from '../memory/note.js';
import {
  formatMessageId,
  type MessageViewBuilder,
  type MessageViewContext,
} from '../messages/message-view.js';
import { INSPECT_MEDIA_TOOL } from '../tools/inspect-media.js';
import { STAY_SILENT_TOOL } from '../tools/stay-silent.js';
import { WEB_SEARCH_TOOL } from '../tools/web-search.js';
import { formatLocalDateTime } from '../util/zoned-time.js';
import { wakeupLabel } from '../wakeup/service.js';
import { type StyleHabits, styleHabitLines } from './style-habits.js';
import { topReason } from './trigger.js';
import type { TriggerRef, WakeupRef } from './types.js';

export interface TurnBatch {
  /** Stored in the session: <context>, <chat>, <reply_target>, <wakeup> lines and <memories>. */
  userMessage: string;
  /** The <turn_note> element; it goes into this turn's requests only, never into the session. */
  turnNote: string;
  delivered: { fromSeq: number; toSeq: number } | null;
  /** Attachments shown while their description is still pending; recorded once delivered. */
  pendingMedia: PendingMediaRef[];
  /** Pictures of the <chat> rows whose images go with the batch when the model sees images. */
  visibleMedia: VisibleMediaRef[];
  /** The note carries MEDIA_PENDING_NOTE. */
  mediaPending: boolean;
  /** The note carries STICKER_NOTE. */
  stickerTarget: boolean;
}

/** The first line of the turn note, by the batch's top reason. */
export const TURN_NOTES: Record<TriggerReason, string> = {
  dm: '【私聊】对方正在和你一对一私聊，自然回复即可。',
  at: '【被叫】对方 @ 了你，自然回复即可。',
  reply: '【被叫】对方回复了你的消息，顺着聊即可。',
  wake: '【被叫】对方在跟你说话，自然回复即可。',
  alias: '【提名字】消息里提到了你的名字，不一定是在叫你。',
  follow: '【顺着聊】没人叫你，是你自己想顺着刚才的话说，说短点。',
  chime: '【插话】没人问你，是你自己想插话，说短点。',
};

/** pre_reply judged that the reply needs facts the model should look up first. */
export const LOOKUP_NOTES: Record<WebSearchWay, string> = {
  tool: `【查资料】先用 ${WEB_SEARCH_TOOL} 查清楚再回答。`,
  native: '【查资料】先上网查清楚再回答。',
};

/** An attachment is shown without a description, and the turn can inspect it. */
export const MEDIA_PENDING_NOTE = `【未描述】有附件还没有描述，要知道内容就用 ${INSPECT_MEDIA_TOOL} 看。`;

/** A reply target is nothing but stickers. */
export const STICKER_NOTE =
  '【表情】表情包只是带个语气，顺着刚才的话题说；没人问起，就不提表情包和图里的内容。';

/** The header of a turn that only fired wakeups started; the prompts are in the user message. */
export const WAKEUP_ONLY_NOTE = `【定时唤醒】到了定好的唤醒时间，没有人在叫你；用不着说话就调用 ${STAY_SILENT_TOOL}。`;

/** The header of a turn whose triggers came together with fired wakeups. */
export const WAKEUP_COMBINED_NOTE = '【定时唤醒】这轮同时到了定好的唤醒时间。';

const OMITTED_TAG = '【省略】';

export function omittedNote(n: number): string {
  return `${OMITTED_TAG}更早还有 ${n} 条消息没有显示，需要时用 read_chat 查看。`;
}

/**
 * The <turn_note> element: the line of the top reason, the habit lines, the lookup line when
 * pre_reply asked for it, whom she has memories of, the wakeup header when the turn delivers
 * wakeups, the sticker line, the undescribed-attachment line, then the omitted count unless this
 * is the first delivery (the count is not news then). A turn of wakeups alone has no trigger line.
 * The wakeup prompts are never note text: one may have been written at a stranger's request, so it
 * stays chat data.
 */
export function buildTurnNote(input: {
  triggers: readonly TriggerRef[];
  omitted: number;
  isFirstDelivery: boolean;
  lookup: WebSearchWay | null;
  habits: StyleHabits | null;
  memory: TurnMemory | null;
  stickerTarget: boolean;
  mediaPending: boolean;
  hasWakeups: boolean;
}): string {
  const wakeupOnly = input.hasWakeups && input.triggers.length === 0;
  const notes = wakeupOnly ? [] : [TURN_NOTES[topReason(input.triggers)]];
  if (input.habits) notes.push(...styleHabitLines(input.habits));
  if (input.lookup) notes.push(LOOKUP_NOTES[input.lookup]);
  if (input.memory?.known) {
    notes.push(renderKnownMemoryLine(input.memory.chatType, input.memory.known));
  }
  if (input.hasWakeups) notes.push(wakeupOnly ? WAKEUP_ONLY_NOTE : WAKEUP_COMBINED_NOTE);
  if (input.stickerTarget) notes.push(STICKER_NOTE);
  if (input.mediaPending) notes.push(MEDIA_PENDING_NOTE);
  if (input.omitted > 0 && !input.isFirstDelivery) notes.push(omittedNote(input.omitted));
  return noteOf(notes);
}

/**
 * A note of buildTurnNote with MEDIA_PENDING_NOTE in its place, before the omitted line, for a
 * request that does not carry the image of an undescribed picture the batch chose to show; a
 * note that has the line already is returned as it is.
 */
export function withMediaPendingNote(turnNote: string): string {
  const notes = noteLines(turnNote);
  if (notes.includes(MEDIA_PENDING_NOTE)) return turnNote;
  const omitted = notes.findIndex((n) => n.startsWith(OMITTED_TAG));
  notes.splice(omitted === -1 ? notes.length : omitted, 0, MEDIA_PENDING_NOTE);
  return noteOf(notes);
}

/** A note of buildTurnNote with one more line at its end. */
export function addNoteLine(turnNote: string, line: string): string {
  return noteOf([...noteLines(turnNote), line]);
}

function noteLines(turnNote: string): string[] {
  const body = /^<turn_note>([\s\S]*)<\/turn_note>$/.exec(turnNote)?.[1];
  if (body === undefined) throw new Error('Not a turn note');
  return body.split('\n');
}

function noteOf(lines: readonly string[]): string {
  return `<turn_note>${lines.join('\n')}</turn_note>`;
}

export interface BuildTurnBatchInput {
  /** Ascending seq; must contain every trigger row. */
  rows: readonly MessageRow[];
  /** Rows after the cursor that the batch leaves out. */
  omitted: number;
  /** Empty only when `wakeups` is not: a turn the wakeups alone started. */
  triggers: readonly TriggerRef[];
  /**
   * The first turn of the entity or of a session restarted for a changed prompt: the omitted
   * count is not news then, so no note mentions it.
   */
  isFirstDelivery: boolean;
  /** How to look the batch's facts up first; null when pre_reply saw no need to. */
  lookup: WebSearchWay | null;
  /** Her habits the note names; null when there are none or the check is off. */
  habits: StyleHabits | null;
  /** What memory adds to the turn; null when it is off or could not be read. */
  memory: TurnMemory | null;
  /** Late descriptions of earlier attachments; the user message opens with them. */
  mediaUpdate: MediaUpdate | null;
  /** The runtime has inspect_media, so the note may point to it. */
  inspectAvailable: boolean;
  /** The step the turn starts on sees the turn's pictures (auto_current_turn). */
  autoVision: boolean;
  /** settings.media.autoVisionMaxImages. */
  maxVisible: number;
  /**
   * The rows that had the reply wait. Their pending attachments are recorded at reply demand; a
   * trigger that joined the batch after the wait did not have it.
   */
  replyWaitedRowIds: ReadonlySet<string>;
  viewBuilder: MessageViewBuilder;
  ctx: MessageViewContext;
  timeZone: string;
  /** settings.media.maxOcrChars. */
  maxOcrChars: number;
  now: Date;
  /** The view's max seq when the turn started. */
  toSeq: number;
  /** Fired wakeups the turn delivers, by fire_at. */
  wakeups: readonly WakeupRef[];
  /** settings.wakeup.lateNoteSec: a wakeup this late says how late. */
  lateNoteSec: number;
}

/**
 * Checks that rows ascend by seq and contain every trigger row, and returns the triggers in seq
 * order: every <reply_target> id must name a message the model can see in the same batch.
 */
function sortedTriggers(
  rows: readonly MessageRow[],
  triggers: readonly TriggerRef[],
): [TriggerRef, ...TriggerRef[]] {
  let prevSeq = -Infinity;
  const seqById = new Map<string, number>();
  for (const row of rows) {
    if (row.seq <= prevSeq) throw new Error('Turn batch rows must be in ascending seq order');
    prevSeq = row.seq;
    seqById.set(row.id, row.seq);
  }
  const sorted = [...triggers].sort((a, b) => a.seq - b.seq);
  const seen = new Set<string>();
  for (const t of sorted) {
    if (seen.has(t.messageId)) throw new Error(`Trigger ${t.messageId} is listed twice`);
    seen.add(t.messageId);
    if (seqById.get(t.messageId) !== t.seq) {
      throw new Error(`Trigger ${formatMessageId(t.seq)} is not among the delivered rows`);
    }
  }
  const [first, ...rest] = sorted;
  if (!first) throw new Error('A turn batch needs at least one trigger');
  return [first, ...rest];
}

function serializeOptions(
  input: Pick<BuildTurnBatchInput, 'timeZone' | 'maxOcrChars' | 'ctx'>,
  triggers: readonly TriggerRef[],
): Omit<SerializeChatOptions, 'rootTag'> {
  return {
    timeZone: input.timeZone,
    maxOcrChars: input.maxOcrChars,
    selfDisplayName: input.ctx.selfDisplayName,
    fullMessageSeqs: new Set(triggers.map((t) => t.seq)),
  };
}

interface ShownRow {
  row: MessageRow;
  message: SerializableMessage;
}

/** Each row with its rendered message; the builder renders one message per row, in order. */
function shownRows(
  rows: readonly MessageRow[],
  messages: readonly SerializableMessage[],
): ShownRow[] {
  return rows.map((row, i) => {
    const message = messages[i];
    if (message?.seq !== row.seq) throw new Error(`No rendered message for ${row.id}`);
    return { row, message };
  });
}

/**
 * The attachments shown with a description still pending, and whether any is shown without one
 * (pending, or failed while its file is there) and without its image going along. An attachment
 * whose download has not finished has no #id: it can be neither inspected nor keyed, so it
 * counts for neither.
 */
function undescribedMedia(
  shown: readonly ShownRow[],
  visible: ReadonlySet<string>,
  demandOf: (row: MessageRow) => PendingMediaRef['demand'],
): { pending: PendingMediaRef[]; undescribed: boolean } {
  const pending: PendingMediaRef[] = [];
  const seen = new Set<string>();
  let undescribed = false;
  for (const { row, message } of shown) {
    for (const att of message.attachments) {
      if (att.contentId === undefined) continue;
      if (shownUndescribed(att) && !visible.has(att.contentId)) undescribed = true;
      const key = `${row.id}/${att.contentId}`;
      if (att.describeState !== 'pending' || seen.has(key)) continue;
      seen.add(key);
      pending.push({ messageId: row.id, contentId: att.contentId, demand: demandOf(row) });
    }
  }
  return { pending, undescribed };
}

/** Whether a reply target has no text and only stickers, by the sticker packs or the describer. */
function hasStickerTarget(shown: readonly ShownRow[], triggers: readonly TriggerRef[]): boolean {
  const targets = new Set(triggers.map((t) => t.seq));
  return shown.some(
    ({ row, message: { text, attachments } }) =>
      targets.has(row.seq) &&
      attachments.length > 0 &&
      attachments.every(
        (a) => a.kind === 'mall_face' || a.describedBy === 'sticker' || a.visualKind === 'sticker',
      ) &&
      text.replace(MENTION_TOKEN_RE, '').trim() === '',
  );
}

/** Shown without a description: still pending, or failed while its file is there. */
function shownUndescribed(att: SerializableAttachment): boolean {
  return att.describeState === 'pending' || att.describeState === 'failed';
}

/**
 * The pictures of the <chat> rows whose images go with the batch: those shown as 图片 or 动图
 * (a sticker match shows as 表情, whose description already says what it is) that have a
 * readable file. Whether they are described does not matter: the model sees the file. Reply
 * targets come first, then the other rows by seq, each row's pictures in order; a content shown
 * twice goes once, under its first place, and one the turn already attached does not go again;
 * at most `max`.
 */
function visibleMediaOf(
  chat: readonly ShownRow[],
  replyTargets: ReadonlySet<number>,
  max: number,
  attached: ReadonlySet<string>,
): VisibleMediaRef[] {
  const ordered = [
    ...chat.filter((s) => replyTargets.has(s.row.seq)),
    ...chat.filter((s) => !replyTargets.has(s.row.seq)),
  ];
  const refs: VisibleMediaRef[] = [];
  const taken = new Set(attached);
  for (const { row, message } of ordered) {
    let index = 0;
    for (const att of message.attachments) {
      const kind = att.kind;
      if ((kind !== 'image' && kind !== 'gif') || att.describedBy === 'sticker') continue;
      index += 1;
      const contentId = att.contentId;
      if (contentId === undefined || att.describeState === 'unavailable') continue;
      if (taken.has(contentId)) continue;
      if (refs.length >= max) return refs;
      taken.add(contentId);
      refs.push({
        messageId: row.id,
        seq: row.seq,
        index,
        contentId,
        kind,
        undescribed: shownUndescribed(att),
      });
    }
  }
  return refs;
}

function replyTargetElement(triggers: readonly TriggerRef[]): string {
  return `<reply_target>${triggers.map((t) => formatMessageId(t.seq)).join(',')}</reply_target>`;
}

/** Whole minutes; from 90 minutes on in hours and minutes, from 48 hours on in days and hours. */
function lateText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 90) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分钟`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

/**
 * One <wakeup> line per wakeup, by fire_at: when it was set for, who set it, how late it is when
 * that passes lateNoteSec, and the prompt as untrusted text.
 */
function wakeupLines(
  wakeups: readonly WakeupRef[],
  input: Pick<BuildTurnBatchInput, 'timeZone' | 'lateNoteSec' | 'now'>,
): string[] {
  const now = input.now.getTime();
  return [...wakeups]
    .sort((a, b) => a.fireAt - b.fireAt || a.no - b.no)
    .map((w) => {
      const attrs = [
        `id="${wakeupLabel(w.no)}"`,
        `at="${escapeXmlAttr(formatLocalDateTime(w.fireAt, input.timeZone))}"`,
        `by="${w.createdBy === 'owner' ? '主人' : '我'}"`,
      ];
      const late = now - w.fireAt;
      if (late >= input.lateNoteSec * 1000) attrs.push(`late="${lateText(late)}"`);
      return `<wakeup ${attrs.join(' ')}>${escapeXmlText(sanitizeUntrustedText(w.prompt))}</wakeup>`;
    });
}

/** The <memories> element, when pre_reply recalled any. */
function memoryElements(memory: TurnMemory | null): string[] {
  return memory && memory.recalled.length > 0 ? [renderRecalledMemories(memory.recalled)] : [];
}

/**
 * Builds the turn's user message: the <media_update> when there is one, rows before the first
 * trigger as <context>, the rest as <chat>, then <reply_target>, the <wakeup> lines and the
 * <memories>. The <turn_note> is returned on its own; the session manager puts it last, closest
 * to the reply.
 */
export function buildTurnBatch(input: BuildTurnBatchInput): TurnBatch {
  if (input.triggers.length === 0 && input.wakeups.length > 0) return buildWakeupBatch(input);
  const triggers = sortedTriggers(input.rows, input.triggers);
  const firstTrigger = triggers[0];

  const messages = input.viewBuilder.build(input.ctx, input.rows);
  const contextMessages = messages.filter((m) => m.seq < firstTrigger.seq);
  const chatMessages = messages.filter((m) => m.seq >= firstTrigger.seq);

  const common = serializeOptions(input, triggers);
  const parts: string[] = [];
  if (input.mediaUpdate) parts.push(input.mediaUpdate.xml);
  if (contextMessages.length > 0) {
    parts.push(serializeChatMessages(contextMessages, { ...common, rootTag: 'context' }));
  }
  parts.push(
    serializeChatMessages(chatMessages, { ...common, rootTag: 'chat', rootNow: input.now }),
  );
  parts.push(replyTargetElement(triggers));
  parts.push(...wakeupLines(input.wakeups, input), ...memoryElements(input.memory));

  const shown = shownRows(input.rows, messages);
  const visibleMedia = input.autoVision
    ? visibleMediaOf(
        shown.filter((s) => s.row.seq >= firstTrigger.seq),
        new Set(triggers.map((t) => t.seq)),
        input.maxVisible,
        new Set(),
      )
    : [];
  const media = undescribedMedia(shown, new Set(visibleMedia.map((v) => v.contentId)), (row) =>
    input.replyWaitedRowIds.has(row.id) ? 'reply' : 'background',
  );
  const mediaPending = input.inspectAvailable && media.undescribed;
  const stickerTarget = hasStickerTarget(shown, triggers);
  const first = input.rows[0];
  return {
    userMessage: parts.join('\n'),
    turnNote: buildTurnNote({
      triggers,
      omitted: input.omitted,
      isFirstDelivery: input.isFirstDelivery,
      lookup: input.lookup,
      habits: input.habits,
      memory: input.memory,
      stickerTarget,
      mediaPending,
      hasWakeups: input.wakeups.length > 0,
    }),
    delivered: first ? { fromSeq: first.seq, toSeq: input.toSeq } : null,
    pendingMedia: media.pending,
    visibleMedia,
    mediaPending,
    stickerTarget,
  };
}

/**
 * A turn the wakeups alone started: the <media_update> when there is one, every row in one
 * <chat> (its empty form when there are none), then the <wakeup> lines and the <memories>.
 * Nothing is a reply target, so the pictures go by seq, and every row had the reply wait.
 */
function buildWakeupBatch(input: BuildTurnBatchInput): TurnBatch {
  let prevSeq = -Infinity;
  for (const row of input.rows) {
    if (row.seq <= prevSeq) throw new Error('Turn batch rows must be in ascending seq order');
    prevSeq = row.seq;
  }
  const messages = input.viewBuilder.build(input.ctx, input.rows);
  const parts: string[] = [];
  if (input.mediaUpdate) parts.push(input.mediaUpdate.xml);
  parts.push(
    serializeChatMessages(messages, {
      ...serializeOptions(input, []),
      rootTag: 'chat',
      rootNow: input.now,
    }),
  );
  parts.push(...wakeupLines(input.wakeups, input), ...memoryElements(input.memory));

  const shown = shownRows(input.rows, messages);
  const visibleMedia = input.autoVision
    ? visibleMediaOf(shown, new Set(), input.maxVisible, new Set())
    : [];
  const media = undescribedMedia(shown, new Set(visibleMedia.map((v) => v.contentId)), (row) =>
    input.replyWaitedRowIds.has(row.id) ? 'reply' : 'background',
  );
  const mediaPending = input.inspectAvailable && media.undescribed;
  const first = input.rows[0];
  return {
    userMessage: parts.join('\n'),
    turnNote: buildTurnNote({
      triggers: [],
      omitted: input.omitted,
      isFirstDelivery: input.isFirstDelivery,
      lookup: input.lookup,
      habits: input.habits,
      memory: input.memory,
      stickerTarget: false,
      mediaPending,
      hasWakeups: true,
    }),
    delivered: first ? { fromSeq: first.seq, toSeq: input.toSeq } : null,
    pendingMedia: media.pending,
    visibleMedia,
    mediaPending,
    stickerTarget: false,
  };
}

/** Messages that wait for a turn, in the form a batch will show them. */
export function waitingChat(
  input: Pick<BuildTurnBatchInput, 'rows' | 'viewBuilder' | 'ctx' | 'timeZone' | 'maxOcrChars'>,
): string {
  return serializeChatMessages(input.viewBuilder.build(input.ctx, input.rows), {
    ...serializeOptions(input, []),
    rootTag: 'chat',
  });
}

/** What the owner wrote, as it stands at the end of a batch and in the session. */
export function ownerText(messages: ReadonlyArray<{ text: string }>): string {
  return `\n\n${messages.map((m) => m.text).join('\n\n')}`;
}

/**
 * A turn the owner started: the <media_update> when there is one, the new rows as <context> with
 * the current time, then the owner's words outside any element, which sets them apart from the
 * chat. The chat's own people wait for no answer here, so nothing notes how to give one.
 */
export function buildOwnerBatch(
  input: Pick<
    BuildTurnBatchInput,
    | 'rows'
    | 'omitted'
    | 'isFirstDelivery'
    | 'mediaUpdate'
    | 'viewBuilder'
    | 'ctx'
    | 'timeZone'
    | 'maxOcrChars'
    | 'now'
    | 'toSeq'
  > & { messages: readonly OwnerMessage[] },
): TurnBatch {
  const messages = input.viewBuilder.build(input.ctx, input.rows);
  const context = serializeChatMessages(messages, {
    ...serializeOptions(input, []),
    rootTag: 'context',
    rootNow: input.now,
  });
  const elements = input.mediaUpdate ? [input.mediaUpdate.xml, context] : [context];
  const noteOmitted = input.omitted > 0 && !input.isFirstDelivery;
  const first = input.rows[0];
  return {
    userMessage: elements.join('\n') + ownerText(input.messages),
    turnNote: noteOmitted ? `<turn_note>${omittedNote(input.omitted)}</turn_note>` : '',
    delivered: first ? { fromSeq: first.seq, toSeq: input.toSeq } : null,
    pendingMedia: undescribedMedia(shownRows(input.rows, messages), new Set(), () => 'background')
      .pending,
    visibleMedia: [],
    mediaPending: false,
    stickerTarget: false,
  };
}

export interface BuildSteerBatchInput {
  /** Ascending seq: the rows the turn has not shown yet, plus every steered trigger row. */
  rows: readonly MessageRow[];
  /**
   * The steered triggers only; the turn's earlier ones were already answered or are being. Empty
   * when the rows only turned a send back.
   */
  triggers: readonly TriggerRef[];
  /** The runtime has inspect_media. */
  inspectAvailable: boolean;
  /** The step the turn starts on sees the turn's pictures (auto_current_turn). */
  autoVision: boolean;
  /** settings.media.autoVisionMaxImages: the limit of the whole turn. */
  maxVisible: number;
  /**
   * Content ids whose images already go with the turn (the batch's and its earlier steers'): the
   * steer does not attach them again, and takes at most maxVisible minus their number.
   */
  turnVisible: ReadonlySet<string>;
  viewBuilder: MessageViewBuilder;
  ctx: MessageViewContext;
  timeZone: string;
  /** settings.media.maxOcrChars. */
  maxOcrChars: number;
  now: Date;
}

/** Steers never carry <media_update>: late descriptions wait for the entity's next turn. */
export interface SteerBatch {
  userMessage: string;
  /** Attachments shown while their description is still pending; recorded once queued. */
  pendingMedia: PendingMediaRef[];
  /** Pictures of the steer's rows whose images go with it when the model sees images. */
  visibleMedia: VisibleMediaRef[];
  /**
   * The steer's own rows show an attachment without a description or its image, and
   * inspect_media is there.
   */
  mediaPending: boolean;
  /** One of the steered triggers is nothing but stickers. */
  stickerTarget: boolean;
}

/**
 * The user message steered into a running turn: every new row as <chat>, then the new
 * <reply_target>, if any. There is no <context>: the turn already holds everything before these
 * rows.
 */
export function buildSteerBatch(input: BuildSteerBatchInput): SteerBatch {
  const triggers =
    input.triggers.length > 0 ? sortedTriggers(input.rows, input.triggers) : input.triggers;
  const messages = input.viewBuilder.build(input.ctx, input.rows);
  const chat = serializeChatMessages(messages, {
    ...serializeOptions(input, triggers),
    rootTag: 'chat',
    rootNow: input.now,
  });
  const shown = shownRows(input.rows, messages);
  const visibleMedia = input.autoVision
    ? visibleMediaOf(
        shown,
        new Set(triggers.map((t) => t.seq)),
        input.maxVisible - input.turnVisible.size,
        input.turnVisible,
      )
    : [];
  // A steer has no reply wait of its own.
  const media = undescribedMedia(
    shown,
    new Set([...input.turnVisible, ...visibleMedia.map((v) => v.contentId)]),
    () => 'background',
  );
  return {
    userMessage: triggers.length > 0 ? `${chat}\n${replyTargetElement(triggers)}` : chat,
    pendingMedia: media.pending,
    visibleMedia,
    mediaPending: input.inspectAvailable && media.undescribed,
    stickerTarget: hasStickerTarget(shown, triggers),
  };
}
