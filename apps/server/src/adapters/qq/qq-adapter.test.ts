import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeMentionToken } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { type DatabaseHandle, openDatabase } from '../../db/database.js';
import { newId } from '../../db/ids.js';
import { accounts, alerts, rawInboxEvents } from '../../db/schema.js';
import { FileMediaStore } from '../../media/store.js';
import { AppSettingsService } from '../../settings/app-settings.js';
import { DEFAULT_SETTINGS } from '../../settings/runtime-settings.js';
import type { FetchLike } from '../../util/fetch.js';
import { VirtualClock } from '../../util/virtual-clock.js';
import type {
  InboundMessageEvent,
  OutboundMediaPayload,
  OutboundSendRequest,
  ReceiveScopeNotice,
} from '../platform.js';
import { QqOfficialAdapter } from './adapter.js';
import { QqRestClient } from './client.js';
import { classifyQqWsCloseCode } from './errors.js';
import { FileInfoCacheRepository } from './file-info-cache.js';
import { disarmQqTags, formatQqMarkdown, needsQqMarkdown, plainMentions } from './markdown.js';
import {
  CARD_SUMMARY_DETAIL,
  parseQqMemberEvent,
  parseQqMessage,
  QqPayloadError,
} from './parser.js';

const silentLogger = pino({ level: 'silent' });
const TS = '2026-12-18T16:00:00+08:00';
// A send error code errors.ts has no meaning for, the only kind that can mean a stale file_info.
const UNCLASSIFIED_CODE = 40099001;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function groupPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'qq_msg_1',
    group_openid: 'GRP_1',
    content: 'hello',
    timestamp: TS,
    author: { member_openid: 'U_SENDER', username: '小林' },
    ...overrides,
  };
}

function parse(
  payload: Record<string, unknown>,
  eventType = 'GROUP_MESSAGE_CREATE',
  knownSelfIds: readonly string[] = [],
  ignored: string[] = [],
): InboundMessageEvent {
  return parseQqMessage({
    accountId: 'acc_1',
    eventType,
    payload,
    knownSelfIds: new Set(knownSelfIds),
    onIgnoredDetail: (detail) => ignored.push(detail),
  });
}

describe('parseQqMessage', () => {
  it('turns a tagged mention into a placeholder plus the mention entry', () => {
    const event = parse(
      groupPayload({
        content: '问问 <@!ABC> 吧',
        mentions: [
          {
            member_openid: 'ABC',
            username: 'qq昵称',
            member_nickname: '群名片',
            member_role: 'admin',
            bot: false,
            scope: 'single',
          },
        ],
      }),
    );
    expect(event.normalizedContent).toBe('问问 \uE000p:ABC\uE001 吧');
    expect(event.mentions).toEqual([
      {
        platformUserId: 'ABC',
        scope: 'single',
        isSelf: false,
        username: 'qq昵称',
        groupNickname: '群名片',
        memberRole: 'admin',
        isBot: false,
      },
    ]);
    expect(event.isAtBot).toBe(false);
    expect(event.selfMentionIds).toEqual([]);
  });

  it('says whether the sender is a bot only where QQ does', () => {
    const from = (author: Record<string, unknown>) =>
      parse(groupPayload({ content: '早', author: { member_openid: 'ABC', ...author } }));
    expect(from({ bot: true }).isBotPlatform).toBe(true);
    expect(from({ bot: false }).isBotPlatform).toBe(false);
    expect(from({})).not.toHaveProperty('isBotPlatform');
  });

  it('reads is_you as an @ to the bot, keeps each where it stands and learns the id', () => {
    const event = parse(
      groupPayload({
        content: '<@SELF_9> 你好，<@SELF_9> 是你吧',
        mentions: [{ member_openid: 'SELF_9', is_you: true, scope: 'single' }],
      }),
    );
    expect(event.isAtBot).toBe(true);
    expect(event.selfMentionIds).toEqual(['SELF_9']);
    expect(event.normalizedContent).toBe('\uE000self\uE001 你好，\uE000self\uE001 是你吧');
    expect(event.mentions).toEqual([{ platformUserId: 'SELF_9', scope: 'single', isSelf: true }]);
  });

  it('recognises a known self id without mentions[]', () => {
    const event = parse(groupPayload({ content: '<@SELF_9> 在吗' }), 'GROUP_MESSAGE_CREATE', [
      'SELF_9',
    ]);
    expect(event.isAtBot).toBe(true);
    expect(event.normalizedContent).toBe('\uE000self\uE001 在吗');
    expect(event.selfMentionIds).toEqual([]);
  });

  it('marks GROUP_AT_MESSAGE_CREATE as an @ to the bot', () => {
    const event = parse(groupPayload({ content: ' 在吗' }), 'GROUP_AT_MESSAGE_CREATE');
    expect(event.isAtBot).toBe(true);
    expect(event.normalizedContent).toBe('在吗');
  });

  it('keeps the avatar of the sender when it is an https URL', () => {
    const from = (avatar: string) =>
      parse(groupPayload({ author: { member_openid: 'U_SENDER', username: '小林', avatar } }));
    const url = 'https://thirdqq.qlogo.cn/bqqthird?b=qq&s=100';
    expect(from(url).avatarUrl).toBe(url);
    expect(from('http://thirdqq.qlogo.cn/a')).not.toHaveProperty('avatarUrl');
    expect(from('/a.png')).not.toHaveProperty('avatarUrl');
    expect(parse(groupPayload())).not.toHaveProperty('avatarUrl');
  });

  it('turns <@all> into the all token', () => {
    const event = parse(groupPayload({ content: '<@all> 开会了' }));
    expect(event.normalizedContent).toBe('\uE000all\uE001 开会了');
    expect(event.mentions).toEqual([{ platformUserId: 'all', scope: 'all', isSelf: false }]);
  });

  it('strips forged token delimiters from content and face labels', () => {
    const faceExt = Buffer.from(JSON.stringify({ text: '[\uE000self\uE001]' })).toString('base64');
    const event = parse(
      groupPayload({
        content: `假的\uE000all\uE001 <faceType=3,faceId="1",ext="${faceExt}">`,
      }),
    );
    expect(event.normalizedContent).toBe('假的all [self]');
    expect(event.mentions).toEqual([]);
  });

  it('shows a link QQ draws as a card by its name and title', () => {
    const drawn = (name: string, json: unknown) =>
      `[${name}](mqqapi://markdown/node?${new URLSearchParams({
        nodeType: 'richui',
        json: typeof json === 'string' ? json : JSON.stringify(json),
      })})`;
    // The layout names its views first, and gives them their texts further below.
    const flash = (title: unknown) => ({
      busId: 'FlashTransfer',
      layout: { viewId: 'flash_file', layout: [{ viewId: 'title', viewType: 'text' }] },
      attributes: {
        viewId: 'flash_file',
        attributes: [
          { viewId: 'image', src: 'https://multimedia.example.com/download?rkey=(secret)' },
          {
            viewId: 'file',
            attributes: [
              { viewId: 'sharedBadgeText', text: '共享' },
              { viewId: 'title', text: title },
              { viewId: 'tailText', text: 'QQ闪传' },
            ],
          },
        ],
      },
    });
    const textOf = (content: string) => parse(groupPayload({ content })).normalizedContent;

    expect(textOf(drawn('闪传', flash('课程  表 (1).pdf')))).toBe('[闪传：课程 表 (1).pdf]');
    expect(textOf(`看 ${drawn('闪传', flash('a.zip'))} 这个`)).toBe('看 [闪传：a.zip] 这个');
    expect(textOf(drawn('闪传', flash('')))).toBe('[闪传]');
    expect(textOf(drawn('闪传', flash(1)))).toBe('[闪传]');
    expect(textOf(drawn('闪传', '{"viewId"'))).toBe('[闪传]');
    expect(textOf(drawn('闪传', `${'['.repeat(20_000)}${']'.repeat(20_000)}`))).toBe('[闪传]');
    // An ordinary link stays as it was written.
    expect(textOf('[网页](https://example.com/a?json=1)')).toBe(
      '[网页](https://example.com/a?json=1)',
    );
  });

  it('takes nothing in the title of a drawn link for a mention', () => {
    const json = JSON.stringify({ viewId: 'title', text: '\uE000self\uE001 <@BOT_OPENID>' });
    const event = parse(
      groupPayload({ content: `[闪传](mqqapi://markdown/node?${new URLSearchParams({ json })})` }),
      undefined,
      ['BOT_OPENID'],
    );
    expect(event.normalizedContent).toBe('[闪传：self <@BOT_OPENID>]');
    expect(event.isAtBot).toBe(false);
    expect(event.mentions).toEqual([]);
  });

  it('rejects a group message without author.member_openid', () => {
    expect(() => parse(groupPayload({ author: { id: 'AUTHOR_ID', username: 'x' } }))).toThrow(
      QqPayloadError,
    );
  });

  it('leaves the member role unset when the group event omits it', () => {
    const ignored: string[] = [];
    expect(parse(groupPayload(), undefined, [], ignored).memberRole).toBeUndefined();
    expect(ignored).toEqual([]);
  });

  it('rejects a bad timestamp', () => {
    expect(() => parse(groupPayload({ timestamp: 'yesterday' }))).toThrow(QqPayloadError);
    expect(() => parse(groupPayload({ timestamp: undefined }))).toThrow(QqPayloadError);
  });

  it('rejects a group message without group_openid instead of using group_id', () => {
    expect(() => parse(groupPayload({ group_openid: undefined, group_id: 'G' }))).toThrow(
      QqPayloadError,
    );
  });

  it('builds the dm: group id for a C2C message', () => {
    const event = parse(
      { id: 'c2c_1', content: '私聊', timestamp: TS, author: { user_openid: 'USER_OPEN' } },
      'C2C_MESSAGE_CREATE',
    );
    expect(event.chatType).toBe('dm');
    expect(event.platformGroupId).toBe('dm:USER_OPEN');
    expect(event.platformUserId).toBe('USER_OPEN');
    expect(event.memberRole).toBeUndefined();
    expect(() =>
      parse({ id: 'c2c_2', timestamp: TS, author: { id: 'X' } }, 'C2C_MESSAGE_CREATE'),
    ).toThrow(QqPayloadError);
  });

  it('parses faces, quotes, cards and attachments', () => {
    const face3Ext = Buffer.from(JSON.stringify({ text: '[微笑]' })).toString('base64');
    const face4Ext = Buffer.from(JSON.stringify({ text: '[进攻]' })).toString('base64');
    const event = parse(
      groupPayload({
        content: `看看这个 <faceType=3,faceId="1",ext="${face3Ext}"><faceType=4,faceId="2",ext="${face4Ext}">`,
        author: {
          member_openid: 'U_SENDER',
          union_openid: '',
          username: '小林',
          member_nickname: '群里小林',
          member_role: 'owner',
        },
        message_scene: { ext: ['msg_idx=REFIDX_10', 'ref_msg_idx=REFIDX_9'] },
        msg_elements: [{ content: '被引用的原话' }],
        attachments: [
          {
            url: '//cdn.qq.com/img.jpg',
            content_type: 'image/jpeg',
            filename: 'ABCDEF.jpg',
            size: 1234,
            width: 10,
            height: 20,
          },
          {
            url: 'https://cdn.qq.com/v.silk',
            voice_wav_url: 'https://cdn.qq.com/v.wav',
            content_type: 'voice',
            asr_refer_text: '晚上吃火锅',
          },
        ],
      }),
    );
    expect(event.memberRole).toBe('owner');
    expect(event.groupNickname).toBe('群里小林');
    expect(event.unionOpenid).toBeUndefined();
    expect(event.msgIdx).toBe('REFIDX_10');
    expect(event.refMsgIdx).toBe('REFIDX_9');
    expect(event.refFallbackText).toBe('被引用的原话');
    expect(event.normalizedContent).toBe('看看这个 [微笑]');
    expect(event.timestamp).toBe(Date.parse(TS));
    expect(event.attachments).toEqual([
      { kind: 'mall_face', label: '进攻' },
      {
        kind: 'image',
        label: 'ABCDEF.jpg',
        declaredSize: 1234,
        downloadUrl: 'https://cdn.qq.com/img.jpg',
        width: 10,
        height: 20,
      },
      {
        kind: 'audio',
        asrText: '晚上吃火锅',
        downloadUrl: 'https://cdn.qq.com/v.wav',
      },
    ]);
  });

  it('keeps the message when an optional detail is malformed, and reports the detail', () => {
    const ignored: string[] = [];
    const event = parse(
      groupPayload({
        content: '<@U_ROLE> <@U_OK> 帮我看看这个',
        author: { member_openid: 'U_SENDER', member_role: 'boss' },
        mentions: [
          { member_openid: 'U_ROLE', scope: 'role' },
          { member_openid: 'U_OK', username: '小红', member_role: 'super' },
          { username: '没有 id' },
        ],
        attachments: [
          { url: 'http://gchat.qpic.cn/x.jpg', content_type: 'image/jpeg', filename: 'X.jpg' },
          { url: 'not a url', content_type: 'video/mp4' },
          { url: 'https://cdn.qq.com/ok.png', content_type: 'image/png' },
        ],
      }),
      'GROUP_AT_MESSAGE_CREATE',
      [],
      ignored,
    );
    expect(event.platformMsgId).toBe('qq_msg_1');
    expect(event.isAtBot).toBe(true);
    expect(event.memberRole).toBeUndefined();
    expect(event.normalizedContent).toBe('\uE000p:U_ROLE\uE001 \uE000p:U_OK\uE001 帮我看看这个');
    expect(event.mentions).toEqual([
      { platformUserId: 'U_ROLE', scope: 'single', isSelf: false },
      { platformUserId: 'U_OK', scope: 'single', isSelf: false, username: '小红' },
    ]);
    expect(event.attachments).toEqual([
      { kind: 'image', label: 'X.jpg' },
      { kind: 'video' },
      { kind: 'image', downloadUrl: 'https://cdn.qq.com/ok.png' },
    ]);
    expect(ignored).toEqual([
      'Unknown mention scope "role"',
      'Mention entry without an id',
      'Unknown member_role "super"',
      'Attachment URL is not https: "http://gchat.qpic.cn/x.jpg"',
      'Attachment URL is not an absolute URL: "not a url"',
      'Unknown member_role "boss"',
    ]);
  });
});

describe('parseQqMemberEvent', () => {
  const payload = { timestamp: 1_784_276_757, group_openid: 'GRP', member_openid: 'MEM' };
  const parse = (eventType: string, body: unknown = payload) =>
    parseQqMemberEvent({ accountId: 'acc', eventType, payload: body });

  it('reads who came and who left as a notice of that member', () => {
    expect(parse('GROUP_MEMBER_ADD')).toEqual({
      accountId: 'acc',
      eventType: 'GROUP_MEMBER_ADD',
      chatType: 'group',
      platformGroupId: 'GRP',
      platformMsgId: 'GROUP_MEMBER_ADD:GRP:MEM:1784276757',
      platformUserId: 'MEM',
      memberRole: 'member',
      isAtBot: false,
      rawContent: '',
      normalizedContent: '[加入了群聊]',
      mentions: [],
      selfMentionIds: [],
      attachments: [],
      memberEvent: 'join',
      timestamp: 1_784_276_757_000,
    });
    const left = parse('GROUP_MEMBER_REMOVE', { ...payload, union_openid: 'UNION' });
    expect(left).toMatchObject({
      memberEvent: 'leave',
      normalizedContent: '[退出了群聊]',
      unionOpenid: 'UNION',
    });
    expect(left).not.toHaveProperty('memberRole');
  });

  it('refuses other events and a payload without its fields', () => {
    expect(() => parse('GROUP_ADD_ROBOT')).toThrow('Not a member event');
    expect(() => parse('GROUP_MEMBER_ADD', { ...payload, member_openid: '' })).toThrow(
      'Invalid GROUP_MEMBER_ADD payload',
    );
  });
});

describe('parseQqMessage Bilibili cards', () => {
  // Built from a real card share, with its ids, title and preview path replaced.
  const fixture = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, '__fixtures__/bilibili-card.json'), 'utf8'),
  ) as { eventType: string; payload: Record<string, unknown> };
  const TITLE = '示例视频标题';
  const PREVIEW = 'https://qq.ugcimg.cn/PREVIEW_PATH';
  const SUMMARY = `[卡片消息] 小程序\n摘要: [QQ小程序]${TITLE}\ntitle: ${TITLE}\nsource: 哔哩哔哩`;

  /** The fixture's payload with one field of ark_data.fields (or ark_data) changed. */
  function variant(
    change: (ark: Record<string, unknown>, fields: Record<string, unknown>) => void,
  ) {
    const payload = structuredClone(fixture.payload);
    const ark = payload.ark_data as Record<string, unknown>;
    change(ark, ark.fields as Record<string, unknown>);
    return payload;
  }

  function parseCard(payload: Record<string, unknown>, ignored: string[] = []) {
    return parse(payload, fixture.eventType, [], ignored);
  }

  it('turns the recorded card into one card attachment and drops QQ’s summary text', () => {
    const ignored: string[] = [];
    const event = parseCard(fixture.payload, ignored);
    expect(event.attachments).toEqual([
      {
        kind: 'card',
        label: TITLE,
        card: { app: 'bilibili', title: TITLE, previewUrl: PREVIEW },
      },
    ]);
    expect(event.normalizedContent).toBe('');
    expect(event.rawContent).toBe(SUMMARY);
    expect(event.mentions).toEqual([]);
    expect(event.isAtBot).toBe(false);
    expect(event.msgIdx).toBe('REFIDX_MSG');
    expect(ignored).toEqual([CARD_SUMMARY_DETAIL]);
    expect(CARD_SUMMARY_DETAIL).toBe('card_summary_text');
  });

  it('keeps the card without its preview when the preview is not an absolute https URL', () => {
    for (const [preview, detail] of [
      [
        'http://qq.ugcimg.cn/PREVIEW_PATH',
        'Card preview URL is not https: "http://qq.ugcimg.cn/PREVIEW_PATH"',
      ],
      [
        '//qq.ugcimg.cn/PREVIEW_PATH',
        'Card preview URL is not an absolute URL: "//qq.ugcimg.cn/PREVIEW_PATH"',
      ],
      [undefined, 'Card without a preview URL'],
    ] as const) {
      const ignored: string[] = [];
      const event = parseCard(
        variant((_ark, fields) => {
          fields.preview = preview;
        }),
        ignored,
      );
      expect(event.attachments).toEqual([
        { kind: 'card', label: TITLE, card: { app: 'bilibili', title: TITLE, previewUrl: null } },
      ]);
      expect(event.normalizedContent).toBe('');
      expect(ignored).toEqual([detail, CARD_SUMMARY_DETAIL]);
    }
  });

  it('reads any other mini-program, ark type or a blank title as an ordinary message', () => {
    const others = [
      variant((_ark, fields) => {
        fields.source = '腾讯视频';
      }),
      variant((ark) => {
        ark.ark_type = 'normal';
      }),
      variant((_ark, fields) => {
        fields.title = '  ';
      }),
    ];
    for (const payload of others) {
      const ignored: string[] = [];
      const event = parseCard(payload, ignored);
      // This ark has no top-level title, content or desc, so today's label has nothing to show.
      expect(event.attachments).toEqual([]);
      expect(event.normalizedContent).toBe(SUMMARY);
      expect(ignored).toEqual([]);
    }
  });

  it('keeps the generic label of an ark with only a top-level title', () => {
    const ignored: string[] = [];
    const event = parse(
      groupPayload({ content: '签到啦', ark_data: { title: '每日签到' } }),
      undefined,
      [],
      ignored,
    );
    expect(event.attachments).toEqual([{ kind: 'card', label: '每日签到' }]);
    expect(event.normalizedContent).toBe('签到啦');
    expect(ignored).toEqual([]);
  });
});

describe('formatQqMarkdown', () => {
  it('breaks links by escaping ]( outside code', () => {
    expect(formatQqMarkdown('[a](http://x)')).toContain(']\\(');
    expect(formatQqMarkdown('[a](http://x)')).toBe('[a]\\(http://x)');
    expect(formatQqMarkdown('`[a](b)` 和 [c](d)')).toBe('`[a](b)` 和 [c]\\(d)');
    expect(formatQqMarkdown('```\n[a](b)\n```')).toBe('```\n[a](b)\n```');
  });

  const bob = { key: 'usr_bob', platformUserId: 'OPENID_BOB', displayName: '小_博' };
  const atBob = encodeMentionToken(bob.key);
  const BOB_TAG = '<qqbot-at-user id="OPENID_BOB" />';

  it('keeps the space after an escape, and puts each mention where its token is', () => {
    const formatted = formatQqMarkdown(
      `测试\\* 空格与代码 ${atBob} 看\n\`\`\`js\nlet a = "\\* ";\n\`\`\``,
      [bob],
    );
    expect(formatted).toBe(
      `测试\\*\u00A0空格与代码 ${BOB_TAG} 看\n\`\`\`js\nlet a = "\\* ";\n\`\`\``,
    );
  });

  it('escapes a text that is Markdown for its mention alone, so it shows as written', () => {
    const shown = (text: string) => formatQqMarkdown(`${atBob} ${text}`, [bob]);
    expect(shown('a_b *c* ~d~ `e` #f |g| <h>')).toBe(
      `${BOB_TAG} a\\_b \\*c\\*\u00A0\\~d\\~\u00A0\`e\` \\#f \\|g\\|\u00A0\\<h\\>`,
    );
    expect(shown('[a](http://x)')).toBe(`${BOB_TAG} [a]\\(http://x)`);
    expect(shown('- 不在行首\n- 一\n  + 二\n12. 三\n3.5 块')).toBe(
      `${BOB_TAG} - 不在行首\n\\-\u00A0一\n  \\+\u00A0二\n12\\.\u00A0三\n3\\.5 块`,
    );
  });

  it('makes a tag written in the text harmless', () => {
    expect(disarmQqTags('a<b <qqbot-at-everyone /> <@OPENID> @everyone @全体')).toBe(
      'a<b ＜qqbot-at-everyone /> ＜@OPENID> ＠everyone @全体',
    );
  });

  it('writes a mention as its name in plain text, and refuses a token without its mention', () => {
    expect(plainMentions(`${atBob} 你好`, [bob])).toBe('@小_博 你好');
    expect(() => plainMentions(atBob)).toThrow('has no matching mention');
  });

  it('uses Markdown only for real structure or mentions', () => {
    expect(needsQqMarkdown('今天天气真不错呀')).toBe(false);
    expect(needsQqMarkdown('看看 https://www.bilibili.com/video/BV1xx411c7mD')).toBe(false);
    expect(needsQqMarkdown('[链接](https://example.com)')).toBe(false);
    expect(needsQqMarkdown('```ts\nconst x = 1;\n```')).toBe(true);
    expect(needsQqMarkdown(`${atBob} 你好`)).toBe(true);
  });

  it('sends formulas as Markdown and leaves them as written', () => {
    for (const formula of [
      '质能方程是 $E=mc^2$。',
      '$\\frac{1}{2}$',
      '$$\n\\int_0^1 x\\,dx\n$$',
      '$\\color{red}{\\text{红色 的字}}$',
    ]) {
      expect(needsQqMarkdown(formula)).toBe(true);
      expect(formatQqMarkdown(formula)).toBe(formula);
    }
    expect(formatQqMarkdown('$\\{ a_1 \\} [x](y)$ 和 [c](d)')).toBe(
      '$\\{ a_1 \\} [x](y)$ 和 [c]\\(d)',
    );
    for (const plain of [
      '一个 $5，两个 $10',
      '从 $5 涨到 10_000 再到$12',
      '$HOME/a_b:$PATH',
      'export A_B=$user_name和$other',
      '$$ 发财 $$',
    ]) {
      expect(needsQqMarkdown(plain)).toBe(false);
    }
  });
});

interface Recorded {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  /** A body that is not text. */
  bytes: Buffer | null;
}

function recordingFetch(
  handler: (req: Recorded) => Response | Promise<Response>,
  tokenHandler: () => Response | Promise<Response> = () =>
    json({ access_token: 'tok', expires_in: 7200 }),
): {
  fetchImpl: FetchLike;
  requests: Recorded[];
} {
  const requests: Recorded[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith('/app/getAppAccessToken')) return tokenHandler();
    const req: Recorded = {
      url,
      method: init?.method ?? 'GET',
      body:
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      bytes: init?.body instanceof Uint8Array ? Buffer.from(init.body) : null,
    };
    requests.push(req);
    return handler(req);
  };
  return { fetchImpl, requests };
}

describe('QqRestClient', () => {
  it('fails fast on HTTP 200 auth errors', async () => {
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'bad' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: async () => json({ code: 11244, message: 'invalid secret' }),
    });
    await expect(client.getAccessToken(true)).rejects.toThrow(/11244/);
  });

  it('falls back from a rejected passive token to an active message and reports the rejection', async () => {
    const { fetchImpl, requests } = recordingFetch((req) =>
      req.body?.msg_id
        ? json({ code: 40034005, message: 'passive expired' }, 400)
        : json({ id: 'sent_active_1', ext_info: { ref_idx: 'REFIDX_ACT_1' } }),
    );
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '你好',
      passiveToken: { platformMsgId: 'old_in', msgSeq: 1 },
      allowMarkdown: true,
    });
    expect(res).toMatchObject({
      ok: true,
      refIdx: 'REFIDX_ACT_1',
      passiveRejected: true,
    });
    expect(requests.map((r) => r.body?.msg_id)).toEqual(['old_in', undefined]);
  });

  it('reports the passive rejection when the active fallback fails too', async () => {
    const { fetchImpl } = recordingFetch((req) =>
      req.body?.msg_id
        ? json({ code: 304103, message: 'passive expired' }, 400)
        : json({ code: 40034102, message: 'no proactive permission' }, 400),
    );
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '你好',
      passiveToken: { platformMsgId: 'old_in', msgSeq: 2 },
      allowMarkdown: false,
    });
    expect(res).toMatchObject({
      ok: false,
      errorCategory: 'permanent_reject',
      passiveRejected: true,
    });
  });

  it('returns a markdown rejection without resending as plain text', async () => {
    const { fetchImpl, requests } = recordingFetch(() =>
      json({ code: 40054015, message: 'markdown not allowed' }, 400),
    );
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '# 标题\n内容',
      passiveToken: { platformMsgId: 'in_1', msgSeq: 3 },
      allowMarkdown: true,
    });
    expect(res).toMatchObject({
      ok: false,
      errorCategory: 'markdown_forbidden',
      usedMarkdown: true,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body?.msg_type).toBe(2);
  });

  it('sends a mention as a Markdown tag, and as a name in plain text', async () => {
    const { fetchImpl, requests } = recordingFetch(() => json({ id: 'out_1' }));
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const send = (allowMarkdown: boolean) =>
      client.sendMessage({
        chatType: 'group',
        platformTargetId: 'grp_1',
        text: `${encodeMentionToken('usr_bob')} <qqbot-at-everyone />`,
        mentions: [{ key: 'usr_bob', platformUserId: 'OPENID_BOB', displayName: '小博' }],
        replyToRefIdx: 'REFIDX_1',
        passiveToken: null,
        allowMarkdown,
      });
    expect(await send(true)).toMatchObject({ ok: true, usedMarkdown: true });
    expect(await send(false)).toMatchObject({ ok: true, usedMarkdown: false });
    expect(requests.map((r) => r.body)).toEqual([
      {
        msg_type: 2,
        markdown: { content: '<qqbot-at-user id="OPENID_BOB" /> ＜qqbot-at-everyone /\\>' },
        message_reference: { message_id: 'REFIDX_1' },
      },
      {
        msg_type: 0,
        content: '@小博 ＜qqbot-at-everyone />',
        message_reference: { message_id: 'REFIDX_1' },
      },
    ]);
  });

  it('lets no name make a tag of the plain text it is put into', async () => {
    const { fetchImpl, requests } = recordingFetch(() => json({ id: 'out_1' }));
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl,
    });
    for (const displayName of ['everyone', '<qqbot-at-everyone />']) {
      await client.sendMessage({
        chatType: 'group',
        platformTargetId: 'grp_1',
        text: `${encodeMentionToken('usr_bob')} hi`,
        mentions: [{ key: 'usr_bob', platformUserId: 'OPENID_BOB', displayName }],
        passiveToken: null,
        allowMarkdown: false,
      });
    }
    expect(requests.map((r) => r.body?.content)).toEqual([
      '＠everyone hi',
      '@＜qqbot-at-everyone /> hi',
    ]);
  });

  it('sends a card as msg_type 8 with its tags made harmless', async () => {
    const { fetchImpl, requests } = recordingFetch(() => json({ id: 'out_1' }));
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      card: {
        title: '# 标题 <qqbot-at-everyone />',
        description: '简介 @everyone',
        url: 'https://a.example/1',
        coverUrl: 'https://a.example/1.jpg',
      },
      passiveToken: { platformMsgId: 'in_1', msgSeq: 2 },
      allowMarkdown: true,
    });
    expect(res).toMatchObject({ ok: true, usedMarkdown: false });
    expect(requests.map((r) => r.body)).toEqual([
      {
        msg_type: 8,
        card: {
          type: 'tuwen',
          content: {
            title: '# 标题 ＜qqbot-at-everyone />',
            description: '简介 ＠everyone',
            url: 'https://a.example/1',
            pic_url: 'https://a.example/1.jpg',
          },
        },
        msg_id: 'in_1',
        msg_seq: 2,
      },
    ]);
  });

  it('treats 40054005 as an earlier delivery and 40034006 as content_rejected', async () => {
    let callNum = 0;
    const { fetchImpl } = recordingFetch(() => {
      callNum += 1;
      return callNum === 1
        ? json({ code: 40054005, message: 'duplicate' }, 400)
        : json({ code: 40034006, message: 'moderation reject' }, 400);
    });
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    const dup = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '重复测试',
      passiveToken: { platformMsgId: 'in_1', msgSeq: 1 },
      allowMarkdown: false,
    });
    expect(dup.ok).toBe(true);
    expect(dup.platformMsgId).toBeUndefined();

    const mod = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '违规测试',
      passiveToken: null,
      allowMarkdown: false,
    });
    expect(mod).toMatchObject({ ok: false, errorCategory: 'content_rejected' });
  });

  it('never retries an active message after a mid-flight network error', async () => {
    let attempts = 0;
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: async (url) => {
        if (url.endsWith('/app/getAppAccessToken')) return json({ access_token: 'tok' });
        attempts += 1;
        throw new Error('socket hang up');
      },
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '主动消息',
      passiveToken: null,
      allowMarkdown: false,
    });
    expect(res).toMatchObject({ ok: false, mayHaveArrived: true });
    expect(attempts).toBe(1);
  });

  it('says a passive reply may have arrived unless QQ refused it or it was never sent', async () => {
    const outcome = async (answers: Array<() => Response>) => {
      const { fetchImpl } = recordingFetch(() => {
        const next = answers.shift();
        if (!next) throw new Error('no answer left');
        return next();
      });
      const client = new QqRestClient({
        credentials: { appId: 'id', appSecret: 'ok' },
        logger: silentLogger,
        requestTimeoutMs: 30_000,
        clock: new VirtualClock(undefined, { autoAdvanceSleep: true }),
        fetchImpl,
      });
      const res = await client.sendMessage({
        chatType: 'group',
        platformTargetId: 'grp_1',
        text: '回复',
        passiveToken: { platformMsgId: 'in', msgSeq: 1 },
        allowMarkdown: false,
      });
      expect(res.ok).toBe(false);
      return res.mayHaveArrived ?? false;
    };
    const timeout = () => new Response('timeout', { status: 504 });
    const limited = () => json({ message: 'too many requests' }, 429);
    const unreachable = (code: string) => (): Response => {
      throw Object.assign(new Error('fetch failed'), { cause: { code } });
    };
    expect(await outcome([timeout, limited, limited])).toBe(true);
    expect(await outcome([limited, limited, timeout])).toBe(true);
    expect(await outcome([limited, limited, limited])).toBe(false);
    for (const code of ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH']) {
      const never = unreachable(code);
      expect(await outcome([never, never, never])).toBe(false);
    }
    const cut = unreachable('ECONNRESET');
    expect(await outcome([cut, cut, cut])).toBe(true);
    expect(
      await outcome([timeout, () => json({ code: 40034102, message: 'no permission' }, 400)]),
    ).toBe(false);
  });

  it('does not resend an active message after a 5xx, which can follow a delivery', async () => {
    let posts = 0;
    const { fetchImpl, requests } = recordingFetch(() => {
      posts += 1;
      return posts === 1
        ? new Response('<html>504 Gateway Time-out</html>', { status: 504 })
        : json({ id: 'late_dup' });
    });
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(undefined, { autoAdvanceSleep: true }),
      fetchImpl: fetchImpl,
    });
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_1',
      text: '主动回复',
      passiveToken: null,
      allowMarkdown: false,
    });
    expect(res).toMatchObject({ ok: false, errorCategory: 'retryable', mayHaveArrived: true });
    expect(requests).toHaveLength(1);
  });

  it('resends an active message QQ refused for a retry, and a passive one after a 5xx', async () => {
    const answers: Array<() => Response> = [
      () => json({ message: 'too many requests' }, 429),
      () => json({ id: 'a1' }),
      () => json({ code: 11242, message: 'try again' }, 200),
      () => json({ id: 'a2' }),
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
      () => json({ id: 'p1' }),
    ];
    const { fetchImpl, requests } = recordingFetch(() => {
      const next = answers.shift();
      if (!next) throw new Error('unexpected request');
      return next();
    });
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(undefined, { autoAdvanceSleep: true }),
      fetchImpl: fetchImpl,
    });
    const base = { chatType: 'group' as const, platformTargetId: 'grp_1', allowMarkdown: false };
    const rateLimited = await client.sendMessage({ ...base, text: 'a', passiveToken: null });
    expect(rateLimited).toMatchObject({ ok: true, platformMsgId: 'a1' });
    const retryCode = await client.sendMessage({ ...base, text: 'b', passiveToken: null });
    expect(retryCode).toMatchObject({ ok: true, platformMsgId: 'a2' });
    const passive = await client.sendMessage({
      ...base,
      text: 'c',
      passiveToken: { platformMsgId: 'in_1', msgSeq: 7 },
    });
    expect(passive).toMatchObject({ ok: true, platformMsgId: 'p1' });
    expect(requests).toHaveLength(6);
    expect(requests.slice(4).map((r) => [r.body?.msg_id, r.body?.msg_seq])).toEqual([
      ['in_1', 7],
      ['in_1', 7],
    ]);
  });

  it('classifies WebSocket close codes', () => {
    expect(classifyQqWsCloseCode(4014)).toBe('fatal_stop');
    expect(classifyQqWsCloseCode(4914)).toBe('fatal_stop');
    expect(classifyQqWsCloseCode(4004)).toBe('refresh_token_resume');
    expect(classifyQqWsCloseCode(4006)).toBe('reidentify');
    expect(classifyQqWsCloseCode(4007)).toBe('reidentify');
    expect(classifyQqWsCloseCode(4900)).toBe('reidentify');
    expect(classifyQqWsCloseCode(4009)).toBe('resume');
    expect(classifyQqWsCloseCode(1006)).toBe('resume');
  });

  it('fetches the group name and reports 11253 as a denial', async () => {
    const { fetchImpl } = recordingFetch((req) =>
      req.url.endsWith('/v2/groups/grp_ok/info')
        ? json({ group_openid: 'grp_ok', group_name: '咖啡交流群', group_member_num: 42 })
        : json({ code: 11253, message: 'no permission' }, 403),
    );
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 30_000,
      clock: new VirtualClock(),
      fetchImpl: fetchImpl,
    });
    expect(await client.getGroupInfo('grp_ok')).toMatchObject({
      ok: true,
      groupName: '咖啡交流群',
      memberNum: 42,
    });
    const denied = await client.getGroupInfo('grp_no_perm');
    expect(denied).toMatchObject({ ok: false, denied: true });
    expect(denied.error).toContain('11253');
  });

  it('gives up on requests QQ never answers', async () => {
    let tokenAnswers = false;
    const posts: string[] = [];
    // Answers only by rejecting when the request's signal aborts, like fetch does.
    const fetchImpl: FetchLike = (url, init) => {
      if (url.endsWith('/app/getAppAccessToken') && tokenAnswers) {
        return Promise.resolve(json({ access_token: 'tok', expires_in: 7200 }));
      }
      if (init?.method === 'POST') posts.push(url);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
          once: true,
        });
      });
    };
    const client = new QqRestClient({
      credentials: { appId: 'id', appSecret: 'ok' },
      logger: silentLogger,
      requestTimeoutMs: 20,
      clock: new VirtualClock(),
      fetchImpl,
    });
    await expect(client.getAccessToken(true)).rejects.toThrow();

    tokenAnswers = true;
    expect(await client.getGroupInfo('grp_slow')).toMatchObject({ ok: false });
    await expect(
      client.uploadRichMedia('group', 'grp_slow', {
        fileType: 1,
        bytes: Buffer.from('AAAA'),
        fileName: 'a.png',
      }),
    ).rejects.toMatchObject({ name: 'QqUploadError', httpStatus: null });
    posts.length = 0;
    // An active message that got no answer may have been delivered, so it is not sent again.
    const res = await client.sendMessage({
      chatType: 'group',
      platformTargetId: 'grp_slow',
      text: '主动消息',
      passiveToken: null,
      allowMarkdown: false,
    });
    expect(res).toMatchObject({ ok: false, errorCategory: 'permanent_reject' });
    expect(posts).toHaveLength(1);
  });
});

/**
 * A ws stand-in: the adapter only uses on/send/close/terminate and readyState. Like ws, close()
 * leaves the socket CLOSING and emits nothing; tests emit 'close' with the code QQ would send.
 */
class FakeSocket extends EventEmitter {
  readyState = 1;
  closeCode: number | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number): void {
    this.closeCode = code ?? null;
    this.readyState = 2;
  }

  terminate(): void {
    this.readyState = 2;
  }

  frame(payload: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  dispatch(t: string, d: Record<string, unknown>, s: number): void {
    this.frame({ op: 0, t, s, d });
  }
}

interface AdapterFixture {
  handle: DatabaseHandle;
  clock: VirtualClock;
  settings: AppSettingsService;
  mediaStore: FileMediaStore;
  accountId: string;
  received: InboundMessageEvent[];
  handler: { fn: (event: InboundMessageEvent) => void };
  sockets: FakeSocket[];
  requests: Recorded[];
  respond: { fn: (req: Recorded) => Response | Promise<Response> };
  token: { fn: () => Response | Promise<Response> };
  makeAdapter: () => QqOfficialAdapter;
  scopes: ReceiveScopeNotice[];
  inbox: () => Array<typeof rawInboxEvents.$inferSelect>;
  addInboxRow: (row: {
    eventType: string;
    payload: unknown;
    receivedAt: number;
    status?: string;
  }) => string;
}

let tmpDir: string;

function setupAdapter(options?: { autoAdvanceSleep?: boolean }): AdapterFixture {
  const handle = openDatabase(':memory:');
  const clock = new VirtualClock(undefined, {
    autoAdvanceSleep: options?.autoAdvanceSleep ?? false,
  });
  const settings = new AppSettingsService(handle, clock);
  const mediaStore = new FileMediaStore(tmpDir);
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'qq_official',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: clock.now(),
      updatedAt: clock.now(),
    })
    .run();
  const received: InboundMessageEvent[] = [];
  const handler: AdapterFixture['handler'] = { fn: (event) => received.push(event) };
  const sockets: FakeSocket[] = [];
  const respond: AdapterFixture['respond'] = {
    fn: (req) => {
      if (req.url.endsWith('/gateway')) return json({ url: 'wss://gateway.test' });
      return json({ id: 'out_1', ext_info: { ref_idx: 'REF_OUT' } });
    },
  };
  const token: AdapterFixture['token'] = {
    fn: () => json({ access_token: 'tok', expires_in: 7200 }),
  };
  const { fetchImpl, requests } = recordingFetch(
    (req) => respond.fn(req),
    () => token.fn(),
  );
  const scopes: ReceiveScopeNotice[] = [];
  const makeAdapter = () =>
    new QqOfficialAdapter({
      accountId,
      credentials: { appId: 'id', appSecret: 'secret' },
      handle,
      settings,
      mediaStore,
      logger: silentLogger,
      onInboundMessage: (event) => handler.fn(event),
      onReceiveScope: (notice) => scopes.push(notice),
      clock,
      fetchImpl,
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
  const inbox = () =>
    handle.db
      .select()
      .from(rawInboxEvents)
      .where(eq(rawInboxEvents.accountId, accountId))
      .all()
      .sort((a, b) => a.receivedAt - b.receivedAt);
  const addInboxRow: AdapterFixture['addInboxRow'] = (row) => {
    const id = newId('inb');
    handle.db
      .insert(rawInboxEvents)
      .values({
        id,
        accountId,
        eventType: row.eventType,
        payloadJson: JSON.stringify(row.payload),
        status: row.status ?? 'pending',
        receivedAt: row.receivedAt,
      })
      .run();
    return id;
  };
  return {
    handle,
    clock,
    settings,
    mediaStore,
    accountId,
    received,
    handler,
    sockets,
    requests,
    respond,
    token,
    makeAdapter,
    scopes,
    inbox,
    addInboxRow,
  };
}

describe('QqOfficialAdapter inbox', () => {
  let fx: AdapterFixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-qq-'));
    fx = setupAdapter();
  });

  afterEach(() => {
    fx.handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores every dispatch, marks it processed after the handler, and failed when the handler throws', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');

    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'm1' }), 1);
    fx.handler.fn = () => {
      throw new Error('db is down');
    };
    fx.clock.setNow(fx.clock.now() + 1);
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'm2' }), 2);
    fx.clock.setNow(fx.clock.now() + 1);
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'm3', author: {} }), 3);
    fx.clock.setNow(fx.clock.now() + 1);
    socket.dispatch('GROUP_ADD_ROBOT', { group_openid: 'GRP_1', timestamp: 1 }, 4);

    expect(fx.received.map((e) => e.platformMsgId)).toEqual(['m1']);
    expect(fx.inbox().map((r) => [JSON.parse(r.payloadJson).id, r.status])).toEqual([
      ['m1', 'processed'],
      ['m2', 'failed'],
      ['m3', 'failed'],
      [undefined, 'processed'],
    ]);
    expect(fx.inbox()[1]?.error).toBe('db is down');
    // One notice for all of them until the owner has read it.
    expect(
      fx.handle.db.select({ code: alerts.code, count: alerts.count }).from(alerts).all(),
    ).toEqual([{ code: 'QQ_EVENT_FAILED', count: 2 }]);
    expect(fx.inbox()[2]?.error).toContain('member_openid');
    const acc = fx.handle.db.select().from(accounts).where(eq(accounts.id, fx.accountId)).get();
    expect(acc?.wsLastSeq).toBe(4);
    await adapter.stop();
  });

  it('passes on members coming and going, never her own', async () => {
    fx.handle.db
      .update(accounts)
      .set({ selfMentionIdsJson: JSON.stringify(['SELF']) })
      .where(eq(accounts.id, fx.accountId))
      .run();
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');
    let seq = 0;
    const moved = (t: string, member_openid: string) => {
      seq += 1;
      socket.dispatch(t, { group_openid: 'GRP_1', member_openid, timestamp: seq }, seq);
    };
    moved('GROUP_MEMBER_ADD', 'A');
    moved('GROUP_MEMBER_ADD', 'SELF');
    moved('GROUP_MEMBER_REMOVE', 'A');
    const seen = () => fx.received.splice(0).map((e) => [e.memberEvent, e.platformUserId]);
    expect(seen()).toEqual([
      ['join', 'A'],
      ['leave', 'A'],
    ]);
    expect(fx.inbox().map((r) => r.status)).toEqual(Array(3).fill('processed'));
    await adapter.stop();
  });

  it('passes on the receive scope of a group, and asks for a check when a change can go unseen', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const first = fx.sockets[0];
    if (!first) throw new Error('no socket');
    first.dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    const scope = (recv_msg_setting: string, seq: number) =>
      first.dispatch(
        'GROUP_BOT_RECV_SCOPE_CHANGE',
        { group_openid: 'GRP_1', previous_recv_msg_setting: 'all', recv_msg_setting },
        seq,
      );
    scope('only_mention', 2);
    scope('all', 3);
    scope('mention_and_context', 4);
    first.dispatch('GROUP_ADD_ROBOT', { group_openid: 'GRP_2', timestamp: 1 }, 5);
    const changed = (s: string) => ({ kind: 'changed', platformGroupId: 'GRP_1', scope: s });
    expect(fx.scopes.splice(0)).toEqual([
      { kind: 'recheck', platformGroupId: null },
      changed('at_only'),
      changed('all'),
      changed('unclear'),
      { kind: 'recheck', platformGroupId: 'GRP_2' },
    ]);

    // Nothing is missed over a resume of the same run.
    first.dispatch('RESUMED', {}, 6);
    expect(fx.scopes).toEqual([]);
    await adapter.stop();

    // A new run resumes the stored session; what changed while it was down is looked up once.
    const next = fx.makeAdapter();
    await next.start();
    const second = fx.sockets[1];
    if (!second) throw new Error('no socket');
    second.dispatch('RESUMED', {}, 7);
    second.dispatch('RESUMED', {}, 8);
    expect(fx.scopes).toEqual([{ kind: 'recheck', platformGroupId: null }]);
    await next.stop();
  });

  it('stores and delivers an @ message whose attachment URL is not https', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');
    socket.dispatch(
      'GROUP_AT_MESSAGE_CREATE',
      groupPayload({
        id: 'bad_url',
        content: ' 帮我看看这个',
        attachments: [{ content_type: 'image/jpeg', url: 'http://gchat.qpic.cn/x.jpg' }],
      }),
      1,
    );
    expect(fx.received.map((e) => [e.platformMsgId, e.isAtBot, e.attachments])).toEqual([
      ['bad_url', true, [{ kind: 'image' }]],
    ]);
    expect(fx.inbox().map((r) => [JSON.parse(r.payloadJson).id, r.status, r.error])).toEqual([
      ['bad_url', 'processed', null],
    ]);
    await adapter.stop();
  });

  it('delivers both pushes of a dual-pushed message, the second as an @ to the bot', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'dual', content: '在吗' }), 1);
    socket.dispatch('GROUP_AT_MESSAGE_CREATE', groupPayload({ id: 'dual', content: ' 在吗' }), 2);
    expect(fx.received.map((e) => [e.platformMsgId, e.eventType, e.isAtBot])).toEqual([
      ['dual', 'GROUP_MESSAGE_CREATE', false],
      ['dual', 'GROUP_AT_MESSAGE_CREATE', true],
    ]);
    await adapter.stop();
  });

  it('passes learned self ids and the READY id to the parser', async () => {
    fx.handle.db
      .update(accounts)
      .set({ selfMentionIdsJson: JSON.stringify(['LEARNED']) })
      .where(eq(accounts.id, fx.accountId))
      .run();
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');
    socket.dispatch('READY', { session_id: 'sess', user: { id: 'READY_ID' } }, 1);
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'a', content: '<@LEARNED> hi' }), 2);
    socket.dispatch(
      'GROUP_MESSAGE_CREATE',
      groupPayload({ id: 'b', content: '<@READY_ID> hi' }),
      3,
    );
    expect(fx.received.map((e) => e.isAtBot)).toEqual([true, true]);
    await adapter.stop();
  });

  it('acks a live interaction', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = fx.sockets[0];
    if (!socket) throw new Error('no socket');
    socket.dispatch('INTERACTION_CREATE', { id: 'itx_1' }, 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fx.requests.filter((r) => r.url.includes('/interactions/'))).toHaveLength(1);
    expect(fx.inbox()[0]?.status).toBe('processed');
    await adapter.stop();
  });

  it('replays pending rows in order before connecting, without acking interactions', async () => {
    const t = fx.clock.now();
    fx.addInboxRow({
      eventType: 'GROUP_MESSAGE_CREATE',
      payload: groupPayload({ id: 'r2' }),
      receivedAt: t - 1000,
    });
    fx.addInboxRow({
      eventType: 'INTERACTION_CREATE',
      payload: { id: 'itx_old' },
      receivedAt: t - 2500,
    });
    fx.addInboxRow({
      eventType: 'GROUP_MESSAGE_CREATE',
      payload: groupPayload({ id: 'r1' }),
      receivedAt: t - 2000,
    });
    fx.addInboxRow({
      eventType: 'GROUP_MESSAGE_CREATE',
      payload: groupPayload({ id: 'done' }),
      receivedAt: t - 3000,
      status: 'processed',
    });
    fx.addInboxRow({
      eventType: 'C2C_MESSAGE_CREATE',
      payload: { id: 'bad' },
      receivedAt: t - 500,
    });

    let socketsAtFirstEvent = -1;
    // The gateway dedupes on (account, platform message id); this stand-in does the same.
    const stored = new Set<string>();
    fx.handler.fn = (event) => {
      if (socketsAtFirstEvent < 0) socketsAtFirstEvent = fx.sockets.length;
      fx.received.push(event);
      stored.add(event.platformMsgId);
    };

    const adapter = fx.makeAdapter();
    await adapter.start();
    expect(socketsAtFirstEvent).toBe(0);
    expect(fx.received.map((e) => e.platformMsgId)).toEqual(['r1', 'r2']);
    expect(fx.requests.filter((r) => r.url.includes('/interactions/'))).toHaveLength(0);
    const statuses = Object.fromEntries(
      fx.inbox().map((r) => [JSON.parse(r.payloadJson).id as string, r.status]),
    );
    expect(statuses).toEqual({
      done: 'processed',
      itx_old: 'processed',
      r1: 'processed',
      r2: 'processed',
      bad: 'failed',
    });
    await adapter.stop();

    // A second start finds nothing pending.
    const second = fx.makeAdapter();
    await second.start();
    expect(fx.received).toHaveLength(2);
    await second.stop();

    // A row left pending after its message was stored replays into the handler's dedupe.
    const r1 = fx.inbox().find((r) => JSON.parse(r.payloadJson).id === 'r1');
    if (!r1) throw new Error('r1 missing');
    fx.handle.db
      .update(rawInboxEvents)
      .set({ status: 'pending' })
      .where(eq(rawInboxEvents.id, r1.id))
      .run();
    const third = fx.makeAdapter();
    await third.start();
    expect(fx.received.map((e) => e.platformMsgId)).toEqual(['r1', 'r2', 'r1']);
    expect([...stored]).toEqual(['r1', 'r2']);
    expect(fx.inbox().find((r) => r.id === r1.id)?.status).toBe('processed');
    await third.stop();
  });
});

/** Lets pending fetch mocks, body reads and promise chains run. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(cond()).toBe(true);
}

async function flushIo(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('QqOfficialAdapter gateway connection', () => {
  let fx: AdapterFixture;
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-qq-'));
    fx = setupAdapter();
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    fx.handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const account = () =>
    fx.handle.db.select().from(accounts).where(eq(accounts.id, fx.accountId)).get();

  function socketAt(i: number): FakeSocket {
    const socket = fx.sockets[i];
    if (!socket) throw new Error(`no socket ${i}`);
    return socket;
  }

  it('identifies afresh after op 9 without resume, whatever close code comes back', async () => {
    fx.handle.db
      .update(accounts)
      .set({ wsSessionId: 'STALE', wsLastSeq: 5 })
      .where(eq(accounts.id, fx.accountId))
      .run();
    const adapter = fx.makeAdapter();
    await adapter.start();
    const first = socketAt(0);
    first.frame({ op: 10, d: { heartbeat_interval: 41_250 } });
    await until(() => first.sent.length > 0);
    expect(first.sent[0]).toMatchObject({ op: 6, d: { session_id: 'STALE', seq: 5 } });

    first.frame({ op: 9, d: false });
    expect(first.closeCode).toBe(4006);
    // QQ drops the connection instead of echoing 4006.
    first.emit('close', 1006);
    await fx.clock.advanceBy(1_500);
    await until(() => fx.sockets.length === 2);
    const second = socketAt(1);
    second.frame({ op: 10, d: { heartbeat_interval: 41_250 } });
    await until(() => second.sent.length > 0);
    expect(second.sent[0]).toMatchObject({ op: 2 });
    expect(account()).toMatchObject({ wsSessionId: null, wsLastSeq: null });
    const resets = fx.handle.db
      .select()
      .from(alerts)
      .all()
      .filter((a) => a.code === 'QQ_WS_SESSION_RESET');
    expect(resets).toHaveLength(1);
    await adapter.stop();
  });

  it.each([0, -5, 1e12, '41250', null, undefined])(
    'keeps to its own heartbeat when the hello names %j',
    async (heartbeat_interval) => {
      const adapter = fx.makeAdapter();
      await adapter.start();
      const socket = socketAt(0);
      socket.frame({ op: 10, d: { heartbeat_interval } });
      await until(() => socket.sent.length > 0);
      const beats = () => socket.sent.filter(({ op }) => op === 1).length;
      await fx.clock.advanceBy(20_000);
      expect(beats()).toBe(0);
      socket.dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
      await fx.clock.advanceBy(21_250);
      expect(beats()).toBe(1);
      await adapter.stop();
    },
  );

  const GROUP_AND_DIRECT = (1 << 25) | (1 << 26);
  const WITH_MEMBERS = GROUP_AND_DIRECT | (1 << 24);

  async function hello(i: number): Promise<Record<string, unknown> | undefined> {
    await until(() => fx.sockets.length > i);
    const socket = socketAt(i);
    socket.frame({ op: 10, d: { heartbeat_interval: 41_250 } });
    await until(() => socket.sent.length > 0);
    return socket.sent[0];
  }

  const alertCodes = () =>
    fx.handle.db
      .select()
      .from(alerts)
      .all()
      .map((a) => a.code);

  it.each([
    ['closes with 4014', (s: FakeSocket) => s.emit('close', 4014)],
    ['answers op 9', (s: FakeSocket) => s.frame({ op: 9, d: false })],
  ])('goes on without the member events when QQ %s', async (_how, refuse) => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    expect(await hello(0)).toMatchObject({ op: 2, d: { intents: WITH_MEMBERS } });
    refuse(socketAt(0));
    socketAt(0).emit('close', 1006);
    expect(alertCodes()).toEqual([]);

    await fx.clock.advanceBy(1_500);
    expect(await hello(1)).toMatchObject({ op: 2, d: { intents: GROUP_AND_DIRECT } });
    socketAt(1).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    expect(alertCodes()).toEqual(['QQ_MEMBER_EVENTS_REFUSED']);
    expect(account()).toMatchObject({ status: 'connected', wsIntents: WITH_MEMBERS });

    // The next run keeps the session instead of asking again.
    await adapter.stop();
    const next = fx.makeAdapter();
    await next.start();
    expect(await hello(2)).toMatchObject({ op: 6, d: { session_id: 'sess' } });
    socketAt(2).dispatch('RESUMED', {}, 2);
    await flushIo();
    expect(fx.sockets).toHaveLength(3);
    await next.stop();
  });

  it('replaces a session begun with other intents, once it has caught up', async () => {
    fx.handle.db
      .update(accounts)
      .set({ wsSessionId: 'OLD', wsLastSeq: 5 })
      .where(eq(accounts.id, fx.accountId))
      .run();
    const adapter = fx.makeAdapter();
    await adapter.start();
    expect(await hello(0)).toMatchObject({ op: 6, d: { session_id: 'OLD' } });
    const old = socketAt(0);
    old.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'missed' }), 6);
    old.dispatch('RESUMED', {}, 7);
    expect(await hello(1)).toMatchObject({ op: 2, d: { intents: WITH_MEMBERS } });
    old.emit('close', 1000);
    socketAt(1).dispatch('READY', { session_id: 'NEW', user: { id: 'BOT' } }, 1);

    expect(fx.received.map((e) => e.platformMsgId)).toEqual(['missed']);
    expect(account()).toMatchObject({
      status: 'connected',
      wsSessionId: 'NEW',
      wsLastSeq: 1,
      wsIntents: WITH_MEMBERS,
    });
    expect(alertCodes()).toEqual([]);
    await fx.clock.advanceBy(5_000);
    expect(fx.sockets).toHaveLength(2);
    await adapter.stop();
  });

  it('resumes after a token close code even when the token refresh fails', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    fx.token.fn = () => {
      throw new TypeError('fetch failed');
    };
    socketAt(0).emit('close', 4004);
    await flushIo();
    await fx.clock.advanceBy(1_500);
    // The token from start() is still valid, so the gateway URL is fetched with it.
    await until(() => fx.sockets.length === 2);
    expect(unhandled).toEqual([]);
    await adapter.stop();
  });

  it('keeps trying when the network is not up yet at the start', async () => {
    const working = fx.token.fn;
    fx.token.fn = () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }),
      });
    };
    const adapter = fx.makeAdapter();
    await adapter.start();
    expect(account()).toMatchObject({
      status: 'error',
      lastError: '连接 QQ 失败，会自动重试：fetch failed (ENOTFOUND)',
    });
    expect(await adapter.canReach()).toBe(false);
    expect(alertCodes()).toEqual([]);
    await fx.clock.advanceBy(1_500);
    await flushIo();
    expect(fx.sockets).toHaveLength(0);

    fx.token.fn = working;
    await fx.clock.advanceBy(3_000);
    await until(() => fx.sockets.length === 1);
    expect(await adapter.canReach()).toBe(true);
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    expect(account()).toMatchObject({ status: 'connected', lastError: null });

    // The connection breaks, and with it the way to QQ.
    const answering = fx.respond.fn;
    fx.respond.fn = () => {
      throw new TypeError('fetch failed');
    };
    socketAt(0).emit('close', 1006);
    await fx.clock.advanceBy(1_500);
    await until(() => account()?.status === 'error');
    expect(await adapter.canReach()).toBe(false);
    fx.respond.fn = answering;
    await fx.clock.advanceBy(3_000);
    await until(() => fx.sockets.length === 2);
    expect(await adapter.canReach()).toBe(true);
    await adapter.stop();
    expect(await adapter.canReach()).toBe(false);
  });

  /** Lets time go by; a socket the adapter terminated reports its close, as ws does. */
  async function pass(ms: number): Promise<void> {
    for (let t = 0; t < ms; t += 10_000) {
      await fx.clock.advanceBy(10_000);
      await flushIo();
      const last = fx.sockets.at(-1);
      if (last?.readyState !== 2) continue;
      last.readyState = 3;
      last.emit('close', 1006);
    }
  }

  it('tells the owner once of an outage that lasts', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    const answering = fx.respond.fn;
    const breakDown = (i: number) => {
      fx.respond.fn = () => {
        throw new TypeError('fetch failed');
      };
      socketAt(i).emit('close', 1006);
    };

    // Over before it is worth a notification.
    breakDown(0);
    await pass(4 * 60_000);
    fx.respond.fn = answering;
    await pass(60_000);
    expect(fx.sockets).toHaveLength(2);
    socketAt(1).dispatch('RESUMED', {}, 2);
    expect(alertCodes()).toEqual([]);

    breakDown(1);
    await pass(4 * 60_000);
    expect(alertCodes()).toEqual([]);
    await pass(20 * 60_000);
    expect(alertCodes()).toEqual(['QQ_UNREACHABLE']);
    const detail = fx.handle.db.select().from(alerts).get()?.detailJson ?? '';
    expect(JSON.parse(detail)).toEqual({ accountId: fx.accountId, error: 'fetch failed' });
    await adapter.stop();
  });

  it('names the reason of an outage behind a gateway that says nothing', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    await pass(8 * 60_000);
    expect(fx.sockets.length).toBeGreaterThan(3);
    expect(alertCodes()).toEqual(['QQ_UNREACHABLE']);
    const detail = fx.handle.db.select().from(alerts).get()?.detailJson ?? '';
    expect(JSON.parse(detail).error).toMatch(/went silent/);
    await adapter.stop();
  });

  it('keeps reconnecting, and reports late, while the database cannot be written', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    fx.handle.sqlite.pragma('query_only = ON');
    socketAt(0).emit('close', 1006);
    await pass(8 * 60_000);
    fx.handle.sqlite.pragma('query_only = OFF');
    expect(alertCodes()).toEqual([]);
    expect(fx.sockets).toHaveLength(1);
    await pass(3 * 60_000);
    expect(fx.sockets.length).toBeGreaterThan(1);
    expect(alertCodes()).toEqual(['QQ_UNREACHABLE']);
    expect(unhandled).toEqual([]);
    await adapter.stop();
  });

  it('answers canReach once the first check is over', async () => {
    let answer: (res: Response) => void = () => {};
    fx.token.fn = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const adapter = fx.makeAdapter();
    const starting = adapter.start();
    let known: boolean | null = null;
    const asking = adapter.canReach().then((is) => {
      known = is;
    });
    await flushIo();
    expect(known).toBeNull();
    answer(json({ access_token: 'tok', expires_in: 7200 }));
    await asking;
    expect(known).toBe(true);
    await starting;
    await adapter.stop();
  });

  it('stops at the start only when QQ turns the credentials down', async () => {
    fx.token.fn = () => json({ code: 100016, message: 'invalid appid or secret' });
    const refused = fx.makeAdapter();
    await expect(refused.start()).rejects.toThrow(/100016/);
    expect(await refused.canReach()).toBe(false);
    expect(account()?.status).toBe('error');
    expect(account()?.lastError).toContain('QQ 拒绝了机器人的凭证');
    expect(alertCodes()).toEqual(['QQ_AUTH_FAILED']);
    await fx.clock.advanceBy(120_000);
    await flushIo();
    expect(fx.sockets).toHaveLength(0);

    // Neither an outage at QQ nor its rate limit, which comes with HTTP 200, says anything about
    // the credentials.
    const passing = [
      () => json({ code: 500, message: 'internal error' }, 502),
      () => json({ code: 100001, message: 'Too many requests' }),
    ];
    for (const [i, answer] of passing.entries()) {
      fx.token.fn = answer;
      const adapter = fx.makeAdapter();
      await adapter.start();
      fx.token.fn = () => json({ access_token: 'tok', expires_in: 7200 });
      await fx.clock.advanceBy(1_500);
      await until(() => fx.sockets.length === i + 1);
      await adapter.stop();
    }
    expect(alertCodes()).toEqual(['QQ_AUTH_FAILED']);
  });

  it('stops reconnecting, with one alert, once QQ turns the credentials down', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    await hello(0);
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    fx.clock.setNow(fx.clock.now() + 7_200_000);
    let asked = 0;
    fx.token.fn = () => {
      asked += 1;
      return json({ code: 100016, message: 'invalid appid or secret' });
    };
    socketAt(0).emit('close', 4009);
    await fx.clock.advanceBy(1_500);
    await until(() => account()?.status === 'error');
    await fx.clock.advanceBy(3_600_000);
    await flushIo();
    expect(asked).toBe(1);
    expect(fx.sockets).toHaveLength(1);
    expect(account()?.lastError).toContain('QQ 拒绝了机器人的凭证');
    expect(alertCodes()).toEqual(['QQ_AUTH_FAILED']);
  });

  it.each([4004, 4005])('stops when the refresh after close code %i is refused', async (code) => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    await hello(0);
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    let asked = 0;
    fx.token.fn = () => {
      asked += 1;
      return json({ code: 100016, message: 'invalid appid or secret' });
    };
    // The token from start() has not expired, so a reconnect would go on with it.
    socketAt(0).emit('close', code);
    await until(() => account()?.status === 'error');
    await fx.clock.advanceBy(3_600_000);
    await flushIo();
    expect(asked).toBe(1);
    expect(fx.sockets).toHaveLength(1);
    expect(await adapter.canReach()).toBe(false);
    expect(alertCodes()).toEqual(['QQ_AUTH_FAILED']);
  });

  it.each([
    ['nothing', 0],
    ['Hello alone', 1],
  ])('gives up a connection that brings %s', async (_what, frames) => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = socketAt(0);
    if (frames > 0) await hello(0);
    await fx.clock.advanceBy(29_000);
    expect(socket.readyState).toBe(1);
    await fx.clock.advanceBy(1_000);
    expect(socket.readyState).not.toBe(1);
    socket.emit('close', 1006);
    await fx.clock.advanceBy(1_500);
    await until(() => fx.sockets.length === 2);
    await hello(1);
    socketAt(1).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    await fx.clock.advanceBy(35_000);
    expect(socketAt(1).readyState).toBe(1);
    await adapter.stop();
  });

  it('drops the connection when Hello cannot get a token', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = socketAt(0);
    // Inside the final minute the token is refreshed, and the endpoint answers with HTML.
    fx.clock.setNow(fx.clock.now() + 7_200_000 - 30_000);
    fx.token.fn = () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
    socket.frame({ op: 10, d: { heartbeat_interval: 41_250 } });
    await until(() => socket.readyState !== 1);
    expect(socket.sent).toEqual([]);
    expect(unhandled).toEqual([]);
    await adapter.stop();
  });

  it('drops the connection without advancing seq when a dispatch cannot be stored', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const socket = socketAt(0);
    socket.dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    fx.handle.sqlite.exec(
      "CREATE TRIGGER fail_inbox BEFORE INSERT ON raw_inbox_events BEGIN SELECT RAISE(ABORT, 'disk is full'); END;",
    );
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'lost' }), 2);
    await until(() => socket.readyState !== 1);
    fx.handle.sqlite.exec('DROP TRIGGER fail_inbox');
    // ws still emits frames it had read; they wait for the resume instead.
    socket.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'after' }), 3);
    expect(fx.received).toEqual([]);
    expect(fx.inbox()).toEqual([]);
    expect(account()?.wsLastSeq).toBe(1);
    expect(unhandled).toEqual([]);
    await adapter.stop();
  });

  it('connects again after a close that could not be recorded', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    socketAt(0).dispatch('READY', { session_id: 'sess', user: { id: 'BOT' } }, 1);
    fx.handle.sqlite.exec(
      "CREATE TRIGGER fail_alert BEFORE INSERT ON alerts BEGIN SELECT RAISE(ABORT, 'disk is full'); END;",
    );
    // An invalid session is a notice for the owner.
    expect(() => socketAt(0).emit('close', 4006)).not.toThrow();
    fx.handle.sqlite.exec('DROP TRIGGER fail_alert');
    await fx.clock.advanceBy(1_500);
    await until(() => fx.sockets.length === 2);
    expect(unhandled).toEqual([]);
    await adapter.stop();
  });

  it('ignores frames and close events from a socket left behind by stop()', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    const old = socketAt(0);
    old.dispatch('READY', { session_id: 'sess_old', user: { id: 'BOT' } }, 1);
    await adapter.stop();

    const next = fx.makeAdapter();
    await next.start();
    const current = socketAt(1);
    current.dispatch('READY', { session_id: 'sess_new', user: { id: 'BOT' } }, 10);

    // ws keeps emitting frames while the old socket closes.
    old.readyState = 1;
    old.dispatch('GROUP_MESSAGE_CREATE', groupPayload({ id: 'late' }), 2);
    old.emit('close', 1000);
    await fx.clock.advanceBy(120_000);
    await flushIo();
    expect(fx.received).toEqual([]);
    expect(fx.inbox()).toEqual([]);
    expect(account()).toMatchObject({ wsSessionId: 'sess_new', wsLastSeq: 10 });
    expect(fx.sockets).toHaveLength(2);
    await next.stop();
  });

  it('leaves the status to stop() when the start-up token check fails afterwards', async () => {
    let failToken: (() => void) | null = null;
    fx.token.fn = () =>
      new Promise<Response>((_resolve, reject) => {
        failToken = () => reject(new TypeError('fetch failed'));
      });
    const adapter = fx.makeAdapter();
    const started = adapter.start();
    await until(() => failToken !== null);
    // Shutdown keeps the status, so the account reconnects on the next start.
    await adapter.stop({ preserveStatus: true });
    (failToken as unknown as () => void)();
    await expect(started).rejects.toThrow('fetch failed');
    expect(account()).toMatchObject({ status: 'connecting' });
    expect(fx.handle.db.select().from(alerts).all()).toEqual([]);
    expect(fx.sockets).toHaveLength(0);
  });

  it('opens no socket when stop() runs while the gateway URL is fetched', async () => {
    const adapter = fx.makeAdapter();
    await adapter.start();
    let release: (() => void) | null = null;
    fx.respond.fn = (req) =>
      req.url.endsWith('/gateway')
        ? new Promise<Response>((resolve) => {
            release = () => resolve(json({ url: 'wss://gateway.test' }));
          })
        : json({});
    socketAt(0).emit('close', 4009);
    await fx.clock.advanceBy(1_500);
    await until(() => release !== null);
    await adapter.stop();
    (release as unknown as () => void)();
    await flushIo();
    expect(fx.sockets).toHaveLength(1);
    expect(account()?.status).toBe('stopped');
  });
});

describe('QqOfficialAdapter media sends', () => {
  let fx: AdapterFixture;
  let media: OutboundMediaPayload;
  let ttl: number;
  let uploads: Recorded[];
  let sends: Recorded[];
  // Answers for the next message POSTs and uploads, in order; then they succeed.
  let sendFailures: Array<() => Response>;
  let uploadFailures: Array<() => Response>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-qq-'));
    // Retry pauses pass at once.
    fx = setupAdapter({ autoAdvanceSleep: true });
    ttl = 300;
    sendFailures = [];
    uploadFailures = [];
    let uploadNo = 0;
    fx.respond.fn = (req) => {
      if (req.url.endsWith('/files')) {
        const failure = uploadFailures.shift();
        if (failure) return failure();
        uploadNo += 1;
        return json({ file_uuid: `uuid_${uploadNo}`, file_info: `INFO_${uploadNo}`, ttl });
      }
      const failure = sendFailures.shift();
      if (failure) return failure();
      return json({ id: 'out', ext_info: { ref_idx: 'REF' } });
    };
    const png = Buffer.alloc(256, 9);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    const { stored, release } = await fx.mediaStore.putBuffer(png, { kindHint: 'image' });
    release();
    media = {
      contentId: stored.contentId,
      relativePath: stored.relativePath,
      mimeType: stored.mimeType,
      fileType: 1,
      byteSize: stored.byteSize,
      fileName: `${stored.contentId}.png`,
    };
    uploads = [];
    sends = [];
  });

  afterEach(() => {
    fx.handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function split(): void {
    uploads = fx.requests.filter((r) => r.url.endsWith('/files'));
    sends = fx.requests.filter((r) => r.url.endsWith('/messages'));
  }

  function request(target: string, msgSeq = 1): OutboundSendRequest {
    return {
      chatType: 'group',
      platformTargetId: target,
      media,
      passiveToken: { platformMsgId: 'in_1', msgSeq },
      allowMarkdown: false,
    };
  }

  it('reuses a cached file_info per target and uploads with file_name', async () => {
    const adapter = fx.makeAdapter();
    expect((await adapter.sendMessage(request('GRP_A', 1))).ok).toBe(true);
    expect((await adapter.sendMessage(request('GRP_A', 2))).ok).toBe(true);
    split();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.url).toBe('https://api.bot.qq.com/v2/groups/GRP_A/files');
    expect(uploads[0]?.body).toMatchObject({
      file_type: 1,
      file_name: media.fileName,
      srv_send_msg: false,
    });
    expect(typeof uploads[0]?.body?.file_data).toBe('string');
    expect(sends.map((s) => s.body?.media)).toEqual([
      { file_info: 'INFO_1' },
      { file_info: 'INFO_1' },
    ]);

    await adapter.sendMessage(request('GRP_B'));
    split();
    expect(uploads.map((u) => u.url)).toEqual([
      'https://api.bot.qq.com/v2/groups/GRP_A/files',
      'https://api.bot.qq.com/v2/groups/GRP_B/files',
    ]);
  });

  it('uploads a file every time, since its file_info carries its name', async () => {
    const adapter = fx.makeAdapter();
    const file = (fileName: string, msgSeq: number): OutboundSendRequest => ({
      ...request('GRP_A', msgSeq),
      media: { ...media, fileType: 4, fileName },
    });
    await adapter.sendMessage(file('a.txt', 1));
    await adapter.sendMessage(file('b.txt', 2));
    split();
    expect(uploads.map((u) => [u.body?.file_type, u.body?.file_name])).toEqual([
      [4, 'a.txt'],
      [4, 'b.txt'],
    ]);
    expect(sends.map((s) => s.body?.media)).toEqual([
      { file_info: 'INFO_1' },
      { file_info: 'INFO_2' },
    ]);
  });

  describe('in parts', () => {
    const STORAGE = 'https://storage.test/part';
    let puts: Array<{ url: string; body: string }>;
    /** Answers for the next PUTs and confirmations, in order; then they succeed. */
    let putFailures: Array<() => Response>;
    let confirmFailures: Array<() => Response>;

    beforeEach(() => {
      const settings = fx.settings.get();
      fx.settings.override({
        ...settings,
        media: { ...settings.media, inlineUploadMaxBytes: 100_000 },
      });
      puts = [];
      putFailures = [];
      confirmFailures = [];
      fx.respond.fn = (req) => {
        if (req.url.startsWith(STORAGE)) {
          puts.push({ url: req.url, body: req.bytes?.toString('hex') ?? '' });
          return putFailures.shift()?.() ?? new Response('');
        }
        if (req.url.endsWith('/upload_prepare')) {
          return json({
            upload_id: 'up_1',
            block_size: '150000',
            parts: [
              { index: 2, presigned_url: `${STORAGE}2?sign=x`, block_size: '50000' },
              { index: 1, presigned_url: `${STORAGE}1?sign=x`, block_size: '150000' },
            ],
          });
        }
        if (req.url.endsWith('/upload_part_finish')) {
          return confirmFailures.shift()?.() ?? json({});
        }
        if (req.url.endsWith('/files')) return json({ file_uuid: 'u', file_info: 'BIG', ttl });
        return json({ id: 'out', ext_info: { ref_idx: 'REF' } });
      };
    });

    async function videoRequest(): Promise<{ req: OutboundSendRequest; bytes: Buffer }> {
      const head = Buffer.from([0, 0, 0, 12, ...Buffer.from('ftypisom')]);
      const bytes = Buffer.concat([head, Buffer.alloc(200_000 - head.length, 7)]);
      const { stored, release } = await fx.mediaStore.putBuffer(bytes, { kindHint: 'video' });
      release();
      const video: OutboundMediaPayload = {
        contentId: stored.contentId,
        relativePath: stored.relativePath,
        mimeType: stored.mimeType,
        fileType: 2,
        byteSize: stored.byteSize,
        fileName: 'v.mp4',
      };
      return { req: { ...request('GRP_A'), media: video }, bytes };
    }

    const calls = (suffix: string) => fx.requests.filter((r) => r.url.endsWith(suffix));

    it('uploads a video over the limit of one request, and sends it', async () => {
      const { req, bytes } = await videoRequest();
      const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
      expect((await fx.makeAdapter().sendMessage(req)).ok).toBe(true);
      expect(calls('/upload_prepare').map((r) => r.body)).toEqual([
        {
          file_type: 2,
          file_name: 'v.mp4',
          file_size: 200_000,
          md5: md5(bytes),
          sha1: createHash('sha1').update(bytes).digest('hex'),
          md5_10m: md5(bytes),
        },
      ]);
      const [first, second] = [bytes.subarray(0, 150_000), bytes.subarray(150_000)];
      expect(puts).toEqual([
        { url: `${STORAGE}1?sign=x`, body: first.toString('hex') },
        { url: `${STORAGE}2?sign=x`, body: second.toString('hex') },
      ]);
      expect(calls('/upload_part_finish').map((r) => r.body)).toEqual([
        { upload_id: 'up_1', part_index: 1, block_size: 150_000, md5: md5(first) },
        { upload_id: 'up_1', part_index: 2, block_size: 50_000, md5: md5(second) },
      ]);
      expect(calls('/files').map((r) => r.body)).toEqual([{ upload_id: 'up_1' }]);
      expect(calls('/messages')[0]?.body?.media).toEqual({ file_info: 'BIG' });
    });

    it('tries a part again after a failure that may pass, and names no storage URL in an error', async () => {
      const { req } = await videoRequest();
      const adapter = fx.makeAdapter();
      const cut = (): Response => {
        throw new TypeError('fetch failed');
      };
      putFailures.push(cut, () => new Response('', { status: 503 }));
      confirmFailures.push(() => json({ code: 40093001, message: 'wait' }, 400));
      expect((await adapter.sendMessage(req)).ok).toBe(true);
      expect(puts).toHaveLength(4);
      expect(calls('/upload_part_finish')).toHaveLength(3);

      new FileInfoCacheRepository(fx.handle).delete({
        accountId: fx.accountId,
        chatType: 'group',
        targetId: 'GRP_A',
        contentId: req.media?.contentId ?? '',
      });
      puts = [];
      putFailures.push(() => new Response('denied', { status: 403 }));
      const refused = await adapter.sendMessage(req);
      expect(refused).toMatchObject({ ok: false, errorMessage: expect.stringContaining('403') });
      expect(refused.errorMessage).not.toContain('storage.test');
      expect(puts).toHaveLength(1);
      putFailures.push(cut, cut, cut);
      expect(await adapter.sendMessage(req)).toMatchObject({
        ok: false,
        errorCategory: 'retryable',
      });
    });
  });

  it('uploads again once the entry has expired, counting the safety margin', async () => {
    const adapter = fx.makeAdapter();
    await adapter.sendMessage(request('GRP_A'));
    // ttl 300 s minus the default 60 s margin.
    fx.clock.setNow(fx.clock.now() + 239_000);
    await adapter.sendMessage(request('GRP_A', 2));
    split();
    expect(uploads).toHaveLength(1);
    fx.clock.setNow(fx.clock.now() + 1_000);
    await adapter.sendMessage(request('GRP_A', 3));
    split();
    expect(uploads).toHaveLength(2);
  });

  it('never expires a file_info with ttl 0', async () => {
    ttl = 0;
    const adapter = fx.makeAdapter();
    await adapter.sendMessage(request('GRP_A'));
    fx.clock.setNow(fx.clock.now() + 30 * 24 * 3600_000);
    await adapter.sendMessage(request('GRP_A', 2));
    split();
    expect(uploads).toHaveLength(1);
  });

  it('drops a cached entry QQ rejects with an unclassified code and leaves the resend to the caller', async () => {
    const adapter = fx.makeAdapter();
    await adapter.sendMessage(request('GRP_A', 1));
    sendFailures.push(() => json({ code: UNCLASSIFIED_CODE, message: 'file info invalid' }, 400));
    const failed = await adapter.sendMessage(request('GRP_A', 2));
    expect(failed).toMatchObject({
      ok: false,
      errorCategory: 'permanent_reject',
      fileInfoInvalidated: true,
    });
    split();
    expect(sends).toHaveLength(2);
    expect(uploads).toHaveLength(1);
    const cache = new FileInfoCacheRepository(fx.handle);
    expect(
      cache.get(
        {
          accountId: fx.accountId,
          chatType: 'group',
          targetId: 'GRP_A',
          contentId: media.contentId,
        },
        fx.clock.now(),
      ),
    ).toBeNull();

    // The caller's resend (new msg_seq) misses the cache and uploads again.
    const resent = await adapter.sendMessage(request('GRP_A', 3));
    expect(resent.ok).toBe(true);
    expect(resent.fileInfoInvalidated).toBeUndefined();
    split();
    expect(uploads).toHaveLength(2);
    expect(sends.at(-1)?.body).toMatchObject({ msg_seq: 3, media: { file_info: 'INFO_2' } });
  });

  it('keeps a cached entry when the failure says nothing about the file', async () => {
    const adapter = fx.makeAdapter();
    await adapter.sendMessage(request('GRP_A', 1));
    const reset = (): Response => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    };
    const active = { ...request('GRP_A'), passiveToken: null };
    const cases: Array<{
      name: string;
      req: OutboundSendRequest;
      failures: Array<() => Response>;
    }> = [
      { name: 'active send cut off mid-request', req: active, failures: [reset] },
      {
        name: 'passive send whose same-seq tries all fail',
        req: request('GRP_A', 2),
        failures: [reset, reset, reset],
      },
      {
        name: 'passive token expired and no proactive permission',
        req: request('GRP_A', 3),
        failures: [
          () => json({ code: 40034005, message: 'passive expired' }, 400),
          () => json({ code: 40034102, message: 'no proactive permission' }, 400),
        ],
      },
      {
        name: 'active rate limit',
        req: active,
        failures: [() => json({ code: 40034100, message: 'rate limited' }, 400)],
      },
      {
        name: 'content rejected',
        req: request('GRP_A', 4),
        failures: [() => json({ code: 40034006, message: 'moderation' }, 400)],
      },
      {
        name: 'server error on an active send',
        req: active,
        failures: [() => new Response('<html>504 Gateway Time-out</html>', { status: 504 })],
      },
    ];
    for (const c of cases) {
      sendFailures.push(...c.failures);
      const res = await adapter.sendMessage(c.req);
      expect(res.ok, c.name).toBe(false);
      expect(res.fileInfoInvalidated, c.name).toBeUndefined();
      expect(sendFailures, c.name).toEqual([]);
    }
    split();
    expect(uploads).toHaveLength(1);
    for (const send of sends) expect(send.body?.media).toEqual({ file_info: 'INFO_1' });
  });

  it('returns a retryable failure when an upload gets no usable answer', async () => {
    fx.token.fn = () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
    const adapter = fx.makeAdapter();
    const noToken = await adapter.sendMessage(request('GRP_A'));
    expect(noToken).toMatchObject({ ok: false, errorCategory: 'retryable' });
    split();
    expect(uploads).toHaveLength(0);

    fx.token.fn = () => json({ access_token: 'tok', expires_in: 7200 });
    uploadFailures.push(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200 },
        ),
    );
    const brokenBody = await adapter.sendMessage(request('GRP_A'));
    expect(brokenBody).toMatchObject({ ok: false, errorCategory: 'retryable' });
    split();
    expect(uploads).toHaveLength(1);
    expect(sends).toHaveLength(0);
  });

  it('does not flag a failed send that used a fresh upload', async () => {
    sendFailures.push(() => json({ code: UNCLASSIFIED_CODE, message: 'rejected' }, 400));
    const res = await fx.makeAdapter().sendMessage(request('GRP_A'));
    expect(res.ok).toBe(false);
    expect(res.fileInfoInvalidated).toBeUndefined();
  });

  it('refuses media above the inline upload limit without uploading', async () => {
    fx.settings.override({
      ...DEFAULT_SETTINGS,
      media: { ...DEFAULT_SETTINGS.media, inlineUploadMaxBytes: 100_000 },
    });
    const big = Buffer.alloc(150_000, 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big, 0);
    const { stored, release } = await fx.mediaStore.putBuffer(big, { kindHint: 'image' });
    release();
    const res = await fx.makeAdapter().sendMessage({
      ...request('GRP_A'),
      media: {
        ...media,
        contentId: stored.contentId,
        relativePath: stored.relativePath,
        byteSize: stored.byteSize,
      },
    });
    expect(res).toMatchObject({ ok: false, errorCategory: 'media_too_large' });
    expect(fx.requests).toHaveLength(0);
  });
});

describe('QqOfficialAdapter typing', () => {
  it('shows it and takes it back, each request with a msg_seq of its own', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-qq-'));
    const fx = setupAdapter();
    try {
      const adapter = fx.makeAdapter();
      const type = (seconds: number) =>
        adapter.showTyping({ platformUserId: 'U/1', platformMsgId: 'M', seconds });
      expect([await type(60), await type(0)]).toEqual([{ ok: true }, { ok: true }]);
      const body = { msg_type: 6, msg_id: 'M' };
      expect(fx.requests.map((r) => [r.method, new URL(r.url).pathname, r.body])).toEqual([
        [
          'POST',
          '/v2/users/U%2F1/messages',
          { ...body, input_notify: { input_type: 1, input_second: 60 }, msg_seq: 1000 },
        ],
        [
          'POST',
          '/v2/users/U%2F1/messages',
          { ...body, input_notify: { input_type: 2 }, msg_seq: 1001 },
        ],
      ]);
      fx.respond.fn = () => json({ code: 40034005, message: 'expired' }, 400);
      expect(await type(60)).toEqual({ ok: false, code: 40034005, error: 'expired' });
    } finally {
      fx.handle.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('QqOfficialAdapter group info', () => {
  let fx: AdapterFixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-qq-'));
    fx = setupAdapter();
  });

  afterEach(() => {
    fx.handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('caches a whitelist denial for the whole account', async () => {
    fx.respond.fn = () => json({ code: 40012010, message: 'not whitelisted' }, 403);
    const adapter = fx.makeAdapter();
    expect(await adapter.fetchGroupInfo('GRP_A')).toMatchObject({ ok: false, denied: true });
    expect(await adapter.fetchGroupInfo('GRP_B')).toMatchObject({ ok: false, denied: true });
    expect(fx.requests).toHaveLength(1);

    fx.clock.setNow(fx.clock.now() + DEFAULT_SETTINGS.qq.groupInfoDeniedCacheSec * 1000);
    await adapter.fetchGroupInfo('GRP_B');
    expect(fx.requests).toHaveLength(2);
  });

  it('reads what the owner wrote about the group', async () => {
    fx.respond.fn = () =>
      json({
        group_name: '画画群',
        group_finger_memo: ' 每周五交作业 ',
        group_class_text: '',
        group_tags: ['绘画', ' '],
        group_member_num: 120,
      });
    expect(await fx.makeAdapter().fetchGroupInfo('GRP_A')).toMatchObject({
      ok: true,
      groupName: '画画群',
      description: '每周五交作业',
      category: undefined,
      tags: ['绘画'],
      memberNum: 120,
    });
  });

  it('reads which messages the group delivers to the bot', async () => {
    const adapter = fx.makeAdapter();
    const ask = (body: unknown, status = 200) => {
      fx.respond.fn = () => json(body, status);
      return adapter.fetchGroupReceiveScope('GRP/A');
    };
    expect(await ask({ recv_msg_setting: 'all', member_role: 'admin' })).toEqual({
      ok: true,
      scope: 'all',
    });
    expect(fx.requests.at(-1)?.url).toBe('https://api.bot.qq.com/v2/groups/GRP%2FA/bot_state');
    expect(await ask({ recv_msg_setting: 'only_mention' })).toEqual({ ok: true, scope: 'at_only' });
    expect(await ask({ recv_msg_setting: 'mention_and_context' })).toEqual({
      ok: true,
      scope: 'unclear',
    });
    expect(await ask({ code: 11293, message: '机器人非群成员' }, 400)).toEqual({
      ok: false,
      code: 11293,
      error: '机器人非群成员',
    });
    expect(await ask({})).toMatchObject({ ok: false });
  });

  it('reads the announcements, and says when QQ gives none to this bot', async () => {
    fx.respond.fn = () =>
      json({
        announces: [
          {
            type: 'announcement',
            content: '周五交作业',
            publish_time: '2026-12-18T20:00:00+08:00',
            pinned: true,
            publisher_name: '阿澄',
            images: ['https://a.example/1.jpg', 'http://a.example/2.jpg'],
          },
          { type: 'instruction', content: '先看群规', publish_time: '' },
        ],
        next_cursor: 'abc',
      });
    const adapter = fx.makeAdapter();
    expect(await adapter.fetchGroupAnnouncements('GRP/A', 5)).toEqual({
      ok: true,
      announcements: [
        {
          kind: 'announcement',
          text: '周五交作业',
          publishedAt: Date.parse('2026-12-18T12:00:00Z'),
          publisherName: '阿澄',
          pinned: true,
          images: ['https://a.example/1.jpg'],
        },
        {
          kind: 'instruction',
          text: '先看群规',
          publishedAt: null,
          publisherName: null,
          pinned: false,
          images: [],
        },
      ],
      hasMore: true,
    });
    expect(fx.requests.at(-1)?.url).toBe(
      'https://api.bot.qq.com/v2/groups/GRP%2FA/announces?limit=5',
    );
    fx.respond.fn = () => json({ code: 11253, message: 'not whitelisted' }, 403);
    expect(await adapter.fetchGroupAnnouncements('GRP_A', 5)).toMatchObject({
      ok: false,
      denied: true,
    });
    fx.respond.fn = () => json({ announces: 'x' });
    expect(await adapter.fetchGroupAnnouncements('GRP_A', 5)).toMatchObject({
      ok: false,
      denied: false,
    });
  });

  it('recalls a message, or says why QQ did not', async () => {
    const adapter = fx.makeAdapter();
    const recall = (chatType: 'group' | 'dm') =>
      adapter.recallMessage({ chatType, platformTargetId: 'T', platformMsgId: 'ROBOT/1==' });
    fx.respond.fn = () => new Response('', { status: 200 });
    expect(await recall('group')).toEqual({ ok: true });
    expect(await recall('dm')).toEqual({ ok: true });
    expect(fx.requests.map((r) => [r.method, r.url])).toEqual([
      ['DELETE', 'https://api.bot.qq.com/v2/groups/T/messages/ROBOT%2F1%3D%3D'],
      ['DELETE', 'https://api.bot.qq.com/v2/users/T/messages/ROBOT%2F1%3D%3D'],
    ]);
    const reasons = {
      40064004: 'too_late',
      40064009: 'already_recalled',
      40062003: 'no_permission',
      50065001: 'failed',
    };
    for (const [code, reason] of Object.entries(reasons)) {
      fx.respond.fn = () => json({ code: Number(code), message: 'refused' }, 400);
      expect(await recall('group')).toEqual({
        ok: false,
        reason,
        code: Number(code),
        error: 'refused',
      });
    }
    fx.respond.fn = () => {
      throw new TypeError('fetch failed');
    };
    expect(await recall('group')).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('limits each request, the one for the token included', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await fx.makeAdapter().fetchGroupInfo('GRP_A');
      const limit = DEFAULT_SETTINGS.qq.requestTimeoutSec * 1000;
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([limit, limit]);
    } finally {
      timeout.mockRestore();
    }
  });
});
