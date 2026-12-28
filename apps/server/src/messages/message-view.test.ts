import { type CardStatus, encodeMentionToken, serializeChatMessages } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  MessageRepository,
  type MessageRow,
  type NewMessage,
  type NewMessageMedia,
} from '../db/messages.js';
import { accounts, mediaItems, mediaLinks, stickerPacks, stickers, users } from '../db/schema.js';
import { MediaItemRepository } from '../media/repository.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import {
  formatMessageId,
  formatUserShortId,
  MessageViewBuilder,
  parseMessageId,
  parseUserShortId,
} from './message-view.js';

const NOW = Date.parse('2026-12-18T15:00:00Z');

let handle: DatabaseHandle;
let identity: IdentityRepository;
let repo: MessageRepository;
let builder: MessageViewBuilder;
let view: EntityViewKey;

let counter = 0;

beforeEach(() => {
  counter = 0;
  handle = openDatabase(':memory:');
  identity = new IdentityRepository(handle);
  repo = new MessageRepository(handle);
  builder = new MessageViewBuilder(handle, DEFAULT_VIEW_OPTIONS);
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  const { groupId } = identity.resolveOrCreateGroup({ accountId, platformGroupId: 'g1', now: NOW });
  view = { groupId, accountId };
});

afterEach(() => {
  handle.close();
});

function member(platformUserId: string, username: string, nickname: string | null = null): string {
  const { userId } = identity.resolveOrCreateUser({
    accountId: view.accountId,
    platformUserId,
    platformUsername: username,
    now: NOW,
  });
  identity.ensureMemberProfile({ groupId: view.groupId, userId, nickname, now: NOW });
  return userId;
}

function insert(overrides: Partial<NewMessage>, media: NewMessageMedia[] = []): MessageRow {
  counter += 1;
  const { id } = repo.insertMessage(
    {
      id: newId('msg'),
      groupId: view.groupId,
      accountId: view.accountId,
      platformMsgId: `pm-${counter}`,
      direction: 'in',
      createdAt: NOW + counter * 60_000,
      ...overrides,
    },
    media,
  );
  const row = repo.getById(id);
  if (!row) throw new Error('insert failed');
  return row;
}

function render(rows: MessageRow[]): string {
  return serializeChatMessages(builder.build({ view, selfDisplayName: '小助手' }, rows), {
    timeZone: 'Asia/Shanghai',
    maxOcrChars: DEFAULT_MAX_OCR_CHARS,
    rootTag: 'chat',
    selfDisplayName: '小助手',
  });
}

describe('MessageViewBuilder', () => {
  it('renders mentions as display names with stable uids', () => {
    const alice = member('alice', 'Alice');
    const bob = member('bob', 'bob_qq', '小明');
    const row = insert({
      userId: alice,
      isAtBot: true,
      normalizedContent: `${encodeMentionToken('self')} ${encodeMentionToken(bob)} 吃饭了 ${encodeMentionToken('all')}`,
      mentionedUserIdsJson: JSON.stringify([bob]),
    });
    const [msg] = builder.build({ view, selfDisplayName: '小助手' }, [row]);
    expect(msg).toMatchObject({ uid: 'u1', displayName: 'Alice', isSelf: false, isAtBot: true });
    expect(msg?.mentions).toEqual([
      { key: bob, uid: 'u2', displayName: '小明' },
      { key: 'all', uid: null, displayName: '全体成员' },
    ]);
    expect(render([row])).toContain(
      `<msg id="m${row.seq}" time="2026-12-18 23:01" from="Alice" uid="u1" at_you="yes" mentions="u2,all">@小助手 @小明 吃饭了 @全体成员</msg>`,
    );
  });

  it('resolves quotes to the referenced row and falls back to the platform text', () => {
    const alice = member('alice', 'Alice');
    const bob = member('bob', 'Bob');
    const original = insert({
      userId: bob,
      normalizedContent: `问一下 ${encodeMentionToken(alice)}`,
      mentionedUserIdsJson: JSON.stringify([alice]),
    });
    const reply = insert({ userId: alice, refMessageId: original.id, normalizedContent: '好的' });
    const fallback = insert({
      userId: alice,
      refFallbackText: '很久以前的消息',
      normalizedContent: '对',
    });
    const own = insert({ direction: 'out', platformMsgId: null, normalizedContent: '我说的' });
    const quotingOwn = insert({ userId: bob, refMessageId: own.id, normalizedContent: '收到' });

    const xml = render([reply, fallback, quotingOwn]);
    expect(xml).toContain(
      `><quote id="m${original.seq}" from="Bob" uid="u2">问一下 @Alice</quote>好的</msg>`,
    );
    expect(xml).toContain('><quote>很久以前的消息</quote>对</msg>');
    // Her own messages are quoted in the first person, like her rows.
    expect(xml).toContain(`><quote id="m${own.seq}" from="我" uid="self">我说的</quote>收到</msg>`);
    const [, , quoteOfOwn] = builder.build({ view, selfDisplayName: '小助手' }, [
      reply,
      fallback,
      quotingOwn,
    ]);
    expect(quoteOfOwn?.quote).toMatchObject({ isSelf: true, authorName: '小助手' });
  });

  it('names the attachments of a quoted message', () => {
    const alice = member('alice', 'Alice');
    const quoting = (
      text: string,
      ...media: Array<Omit<NewMessageMedia, 'ordinal' | 'status' | 'updatedAt'>>
    ) =>
      insert({
        userId: alice,
        normalizedContent: '对',
        refMessageId: insert(
          { userId: alice, normalizedContent: text },
          media.map((m, ordinal) => ({ ...m, ordinal, status: 'skipped', updatedAt: NOW })),
        ).id,
      });
    const xml = render([
      quoting('看', { kind: 'image', label: 'A.jpg' }, { kind: 'video', label: 'v.mp4' }),
      quoting('', { kind: 'card', label: '做饭' }),
      quoting('', { kind: 'gif', label: null }),
      quoting('', { kind: 'sticker', label: '开心' }),
    ]);
    expect(xml).toContain(' from="Alice" uid="u1">看 [图片] [视频]</quote>对</msg>');
    expect(xml).toContain(' from="Alice" uid="u1">[卡片：做饭]</quote>对</msg>');
    expect(xml).toContain(' from="Alice" uid="u1">[动图]</quote>对</msg>');
    expect(xml).toContain(' from="Alice" uid="u1">[表情：开心]</quote>对</msg>');
  });

  it('marks her message once it was taken back', () => {
    const own = insert({ direction: 'out', platformMsgId: 'OUT', normalizedContent: '说错了' });
    const again = () => new MessageRepository(handle).findInViewBySeq(view, own.seq) ?? own;
    expect(render([again()])).toContain('uid="self">说错了</msg>');
    new MessageRepository(handle).markRecalled(own.id, 5);
    expect(render([again()])).toContain('uid="self" recalled="yes">说错了</msg>');
  });

  it('renders judgment marks as uids, keeps self, and leaves unjudged rows unmarked', () => {
    const alice = member('alice', 'Alice');
    const bob = member('bob', 'Bob');
    const carol = member('carol', 'Carol');
    const marked = insert({
      userId: alice,
      normalizedContent: '你们觉得呢',
      inferredToJson: JSON.stringify(['self', carol, bob]),
    });
    const judgedNobody = insert({ userId: bob, normalizedContent: '嗯', inferredToJson: '[]' });
    const unjudged = insert({ userId: carol, normalizedContent: '好' });

    const built = builder.build({ view, selfDisplayName: '小助手' }, [
      marked,
      judgedNobody,
      unjudged,
    ]);
    expect(built.map((m) => m.inferredTo)).toEqual([['self', 'u3', 'u2'], [], undefined]);
    const xml = render([marked, judgedNobody, unjudged]);
    expect(xml).toContain('uid="u1" inferred_to="self,u3,u2">你们觉得呢</msg>');
    expect(xml.match(/inferred_to/g)).toHaveLength(1);
  });

  it('throws on corrupt judgment marks', () => {
    const alice = member('alice', 'Alice');
    const { userId: stranger } = identity.resolveOrCreateUser({
      accountId: view.accountId,
      platformUserId: 'stranger',
      now: NOW,
    });
    const build = (row: MessageRow) => () =>
      builder.build({ view, selfDisplayName: '小助手' }, [row]);
    expect(build(insert({ userId: alice, inferredToJson: JSON.stringify([stranger]) }))).toThrow(
      /no member profile/,
    );
    expect(build(insert({ userId: alice, inferredToJson: '{"self":true}' }))).toThrow();
    expect(build(insert({ userId: alice, inferredToJson: '[1]' }))).toThrow();
    expect(
      build(insert({ direction: 'out', platformMsgId: null, inferredToJson: '["self"]' })),
    ).toThrow(/judgment marks/);
  });

  it('renders own messages and stickers without codes, and failed downloads as unreadable', () => {
    const alice = member('alice', 'Alice');
    const media = new MediaItemRepository(handle);
    const stickerId = 'cafebabecafebabecafebabecafebabe';
    media.upsertMediaItem({
      contentId: stickerId,
      hashType: 'md5',
      mediaKind: 'gif',
      mimeType: 'image/gif',
      relativePath: `objects/ca/${stickerId}.gif`,
      byteSize: 1,
      now: NOW,
    });
    const sticker = insert({ direction: 'out', platformMsgId: null, normalizedContent: '' }, [
      {
        ordinal: 0,
        kind: 'sticker',
        contentId: stickerId,
        label: '开心',
        status: 'ok',
        updatedAt: NOW,
      },
    ]);
    const photos = insert({ userId: alice, normalizedContent: '看图' }, [
      { ordinal: 0, kind: 'image', status: 'failed', updatedAt: NOW },
      { ordinal: 1, kind: 'image', contentId: stickerId, status: 'ok', updatedAt: NOW },
      { ordinal: 2, kind: 'file', label: '报告.pdf', status: 'skipped', updatedAt: NOW },
    ]);

    const [self, withPhotos] = builder.build({ view, selfDisplayName: '小助手' }, [
      sticker,
      photos,
    ]);
    expect(self).toMatchObject({ uid: 'self', isSelf: true, isBot: true, displayName: '小助手' });
    const xml = render([sticker, photos]);
    expect(xml).toContain(
      `<msg id="m${sticker.seq}" time="2026-12-18 23:01" from="我" uid="self">[表情：开心]</msg>`,
    );
    expect(xml).toContain('>看图 [图片：看不了] [图片 #cafebabe] [文件：报告.pdf]</msg>');
    expect(withPhotos?.attachments[0]).toEqual({ kind: 'image', describeState: 'unavailable' });
  });

  it('renders a Bilibili card as its video once resolved, and by its title in every other state', () => {
    const alice = member('alice', 'Alice');
    const card = (
      cardStatus: CardStatus,
      cardResultJson: string | null = null,
    ): NewMessageMedia => ({
      ordinal: 0,
      kind: 'card',
      status: 'skipped',
      label: '猫猫开会',
      cardApp: 'bilibili',
      cardStatus,
      cardPreviewUrl: cardStatus === 'pending' ? 'https://qq.ugcimg.cn/PREVIEW_PATH' : null,
      cardResultJson,
      updatedAt: NOW,
    });
    const resolved = (uploader: string | null) =>
      JSON.stringify({
        status: 'resolved',
        bvid: 'BV1FakeCrdB2',
        title: '猫猫开会',
        uploader,
        url: 'https://www.bilibili.com/video/BV1FakeCrdB2',
        via: 'cover',
        distances: { BV1FakeCrdB1: 30, BV1FakeCrdB2: 3 },
      });
    const unresolved = JSON.stringify({
      status: 'unresolved',
      reason: 'ambiguous',
      candidates: ['BV1FakeCrdB1', 'BV1FakeCrdB2'],
      distances: {},
    });
    const rows = [
      insert({ userId: alice, normalizedContent: '' }, [card('resolved', resolved('猫会社'))]),
      insert({ userId: alice, normalizedContent: '' }, [card('resolved', resolved(null))]),
      insert({ userId: alice, normalizedContent: '' }, [card('unresolved', unresolved)]),
      insert({ userId: alice, normalizedContent: '' }, [card('pending')]),
      insert({ userId: alice, normalizedContent: '' }, [card('failed')]),
      insert({ userId: alice, normalizedContent: '' }, [card('skipped')]),
      insert({ userId: alice, normalizedContent: '' }, [
        { ordinal: 0, kind: 'card', status: 'skipped', label: '每日签到', updatedAt: NOW },
      ]),
    ];
    const lines = [...render(rows).matchAll(/uid="[^"]+">([^<]*)<\/msg>/g)].map((m) => m[1]);
    expect(lines).toEqual([
      '[B站视频卡片：猫猫开会｜UP主 猫会社｜https://www.bilibili.com/video/BV1FakeCrdB2]',
      '[B站视频卡片：猫猫开会｜https://www.bilibili.com/video/BV1FakeCrdB2]',
      '[B站视频卡片：猫猫开会]',
      '[B站视频卡片：猫猫开会]',
      '[B站视频卡片：猫猫开会]',
      '[B站视频卡片：猫猫开会]',
      '[卡片：每日签到]',
    ]);
    expect(
      builder.build({ view, selfDisplayName: '小助手' }, rows.slice(0, 1))[0]?.attachments,
    ).toEqual([
      {
        kind: 'card',
        label: '猫猫开会',
        bilibili: {
          title: '猫猫开会',
          uploader: '猫会社',
          url: 'https://www.bilibili.com/video/BV1FakeCrdB2',
        },
      },
    ]);
  });

  it('throws on card data on another kind, or a resolved card without its result', () => {
    const alice = member('alice', 'Alice');
    const onImage = insert({ userId: alice, normalizedContent: '' }, [
      {
        ordinal: 0,
        kind: 'image',
        status: 'failed',
        cardApp: 'bilibili',
        cardStatus: 'failed',
        updatedAt: NOW,
      },
    ]);
    expect(() => builder.build({ view, selfDisplayName: '小助手' }, [onImage])).toThrow();
    const noResult = insert({ userId: alice, normalizedContent: '' }, [
      {
        ordinal: 0,
        kind: 'card',
        status: 'skipped',
        label: '猫猫开会',
        cardApp: 'bilibili',
        cardStatus: 'resolved',
        updatedAt: NOW,
      },
    ]);
    expect(() => builder.build({ view, selfDisplayName: '小助手' }, [noResult])).toThrow();
  });

  it('uses the manual name, then the group nickname, then this account’s username', () => {
    const alice = member('alice', 'Alice', '群名片');
    const row = insert({ userId: alice, normalizedContent: 'hi' });
    expect(builder.build({ view, selfDisplayName: '小助手' }, [row])[0]?.displayName).toBe(
      '群名片',
    );
    handle.db
      .update(users)
      .set({ displayName: '备注名', salutation: '阿姐', isOperator: true })
      .run();
    const [msg] = builder.build({ view, selfDisplayName: '小助手' }, [row]);
    expect(msg).toMatchObject({ displayName: '备注名', salutation: '阿姐', isOperator: true });
  });

  it('throws when an inbound author has no profile or a row is outside the view', () => {
    const { userId } = identity.resolveOrCreateUser({
      accountId: view.accountId,
      platformUserId: 'ghost',
      now: NOW,
    });
    const row = insert({ userId, normalizedContent: 'boo' });
    expect(() => builder.build({ view, selfDisplayName: '小助手' }, [row])).toThrow(
      'member profile missing',
    );
    const other = { groupId: view.groupId, accountId: 'acc_other' };
    expect(() => builder.build({ view: other, selfDisplayName: '小助手' }, [row])).toThrow(
      /outside/,
    );
  });

  it('loads related rows with a fixed number of queries', () => {
    const users = Array.from({ length: 12 }, (_, i) => member(`u${i}`, `用户${i}`));
    const rows = users.map((userId, i) =>
      insert({ userId, normalizedContent: `第${i}条` }, [
        { ordinal: 0, kind: 'image', status: 'pending', updatedAt: NOW },
      ]),
    );
    const prepare = handle.sqlite.prepare.bind(handle.sqlite);
    let statements = 0;
    handle.sqlite.prepare = ((source: string) => {
      statements += 1;
      return prepare(source);
    }) as typeof handle.sqlite.prepare;
    builder.build({ view, selfDisplayName: '小助手' }, rows.slice(0, 2));
    const few = statements;
    statements = 0;
    builder.build({ view, selfDisplayName: '小助手' }, rows);
    expect(statements).toBe(few);
  });
});

describe('message and user ids', () => {
  it('formats and strictly parses ids', () => {
    expect(formatMessageId(12)).toBe('m12');
    expect(parseMessageId('m12')).toBe(12);
    for (const bad of ['m0', 'm012', 'M12', 'm', 'm1.5', ' m1', 'm99999999999999999']) {
      expect(parseMessageId(bad)).toBeNull();
    }
    expect(formatUserShortId(3)).toBe('u3');
    expect(parseUserShortId('u3')).toBe(3);
    for (const bad of ['u0', 'u03', 'self', 'u', 'u12345678901']) {
      expect(parseUserShortId(bad)).toBeNull();
    }
  });
});

describe('attachment descriptions', () => {
  const BASE_HASH = '3c7e66c3c3667e3c';

  /** A 32-digit content id from an 8-digit tag, so `#tag` is what a rendering shows. */
  const cid = (tag: string) => tag.padEnd(32, '0');

  interface ItemSpec {
    kind?: 'image' | 'gif' | 'video';
    /** Bits flipped off the base hash; null stores no signature. */
    bits?: number | null;
    rgbShift?: number;
    stdev?: number;
    manual?: string;
    auto?: { text: string; ocr?: string; kind?: string | null };
    describeStatus?: 'none' | 'ok' | 'failed' | 'unsupported';
    evicted?: boolean;
    origin?: 'source' | 'rendition';
  }

  function storeItem(contentId: string, spec: ItemSpec = {}): void {
    const kind = spec.kind ?? 'image';
    new MediaItemRepository(handle).upsertMediaItem({
      contentId,
      hashType: 'md5',
      mediaKind: kind,
      mimeType: kind === 'video' ? 'video/mp4' : kind === 'gif' ? 'image/gif' : 'image/png',
      relativePath: `objects/${contentId.slice(0, 2)}/${contentId}`,
      byteSize: 100,
      now: NOW,
    });
    const bits = spec.bits === undefined ? 0 : spec.bits;
    const hash =
      bits === null
        ? null
        : (BigInt(`0x${BASE_HASH}`) ^ ((1n << BigInt(bits)) - 1n)).toString(16).padStart(16, '0');
    handle.db
      .update(mediaItems)
      .set({
        origin: spec.origin ?? 'source',
        dhashHex: hash,
        avgRgbJson: bits === null ? null : JSON.stringify([100 + (spec.rgbShift ?? 0), 90, 80]),
        greyStdev: bits === null ? null : (spec.stdev ?? 30),
        describeStatus: spec.describeStatus ?? (spec.auto ? 'ok' : 'none'),
        ...(spec.auto
          ? {
              autoDescription: spec.auto.text,
              autoOcrText: spec.auto.ocr ?? '',
              autoKind: spec.auto.kind === undefined ? 'photo' : spec.auto.kind,
            }
          : {}),
        ...(spec.evicted ? { filePath: null, evictedAt: NOW } : {}),
      })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (spec.manual !== undefined) {
      new MediaItemRepository(handle).setManualDescription(contentId, spec.manual);
    }
  }

  let stickerCount = 0;
  function addSticker(contentId: string, description: string): void {
    stickerCount += 1;
    const packId = `pack_${stickerCount}`;
    handle.db
      .insert(stickerPacks)
      .values({ id: packId, name: packId, createdAt: NOW, updatedAt: NOW })
      .run();
    handle.db
      .insert(stickers)
      .values({
        id: `stk_${stickerCount}`,
        packId,
        contentId,
        shortCode: `s${stickerCount}`,
        description,
        createdAt: NOW + stickerCount,
        updatedAt: NOW,
      })
      .run();
  }

  function linkVideoCache(from: string, to: string): void {
    handle.db
      .insert(mediaLinks)
      .values({ fromContentId: from, relation: 'video_cache', toContentId: to, createdAt: NOW })
      .run();
  }

  function post(media: Array<Omit<NewMessageMedia, 'ordinal' | 'updatedAt'>>): MessageRow {
    const alice = member(`p${counter}`, `成员${counter}`);
    return insert(
      { userId: alice, normalizedContent: '' },
      media.map((m, ordinal) => ({ ...m, ordinal, updatedAt: NOW })),
    );
  }

  /** The body of the one rendered message; picture text may span lines. */
  const body = (row: MessageRow) => /<msg [^>]*>([\s\S]*)<\/msg>/.exec(render([row]))?.[1];

  it('prefers the own manual text, then a near-identical manual one, then a sticker, then auto', () => {
    storeItem(cid('a1a1a1a1'), {
      bits: 9,
      manual: '群主手写的说明',
      auto: { text: '自动描述' },
    });
    addSticker(cid('a1a1a1a1'), '表情说明');
    // Described by hand once; its recompressed copy b2 is 2 bits and a little colour away.
    storeItem(cid('aaaaaaaa'), { manual: '主人写的说明' });
    storeItem(cid('b2b2b2b2'), { bits: 2, rgbShift: 5, auto: { text: '自动描述' } });
    storeItem(cid('5555aaaa'), { bits: 3 });
    addSticker(cid('5555aaaa'), '像它的表情');
    storeItem(cid('c3c3c3c3'), { bits: null, auto: { text: '自动描述' } });
    addSticker(cid('c3c3c3c3'), '开心');
    storeItem(cid('d4d4d4d4'), {
      bits: null,
      auto: { text: '报错弹窗', ocr: '网络超时\n请重试', kind: 'screenshot' },
    });

    const row = post([
      { kind: 'image', status: 'ok', contentId: cid('a1a1a1a1') },
      { kind: 'image', status: 'ok', contentId: cid('b2b2b2b2') },
      { kind: 'image', status: 'ok', contentId: cid('c3c3c3c3') },
      { kind: 'image', status: 'ok', contentId: cid('d4d4d4d4') },
    ]);
    expect(body(row)).toBe(
      [
        '[图片 #a1a1a1a1：群主手写的说明]',
        '[图片 #b2b2b2b2：主人写的说明]',
        '[表情 #c3c3c3c3：开心]',
        '[图片 #d4d4d4d4 截图：报错弹窗｜图上文字：网络超时\n请重试]',
      ].join(' '),
    );
    const [msg] = builder.build({ view, selfDisplayName: '小助手' }, [row]);
    expect(msg?.attachments).toEqual([
      {
        kind: 'image',
        contentId: cid('a1a1a1a1'),
        describedBy: 'manual',
        description: '群主手写的说明',
      },
      {
        kind: 'image',
        contentId: cid('b2b2b2b2'),
        describedBy: 'manual',
        description: '主人写的说明',
      },
      { kind: 'image', contentId: cid('c3c3c3c3'), describedBy: 'sticker', description: '开心' },
      {
        kind: 'image',
        contentId: cid('d4d4d4d4'),
        describedBy: 'auto',
        description: '报错弹窗',
        ocrText: '网络超时\n请重试',
        visualKind: 'screenshot',
      },
    ]);
  });

  it('reads the thresholds and descriptions on every build', () => {
    let cfg = DEFAULT_VIEW_OPTIONS.visualMatch();
    const tunable = new MessageViewBuilder(handle, { visualMatch: () => cfg });
    storeItem(cid('aaaaaaaa'), { manual: '主人写的说明' });
    storeItem(cid('b2b2b2b2'), { bits: 2, auto: { text: '自动描述', kind: 'other' } });
    storeItem(cid('5555aaaa'), { bits: 3, kind: 'gif' });
    addSticker(cid('5555aaaa'), '像它的表情');
    const row = post([{ kind: 'image', status: 'ok', contentId: cid('b2b2b2b2') }]);
    const once = () =>
      serializeChatMessages(tunable.build({ view, selfDisplayName: '小助手' }, [row]), {
        timeZone: 'Asia/Shanghai',
        rootTag: 'chat',
        selfDisplayName: '小助手',
        maxOcrChars: DEFAULT_MAX_OCR_CHARS,
      });
    expect(once()).toContain('>[图片 #b2b2b2b2：主人写的说明]</msg>');
    new MediaItemRepository(handle).setManualDescription(cid('aaaaaaaa'), null);
    // A sticker of a pack no persona uses still recognises its copies.
    expect(once()).toContain('>[表情 #b2b2b2b2：像它的表情]</msg>');
    // The sticker is one bit away.
    cfg = { ...cfg, maxBits: 0 };
    expect(once()).toContain('>[图片 #b2b2b2b2：自动描述]</msg>');
  });

  it('matches flat pictures by their bytes only', () => {
    storeItem(cid('f1f1f1f1'), { stdev: 1, manual: '一张白图' });
    storeItem(cid('f2f2f2f2'), { stdev: 1 });
    storeItem(cid('f3f3f3f3'), { stdev: 1 });
    addSticker(cid('f3f3f3f3'), '白底表情');
    const row = post([
      { kind: 'image', status: 'ok', contentId: cid('f2f2f2f2') },
      { kind: 'image', status: 'ok', contentId: cid('f3f3f3f3') },
    ]);
    expect(body(row)).toBe('[图片 #f2f2f2f2] [表情 #f3f3f3f3：白底表情]');
  });

  it('renders the describe state of pictures and videos without a description', () => {
    storeItem(cid('10000001'));
    storeItem(cid('10000002'), { kind: 'gif', describeStatus: 'failed' });
    storeItem(cid('10000003'), { describeStatus: 'unsupported' });
    storeItem(cid('10000004'), { evicted: true });
    storeItem(cid('10000005'), { kind: 'video', evicted: true });
    storeItem(cid('10000006'), { kind: 'video', origin: 'rendition' });
    linkVideoCache(cid('10000005'), cid('10000006'));
    storeItem(cid('10000007'), { kind: 'video', evicted: true });
    storeItem(cid('10000008'), { kind: 'video', origin: 'rendition', evicted: true });
    linkVideoCache(cid('10000007'), cid('10000008'));
    // Evicting the file keeps the description.
    storeItem(cid('10000009'), { evicted: true, auto: { text: '被清理的猫', kind: 'sticker' } });

    const stored = post([
      { kind: 'image', status: 'ok', contentId: cid('10000001') },
      { kind: 'gif', status: 'ok', contentId: cid('10000002') },
      { kind: 'image', status: 'ok', contentId: cid('10000003') },
      { kind: 'image', status: 'ok', contentId: cid('10000004') },
      { kind: 'video', status: 'ok', contentId: cid('10000005') },
      { kind: 'video', status: 'ok', contentId: cid('10000007') },
      { kind: 'image', status: 'ok', contentId: cid('10000009') },
    ]);
    expect(body(stored)).toBe(
      [
        '[图片 #10000001]',
        '[动图 #10000002]',
        '[图片 #10000003：看不了]',
        '[图片：看不了]',
        '[视频 #10000005]',
        '[视频：看不了]',
        '[图片 表情包：被清理的猫]',
      ].join(' '),
    );
    const [msg] = builder.build({ view, selfDisplayName: '小助手' }, [stored]);
    // The id stays on the attachment for the code that keys on it.
    expect(msg?.attachments[3]).toMatchObject({ contentId: cid('10000004'), fileGone: true });
    expect(msg?.attachments.map((a) => a.describeState)).toEqual([
      'pending',
      'failed',
      'unavailable',
      'unavailable',
      'pending',
      'unavailable',
      undefined,
    ]);

    const unstored = post([
      { kind: 'image', status: 'pending' },
      { kind: 'video', status: 'expired' },
      { kind: 'gif', status: 'too_large' },
      { kind: 'image', status: 'failed' },
      { kind: 'video', status: 'skipped' },
    ]);
    expect(body(unstored)).toBe('[图片] [视频：看不了] [动图：看不了] [图片：看不了] [视频]');
    const [bare] = builder.build({ view, selfDisplayName: '小助手' }, [unstored]);
    expect(bare?.attachments.at(-1)).toEqual({ kind: 'video' });
  });

  it('describes videos by their own text only', () => {
    storeItem(cid('20000001'), { manual: '主人写的说明' });
    storeItem(cid('20000002'), {
      kind: 'video',
      auto: { text: '有人在弹琴', ocr: '谢谢观看', kind: null },
    });
    storeItem(cid('20000003'), { kind: 'video', manual: '去年的年会' });
    // A video whose stored signature happens to match a manually described picture.
    storeItem(cid('20000004'), { kind: 'video' });
    const row = post([
      { kind: 'video', status: 'ok', contentId: cid('20000002') },
      { kind: 'video', status: 'ok', contentId: cid('20000003') },
      { kind: 'video', status: 'ok', contentId: cid('20000004') },
    ]);
    expect(body(row)).toBe(
      '[视频 #20000002：有人在弹琴｜文字：谢谢观看] [视频 #20000003：去年的年会] [视频 #20000004]',
    );
  });

  it('cuts picture text at maxOcrChars', () => {
    const ocr = '字'.repeat(150);
    storeItem(cid('30000001'), { bits: null, auto: { text: '海报', ocr } });
    const row = post([{ kind: 'image', status: 'ok', contentId: cid('30000001') }]);
    const xml = serializeChatMessages(builder.build({ view, selfDisplayName: '小助手' }, [row]), {
      timeZone: 'Asia/Shanghai',
      rootTag: 'chat',
      selfDisplayName: '小助手',
      maxOcrChars: 100,
    });
    expect(xml).toContain(`[图片 #30000001 照片：海报｜图上文字：${'字'.repeat(99)}…]`);
  });

  it('throws on an item marked described without a description', () => {
    storeItem(cid('40000001'), { describeStatus: 'ok' });
    const row = post([{ kind: 'image', status: 'ok', contentId: cid('40000001') }]);
    expect(() => builder.build({ view, selfDisplayName: '小助手' }, [row])).toThrow(
      /described but has no description/,
    );
  });

  it('loads match candidates once per build, and only when a picture could match', () => {
    const rows = Array.from({ length: 12 }, (_, i) => {
      const id = cid(`5${String(i).padStart(7, '0')}`);
      storeItem(id, { bits: i % 5 });
      return post([{ kind: 'image', status: 'ok', contentId: id }]);
    });
    storeItem(cid('60000001'), { manual: '只有手写' });
    const described = post([{ kind: 'image', status: 'ok', contentId: cid('60000001') }]);
    const prepare = handle.sqlite.prepare.bind(handle.sqlite);
    let statements = 0;
    handle.sqlite.prepare = ((source: string) => {
      statements += 1;
      return prepare(source);
    }) as typeof handle.sqlite.prepare;
    const count = (list: MessageRow[]) => {
      statements = 0;
      builder.build({ view, selfDisplayName: '小助手' }, list);
      return statements;
    };
    const few = count(rows.slice(0, 2));
    expect(count(rows)).toBe(few);
    expect(count([described])).toBe(few - 2);
  });
});
