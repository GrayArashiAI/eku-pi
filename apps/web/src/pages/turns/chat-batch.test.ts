import { describe, expect, it } from 'vitest';
import { parseBatch, parseBody, parseResult, splitDescription } from './chat-batch.js';

const BATCH = `<media_update>
<media msg="m3">[图片 #0a1b2c3d 截图：一张通知｜图上文字：[附件1] 说明]</media>
</media_update>
<context>
<msg id="m4" time="2026-12-22 10:50" from="小明" uid="u3">早 &amp; 好</msg>
</context>
<chat now="2026-12-22 10:55">
<msg id="m5" time="2026-12-22 10:54" from="我" uid="self" recalled="yes">在的</msg>
<msg id="m6" time="2026-12-22 10:55" from="小&quot;明&quot;" call_as="主人" uid="u3" at_you="yes"><quote id="m5" from="我" uid="self">在的 &lt;b&gt;</quote>看这个
第二行 [表情 #1a2b3c4d：挥手]</msg>
</chat>
<reply_target>m5,m6</reply_target>
<wakeup id="w1" at="2026-12-22 10:58" by="我" late="5 分钟">到点说一声</wakeup>
<memories>
- 「大家管老光叫『闪退王』」（「老光」现在叫「阿光」(u7)，2026-11-20）
- 「小明说 1 &lt; 2（真的）」（2026-12-19）
</memories>`;

describe('parseBatch', () => {
  it('reads every element of a batch', () => {
    const batch = parseBatch(BATCH);
    expect(batch.rest).toBe('');
    expect(batch.mediaUpdates).toEqual([
      {
        messageId: 'm3',
        body: [
          {
            type: 'media',
            noun: '图片',
            ref: '0a1b2c3d',
            text: '截图：一张通知｜图上文字：[附件1] 说明',
          },
        ],
      },
    ]);
    expect(batch.context.map((m) => m.body)).toEqual([[{ type: 'text', text: '早 & 好' }]]);
    expect(batch.messages.map((m) => m.id)).toEqual(['m5', 'm6']);
    expect(batch.messages[0]).toMatchObject({ uid: 'self', recalled: true, quote: null });
    expect(batch.messages[1]).toMatchObject({
      from: '小"明"',
      callAs: '主人',
      atYou: true,
      quote: { messageId: 'm5', author: '我', text: '在的 <b>' },
      body: [
        { type: 'text', text: '看这个\n第二行' },
        { type: 'media', noun: '表情', ref: '1a2b3c4d', text: '挥手' },
      ],
    });
    expect([...batch.replyTargets]).toEqual(['m5', 'm6']);
    expect(batch.wakeups).toEqual([
      { id: 'w1', at: '2026-12-22 10:58', by: '我', late: '5 分钟', prompt: '到点说一声' },
    ]);
    expect(batch.memories).toEqual([
      { text: '大家管老光叫『闪退王』', source: '「老光」现在叫「阿光」(u7)，2026-11-20' },
      { text: '小明说 1 < 2（真的）', source: '2026-12-19' },
    ]);
  });

  const only = (attrs: string, content: string) =>
    parseBatch(
      `<chat now="2026-12-22 10:55">\n<msg id="m6" time="2026-12-22 10:55" from="小明" uid="u3"${attrs}>${content}</msg>\n</chat>`,
    ).messages[0];

  it('reads a quote of a message that is not known', () => {
    expect(only('', '<quote>早</quote>[图片]')).toMatchObject({
      quote: { messageId: null, author: null, text: '早' },
      body: [{ type: 'media', noun: '图片' }],
    });
    expect(only('', '&lt;quote&gt;早&lt;/quote&gt;')).toMatchObject({
      quote: null,
      body: [{ type: 'text', text: '<quote>早</quote>' }],
    });
  });

  it('reads what the owner wrote', () => {
    const batch = parseBatch(
      '<context now="2026-12-22 10:58">\n<msg id="m4" time="2026-12-22 10:50" from="小明" uid="u3">早</msg>\n</context>\n\n第一行\n<chat>&lt;b&gt;</chat>\n\n还有',
    );
    expect(batch.context.map((m) => m.id)).toEqual(['m4']);
    expect(batch.messages).toEqual([]);
    expect(batch.rest).toBe('第一行\n<chat>&lt;b&gt;</chat>\n\n还有');
  });

  it('reads an empty chat', () => {
    const batch = parseBatch('<chat now="2026-12-22 10:58" />\n<reply_target>m5</reply_target>');
    expect(batch.messages).toEqual([]);
    expect([...batch.replyTargets]).toEqual(['m5']);
    expect(batch.rest).toBe('');
  });
});

describe('parseBody', () => {
  it('leaves brackets that are no attachment in the text', () => {
    expect(parseBody('[图片放哪了] 你看 [1]')).toEqual([
      { type: 'text', text: '[图片放哪了] 你看 [1]' },
    ]);
  });

  it('reads attachments without an id, a description or a closing bracket of their own', () => {
    expect(parseBody('[图片 #0a1b2c3d] [商城表情]')).toEqual([
      { type: 'media', noun: '图片', ref: '0a1b2c3d', text: '' },
      { type: 'media', noun: '商城表情', ref: null, text: '' },
    ]);
    expect(parseBody('[语音：少了一半')).toEqual([{ type: 'text', text: '[语音：少了一半' }]);
    const record =
      '[合并转发消息，打开才能看到图片]\n小林：[图片]\n小周：看图[图片×2][文件：a.pdf]';
    expect(parseBody(record)).toEqual([{ type: 'text', text: record }]);
    expect(parseBody('[图片：文字里有 [ 一半] 后面')).toEqual([
      { type: 'media', noun: '图片', ref: null, text: '文字里有 [ 一半' },
      { type: 'text', text: '后面' },
    ]);
  });
});

describe('parseResult', () => {
  it('takes the messages out of the text around them', () => {
    const found = parseResult(
      '未发送：有新消息\n<chat now="t">\n<msg id="m1" time="t" from="甲" uid="u1">好</msg>\n</chat>\n再想想',
    );
    expect(found.messages.map((m) => [m.id, m.from])).toEqual([['m1', '甲']]);
    expect(found.text).toBe('未发送：有新消息\n再想想');
  });

  it('leaves a result without messages as it is', () => {
    expect(parseResult('<history />\n\n没有')).toEqual({
      messages: [],
      text: '<history />\n\n没有',
    });
  });
});

describe('splitDescription', () => {
  it('separates what a picture or video shows from the words in it', () => {
    expect(splitDescription('截图：一张通知｜图上文字：[附件1] 说明')).toEqual({
      description: '截图：一张通知',
      ocr: '[附件1] 说明',
    });
    expect(splitDescription('两个人在做饭｜文字：先放盐')).toEqual({
      description: '两个人在做饭',
      ocr: '先放盐',
    });
    expect(splitDescription('挥手')).toEqual({ description: '挥手', ocr: '' });
    expect(splitDescription('')).toEqual({ description: '', ocr: '' });
  });
});
