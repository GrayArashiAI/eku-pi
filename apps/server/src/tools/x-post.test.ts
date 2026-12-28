import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { parsePostId, XPostReader } from '../x/posts.js';
import { createXPostTool } from './x-post.js';

const NOW = Date.parse('2026-12-22T03:00:00Z');
const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };

let handle: DatabaseHandle;
let clock: VirtualClock;
let settings: AppSettingsService;

beforeEach(() => {
  handle = openDatabase(':memory:');
  clock = new VirtualClock(NOW);
  settings = new AppSettingsService(handle, clock);
});

afterEach(() => {
  handle.close();
});

const api = (id: string) => `https://api.fxtwitter.com/2/status/${id}`;
const link = (id: string) => `https://x.com/user/status/${id}`;

function post(id: string, o: Record<string, unknown> = {}) {
  return {
    type: 'status',
    id,
    text: `帖子 ${id}`,
    author: { name: '画师', screen_name: 'painter' },
    created_timestamp: Date.parse('2026-12-21T12:00:00Z') / 1000,
    ...o,
  };
}

const found = (status: Record<string, unknown>): FakeHopRoute => ({
  status: 200,
  headers: JSON_TYPE,
  body: JSON.stringify({ code: 200, status }),
});

function setup(routes: Record<string, FakeHopRoute>, opensMedia = true, address = '93.184.216.34') {
  const hop = new FakeHopClient(routes);
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'api.fxtwitter.com': [address] }),
    hop,
    clock,
  });
  let ended = 0;
  const tool = createXPostTool({
    reader: new XPostReader({ fetcher, settings, clock }),
    settings,
    opensMedia,
    time: {
      begin: (signal) => ({
        signal,
        deadline: clock.now() + 600_000,
        end: () => {
          ended += 1;
        },
      }),
    },
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const read = async (url: string) => {
    const res = await tool.execute('call_1', { url }, undefined, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  return { hop, read, ended: () => ended };
}

describe('parsePostId', () => {
  it('reads the id of a link to a post and of nothing else', () => {
    for (const url of [
      'https://x.com/user/status/2054190317',
      'https://twitter.com/user/status/2054190317?s=20',
      'http://mobile.twitter.com/user/statuses/2054190317/photo/1',
      'https://x.com/i/web/status/2054190317',
      'https://x.com/i/status/2054190317',
      'https://fxtwitter.com/user/status/2054190317',
      'x.com/user/status/2054190317',
    ]) {
      expect(parsePostId(url), url).toBe('2054190317');
    }
    for (const url of [
      'https://x.com/user',
      'https://x.com/user/status/',
      'https://x.com/user/status/12ab',
      'https://notx.com/user/status/2054190317',
      'https://a.example/?u=https://x.com/user/status/2054190317',
    ]) {
      expect(parsePostId(url), url).toBeNull();
    }
  });
});

describe('x_post', () => {
  it('shows a post with its counts, pictures, poll and note', async () => {
    const { hop, read, ended } = setup({
      [api('10')]: found(
        post('10', {
          replies: 3,
          reposts: 0,
          likes: 12_345,
          views: null,
          possibly_sensitive: true,
          media: {
            all: [
              { type: 'photo', url: 'https://pbs.example/1.jpg', altText: '一只\n猫' },
              {
                type: 'video',
                url: 'https://video.example/1.mp4',
                thumbnail_url: 'https://pbs.example/t.jpg',
                duration: 12.4,
              },
              { type: 'gif', url: 'https://video.example/2.mp4', thumbnail_url: 'http://a/t.jpg' },
              { type: 'hologram' },
            ],
          },
          poll: {
            choices: [
              { label: '猫', percentage: 60 },
              { label: '狗', percentage: 40 },
            ],
            total_votes: 20,
            ends_at: '2026-12-22T02:00:00Z',
            time_left_en: 'Final results',
          },
          community_note: { text: '图是旧的。' },
        }),
      ),
    });
    expect(await read(`${link('10')}?s=20`)).toEqual({
      text: [
        '作者：画师（@painter）',
        '时间：2026-12-21 20:00',
        '回复 3 · 转发 0 · 喜欢 1.2万',
        '作者标了敏感内容。',
        '正文：',
        '帖子 10',
        '投票（20 票，已结束）：',
        '- 猫 60%',
        '- 狗 40%',
        '附带：',
        '- 图片，说明：一只 猫，https://pbs.example/1.jpg',
        '- 视频，12 秒，封面 https://pbs.example/t.jpg，视频文件 https://video.example/1.mp4',
        '- 动图，视频文件 https://video.example/2.mp4',
        '社区笔记：图是旧的。',
      ].join('\n'),
      isError: false,
    });
    expect(hop.exchanges[0]?.request.headers['user-agent']).toBe(settings.get().fetchUrl.userAgent);
    expect(ended()).toBe(1);
  });

  it('gives the best MP4 of a video that fits the size limit', async () => {
    const mp4 = (name: string, bitrate: number) => ({
      url: `https://video.example/${name}.mp4`,
      container: 'mp4',
      bitrate,
    });
    const video = {
      type: 'video',
      url: 'https://video.example/best.mp4',
      duration: 100,
      formats: [
        { url: 'https://video.example/list.m3u8', container: 'm3u8' },
        mp4('small', 632_000),
        mp4('middle', 2_176_000),
        mp4('best', 10_368_000),
      ],
    };
    const { read } = setup({ [api('10')]: found(post('10', { media: { all: [video] } })) });
    const chosen = async (videoMaxBytes: number) => {
      const current = settings.get();
      settings.override({ ...current, fetchUrl: { ...current.fetchUrl, videoMaxBytes } });
      return /视频文件 https:\/\/video\.example\/(\w+)\.mp4/.exec(
        (await read(link('10'))).text,
      )?.[1];
    };
    // At 100 s the three are about 130, 27 and 8 MB.
    expect(await chosen(50_000_000)).toBe('middle');
    expect(await chosen(20_000_000)).toBe('small');
    expect(await chosen(1_000_000)).toBe('small');
  });

  it('leaves the media URLs out where none can be opened', async () => {
    const { read } = setup(
      {
        [api('10')]: found(
          post('10', {
            text: '',
            media: { all: [{ type: 'photo', url: 'https://pbs.example/1.jpg' }] },
          }),
        ),
      },
      false,
    );
    const { text } = await read(link('10'));
    expect(text).toContain('（没有文字）\n附带：\n- 图片');
    expect(text).not.toContain('pbs.example');
  });

  it('shows the post it answers and the one it quotes, a deleted one as gone', async () => {
    const { hop, read } = setup({
      [api('20')]: found(
        post('20', {
          quote: post('5', { text: '被引用的' }),
          replying_to: { screen_name: 'other', status: '6' },
        }),
      ),
      [api('6')]: found(post('6', { text: '原帖' })),
      [api('30')]: found(
        post('30', {
          quote: { type: 'tombstone', id: '7', author: { screen_name: 'x' }, reason: 'deleted' },
          replying_to: { screen_name: 'other', status: '8' },
        }),
      ),
      [api('8')]: {
        status: 404,
        headers: JSON_TYPE,
        body: JSON.stringify({ code: 404, status: null }),
      },
    });
    const full = (await read(link('20'))).text;
    expect(full).toContain('\n\n它引用的帖子：\n作者：画师（@painter）\n');
    expect(full).toContain('正文：\n被引用的');
    expect(full).toContain('\n\n它回复的帖子（@other）：\n作者：画师（@painter）\n');
    expect(full).toContain('正文：\n原帖');
    expect(hop.urls).toEqual([api('20'), api('6')]);

    const { text } = await read(link('30'));
    expect(text).toContain('它引用的帖子：\n已经看不到了。');
    expect(text).toContain('它回复的帖子（@other）：\n没能读出来。');
  });

  it('gives the text of an article, cut like a page', async () => {
    settings.override({
      ...settings.get(),
      fetchUrl: { ...settings.get().fetchUrl, pageChars: 500 },
    });
    const { read } = setup({
      [api('40')]: found(
        post('40', {
          text: 'https://t.co/abc',
          article: {
            title: '长文标题',
            content: { blocks: [{ text: '第一段' }, { text: ' ' }, { text: '字'.repeat(600) }] },
          },
        }),
      ),
    });
    const { text } = await read(link('40'));
    expect(text).toContain('长文：\n长文标题\n第一段\n字');
    expect(text.endsWith('字…')).toBe(true);
    expect(text).not.toContain('t.co');
  });

  it('says why a post could not be read', async () => {
    const answer = (status: number, body: string): FakeHopRoute => ({
      status,
      headers: JSON_TYPE,
      body,
    });
    const { read } = setup({
      [api('1')]: answer(404, '{"code":404,"status":null}'),
      [api('2')]: answer(401, '{"code":401,"status":null}'),
      [api('3')]: answer(500, ''),
      [api('4')]: answer(200, 'not json'),
      [api('5')]: answer(200, '{"code":200,"status":{"id":5}}'),
    });
    const failed = '这次没能读出帖子。';
    const texts: Record<string, string> = {
      1: '找不到这个帖子：可能已删除，或者网址不对。',
      2: '这个帖子的作者设了私密，看不了。',
      3: failed,
      4: failed,
      5: failed,
    };
    for (const [id, text] of Object.entries(texts)) {
      expect(await read(link(id))).toEqual({ text, isError: true });
    }
    const proxied = await setup({}, true, '198.18.0.7').read(link('1'));
    expect(proxied.isError).toBe(true);
    expect(proxied.text).toContain('fake-ip');
    expect(await read('https://x.com/user')).toEqual({
      text: '没认出帖子，要 https://x.com/用户名/status/数字 这样的网址。',
      isError: true,
    });
  });
});
