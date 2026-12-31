import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository, type NewMessageMedia } from '../db/messages.js';
import { accounts, mediaItems, messages, personas } from '../db/schema.js';
import { AppSettingsService } from '../settings/app-settings.js';
import type { CardResult, CardSources } from '../tools/link-card.js';
import { MediaIdResolver } from '../tools/media-id.js';
import { createReadChatTool } from '../tools/read-chat.js';
import { createSendMessageTool, type SendMessageToolContext } from '../tools/send-message.js';
import type { WorkspaceFileResult } from '../tools/workspace-files.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { MockPlatformAdapter } from './mock-adapter.js';
import { createSendPreparer } from './send-prep.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from './view-options.js';

export const TZ = 'Asia/Tokyo';
export const SELF = '小助手';

const handles: DatabaseHandle[] = [];
const mediaDirs: string[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const dir of mediaDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface InboundSpec {
  userId: string;
  text: string;
  msgIdx?: string | null;
  isAtBot?: boolean;
  mentionedUserIds?: string[];
  refMessageId?: string;
  refMsgIdx?: string;
  media?: NewMessageMedia[];
  passive?: boolean;
}

export function setup() {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock(undefined, { autoAdvanceSleep: true });
  const now = clock.now();
  const settings = new AppSettingsService(handle, clock);
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-tools-'));
  mediaDirs.push(mediaDir);
  const media = createSendPreparer({ handle, settings, clock, mediaDir });
  const identity = new IdentityRepository(handle);
  const repo = new MessageRepository(handle);

  handle.db
    .insert(accounts)
    .values({
      id: 'acc1',
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const g1 = identity.resolveOrCreateGroup({ accountId: 'acc1', platformGroupId: 'grp1', now });
  const g2 = identity.resolveOrCreateGroup({ accountId: 'acc1', platformGroupId: 'grp2', now });
  const view1: EntityViewKey = { groupId: g1.groupId, accountId: 'acc1' };
  const view2: EntityViewKey = { groupId: g2.groupId, accountId: 'acc1' };

  const member = (platformUserId: string, nickname: string) => {
    const { userId } = identity.resolveOrCreateUser({
      accountId: 'acc1',
      platformUserId,
      platformUsername: nickname,
      now,
    });
    identity.ensureMemberProfile({ groupId: g1.groupId, userId, nickname, now });
    return userId;
  };
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');

  const personaId = 'per1';
  handle.db
    .insert(personas)
    .values({ id: personaId, name: SELF, createdAt: now, updatedAt: now })
    .run();

  let counter = 0;
  const insertIn = (view: EntityViewKey, spec: InboundSpec) => {
    counter += 1;
    const tokens = (spec.mentionedUserIds ?? []).map((id) => `\uE000${id}\uE001`).join(' ');
    const normalized = tokens ? `${tokens} ${spec.text}` : spec.text;
    const res = repo.insertMessage(
      {
        id: newId('msg'),
        groupId: view.groupId,
        accountId: view.accountId,
        userId: spec.userId,
        platformMsgId: `P${counter}`,
        msgIdx: spec.msgIdx === undefined ? `REFIDX_${counter}` : spec.msgIdx,
        refMsgIdx: spec.refMsgIdx ?? null,
        refMessageId: spec.refMessageId ?? null,
        direction: 'in',
        isAtBot: spec.isAtBot ?? false,
        triggerKind: spec.isAtBot ? 'at' : null,
        rawContent: spec.text,
        normalizedContent: normalized,
        mentionedUserIdsJson: JSON.stringify(spec.mentionedUserIds ?? []),
        passiveReplyExpiresAt: spec.passive === false ? null : clock.now() + 3_600_000,
        passiveReplyRemaining: spec.passive === false ? 0 : 5,
        createdAt: clock.now(),
      },
      spec.media ?? [],
    );
    clock.setNow(clock.now() + 1000);
    return { id: res.id, seq: res.seq, platformMsgId: `P${counter}` };
  };

  const adapter = new MockPlatformAdapter('acc1', () => {}, clock);
  let seen = 0;

  const makeCtx = (
    view: EntityViewKey,
    trigger: { id: string; seq: number; userId: string },
    overrides: Partial<SendMessageToolContext> = {},
  ): SendMessageToolContext => {
    seen = Math.max(seen, trigger.seq);
    const ref = {
      messageId: trigger.id,
      seq: trigger.seq,
      userId: trigger.userId,
      reason: 'at' as const,
      createdAt: clock.now(),
      byOperator: false,
      pointId: null,
    };
    return {
      entityId: 'ent1',
      view,
      personaId,
      chatType: 'group',
      platformTargetId: 'grp1',
      allowMarkdown: true,
      splitMessages: true,
      allowReplyQuote: true,
      allowMention: true,
      isAtOnlyGroup: false,
      turnId: 'trn_test',
      trigger: ref,
      triggers: [ref],
      triggerType: 'addressed',
      wakeups: [],
      triggeredByNonOperator: true,
      timeZone: TZ,
      getSeenToSeq: () => seen,
      raiseSeenToSeq: (seq) => {
        seen = Math.max(seen, seq);
      },
      preSend: null,
      approve: null,
      onBlock: () => {},
      announceNew: async () => false,
      onSentMessageRecord: () => {},
      onUnclearSend: () => {},
      ...overrides,
    };
  };

  const cardCalls: Array<{ link: string; sources: CardSources }> = [];
  let cardResult: CardResult = { ok: false, reason: '没有卡片。' };
  const openedMedia: string[] = [];
  const workspace = new Map<string, WorkspaceFileResult>();
  const filesSent: Array<{ contentId: string; messageId: string }> = [];
  let ctx: SendMessageToolContext | null = null;
  const sendTool = createSendMessageTool({
    handle,
    adapter,
    sendPrep: media.sendPrep,
    cards: {
      prepare: async (link, sources) => {
        cardCalls.push({ link, sources });
        return cardResult;
      },
    },
    mediaIds: new MediaIdResolver({
      messages: repo,
      opened: {
        resolve: (_entityId, prefix) => {
          const contentId = openedMedia.find((id) => id.startsWith(prefix));
          return contentId ? { kind: 'found', contentId } : { kind: 'not_found' };
        },
      },
      entityId: 'ent1',
    }),
    files: {
      load: async (filePath) =>
        workspace.get(filePath) ?? { ok: false, reason: `工作区里没有 ${filePath}。` },
      noteSent: (contentId, messageId) => {
        filesSent.push({ contentId, messageId });
      },
      sentAs: (contentId) => `[图片 #${contentId.slice(0, 8)}：两只猫]`,
    },
    clock,
    logger: pino({ level: 'silent' }),
    offer: {
      stickers: true,
      openedMedia: true,
      files: true,
      cards: { videos: true, pages: true },
      replyQuote: true,
      mentions: true,
    },
    getTurnContext: () => {
      if (!ctx) throw new Error('no turn context');
      return ctx;
    },
  });
  const readTool = (view: EntityViewKey) =>
    createReadChatTool({
      handle,
      clock,
      view,
      selfDisplayName: SELF,
      getTimeZone: () => TZ,
      maxOcrChars: DEFAULT_MAX_OCR_CHARS,
      visualMatch: DEFAULT_VIEW_OPTIONS.visualMatch,
      getSeenToSeq: () => seen,
      raiseSeenToSeq: (seq) => {
        seen = Math.max(seen, seq);
      },
    });

  type SendParams = Parameters<typeof sendTool.execute>[1];
  type ToolCtx = Parameters<typeof sendTool.execute>[4];
  const toolCtx = {} as ToolCtx;
  const send = (params: SendParams, signal?: AbortSignal) =>
    sendTool.execute('call', params, signal, undefined, toolCtx);
  const readChat = (
    view: EntityViewKey,
    params: { query?: string; user_name?: string; uid?: string; before?: string; limit?: number },
  ) => readTool(view).execute('call', params, undefined, undefined, toolCtx);

  const rowById = (id: string) => {
    const row = handle.db.select().from(messages).where(eq(messages.id, id)).get();
    if (!row) throw new Error(`no message ${id}`);
    return row;
  };

  const addMediaItem = (
    contentId: string,
    filePath: string,
    o: Partial<typeof mediaItems.$inferInsert> = {},
  ) =>
    handle.db
      .insert(mediaItems)
      .values({
        contentId,
        hashType: 'md5',
        mediaKind: 'image',
        mimeType: 'image/png',
        filePath,
        byteSize: 1234,
        lastSeenAt: now,
        createdAt: now,
        ...o,
      })
      .run();

  return {
    handle,
    clock,
    settings,
    media,
    repo,
    view1,
    view2,
    alice,
    bob,
    member,
    personaId,
    adapter,
    insertIn,
    makeCtx,
    setCtx: (next: SendMessageToolContext) => {
      ctx = next;
    },
    send,
    cardCalls,
    openedMedia,
    workspace,
    filesSent,
    setCard: (next: CardResult) => {
      cardResult = next;
    },
    readChat,
    seenToSeq: () => seen,
    rowById,
    addMediaItem,
  };
}

export function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((c) => c.text ?? '').join('');
}
