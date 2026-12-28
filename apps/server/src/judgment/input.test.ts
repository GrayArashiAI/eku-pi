import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { messageMedia, messages } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import {
  GOLDEN_INPUT,
  GOLDEN_NOW,
  GOLDEN_PERSONA,
  JudgmentFixture,
  seedGoldenChat,
} from '../test-harness/judgment-fixture.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import {
  type BuildJudgmentInputArgs,
  JudgmentInputBuilder,
  selectJudgmentRows,
  selectWindow,
  shownPictures,
} from './input.js';

const T0 = Date.parse('2026-12-19T12:00:00Z');
const MIN = 60_000;

let fx: JudgmentFixture;

afterEach(() => {
  fx.close();
});

function builder(): JudgmentInputBuilder {
  return new JudgmentInputBuilder(new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS));
}

function args(overrides: Partial<BuildJudgmentInputArgs>): BuildJudgmentInputArgs {
  return {
    persona: { name: '艾可', aliases: [], judgmentRules: '' },
    chatType: 'group',
    ctx: { view: fx.view, selfDisplayName: '艾可' },
    rows: [],
    fullSeqs: new Set(),
    truncateChars: 150,
    timeZone: 'Asia/Shanghai',
    maxOcrChars: DEFAULT_MAX_OCR_CHARS,
    now: new Date(T0),
    images: [],
    tail: null,
    ...overrides,
  };
}

/** `count` rows from alternating members, one a minute; returns them ascending. */
function seedRows(count: number) {
  const a = fx.member({ nickname: '甲' });
  const b = fx.member({ nickname: '乙' });
  return Array.from({ length: count }, (_, i) =>
    fx.say(i % 2 === 0 ? a : b, { at: T0 + i * MIN, text: `第${i + 1}条` }),
  );
}

describe('judgment input', () => {
  it('reproduces the documented example from stored rows', () => {
    fx = JudgmentFixture.create(GOLDEN_PERSONA);
    const golden = seedGoldenChat(fx);
    // Marks of earlier judgments never reach the judgment input.
    const marked = golden.ids.get(4520) as string;
    fx.handle.db
      .update(messages)
      .set({ inferredToJson: JSON.stringify([golden.members.aguang]) })
      .where(eq(messages.id, marked))
      .run();
    const rows = fx.messages.listRangeInView(fx.view, { fromSeq: 4512, toSeq: 4521 });
    const input = builder().build(
      args({
        persona: {
          name: GOLDEN_PERSONA.personaName,
          aliases: GOLDEN_PERSONA.aliases,
          judgmentRules: GOLDEN_PERSONA.judgmentRules,
        },
        rows,
        fullSeqs: new Set([4521]),
        truncateChars: GOLDEN_PERSONA.config.inputTruncateChars,
        now: new Date(GOLDEN_NOW),
      }),
    );
    expect(input.text).toBe(GOLDEN_INPUT);
    expect(input.blocks).toEqual([{ type: 'text', text: GOLDEN_INPUT }]);
    expect(input.media).toEqual([]);
    expect(input.text).not.toContain('inferred_to');
  });

  it('keeps judged messages whole and truncates the others', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const long = '长'.repeat(40);
    const a = fx.say(u, { at: T0, text: long });
    const b = fx.say(u, { at: T0 + MIN, text: long });
    const input = builder().build(
      args({ rows: [a, b], fullSeqs: new Set([b.seq]), truncateChars: 20 }),
    );
    expect(input.text).toContain(`>${'长'.repeat(19)}…</msg>`);
    expect(input.text).toContain(`>${long}</msg>`);
  });

  it('omits empty rules, opens a DM legend and appends the tail', () => {
    fx = JudgmentFixture.create({ chatType: 'dm' });
    const u = fx.member({ nickname: '甲' });
    const a = fx.say(u, { at: T0, text: '在吗', signal: 'dm' });
    const input = builder().build(
      args({ chatType: 'dm', rows: [a], fullSeqs: new Set([a.seq]), tail: '我要回复的消息：m1。' }),
    );
    const lines = input.text.split('\n');
    expect(lines[0]).toBe('我是艾可。');
    expect(
      lines[1]?.startsWith('下面是我和对方私聊里最近的消息，按时间顺序排列。每条消息写成'),
    ).toBe(true);
    expect(lines.at(-1)).toBe('我要回复的消息：m1。');
    expect(lines.at(-2)).toBe('</chat>');
  });

  it('places raw images after the chat with their offsets, labelled as the line shows them', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const before = fx.say(u, { at: T0, text: '看图' });
    // The line shows [动图], [图片], [文件：log.txt] and [动图]; the first GIF has no stored bytes.
    const judged = fx.say(u, {
      at: T0 + MIN,
      media: [
        { kind: 'gif', contentId: 'md5:c' },
        { kind: 'image', contentId: 'md5:a' },
        { kind: 'file', contentId: 'md5:f', label: 'log.txt' },
        { kind: 'gif', contentId: 'md5:b' },
      ],
    });
    const png = Buffer.from('png-bytes');
    const gif = Buffer.from('gif-bytes');
    const input = builder().build(
      args({
        rows: [before, judged],
        fullSeqs: new Set([judged.seq]),
        // Out of order on purpose: the input orders by seq and ordinal.
        images: [
          {
            messageId: judged.id,
            seq: judged.seq,
            ordinal: 3,
            contentId: 'md5:b',
            mimeType: 'image/gif',
            data: gif,
          },
          {
            messageId: judged.id,
            seq: judged.seq,
            ordinal: 1,
            contentId: 'md5:a',
            mimeType: 'image/png',
            data: png,
          },
        ],
        tail: '尾巴',
      }),
    );
    const m = `m${judged.seq}`;
    const first = `\n${m} 的第 1 张图片：`;
    const second = `\n${m} 的第 2 张动图：`;
    expect(input.blocks.map((b) => b.type)).toEqual(['text', 'image', 'text', 'image', 'text']);
    expect(input.blocks[1]).toEqual({ type: 'image', mimeType: 'image/png', data: png });
    expect(input.blocks[3]).toEqual({ type: 'image', mimeType: 'image/gif', data: gif });
    expect(input.blocks[2]).toEqual({ type: 'text', text: second });
    expect(input.blocks[4]).toEqual({ type: 'text', text: '\n尾巴' });
    const joined = input.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(input.text).toBe(joined);
    const chatEnd = input.text.indexOf('</chat>') + '</chat>'.length;
    expect(input.media).toEqual([
      {
        offset: chatEnd + first.length,
        messageId: judged.id,
        seq: judged.seq,
        ordinal: 1,
        contentId: 'md5:a',
        mimeType: 'image/png',
      },
      {
        offset: chatEnd + first.length + second.length,
        messageId: judged.id,
        seq: judged.seq,
        ordinal: 3,
        contentId: 'md5:b',
        mimeType: 'image/gif',
      },
    ]);
    expect(input.text.slice(chatEnd, chatEnd + first.length)).toBe(first);
  });

  it('counts pictures as the line shows them, without the ones matching a sticker', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const stickerId = 'a1'.repeat(16);
    const photoId = 'b2'.repeat(16);
    fx.sticker(stickerId, '比心');
    fx.storedPicture(photoId);
    const judged = fx.say(u, {
      at: T0,
      media: [
        { kind: 'image', contentId: stickerId },
        { kind: 'image', contentId: photoId },
      ],
    });
    const [rendered] = new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS).build(
      { view: fx.view, selfDisplayName: '艾可' },
      [judged],
    );
    if (!rendered) throw new Error('rendered');
    expect(shownPictures(rendered)).toEqual([{ ordinal: 1, contentId: photoId }]);
    const image = (ordinal: number, contentId: string) => ({
      messageId: judged.id,
      seq: judged.seq,
      ordinal,
      contentId,
      mimeType: 'image/png',
      data: Buffer.from('x'),
    });
    const input = builder().build(
      args({ rows: [judged], fullSeqs: new Set([judged.seq]), images: [image(1, photoId)] }),
    );
    expect(input.text).toContain('>[表情：比心] [图片]</msg>');
    expect(input.text.endsWith(`</chat>\nm${judged.seq} 的第 1 张图片：`)).toBe(true);
    expect(() =>
      builder().build(
        args({ rows: [judged], fullSeqs: new Set([judged.seq]), images: [image(0, stickerId)] }),
      ),
    ).toThrow('shows as a sticker');
  });

  it('tells the pictures of a message from those of the message it quotes', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const media = [{ kind: 'image' as const, contentId: 'md5:a' }];
    const quoted = fx.say(u, { at: T0, media });
    const judged = fx.say(u, { at: T0 + 1000, text: '像吗', quote: quoted.id, media });
    const image = {
      messageId: judged.id,
      seq: judged.seq,
      ordinal: 0,
      contentId: 'md5:a',
      mimeType: 'image/png',
      data: Buffer.from('x'),
    };
    const input = builder().build(
      args({ rows: [judged], fullSeqs: new Set([judged.seq]), images: [image] }),
    );
    expect(input.text).toContain('>[图片]</quote>像吗 [图片');
    expect(input.text.endsWith(`</chat>\nm${judged.seq} 自己的第 1 张图片：`)).toBe(true);
  });

  it('refuses images of messages that are not judged and attachments that are not pictures', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const a = fx.say(u, {
      at: T0,
      media: [
        { kind: 'image', contentId: 'md5:a' },
        { kind: 'file', contentId: 'md5:f' },
      ],
    });
    const b = fx.say(u, { at: T0 + MIN, text: '嗯' });
    const image = {
      messageId: a.id,
      seq: a.seq,
      ordinal: 0,
      contentId: 'md5:a',
      mimeType: 'image/png',
      data: Buffer.from('x'),
    };
    expect(() =>
      builder().build(args({ rows: [a, b], fullSeqs: new Set([b.seq]), images: [image] })),
    ).toThrow('does not belong to a judged message');
    expect(() =>
      builder().build(
        args({ rows: [a, b], fullSeqs: new Set([a.seq]), images: [{ ...image, ordinal: 1 }] }),
      ),
    ).toThrow('is not a picture');
  });

  it('shows a Bilibili card as the chat line shows it: its title, then its video once resolved', () => {
    fx = JudgmentFixture.create();
    const u = fx.member({ nickname: '甲' });
    const card = fx.say(u, {
      at: T0,
      media: [{ kind: 'card', status: 'skipped', label: '猫猫开会' }],
    });
    const setCard = (patch: Partial<typeof messageMedia.$inferInsert>) =>
      fx.handle.db
        .update(messageMedia)
        .set({ cardApp: 'bilibili', ...patch })
        .where(eq(messageMedia.messageId, card.id))
        .run();
    const judge = () => builder().build(args({ rows: [card], fullSeqs: new Set([card.seq]) })).text;

    setCard({ cardStatus: 'pending', cardPreviewUrl: 'https://qq.ugcimg.cn/PREVIEW_PATH' });
    expect(judge()).toContain('>[B站视频卡片：猫猫开会]</msg>');
    setCard({
      cardStatus: 'resolved',
      cardPreviewUrl: null,
      cardResultJson: JSON.stringify({
        status: 'resolved',
        bvid: 'BV1FakeCrdB2',
        title: '猫猫开会',
        uploader: '猫会社',
        url: 'https://www.bilibili.com/video/BV1FakeCrdB2',
        via: 'unique_title',
        distances: {},
      }),
    });
    expect(judge()).toContain(
      '>[B站视频卡片：猫猫开会｜UP主 猫会社｜https://www.bilibili.com/video/BV1FakeCrdB2]</msg>',
    );
  });

  it('refuses rows out of order and full seqs outside the rows', () => {
    fx = JudgmentFixture.create();
    const [a, b] = seedRows(2);
    if (!a || !b) throw new Error('seed');
    expect(() => builder().build(args({ rows: [b, a] }))).toThrow('ascending');
    expect(() => builder().build(args({ rows: [a], fullSeqs: new Set([b.seq]) }))).toThrow(
      'not among the input rows',
    );
  });
});

describe('selectJudgmentRows', () => {
  it('gives the oldest message of a merged 20-message request its full context', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(40);
    const judged = rows.slice(20).map((r) => r.seq);
    const { contextRows, inputRows } = selectJudgmentRows(fx.messages, fx.view, judged, 10, 10, []);
    expect(inputRows.map((r) => r.seq)).toEqual(rows.slice(11).map((r) => r.seq));
    expect(contextRows).toEqual(inputRows);
    // The oldest judged message sees the same nine rows before it as when judged alone.
    const oldest = inputRows.findIndex((r) => r.seq === judged[0]);
    expect(oldest).toBe(9);
    expect(inputRows).toHaveLength(29);
  });

  it('reads a longer in-conversation window than the input', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(30);
    const last = rows[29]?.seq as number;
    const { contextRows, inputRows } = selectJudgmentRows(fx.messages, fx.view, [last], 10, 15, []);
    expect(contextRows.map((r) => r.seq)).toEqual(rows.slice(15).map((r) => r.seq));
    expect(inputRows.map((r) => r.seq)).toEqual(rows.slice(20).map((r) => r.seq));
  });

  it('extends the input back to the chime message', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(30);
    const chime = rows[5]?.seq as number;
    const last = rows[29]?.seq as number;
    const { contextRows, inputRows } = selectJudgmentRows(fx.messages, fx.view, [last], 10, 10, [
      chime,
    ]);
    expect(inputRows[0]?.seq).toBe(chime);
    expect(contextRows[0]?.seq).toBe(chime);
    expect(inputRows.at(-1)?.seq).toBe(last);
  });

  it('starts at the first row when the view is short', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(3);
    const { inputRows } = selectJudgmentRows(
      fx.messages,
      fx.view,
      [rows[2]?.seq as number],
      10,
      10,
      [],
    );
    expect(inputRows.map((r) => r.seq)).toEqual(rows.map((r) => r.seq));
  });

  it('refuses a chime message newer than the judged ones and unknown seqs', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(5);
    const seq = (i: number) => rows[i]?.seq as number;
    expect(() => selectJudgmentRows(fx.messages, fx.view, [seq(2)], 10, 10, [seq(4)])).toThrow(
      'newer than the newest judged message',
    );
    expect(() => selectJudgmentRows(fx.messages, fx.view, [seq(4) + 10], 10, 10, [])).toThrow(
      'is not in the view',
    );
    expect(() => selectJudgmentRows(fx.messages, fx.view, [seq(4)], 0, 10, [])).toThrow(
      'inputSize must be a positive integer',
    );
  });
});

describe('selectWindow', () => {
  it('takes the last rows and reaches back to the triggers', () => {
    fx = JudgmentFixture.create();
    const rows = seedRows(20);
    const seq = (i: number) => rows[i]?.seq as number;
    expect(selectWindow(fx.messages, fx.view, seq(19), 5, [seq(18)]).map((r) => r.seq)).toEqual(
      rows.slice(15).map((r) => r.seq),
    );
    expect(selectWindow(fx.messages, fx.view, seq(19), 5, [seq(3)]).map((r) => r.seq)).toEqual(
      rows.slice(3).map((r) => r.seq),
    );
    expect(() => selectWindow(fx.messages, fx.view, seq(10), 5, [seq(12)])).toThrow(
      'is not in the view at or below',
    );
  });
});
