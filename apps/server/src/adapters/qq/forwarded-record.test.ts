import { encodeMentionToken, MENTION_TOKEN_RE } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { readableRecord } from './forwarded-record.js';
import { parseForwardedRecord, parseQqMessage } from './parser.js';

const picture = (n: number, name: string, rkey = 'secret') =>
  `[附件${n}] 类型:图片 文件名:${name}.jpg 尺寸:1080x1920 大小:204800 URL:https://multimedia.example.com/download?fileid=${name}&rkey=${rkey}`;

function listing(...blocks: string[]): string {
  return blocks.map((block, i) => `=== 消息 ${i + 1} ===\n${block}`).join('\n');
}

describe('readableRecord', () => {
  it('leaves any other text alone', () => {
    expect(readableRecord('=== 消息 2 ===\n[消息内容] 你好')).toBeNull();
    expect(readableRecord('[群聊的聊天记录]')).toBeNull();
    expect(readableRecord('看看这个 === 消息 1 ===')).toBeNull();
    expect(readableRecord('')).toBeNull();
  });

  it('keeps who said what, and only the kind of each file', () => {
    const text = `[群聊的聊天记录]\n${listing(
      '[消息内容] 第一行\n第二行\n[发送者] 小林',
      `[消息内容] <attachmentType="image/jpeg",attachmentIndex=0,description="eA==">看图\n[发送者] 小周\n${picture(1, 'A')}\n${picture(2, 'B')}`,
      '[发送者] 小周\n[附件1] 类型:视频 文件名:v.mp4 大小:9 URL:https://multimedia.example.com/v',
      '[发送者] 小周\n[附件1] 类型:文件 文件名:课程 表.pdf 大小:9 URL:https://multimedia.example.com/f',
      '[发送者] 小林',
    )}`;
    expect(readableRecord(text)).toBe(
      [
        '[合并转发消息，打开才能看到图片和视频]',
        '小林：第一行',
        '  第二行',
        '小周：看图[图片×2]',
        '小周：[视频][文件：课程 表.pdf]',
      ].join('\n'),
    );
  });

  it('says in the title what only opening it shows', () => {
    const title = (...blocks: string[]) =>
      readableRecord(`[小林的聊天记录]\n${listing(...blocks)}`)?.split('\n')[0];
    const video = '[附件1] 类型:视频 文件名:v.mp4 大小:9 URL:https://multimedia.example.com/v';
    expect(title(`[发送者] 小林\n${picture(1, 'A')}`)).toBe(
      '[合并转发消息：小林的聊天记录，打开才能看到图片]',
    );
    expect(title(`[发送者] 小林\n${video}`)).toBe(
      '[合并转发消息：小林的聊天记录，打开才能看到视频]',
    );
    // A picture without an address cannot be opened.
    expect(title('[发送者] 小林\n[附件1] 类型:图片 文件名:A.jpg')).toBe(
      '[合并转发消息：小林的聊天记录]',
    );
  });

  it('joins the files one member sent in a row, over entries without content', () => {
    const text = listing(
      `[发送者] 小林\n${picture(1, 'A')}`,
      '[发送者] 小周',
      `[发送者] 小林\n${picture(1, 'B')}`,
      `[发送者] 小周\n${picture(1, 'C')}`,
    );
    expect(readableRecord(text)).toBe('小林：[图片×2]\n小周：[图片]');
  });

  it('drops the second listing of a record QQ listed twice', () => {
    const once = (rkey: string) => [
      '[消息内容] 在吗\n[发送者] 小林',
      `[发送者] 小周\n${picture(1, 'A', rkey)}`,
    ];
    // Each listing has addresses of its own.
    expect(readableRecord(listing(...once('r1'), ...once('r2')))).toBe('小林：在吗\n小周：[图片]');
    // Two different pictures are not a repeat.
    const two = [`[发送者] 小周\n${picture(1, 'A')}`, `[发送者] 小周\n${picture(1, 'B')}`];
    expect(readableRecord(listing(...two))).toBe('小周：[图片×2]');
  });

  it('keeps the levels of records inside records apart', () => {
    const text = listing(
      [
        '[消息内容] [群聊的聊天记录]\n[发送者] 小林\n[消息类型] 合并转发消息\n[关联消息]',
        '--- 第1条 ---\n    [消息内容] [群聊的聊天记录]\n    [发送者] 小周\n    [消息类型] 合并转发消息\n    [关联消息]',
        '    --- 第1条 ---\n        [消息内容] 早\n        [发送者] 小吴',
        '    --- 第2条 ---\n        [消息内容] 早啊\n        [发送者] 小郑',
        '--- 第2条 ---\n    [消息内容] 晚安\n    [发送者] 小周',
      ].join('\n'),
    );
    expect(readableRecord(text)).toBe(
      [
        '小林：[合并转发消息]',
        '  小周：[合并转发消息]',
        '    小吴：早',
        '    小郑：早啊',
        '  小周：晚安',
      ].join('\n'),
    );
  });

  it('shows a quoted message, a nested record and a card in place', () => {
    const text = `[小林的聊天记录]\n${listing(
      '[消息内容] 是的\n[发送者] 小林\n[消息类型] 引用消息\n[关联消息]\n--- 第1条 ---\n    [消息内容] 今天吃火锅吗\n    [发送者] 小周',
      '[消息内容] [群聊的聊天记录]\n[发送者] 小林\n[消息类型] 合并转发消息\n[关联消息]\n--- 第1条 ---\n    [消息内容] 早\n    [发送者] 小吴\n--- 第2条 ---\n    [消息内容] 早啊\n    [发送者] 小郑',
      '[消息内容] [卡片消息] 图文H5\n摘要: 新店开业\ntitle: 新店开业\ndesc: 全场  八折\njump_url: https://example.com/a\n[发送者] 小周\n[消息类型] 卡片消息\n[卡片消息] 图文H5\n摘要: 新店开业',
      '[消息内容] [卡片消息] 合并转发消息\n摘要: 群聊的聊天记录\n[发送者] 小周',
    )}`;
    expect(readableRecord(text)).toBe(
      [
        '[合并转发消息：小林的聊天记录]',
        '小林：是的（回复「小周：今天吃火锅吗」）',
        '小林：[合并转发消息]',
        '  小吴：早',
        '  小郑：早啊',
        '小周：[卡片：新店开业｜全场 八折｜https://example.com/a]',
        '小周：[合并转发消息，内容看不到]',
      ].join('\n'),
    );
  });
});

describe('parseForwardedRecord', () => {
  const MD5 = '0123456789ABCDEF0123456789ABCDEF';

  it('knows a picture that is named by its MD5 as a GUID', () => {
    const guid = '{01234567-89AB-CDEF-0123-456789ABCDEF}';
    const text = listing(`[发送者] 小林\n${picture(1, guid)}`);
    const record = parseForwardedRecord(text, new Set());
    expect(record?.messages[0]?.files[0]).toMatchObject({
      name: `${guid}.jpg`,
      contentId: MD5.toLowerCase(),
    });
  });

  it('gives every message its own files, with those of a record inside it below it', () => {
    const text = `[群聊的聊天记录]\n${listing(
      `[发送者] 小林\n${picture(1, MD5)}`,
      '[发送者] 小林\n[附件1] 类型:视频 文件名:v.mp4 大小:9 URL:https://multimedia.example.com/v',
      `[消息内容] [小周的聊天记录]\n[发送者] 小林\n[消息类型] 合并转发消息\n[关联消息]\n--- 第1条 ---\n    [消息内容] <@U_BOT>看图\n    [发送者] 小周\n    ${picture(1, 'B')}`,
      '[消息内容] 好\n[发送者] 小周\n[关联消息]\n--- 第1条 ---\n    [消息内容] <@U_BOT>吃吗\n    [发送者] 小林',
      '[发送者] 小林\n[附件1] 类型:文件 文件名:a.pdf 大小:9 URL:http://multimedia.example.com/f',
    )}`;
    const url = (name: string) =>
      `https://multimedia.example.com/download?fileid=${name}&rkey=secret`;
    const image = { label: '图片', openAs: 'image' };
    expect(parseForwardedRecord(text, new Set(['U_BOT']))).toEqual({
      title: '[合并转发消息]',
      messages: [
        {
          depth: 0,
          sender: '小林',
          text: '',
          files: [
            { ...image, name: `${MD5}.jpg`, downloadUrl: url(MD5), contentId: MD5.toLowerCase() },
          ],
          quote: '',
        },
        {
          depth: 0,
          sender: '小林',
          text: '',
          files: [
            {
              label: '视频',
              name: 'v.mp4',
              openAs: 'video',
              downloadUrl: 'https://multimedia.example.com/v',
              contentId: null,
            },
          ],
          quote: '',
        },
        { depth: 0, sender: '小林', text: '[合并转发消息：小周的聊天记录]', files: [], quote: '' },
        {
          depth: 1,
          sender: '小周',
          text: `${encodeMentionToken('self')}看图`,
          files: [{ ...image, name: 'B.jpg', downloadUrl: url('B'), contentId: null }],
          quote: '',
        },
        {
          depth: 0,
          sender: '小周',
          text: '好',
          files: [],
          quote: `（回复「小林：${encodeMentionToken('self')}吃吗」）`,
        },
        {
          depth: 0,
          sender: '小林',
          text: '',
          files: [
            {
              label: '文件：a.pdf',
              name: 'a.pdf',
              openAs: null,
              downloadUrl: null,
              contentId: null,
            },
          ],
          quote: '',
        },
      ],
    });
  });

  it('is null for any other message', () => {
    expect(parseForwardedRecord('[群聊的聊天记录]', new Set())).toBeNull();
    expect(parseForwardedRecord('你好', new Set())).toBeNull();
  });
});

describe('parseQqMessage with quoted and forwarded text', () => {
  const face = Buffer.from(JSON.stringify({ text: '[微笑]' })).toString('base64');
  const parse = (fields: Record<string, unknown>) =>
    parseQqMessage({
      accountId: 'acc_1',
      eventType: 'GROUP_MESSAGE_CREATE',
      knownSelfIds: new Set(['U_BOT']),
      payload: {
        id: 'M1',
        timestamp: '2026-01-02T03:04:05+08:00',
        group_openid: 'G1',
        author: { member_openid: 'U1' },
        ...fields,
      },
    });

  it('does not take an @ or a sticker inside a record for one of this message', () => {
    const raw = `[群聊的聊天记录]\n${listing(
      `[消息内容] <@U_BOT> <@U_OTHER> 早<faceType=4,faceId="",ext="${face}">\n[发送者] 小林`,
    )}`;
    const event = parse({ content: raw });
    expect(event.normalizedContent).toBe(
      `[合并转发消息]\n小林：${encodeMentionToken('self')} [@某人] 早[微笑]`,
    );
    expect(event.rawContent).toBe(raw);
    expect(event.forwardedFiles).toEqual([]);
    expect(event.isAtBot).toBe(false);
    expect(event.mentions).toEqual([]);
    expect(event.attachments).toEqual([]);
  });

  it('lists the pictures and videos of a record, and none for any other message', () => {
    const raw = `[群聊的聊天记录]\n${listing(
      `[发送者] 小林\n${picture(1, 'A')}`,
      '[发送者] 小林\n[附件1] 类型:文件 文件名:a.pdf 大小:9 URL:https://multimedia.example.com/f',
      '[发送者] 小林\n[附件1] 类型:视频 文件名:v.mp4 大小:9 URL:https://multimedia.example.com/v',
    )}`;
    expect(parse({ content: raw }).forwardedFiles?.map((f) => f.name)).toEqual(['A.jpg', 'v.mp4']);
    expect(parse({ content: '早' })).not.toHaveProperty('forwardedFiles');
  });

  it('reads the listing and the tags of a quoted message', () => {
    const quoted = (content: string) =>
      parse({ content: '嗯', msg_elements: [{ content }] }).refFallbackText;
    expect(
      quoted(
        '=== 消息 1 ===\n[消息内容]   怎么啦\n[消息类型] 引用消息\n[关联消息]\n--- 第1条 ---\n    [消息内容] 救救我\n    [消息类型] 引用消息\n',
      ),
    ).toBe('怎么啦（回复「救救我」）');
    expect(quoted(`早<faceType=1,faceId="13",ext="${face}">  `)).toBe('早[微笑]');
    expect(quoted('<faceType=6,faceId="0",ext="">')).toBe('[表情]');
  });

  it('gives a quoted message the form its own push was stored in', () => {
    const own = (fields: Record<string, unknown>) => {
      const { normalizedContent, attachments } = parse(fields);
      return {
        text: normalizedContent.replace(MENTION_TOKEN_RE, '').replace(/\s+/g, ' ').trim(),
        attachments: attachments.map((a) => ({ label: a.label, contentId: null })),
      };
    };
    const quoted = (...elements: unknown[]) =>
      parse({ content: '嗯', msg_elements: elements }).quotedContent;
    const tagged = {
      content: `<@U_OTHER> 早<faceType=1,faceId="13",ext="${face}"><faceType=4,faceId="",ext="${face}">`,
    };
    expect(quoted(tagged)).toEqual({
      text: '早[微笑]',
      attachments: [{ label: '微笑', contentId: null }],
    });
    expect(quoted(tagged)).toEqual(own(tagged));

    const file = { filename: 'A.jpg', content_type: 'image/gif', url: 'https://example.com/a' };
    const sticker = { content: '<faceType=6,faceId="0",ext="">', attachments: [file] };
    expect(quoted(sticker)).toEqual({
      text: '',
      attachments: [{ label: 'A.jpg', contentId: null }],
    });
    expect(quoted(sticker)).toEqual(own(sticker));

    const card = {
      content: '[卡片消息] 小程序\n摘要: [QQ小程序]做饭',
      ark_data: { ark_type: 'miniapp', fields: { source: '哔哩哔哩', title: '做饭' } },
    };
    expect(quoted(card)).toEqual({ text: '', attachments: [{ label: '做饭', contentId: null }] });
    expect(quoted(card)).toEqual(own(card));

    const layout = JSON.stringify({ viewId: 'title', text: '课程表.pdf' });
    const drawn = {
      content: `[闪传](mqqapi://markdown/node?${new URLSearchParams({ json: layout })})`,
    };
    expect(quoted(drawn)).toEqual({ text: '[闪传：课程表.pdf]', attachments: [] });
    expect(quoted(drawn)).toEqual(own(drawn));
    const record = `[群聊的聊天记录]\n${listing(`[消息内容] ${drawn.content}\n[发送者] 小林`)}`;
    expect(parse({ content: record }).normalizedContent).toBe(
      '[合并转发消息]\n小林：[闪传：课程表.pdf]',
    );

    const names = [`${'0A'.repeat(16)}.jpg`, `{0A0A0A0A-0A0A-0A0A-0A0A-${'0A'.repeat(6)}}.png`];
    expect(
      quoted({ content: '', attachments: names.map((filename) => ({ filename })) })?.attachments,
    ).toEqual(names.map((label) => ({ label, contentId: '0a'.repeat(16) })));

    expect(quoted({ content: ' ' }, {})).toBeUndefined();
    // A malformed part of the quote costs neither the message nor the rest of the quote.
    expect(quoted({ content: '早', attachments: {}, ark_data: '' })).toEqual({
      text: '早',
      attachments: [],
    });
    expect(parse({ content: '嗯' })).not.toHaveProperty('quotedContent');
  });

  it('tells what the quoted message quotes in turn', () => {
    const quoted = (content: string) =>
      parse({ content: '嗯', msg_elements: [{ content }] }).quotedContent;
    const reply = (own: string, ...related: string[]) =>
      quoted(
        listing(
          `${own}\n[消息类型] 引用消息\n[关联消息]\n--- 第1条 ---\n${related.join('\n').replace(/^/gm, '    ')}`,
        ),
      );
    expect(reply('[消息内容] <@U_OTHER> 怎么啦', '[消息内容] <@U_BOT> 救救我')).toEqual({
      text: '怎么啦',
      attachments: [],
      quotes: { text: '救救我', attachments: [] },
    });
    expect(reply(picture(1, 'A'), picture(1, 'B'))).toEqual({
      text: '',
      attachments: [{ label: 'A.jpg', contentId: null }],
      quotes: { text: '', attachments: [{ label: 'B.jpg', contentId: null }] },
    });
    // A reply of nothing but an @.
    expect(reply('[消息内容] <@U_OTHER>', '[消息内容] 救救我')).toMatchObject({
      text: '',
      quotes: { text: '救救我' },
    });
    const card = '[消息内容] [卡片消息] 小程序\n摘要: [QQ小程序]做饭';
    expect(reply('[消息内容] 好看', card)).toEqual({ text: '好看', attachments: [], quotes: null });
    expect(reply('[消息内容] <@U_OTHER>', card)).toBeUndefined();
    expect(quoted(listing('[消息类型] 引用消息'))).toBeUndefined();
  });

  it('knows the author of a quoted message by the index, if the index has the known form', () => {
    const index = (message: string, sender: string, chat: string) =>
      `REFIDX_${message.repeat(22)}${sender.repeat(42)}${'z'.repeat(43)}${chat.repeat(21)}`;
    const quoting = (own: string | null, quoted: string) =>
      parse({
        content: '嗯',
        message_scene: {
          ext: [`ref_msg_idx=${quoted}`, ...(own === null ? [] : [`msg_idx=${own}`])],
        },
      });
    const { msgIdx = '', quotedAuthorMark: mark } = quoting(
      index('1', 'A', 'x'),
      index('2', 'B', 'x'),
    );
    const isMarked = (idx: string) => idx.startsWith(mark?.text ?? '?', mark?.at);
    expect(isMarked(index('3', 'B', 'x'))).toBe(true);
    expect(isMarked(msgIdx)).toBe(false);

    for (const [own, quoted] of [
      [index('1', 'A', 'x'), index('2', 'B', 'y')],
      [index('1', 'A', 'x'), 'TMP_1'],
      [index('1', 'A', 'x'), `${index('2', 'B', 'x')}x`],
      [null, index('2', 'B', 'x')],
    ] as const) {
      expect(quoting(own, quoted)).not.toHaveProperty('quotedAuthorMark');
    }
  });

  it('gives a quoted record the text of the record', () => {
    const blocks = [
      `[消息内容] <@U_BOT> <@U_OTHER> 早<faceType=6,faceId="0",ext="">\n[发送者] 小林`,
      `[发送者] 小周\n${picture(1, 'A')}`,
    ];
    const record = `[群聊的聊天记录]\n${listing(...blocks)}`;
    const nested = blocks.map(
      (block, i) => `--- 第${i + 1}条 ---\n${block.replace(/^/gm, '    ')}`,
    );
    const asRelated = listing(
      `[消息内容] [群聊的聊天记录]\n[消息类型] 引用消息\n[关联消息]\n${nested.join('\n')}`,
    );
    const { normalizedContent } = parse({ content: record });
    for (const content of [record, asRelated]) {
      expect(parse({ content: '嗯', msg_elements: [{ content }] }).quotedContent).toEqual({
        text: normalizedContent,
        attachments: [],
      });
    }
  });
});
