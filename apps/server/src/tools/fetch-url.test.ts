import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import type { OpenedMedia } from '../media/opened-media.js';
import { PageReader } from '../net/page-reader.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import {
  FakeHopClient,
  type FakeHopRoute,
  FakeResolver,
  NO_BROWSER,
} from '../test-harness/fake-net.js';
import { silentLogger } from '../test-harness/session-world.js';
import { ToolBudgetExhaustedError, type ToolTime } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createFetchUrlTool } from './fetch-url.js';

const PUBLIC = '93.184.215.14';
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const page = (text: string, title = '标题') =>
  `<html><head><title>${title}</title></head><body><p>${text}</p></body></html>`;

let handle: DatabaseHandle;
let clock: VirtualClock;
let settings: AppSettingsService;

beforeEach(() => {
  handle = openDatabase(':memory:');
  clock = new VirtualClock();
  settings = new AppSettingsService(handle, clock);
});

afterEach(() => {
  handle.close();
});

function setFetchUrl(patch: Partial<RuntimeSettings['fetchUrl']>): void {
  settings.override({
    ...DEFAULT_SETTINGS,
    fetchUrl: { ...DEFAULT_SETTINGS.fetchUrl, ...patch },
  });
}

/** Spans with the whole budget left; `ended` counts the ends. */
function openTime() {
  const time = { begun: 0, ended: 0 } as { begun: number; ended: number } & ToolTime;
  time.begin = (signal) => {
    time.begun += 1;
    return {
      signal,
      deadline: clock.now() + 600_000,
      end: () => {
        time.ended += 1;
      },
    };
  };
  return time;
}

function setup(
  routes: Record<string, FakeHopRoute>,
  opts: {
    bilibiliTools?: boolean;
    xPostTool?: boolean;
    douyinTool?: boolean;
    /** Present where pictures and videos can be opened. */
    open?: OpenedMedia['open'];
    time?: ToolTime;
    dns?: Record<string, string[] | Error>;
  } = {},
) {
  const hop = new FakeHopClient(routes);
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'a.example': [PUBLIC], ...opts.dns }),
    hop,
    clock,
  });
  const time = openTime();
  const tool = createFetchUrlTool({
    reader: new PageReader({
      fetcher,
      browser: NO_BROWSER,
      settings,
      clock,
      logger: silentLogger,
    }),
    settings,
    bilibiliTools: opts.bilibiliTools ?? false,
    xPostTool: opts.xPostTool ?? false,
    douyinTool: opts.douyinTool ?? false,
    media: opts.open ? { opener: { open: opts.open }, entityId: 'ent_1' } : null,
    time: opts.time ?? time,
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const read = async (url: string, offset?: number) => {
    const res = await tool.execute(
      'call_1',
      offset === undefined ? { url } : { url, offset },
      undefined,
      undefined,
      {} as ToolCtx,
    );
    const [block] = res.content;
    if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  return { hop, time, read };
}

describe('fetch_url', () => {
  const text = `${'甲'.repeat(500)}${'乙'.repeat(500)}${'丙'.repeat(200)}`;

  it('pages through a long text from the cache, with the next offset at each end', async () => {
    setFetchUrl({ pageChars: 500 });
    const { hop, time, read } = setup({
      'https://a.example/long': { status: 200, headers: HTML, body: page(text) },
    });

    expect(await read('https://a.example/long')).toEqual({
      text: [
        '标题：标题',
        '网址：https://a.example/long',
        '正文（第 1–500 字，共 1200 字）：',
        '甲'.repeat(500),
        '（还有 700 字，用 offset=500 读下一段。）',
      ].join('\n'),
      isError: false,
    });
    expect((await read('https://a.example/long', 500)).text).toBe(
      [
        '标题：标题',
        '网址：https://a.example/long',
        '正文（第 501–1000 字，共 1200 字）：',
        '乙'.repeat(500),
        '（还有 200 字，用 offset=1000 读下一段。）',
      ].join('\n'),
    );
    expect((await read('https://a.example/long', 1000)).text).toBe(
      [
        '标题：标题',
        '网址：https://a.example/long',
        '正文（第 1001–1200 字，共 1200 字）：',
        '丙'.repeat(200),
      ].join('\n'),
    );
    expect(await read('https://a.example/long', 1200)).toEqual({
      text: 'offset 超过了正文长度（共 1200 字）。',
      isError: true,
    });
    expect(await read('https://a.example/long', 5000)).toEqual({
      text: 'offset 超过了正文长度（共 1200 字）。',
      isError: true,
    });
    // One request: every later page came from the cache.
    expect(hop.urls).toEqual(['https://a.example/long']);
    expect(time.begun).toBe(5);
    expect(time.ended).toBe(5);
  });

  it('opens a picture or an MP4 where that works, and refuses it elsewhere', async () => {
    const url = 'https://a.example/a.png';
    const video = 'https://a.example/a.mp4';
    const file = (type: string) => ({ status: 200, headers: { 'content-type': type }, body: 'x' });
    const routes = {
      [url]: file('image/png'),
      [video]: file('video/mp4'),
      'https://a.example/a.zip': file('application/zip'),
    };
    const opens: Array<[url: string, kind: string, entityId: string]> = [];
    let answer: Awaited<ReturnType<OpenedMedia['open']>> = {
      ok: true,
      contentId: 'abcdef01',
      line: '[图片 #abcdef01 照片：湖边的猫]',
    };
    const open: OpenedMedia['open'] = async (link, kind, entityId) => {
      opens.push([link, kind, entityId]);
      return answer;
    };
    const { read, time } = setup(routes, { open });
    expect(await read(url)).toEqual({ text: '[图片 #abcdef01 照片：湖边的猫]', isError: false });
    expect(opens).toEqual([[url, 'image', 'ent_1']]);
    expect([time.begun, time.ended]).toEqual([1, 1]);
    for (const [failure, text] of [
      [{ reason: 'too_large' }, '图片太大，没有打开。'],
      [{ reason: 'not_media' }, '这个网址给的不是能打开的图片。'],
      [{ reason: 'http_status', detail: { status: 403 } }, '图片网址返回了错误 403。'],
    ] as const) {
      answer = { ok: false, ...failure };
      expect(await read(url)).toEqual({ text, isError: true });
    }
    answer = { ok: false, reason: 'too_large' };
    expect(await read(video)).toEqual({ text: '视频太大，没有打开。', isError: true });
    expect(opens.at(-1)).toEqual([video, 'video', 'ent_1']);
    const opened = opens.length;
    expect((await read('https://a.example/a.zip')).isError).toBe(true);
    expect(opens).toHaveLength(opened);
    expect((await setup(routes).read(url)).isError).toBe(true);
  });

  it('lists the pictures of a page on its first slice only', async () => {
    setFetchUrl({ pageChars: 500, pagePictures: 1 });
    const html = `<html><body><p>${'甲'.repeat(600)}</p><img src="/1.jpg" alt="冰面"><img src="/2.jpg" alt="湖"></body></html>`;
    const routes = { 'https://a.example/1': { status: 200, headers: HTML, body: html } };
    const open: OpenedMedia['open'] = () => Promise.reject(new Error('Nothing is opened here'));
    const { read } = setup(routes, { open });
    expect((await read('https://a.example/1')).text).toMatch(
      /读下一段。）\n网页里的图片：\n- 冰面 https:\/\/a\.example\/1\.jpg$/,
    );
    expect((await read('https://a.example/1', 500)).text).not.toContain('网页里的图片');
    expect((await setup(routes).read('https://a.example/1')).text).not.toContain('网页里的图片');
  });

  it('points links to posts on X to the tool that reads them', async () => {
    const post = 'https://x.com/user/status/2054190317';
    const { hop, read } = setup(
      {
        'https://a.example/t': { status: 302, headers: { location: 'https://a.example/p' } },
        'https://a.example/p': { status: 200, headers: HTML, body: page('文字') },
      },
      { xPostTool: true },
    );
    expect(await read(post)).toEqual({ text: 'X 帖子用 x_post 看。', isError: true });
    expect(hop.urls).toEqual([]);
    expect((await read('https://a.example/t')).isError).toBe(false);
  });

  it('points links to Douyin to the tool that reads them, also after a redirect', async () => {
    const video = 'https://www.douyin.com/video/7000000000000000001';
    const { hop, read } = setup(
      {
        'https://a.example/t': { status: 302, headers: { location: video } },
        [video]: { status: 200, headers: HTML, body: page('文字') },
      },
      { douyinTool: true, dns: { 'www.douyin.com': [PUBLIC] } },
    );
    const pointed = { text: '抖音用 douyin_post 看。', isError: true };
    expect(await read(video)).toEqual(pointed);
    expect(await read('https://v.douyin.com/iAbC_-12/')).toEqual(pointed);
    expect(hop.urls).toEqual([]);
    expect(await read('https://a.example/t')).toEqual(pointed);
  });

  it('never splits a surrogate pair at the end of a page', async () => {
    setFetchUrl({ pageChars: 500 });
    const emoji = `${'甲'.repeat(499)}😀${'乙'.repeat(100)}`;
    const { read } = setup({
      'https://a.example/emoji': { status: 200, headers: HTML, body: page(emoji) },
    });
    const first = await read('https://a.example/emoji');
    expect(first.text).toContain('正文（第 1–499 字，共 601 字）：');
    expect(first.text).toContain('（还有 102 字，用 offset=499 读下一段。）');
    const second = await read('https://a.example/emoji', 499);
    expect(second.text).toContain(`正文（第 500–601 字，共 601 字）：\n😀${'乙'.repeat(100)}`);
  });

  it('marks a page without a title and one cut at maxBytes', async () => {
    setFetchUrl({ maxBytes: 10_000 });
    const long = `<html><body><p>${'字'.repeat(5000)}</p></body></html>`;
    const { read } = setup({
      'https://a.example/big': { status: 200, headers: HTML, body: long },
      'https://a.example/plain': {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: '短文',
      },
    });
    const big = await read('https://a.example/big');
    expect(big.isError).toBe(false);
    expect(big.text.startsWith('标题：（没有标题）\n')).toBe(true);
    expect(big.text.endsWith('\n（网页太大，只读了前面一部分。）')).toBe(true);
    expect((await read('https://a.example/plain')).text).toBe(
      [
        '标题：（没有标题）',
        '网址：https://a.example/plain',
        '正文（第 1–2 字，共 2 字）：',
        '短文',
      ].join('\n'),
    );
  });

  it('requests the page again once the cache expired or evicted it', async () => {
    setFetchUrl({ cacheSec: 60, cacheEntries: 1 });
    const { hop, read } = setup({
      'https://a.example/1': { status: 200, headers: HTML, body: page('第一页') },
      'https://a.example/2': { status: 200, headers: HTML, body: page('第二页') },
    });
    await read('https://a.example/1');
    await read('https://a.example/1');
    expect(hop.urls).toEqual(['https://a.example/1']);
    await clock.advanceBy(60_000);
    await read('https://a.example/1');
    expect(hop.urls).toEqual(['https://a.example/1', 'https://a.example/1']);
    // One entry: the second page evicts the first.
    await read('https://a.example/2');
    await read('https://a.example/1');
    expect(hop.urls).toEqual([
      'https://a.example/1',
      'https://a.example/1',
      'https://a.example/2',
      'https://a.example/1',
    ]);
  });

  it('points Bilibili pages to bilibili_video only when that tool is there', async () => {
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
    expect(await setup({}, { bilibiliTools: true }).read(url)).toEqual({
      text: 'B 站视频用 bilibili_video 查。',
      isError: true,
    });
    expect(await setup({}).read(url)).toEqual({ text: 'B 站的网页打不开。', isError: true });
  });

  it('describes every failure in words', async () => {
    setFetchUrl({ maxRedirects: 1 });
    const { read } = setup(
      {
        'https://a.example/refused': { status: 200, connectError: true },
        'https://a.example/r1': { status: 302, headers: { location: '/r2' } },
        'https://a.example/r2': { status: 302, headers: { location: '/r3' } },
        'https://a.example/missing': { status: 404 },
        'https://a.example/picture': { status: 200, headers: { 'content-type': 'image/png' } },
        'https://a.example/untyped': { status: 200, body: 'x' },
        'https://a.example/charset': {
          status: 200,
          headers: { 'content-type': 'text/html; charset=x-unknown-label' },
          body: page('内容'),
        },
        'https://a.example/blank': { status: 200, headers: HTML, body: page('', '') },
      },
      { dns: { 'nowhere.example': new Error('ENOTFOUND'), 'fake.example': ['198.18.0.42'] } },
    );
    const cases: Array<[string, string]> = [
      ['not a url', '网址格式不对。'],
      ['ftp://a.example/file', '只能打开 http 和 https 网址。'],
      ['https://user:pw@a.example/', '网址里不能带用户名和密码。'],
      ['https://a.example:8443/', '不能打开这个端口。'],
      ['http://127.0.0.1/', '这个网址指向内网或本机，不能打开。'],
      ['http://localhost/', '这个网址指向内网或本机，不能打开。'],
      ['https://nowhere.example/', '找不到这个网站。'],
      [
        'https://fake.example/',
        '打不开：主机的代理用了 fake-ip，所有网址都解析到 198.18 开头的假地址。需要管理员改成 redir-host，或者让这台主机不走 fake-ip。',
      ],
      ['https://a.example/refused', '连不上这个网站。'],
      ['https://a.example/r1', '跳转次数太多，没有打开。'],
      ['https://a.example/missing', '网页返回了错误 404。'],
      ['https://a.example/picture', '这是 image/png 文件，不是网页，读不了。'],
      ['https://a.example/untyped', '这是未知类型的文件，不是网页，读不了。'],
      ['https://a.example/charset', '网页的编码读不了。'],
      ['https://a.example/blank', '网页里没有读到文字。'],
    ];
    for (const [url, expected] of cases) {
      expect(await read(url), url).toEqual({ text: expected, isError: true });
    }
  });

  it('reports a page that does not answer in time', async () => {
    setFetchUrl({ timeoutSec: 5 });
    const { read } = setup({ 'https://a.example/slow': { status: 200, hang: true } });
    const reading = read('https://a.example/slow');
    await clock.advanceBy(5000);
    expect(await reading).toEqual({ text: '网页太久没响应。', isError: true });
  });

  it('reads nothing once the turn has no time left for tools', async () => {
    const time: ToolTime = {
      begin: () => {
        throw new ToolBudgetExhaustedError('used up');
      },
    };
    const { hop, read } = setup(
      { 'https://a.example/1': { status: 200, headers: HTML, body: page('第一页') } },
      { time },
    );
    expect(await read('https://a.example/1')).toEqual({
      text: '这一轮查资料的时间已经用完，这次没有执行。',
      isError: true,
    });
    expect(hop.urls).toEqual([]);
  });
});
