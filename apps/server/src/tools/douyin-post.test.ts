import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import type { ChaptersResult } from '../douyin/chapters.js';
import { DouyinPostReader } from '../douyin/posts.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import { ToolBudgetExhaustedError } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createDouyinPostTool } from './douyin-post.js';

const NOW = Date.parse('2026-12-31T03:00:00Z');
const PUBLIC = '93.184.216.34';
const ID = '7000000000000000001';
const LINK = `https://www.douyin.com/video/${ID}`;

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

const share = (id: string) => `https://www.iesdouyin.com/share/video/${id}/`;

/** The four addresses of a picture; the JPEG is the last. */
const picture = (name: string) => ({
  url_list: [
    `https://p1.example/${name}.webp`,
    `https://p2.example/${name}.webp`,
    `https://p1.example/${name}.jpeg`,
  ],
});

function item(o: Record<string, unknown> = {}) {
  return {
    aweme_id: ID,
    desc: '猫\n#猫',
    create_time: Date.parse('2026-12-30T12:00:00Z') / 1000,
    author: { nickname: '甲' },
    statistics: { digg_count: 301_000, comment_count: 12, collect_count: 0, share_count: 3 },
    risk_infos: { warn: false, content: '' },
    images: null,
    video: {
      duration: 75_367,
      cover: picture('cover'),
      play_addr: { url_list: ['https://play.example/?video_id=v1&ratio=720p'] },
    },
    ...o,
  };
}

const html = (body: string): FakeHopRoute => ({
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  body,
});

const sharePage = (items: unknown[], route = 'video_(id)/page') =>
  html(
    `<html><script>window._ROUTER_DATA = ${JSON.stringify({
      loaderData: { video_layout: null, [route]: { videoInfoRes: { item_list: items } } },
      errors: null,
    }).replaceAll('</', '\\u003C/')}</script><script>var a = {};</script></html>`,
  );

function setup(
  routes: Record<string, FakeHopRoute>,
  o: { opensMedia?: boolean; chapters?: ChaptersResult; address?: string; spent?: boolean } = {},
) {
  const hop = new FakeHopClient(routes);
  const address = [o.address ?? PUBLIC];
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'www.iesdouyin.com': address, 'v.douyin.com': address }),
    hop,
    clock,
  });
  let ended = 0;
  const chaptersOf: string[] = [];
  const { chapters = { ok: true, chapters: null } } = o;
  const tool = createDouyinPostTool({
    posts: new DouyinPostReader({ fetcher, settings, clock }),
    chapters: {
      read: async (id) => {
        chaptersOf.push(id);
        return chapters;
      },
    },
    settings,
    opensMedia: o.opensMedia ?? true,
    time: {
      begin: (signal) => {
        if (o.spent) throw new ToolBudgetExhaustedError();
        return {
          signal,
          deadline: clock.now() + 600_000,
          end: () => {
            ended += 1;
          },
        };
      },
    },
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const read = async (url = LINK) => {
    const res = await tool.execute('call_1', { url }, undefined, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  return { hop, tool, read, chaptersOf, ended: () => ended };
}

describe('douyin_post', () => {
  it('shows a video with its counts, its chapters and what fetch_url opens', async () => {
    const { hop, read, chaptersOf, ended } = setup(
      { [share(ID)]: sharePage([item({ risk_infos: { content: '作者声明：内容由 AI 生成' } })]) },
      {
        chapters: {
          ok: true,
          chapters: {
            abstract: '讲怎么养猫。',
            chapters: [
              { atSec: 0, title: '引言', detail: '', points: [] },
              { atSec: 41, title: '喂食', detail: '一天两次', points: ['猫粮：看成分'] },
              { atSec: null, title: '总结', detail: '', points: [] },
            ],
          },
        },
      },
    );
    expect(await read()).toEqual({
      text: [
        '作者：甲',
        '时间：2026-12-30 20:00',
        '视频，时长 1:15',
        '赞 30.1万 · 评论 12 · 收藏 0 · 转发 3',
        '作者声明：内容由 AI 生成',
        '文案：',
        '猫',
        '#猫',
        '章节要点：',
        '讲怎么养猫。',
        '- 0:00 引言',
        '- 0:41 喂食：一天两次',
        '  - 猫粮：看成分',
        '- 总结',
        '封面：https://p1.example/cover.jpeg',
        '视频文件：https://play.example/?video_id=v1&ratio=720p',
      ].join('\n'),
      isError: false,
    });
    expect(chaptersOf).toEqual([ID]);
    // The desktop page, which other browsers get, says nothing without its scripts.
    expect(hop.exchanges[0]?.request.headers['user-agent']).toMatch(/Mobile.*eku-pi/);
    expect(ended()).toBe(1);
  });

  it('lists the pictures of a picture post, up to nine, and asks for no chapters', async () => {
    const images = Array.from({ length: 11 }, (_, i) => picture(`${i + 1}`));
    const { read, chaptersOf } = setup(
      { [share(ID)]: sharePage([item({ images })], 'note_(id)/page') },
      { chapters: { ok: false } },
    );
    const { text } = await read(`https://www.douyin.com/note/${ID}`);
    expect(text).toContain('\n图文，11 张图\n');
    expect(text).toContain('\n图片：\n- https://p1.example/1.jpeg\n');
    expect(text.endsWith('- https://p1.example/9.jpeg\n（还有 2 张没有列出。）')).toBe(true);
    expect(text).not.toContain('视频文件');
    expect(chaptersOf).toEqual([]);
  });

  it('follows the short link of the copied text, and nothing it leads to but a post', async () => {
    const to = (location: string): FakeHopRoute => ({ status: 302, headers: { location } });
    const { hop, read } = setup({
      'https://v.douyin.com/iAbC/': to(`https://www.iesdouyin.com/share/video/${ID}/?region=CN`),
      'https://v.douyin.com/iUser/': to('https://www.iesdouyin.com/share/user/1'),
      [share(ID)]: sharePage([item()]),
    });
    const copied = '3.07 复制打开抖音，看看【甲的作品】猫 https://v.douyin.com/iAbC/ rRX:/ 12/25';
    expect((await read(copied)).text).toContain('作者：甲');
    expect(hop.urls).toEqual(['https://v.douyin.com/iAbC/', share(ID)]);
    expect(await read('https://v.douyin.com/iUser/')).toEqual({
      text: '这个网址打开的不是抖音的视频或图文，也可能已经失效。',
      isError: true,
    });
    expect(hop.urls).toHaveLength(3);
  });

  it('says that she has not seen the video where nothing shows what is in it', async () => {
    const routes = { [share(ID)]: sharePage([item({ desc: '' })]) };
    const unseen = '（只读到这些，没有看到视频里的内容。）';
    const without = await setup(routes, { opensMedia: false }).read();
    expect(without.text.endsWith(`\n（没有文案）\n${unseen}`)).toBe(true);
    const failed = setup(routes, { opensMedia: false, chapters: { ok: false } });
    expect((await failed.read()).text).toContain(`（抖音的章节要点这次没读出来。）\n${unseen}`);
    const abstract = { abstract: '讲猫。', chapters: [] };
    const read = setup(routes, { opensMedia: false, chapters: { ok: true, chapters: abstract } });
    expect((await read.read()).text.endsWith('\n章节要点：\n讲猫。')).toBe(true);
    expect((await setup(routes).read()).text).not.toContain(unseen);
  });

  it('gives no file of a video too long to be looked at', async () => {
    const video = { ...item().video, duration: 181_000 };
    const { read } = setup({ [share(ID)]: sharePage([item({ video })]) });
    const { text } = await read();
    expect(text).toContain('封面：');
    expect(text.endsWith('（视频太长，画面看不了。）')).toBe(true);
  });

  it('shows what is there when most of it is missing', async () => {
    const { read } = setup({ [share(ID)]: sharePage([{ aweme_id: ID }]) });
    expect(await read()).toEqual({ text: '作者：（没有名字）\n（没有文案）', isError: false });
  });

  it('names fetch_url only where it opens pictures and videos', () => {
    const of = (opensMedia: boolean) => setup({}, { opensMedia }).tool.description;
    const post =
      '看抖音上的一个视频或图文：文案、作者、时间和点赞数，部分视频还有抖音整理的章节要点。';
    expect(of(true)).toBe(`${post}里面的图片和视频用 fetch_url 打开。`);
    expect(of(false)).toBe(post);
  });

  it('says why a post could not be read', async () => {
    const id = (n: number) => `700000000000000000${n}`;
    const { read } = setup({
      [share(id(1))]: sharePage([]),
      [share(id(2))]: html('<html></html>'),
      [share(id(3))]: html('<script>window._ROUTER_DATA = {"a": }</script>'),
      [share(id(4))]: sharePage([{ desc: '没有编号' }]),
      [share(id(5))]: { status: 500 },
      [share(id(6))]: { status: 200, hang: true },
    });
    const failed = '这次没能读出这个作品。';
    const texts = ['找不到这个作品：可能已删除、不公开，或者网址不对。', ...Array(4).fill(failed)];
    for (const [i, text] of texts.entries()) {
      const link = `https://www.douyin.com/video/${id(i + 1)}`;
      expect(await read(link), link).toEqual({ text, isError: true });
    }
    const slow = read(`https://www.douyin.com/video/${id(6)}`);
    await clock.advanceBy(settings.get().fetchUrl.timeoutSec * 1000);
    expect(await slow).toEqual({ text: '抖音太久没响应（超时）。', isError: true });
    expect((await setup({}, { address: '198.18.0.7' }).read()).text).toContain('fake-ip');
    expect((await setup({}, { spent: true }).read()).text).toContain('时间已经用完');
    expect(await read('https://www.douyin.com/user/1')).toEqual({
      text: '没认出抖音的网址，要 https://v.douyin.com/… 这样的分享网址，或者视频、图文的网址。',
      isError: true,
    });
  });
});
