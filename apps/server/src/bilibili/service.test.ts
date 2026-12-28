import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { AppSecretRepository } from '../db/app-secrets.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { UrlCacheRepository } from '../db/url-cache.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import {
  CWD,
  FakeProcessRunner,
  type FakeProcessScript,
  recordedRun,
  replay,
} from '../test-harness/fake-process.js';
import { createBilibiliTools } from '../tools/bilibili.js';
import { ToolDeadlineError, type ToolTime, type ToolTimeSlot } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { searchArgs } from './search.js';
import { BilibiliService, type BiliResult, type VideoInfo } from './service.js';
import { SessdataStore } from './sessdata.js';
import { srtToText } from './subtitles.js';
import { YtDlpRunner } from './yt-dlp.js';

const PUBLIC = '93.184.215.14';
const SESS_VALUE = 'f4k3s3ss%2C1767225600%2Cab*cd';
const PREFIX = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--encoding',
  'utf-8',
  '--sleep-requests',
  '0.5',
];
const COOKIES = ['--cookies', `${CWD}/cookies.txt`];
const VIDEO = 'https://www.bilibili.com/video/BV1FakeVidA1';

const infoArgs = (url: string) => [...PREFIX, '-J', '--no-playlist', '--skip-download', url];
const subtitleArgs = (url: string, login: boolean) => [
  ...PREFIX,
  ...(login ? COOKIES : []),
  '-J',
  '--no-playlist',
  '--skip-download',
  '--write-subs',
  '--sub-langs',
  'all,-danmaku',
  url,
];
const searchRun = (query: string, count: number) => [...PREFIX, ...searchArgs(query, count)];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

type Transcript = (info: VideoInfo) => BiliResult<string>;

function setup(
  opts: {
    scripts?: FakeProcessScript[];
    routes?: Record<string, FakeHopRoute>;
    sessdata?: 'valid' | 'expired';
    transcript?: Transcript;
    transcription?: boolean;
    webSearch?: boolean;
  } = {},
) {
  const handle: DatabaseHandle = openDatabase(':memory:');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-bili-root-'));
  cleanups.push(() => {
    handle.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const clock = new VirtualClock();
  const settings = new AppSettingsService(handle, clock);
  settings.override({ ...DEFAULT_SETTINGS, timeZone: 'Asia/Tokyo' });
  const alerts = new AlertRepository(handle);
  const logger = pino({ level: 'silent' });
  const sessdata = new SessdataStore({
    secrets: new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32))),
    alerts,
    clock,
    logger,
  });
  if (opts.sessdata) sessdata.set(SESS_VALUE);
  if (opts.sessdata === 'expired') sessdata.markExpired(clock.now());
  const proc = new FakeProcessRunner(clock, opts.scripts ?? []);
  const runner = new YtDlpRunner({
    binary: 'yt-dlp',
    run: proc.run,
    sessdata,
    settings,
    clock,
    logger,
    alerts,
    tmpRoot,
  });
  const resolver = new FakeResolver({ 'b23.tv': [PUBLIC], 'bili2233.cn': [PUBLIC] });
  const hop = new FakeHopClient(opts.routes ?? {});
  const transcribed: VideoInfo[] = [];
  const service = new BilibiliService({
    runner,
    fetcher: new SafeFetcher({ resolver, hop, clock }),
    cache: new UrlCacheRepository(handle),
    audio: {
      transcribe: async (info) => {
        transcribed.push(info);
        if (!opts.transcript) throw new Error('No transcript scripted');
        return opts.transcript(info);
      },
    },
    sessdata,
    settings,
    clock,
    logger,
  });
  const slot = (): ToolTimeSlot => ({
    signal: new AbortController().signal,
    deadline: clock.now() + 600_000,
  });
  const time: ToolTime = {
    begin: (signal) => ({ signal, deadline: clock.now() + 600_000, end: () => {} }),
  };
  const tools = createBilibiliTools({
    service,
    scope: { entityId: null, groupId: null, modelGroupId: 'mg1' },
    settings,
    subtitles: true,
    transcription: opts.transcription ?? false,
    webSearch: opts.webSearch ?? false,
    time,
    clock,
  });
  const call = async (name: string, params: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    type ToolCtx = Parameters<typeof tool.execute>[4];
    const res = await tool.execute('call_1', params as never, undefined, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
    return {
      text: block.text,
      isError: (res as { isError?: boolean }).isError ?? false,
      details: res.details,
    };
  };
  const setBilibili = (patch: Partial<RuntimeSettings['bilibili']>) =>
    settings.override({
      ...DEFAULT_SETTINGS,
      timeZone: 'Asia/Tokyo',
      bilibili: { ...DEFAULT_SETTINGS.bilibili, ...patch },
    });
  return {
    clock,
    alerts,
    sessdata,
    proc,
    hop,
    resolver,
    service,
    slot,
    call,
    setBilibili,
    transcribed,
  };
}

const VIDEO_TEXT = [
  '《【手工】用纸箱做一只会摆尾巴的猫》',
  'UP主：纸箱工坊',
  '发布：2025-12-06 14:46',
  '时长：12:34',
  '播放 12.3万｜点赞 9876｜评论 321',
  '网址：https://www.bilibili.com/video/BV1FakeVidA1',
  '简介：这期用纸箱和橡皮筋做一只会摆尾巴的猫。\n材料：纸箱、橡皮筋、胶水。',
].join('\n');

describe('bilibili_video', () => {
  it('shows a single-part video and serves it from the cache the second time', async () => {
    const t = setup({ scripts: [replay('video-single', infoArgs(VIDEO))] });
    expect(await t.call('bilibili_video', { video: 'BV1FakeVidA1' })).toEqual({
      text: VIDEO_TEXT,
      isError: false,
      details: { ok: true, id: 'BV1FakeVidA1', page: null },
    });
    expect((await t.call('bilibili_video', { video: VIDEO })).text).toBe(VIDEO_TEXT);
    expect(t.proc.calls).toHaveLength(1);
  });

  it('reads a part and a time point: the part names the run and the key, the time point only the answer', async () => {
    const t = setup({ scripts: [replay('video-p2', infoArgs(`${VIDEO}?p=2`))] });
    const res = await t.call('bilibili_video', {
      video: `${VIDEO}/?p=2&t=95.8&spm_id_from=333.1007&vd_source=0123abcd`,
    });
    expect(res.text).toBe(
      [
        '《【手工】用纸箱做一只会摆尾巴的猫 p02 上色和收尾》',
        'UP主：纸箱工坊',
        '发布：2025-12-06 14:46',
        '时长：1:02:05',
        '播放 12.3万｜点赞 9876｜评论 321',
        '网址：https://www.bilibili.com/video/BV1FakeVidA1?p=2&t=95',
        '分P：第 2 P',
        '时间点：1:35',
        '简介：这期用纸箱和橡皮筋做一只会摆尾巴的猫。\n材料：纸箱、橡皮筋、胶水。',
      ].join('\n'),
    );
    expect(res.details).toEqual({ ok: true, id: 'BV1FakeVidA1', page: 2 });
    // Another time point of the same part is the same cache entry.
    const again = await t.call('bilibili_video', { video: `${VIDEO}?p=2` });
    expect(again.text).toContain('网址：https://www.bilibili.com/video/BV1FakeVidA1?p=2\n');
    expect(again.text).not.toContain('时间点');
    expect(t.proc.calls).toHaveLength(1);
  });

  it('looks an av number up by that number, and keeps the BV id it learns', async () => {
    const t = setup({
      scripts: [replay('video-single', infoArgs('https://www.bilibili.com/video/av170001'))],
    });
    expect((await t.call('bilibili_video', { video: 'av170001' })).text).toBe(VIDEO_TEXT);
    expect((await t.call('bilibili_video', { video: 'av170001' })).text).toBe(VIDEO_TEXT);
    expect((await t.call('bilibili_video', { video: 'BV1FakeVidA1' })).text).toBe(VIDEO_TEXT);
    expect(t.proc.calls).toHaveLength(1);
  });

  it('cuts the description and drops lines without a value', async () => {
    const run = recordedRun('video-single');
    const stdout = {
      ...(run.stdout as Record<string, unknown>),
      uploader: null,
      view_count: null,
      comment_count: null,
      description: '一二三四五六七八九十',
    };
    const t = setup({
      scripts: [
        { args: infoArgs(VIDEO), stdout: JSON.stringify(stdout) },
        { args: infoArgs(`${VIDEO}?p=3`), stdout: JSON.stringify({ ...stdout, description: '' }) },
      ],
    });
    t.setBilibili({ descriptionMaxChars: 4 });
    expect((await t.call('bilibili_video', { video: VIDEO })).text).toBe(
      [
        '《【手工】用纸箱做一只会摆尾巴的猫》',
        '发布：2025-12-06 14:46',
        '时长：12:34',
        '点赞 9876',
        '网址：https://www.bilibili.com/video/BV1FakeVidA1',
        '简介：一二三四…',
      ].join('\n'),
    );
    expect((await t.call('bilibili_video', { video: `${VIDEO}?p=3` })).text).not.toContain('简介');
  });

  it('refuses what is not one video reference', async () => {
    const t = setup();
    for (const video of [
      ' BV1FakeVidA1',
      'BV1FakeVidA1 ',
      '看看 BV1FakeVidA1',
      `${VIDEO}?t=abc`,
      `${VIDEO}?p=0`,
      `${VIDEO}?p=1&p=2`,
      'https://space.bilibili.com/1',
      'BV1FakeVid',
      'https://b23.tv/BV1FakeVidA1?p=2&t=30',
      'https://b23.tv/AbC123x?share_source=qq',
    ]) {
      expect(await t.call('bilibili_video', { video }), video).toEqual({
        text: '没认出视频：要 BV 号、av 号、视频网址或 b23.tv 短链，前后不要有别的字。',
        isError: true,
        details: { ok: false, reason: 'invalid_ref' },
      });
    }
    expect(t.proc.calls).toHaveLength(0);
    expect(t.hop.urls).toEqual([]);
  });

  it('tells the agent what went wrong', async () => {
    const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
    const z9 = 'https://www.bilibili.com/video/BV1FakeVidZ9';
    const m1 = 'https://www.bilibili.com/video/BV1FakeVidM1';
    const t = setup({
      scripts: [
        replay('not-found', infoArgs(z9)),
        replay('members-only', infoArgs(m1)),
        { args: infoArgs(`${VIDEO}?p=4`), stdout: 'not json' },
        { args: infoArgs(`${VIDEO}?p=5`), spawnError: enoent },
        { args: infoArgs(`${VIDEO}?p=6`), hang: true },
        replay('blocked-412-http', infoArgs(VIDEO)),
      ],
    });
    const text = async (video: string) => (await t.call('bilibili_video', { video })).text;
    expect(await text(z9)).toBe('找不到这个视频：可能已删除，或者网址不对。');
    expect(await text(m1)).toBe('这个视频要大会员或充电才能看。');
    expect(await text(`${VIDEO}?p=4`)).toBe('出错了：yt-dlp 的输出格式和预期不一致');
    expect(await text(`${VIDEO}?p=5`)).toBe('B 站工具现在用不了。');
    const pending = text(`${VIDEO}?p=6`);
    await vi.waitFor(() => expect(t.proc.calls).toHaveLength(5));
    await t.clock.advanceBy(60_000);
    expect(await pending).toBe('B 站这次没响应（超时）。');
    expect(await text(VIDEO)).toBe('B 站拦截了这次请求（412）。先别再查 B 站，过一会儿再说。');
    expect(await text(VIDEO)).toBe('B 站刚拦截过请求，10 分钟内先别查 B 站。');
    await t.clock.advanceBy(9 * 60_000 + 1);
    expect(await text(VIDEO)).toBe('B 站刚拦截过请求，1 分钟内先别查 B 站。');
  });
});

describe('short links', () => {
  it('reads the redirect of a short link without requesting the video page, and caches it', async () => {
    const t = setup({
      routes: {
        'https://b23.tv/AbC123x': {
          status: 302,
          headers: {
            location: `${VIDEO}?p=2&t=95&share_source=copy_web&vd_source=0123abcd&spm_id_from=333`,
          },
        },
      },
      scripts: [replay('video-p2', infoArgs(`${VIDEO}?p=2`))],
    });
    const res = await t.call('bilibili_video', { video: 'https://b23.tv/AbC123x' });
    expect(res.text).toContain('网址：https://www.bilibili.com/video/BV1FakeVidA1?p=2&t=95\n');
    expect(res.text).toContain('时间点：1:35');
    expect(await t.service.resolve('b23.tv/AbC123x', t.slot())).toEqual({
      ok: true,
      value: { kind: 'video', bvid: 'BV1FakeVidA1', aid: null, page: 2, t: 95 },
    });
    expect(t.hop.urls).toEqual(['https://b23.tv/AbC123x']);
  });

  it('follows a short link to another short link, and never requests anything else', async () => {
    const t = setup({
      routes: {
        'https://bili2233.cn/Zz9': { status: 301, headers: { location: 'https://b23.tv/Yy8' } },
        'https://b23.tv/Yy8': { status: 302, headers: { location: `${VIDEO}/` } },
        'https://b23.tv/Read1': {
          status: 302,
          headers: { location: 'https://www.bilibili.com/read/cv123' },
        },
        'https://b23.tv/Space1': {
          status: 302,
          headers: { location: 'https://space.bilibili.com/1' },
        },
        'https://b23.tv/Page1': {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html></html>',
        },
      },
    });
    expect(await t.service.resolve('bili2233.cn/Zz9', t.slot())).toEqual({
      ok: true,
      value: { kind: 'video', bvid: 'BV1FakeVidA1', aid: null, page: null, t: null },
    });
    for (const link of ['b23.tv/Read1', 'https://b23.tv/Space1', 'b23.tv/Page1']) {
      expect(await t.call('bilibili_video', { video: link })).toEqual({
        text: '短链没能展开成视频网址。',
        isError: true,
        details: { ok: false, reason: 'short_link' },
      });
    }
    // A failed expansion is not cached.
    await t.service.resolve('b23.tv/Page1', t.slot());
    expect(t.hop.urls).toEqual([
      'https://bili2233.cn/Zz9',
      'https://b23.tv/Yy8',
      'https://b23.tv/Read1',
      'https://b23.tv/Space1',
      'https://b23.tv/Page1',
      'https://b23.tv/Page1',
    ]);
    expect(new Set(t.resolver.calls)).toEqual(new Set(['b23.tv', 'bili2233.cn']));
  });

  it('takes b23.tv/BV… as the video itself', async () => {
    const t = setup();
    expect(await t.service.resolve('https://b23.tv/BV1FakeVidA1', t.slot())).toEqual({
      ok: true,
      value: { kind: 'video', bvid: 'BV1FakeVidA1', aid: null, page: null, t: null },
    });
    expect(t.hop.urls).toEqual([]);
  });

  it('gives a timeout when the tool budget ends during the expansion', async () => {
    const t = setup({ routes: { 'https://b23.tv/Slow1': { status: 302, hang: true } } });
    const controller = new AbortController();
    const pending = t.service.resolve('b23.tv/Slow1', {
      signal: controller.signal,
      deadline: t.clock.now() + 600_000,
    });
    await vi.waitFor(() => expect(t.hop.urls).toHaveLength(1));
    controller.abort(new ToolDeadlineError('budget'));
    expect(await pending).toMatchObject({ ok: false, failure: 'timeout' });
  });
});

describe('bilibili_search', () => {
  it('pauses searches alone when Bilibili refuses one, and points to web_search', async () => {
    const t = setup({
      scripts: [
        replay('search-refused', searchRun('冬至 柚子汤', 5)),
        replay('video-single', infoArgs(VIDEO)),
      ],
      webSearch: true,
    });
    const search = async () => (await t.call('bilibili_search', { query: '冬至 柚子汤' })).text;
    expect(await search()).toBe(
      'B 站这会儿不让搜索。想找视频就用 web_search 搜，搜索词里带上「B站」。',
    );
    expect(await search()).toBe(
      'B 站刚拒绝过搜索，10 分钟内搜不了。想找视频就用 web_search 搜，搜索词里带上「B站」。',
    );
    expect((await t.call('bilibili_video', { video: VIDEO })).isError).toBe(false);
  });

  it('lists the entries, and searches without the stored login', async () => {
    const t = setup({
      sessdata: 'valid',
      scripts: [replay('search', searchRun('纸箱猫', 6))],
    });
    t.setBilibili({ searchResults: 6 });
    expect(await t.call('bilibili_search', { query: '纸箱猫' })).toEqual({
      text: [
        'B 站搜索「纸箱猫」：',
        '1. 《纸箱猫的一百种做法》｜UP主 纸箱工坊｜2025-11-25｜5:12｜播放 4.6万',
        'https://www.bilibili.com/video/BV1FakeVidB1',
        '2. 《给猫做一个纸箱城堡》｜UP主 喵喵手作｜2025-11-13｜1:06:40｜播放 9999',
        'https://www.bilibili.com/video/BV1FakeVidB2',
        '3. 《纸箱猫教程（全120集）》｜UP主 纸箱工坊｜2025-11-01｜10:00｜播放 3000',
        'https://www.bilibili.com/video/BV1FakeVidB3',
        '4. 《纸箱猫》',
        'https://www.bilibili.com/video/BV1FakeVidB4',
        '5. 《猫和纸箱》｜UP主 动物小知识｜2025-10-21｜1:35｜播放 123.5万',
        'https://www.bilibili.com/video/BV1FakeVidB5',
      ].join('\n'),
      isError: false,
      details: { ok: true, count: 5 },
    });
  });

  it('reads the page of a video it found, since a search entry has no description', async () => {
    const t = setup({
      scripts: [
        {
          args: searchRun('猫', 5),
          stdout: '{"entries":[{"id":"BV1FakeVidA1","title":"用纸箱做一只猫"}]}',
        },
        replay('video-single', infoArgs(VIDEO)),
      ],
    });
    await t.call('bilibili_search', { query: '猫' });
    expect((await t.call('bilibili_video', { video: 'BV1FakeVidA1' })).text).toContain('简介：');
  });

  it('says so when nothing was found', async () => {
    const t = setup({
      scripts: [{ args: searchRun('没有的东西', 5), stdout: '{"entries":[]}' }],
    });
    expect(await t.call('bilibili_search', { query: '没有的东西' })).toEqual({
      text: 'B 站没有搜到视频。',
      isError: true,
      details: { ok: false, reason: 'empty_search' },
    });
  });

  it('checks the query before anything runs', async () => {
    const t = setup();
    // spawn refuses a NUL in argv.
    for (const query of ['', ' 猫', '猫 ', '猫\n狗', '猫\u0000狗', '猫\t狗', '猫'.repeat(101)]) {
      expect(await t.call('bilibili_search', { query }), query).toEqual({
        text: '搜索词不能为空，不能换行，不能有控制字符，首尾不能有空格，最多 100 个字。',
        isError: true,
        details: { ok: false, reason: 'query' },
      });
    }
    expect(t.proc.calls).toHaveLength(0);
  });
});

describe('bilibili_subtitles', () => {
  it("prefers the uploader's Chinese track to the AI one, and serves it from the cache", async () => {
    const t = setup({ scripts: [replay('subtitles-uploader', subtitleArgs(VIDEO, false))] });
    expect(await t.call('bilibili_subtitles', { video: 'BV1FakeVidA1' })).toEqual({
      text: [
        '《【手工】用纸箱做一只会摆尾巴的猫》的字幕（UP 主上传，zh-CN）：',
        '大家好，今天做一只纸箱猫\n先把纸箱剪成两块\n然后用橡皮筋 把两块连起来',
      ].join('\n'),
      isError: false,
      details: {
        ok: true,
        id: 'BV1FakeVidA1',
        page: null,
        source: 'uploader',
        fallbackReason: null,
        offset: 0,
        end: 35,
        total: 35,
      },
    });
    await t.call('bilibili_subtitles', { video: 'BV1FakeVidA1' });
    // The subtitle run wrote the video's info too.
    await t.call('bilibili_video', { video: 'BV1FakeVidA1' });
    expect(t.proc.calls).toHaveLength(1);
  });

  it('takes the AI track when it is the only one, and an English uploader track', async () => {
    const e1 = 'https://www.bilibili.com/video/BV1FakeVidE1';
    const t = setup({
      scripts: [
        replay('subtitles-ai', subtitleArgs(VIDEO, false)),
        replay('subtitles-en', subtitleArgs(e1, false)),
      ],
    });
    expect((await t.call('bilibili_subtitles', { video: VIDEO })).text).toBe(
      '《【手工】用纸箱做一只会摆尾巴的猫》的字幕（B 站 AI 生成，可能有错字）：\n大家好今天做一只纸箱猫\n先把纸箱剪成两快',
    );
    expect((await t.call('bilibili_subtitles', { video: e1 })).text).toBe(
      '《Cardboard cat in five minutes》的字幕（UP 主上传，en-US）：\nToday we make a cardboard cat.\nCut the box in two.',
    );
  });

  it('pages a long text with exact offsets', async () => {
    const run = recordedRun('subtitles-uploader');
    const stdout = run.stdout as { subtitles: Record<string, unknown> };
    // 30 cues of 999 characters, numbered so none repeats: 29 970 characters with line breaks.
    const cues = Array.from(
      { length: 30 },
      (_, i) => `${String(i).padStart(2, '0')}${'字'.repeat(997)}`,
    );
    const srt = cues
      .map((cue, i) => `${i + 1}\n00:00:0${i % 10},000 --> 00:00:0${i % 10},500\n${cue}\n`)
      .join('\n');
    const t = setup({
      scripts: [
        {
          args: subtitleArgs(VIDEO, false),
          stdout: JSON.stringify({
            ...stdout,
            subtitles: { ...stdout.subtitles, 'zh-CN': [{ ext: 'srt', data: srt }] },
          }),
        },
      ],
    });
    const text = cues.join('\n');
    expect(text.length).toBe(29_999);
    const header = '《【手工】用纸箱做一只会摆尾巴的猫》的字幕（UP 主上传，zh-CN）：';

    expect((await t.call('bilibili_subtitles', { video: VIDEO })).text).toBe(
      [
        header,
        text.slice(0, 15_000),
        '（第 1–15000 字，共 29999 字。还有 14999 字，用 offset=15000 读下一段。）',
      ].join('\n'),
    );
    expect((await t.call('bilibili_subtitles', { video: VIDEO, offset: 15_000 })).text).toBe(
      [header, text.slice(15_000)].join('\n'),
    );
    expect(await t.call('bilibili_subtitles', { video: VIDEO, offset: 29_999 })).toEqual({
      text: 'offset 超过了总字数（共 29999 字）。',
      isError: true,
      details: { ok: false, reason: 'offset' },
    });
    expect(t.proc.calls).toHaveLength(1);
  });

  it('marks a refused login expired once, and tells a missing login apart', async () => {
    const t = setup({
      sessdata: 'valid',
      scripts: [
        replay('subtitles-login', subtitleArgs(VIDEO, true)),
        replay('subtitles-login', subtitleArgs(`${VIDEO}?p=2`, false)),
      ],
    });
    expect(await t.call('bilibili_subtitles', { video: VIDEO })).toEqual({
      text: 'B 站登录已失效，取不到字幕，要等主人换新的登录信息。',
      isError: true,
      details: { ok: false, reason: 'login_expired' },
    });
    expect(t.sessdata.current().state).toBe('expired');
    // With the value marked expired, no cookie goes out and the answer stays the same.
    expect((await t.call('bilibili_subtitles', { video: `${VIDEO}?p=2` })).details).toEqual({
      ok: false,
      reason: 'login_expired',
    });
    expect(t.alerts.list().map((a) => a.code)).toEqual(['BILIBILI_LOGIN_EXPIRED']);

    const none = setup({ scripts: [replay('subtitles-login', subtitleArgs(VIDEO, false))] });
    expect(await none.call('bilibili_subtitles', { video: VIDEO })).toEqual({
      text: '这个视频的字幕要登录才能取，但没有配置 B 站登录。',
      isError: true,
      details: { ok: false, reason: 'login_missing' },
    });
  });

  it('says a video has no subtitles without the transcription fallback', async () => {
    const t = setup({ scripts: [replay('subtitles-none', subtitleArgs(VIDEO, false))] });
    expect(await t.call('bilibili_subtitles', { video: VIDEO })).toEqual({
      text: '这个视频没有字幕。',
      isError: true,
      details: { ok: false, reason: 'no_subtitles' },
    });
    expect(t.transcribed).toEqual([]);
  });

  it('transcribes a video without subtitles, says why, and caches the transcript', async () => {
    const t = setup({
      transcription: true,
      transcript: () => ({ ok: true, value: '大家好\n今天做纸箱猫' }),
      scripts: [
        replay('subtitles-none', subtitleArgs(VIDEO, false)),
        replay('subtitles-login', subtitleArgs(`${VIDEO}?p=2`, false)),
      ],
    });
    expect(await t.call('bilibili_subtitles', { video: VIDEO })).toEqual({
      text: [
        '（视频没有字幕，下面是下载音频后的转写。）',
        '《【手工】用纸箱做一只会摆尾巴的猫》的语音转写（可能有错字）：',
        '大家好\n今天做纸箱猫',
      ].join('\n'),
      isError: false,
      details: {
        ok: true,
        id: 'BV1FakeVidA1',
        page: null,
        source: 'transcribed',
        fallbackReason: 'none',
        offset: 0,
        end: 10,
        total: 10,
      },
    });
    expect((await t.call('bilibili_subtitles', { video: `${VIDEO}?p=2` })).text).toBe(
      [
        '（没有配置 B 站登录，取不到字幕，下面是下载音频后的转写。）',
        '《【手工】用纸箱做一只会摆尾巴的猫》的语音转写（可能有错字）：',
        '大家好\n今天做纸箱猫',
      ].join('\n'),
    );
    await t.call('bilibili_subtitles', { video: VIDEO });
    expect(t.transcribed.map((info) => info.page)).toEqual([null, 2]);
    expect(t.transcribed[0]?.durationSec).toBe(754);
    expect(t.proc.calls).toHaveLength(2);
  });

  it('marks only the value that was sent expired, not one the owner saved during the run', async () => {
    const t = setup({ sessdata: 'valid' });
    const renewed = `${SESS_VALUE}x`;
    t.proc.expect(
      replay('subtitles-login', subtitleArgs(VIDEO, true), {
        during: () => {
          t.clock.setNow(t.clock.now() + 30_000);
          t.sessdata.set(renewed);
        },
      }),
      replay('subtitles-ai', subtitleArgs(`${VIDEO}?p=2`, true), {
        during: (call) => {
          const jar = fs.readFileSync(path.join(call.opts.cwd, 'cookies.txt'), 'utf8');
          expect(jar).toContain(`\tSESSDATA\t${renewed}\n`);
        },
      }),
    );
    // This run's value was refused, and the answer says so.
    expect((await t.call('bilibili_subtitles', { video: VIDEO })).details).toEqual({
      ok: false,
      reason: 'login_expired',
    });
    expect(t.sessdata.current()).toMatchObject({ state: 'valid', value: renewed });
    expect(t.alerts.list()).toEqual([]);
    // The next run sends the value the owner saved.
    expect((await t.call('bilibili_subtitles', { video: `${VIDEO}?p=2` })).details).toMatchObject({
      ok: true,
      source: 'ai',
    });
  });

  it('serves a transcript made for a login problem only while the problem lasts', async () => {
    const expired = setup({
      sessdata: 'expired',
      transcription: true,
      transcript: () => ({ ok: true, value: '转写的文字' }),
      scripts: [
        replay('subtitles-none', subtitleArgs(VIDEO, false)),
        replay('subtitles-ai', subtitleArgs(VIDEO, true)),
      ],
    });
    const reason = async (t: typeof expired) =>
      (await t.call('bilibili_subtitles', { video: VIDEO })).details;
    expect(await reason(expired)).toMatchObject({
      source: 'transcribed',
      fallbackReason: 'login_expired',
    });
    expect(await reason(expired)).toMatchObject({
      source: 'transcribed',
      fallbackReason: 'login_expired',
    });
    expect(expired.proc.calls).toHaveLength(1);
    // A new value: the subtitles are read instead of the stored transcript.
    expired.clock.setNow(expired.clock.now() + 60_000);
    expired.sessdata.set(`${SESS_VALUE}x`);
    expect(await reason(expired)).toMatchObject({ source: 'ai', fallbackReason: null });
    expect(expired.transcribed).toHaveLength(1);

    const missing = setup({
      transcription: true,
      transcript: () => ({ ok: true, value: '转写的文字' }),
      scripts: [
        replay('subtitles-login', subtitleArgs(VIDEO, false)),
        replay('subtitles-uploader', subtitleArgs(VIDEO, true)),
      ],
    });
    expect(await reason(missing)).toMatchObject({
      source: 'transcribed',
      fallbackReason: 'login_missing',
    });
    expect(await reason(missing)).toMatchObject({
      source: 'transcribed',
      fallbackReason: 'login_missing',
    });
    missing.sessdata.set(SESS_VALUE);
    expect(await reason(missing)).toMatchObject({ source: 'uploader', fallbackReason: null });
    expect(missing.proc.calls).toHaveLength(2);
    expect(missing.transcribed).toHaveLength(1);
  });

  it('names the login problem before a transcript and before a transcription failure', async () => {
    const results: Array<BiliResult<string>> = [
      { ok: true, value: '转写的文字' },
      { ok: false, failure: 'too_long', message: '视频有 13 分钟，超过了转写上限 10 分钟。' },
      { ok: false, failure: 'no_audio', message: 'no file printed' },
      { ok: false, failure: 'audio_too_large', message: '20000000 bytes of audio' },
      { ok: false, failure: 'no_speech', message: '（没有人声）' },
      { ok: false, failure: 'transcribe_failed', message: '请求太频繁' },
    ];
    const t = setup({
      sessdata: 'expired',
      transcription: true,
      transcript: () => {
        const next = results.shift();
        if (!next) throw new Error('no result left');
        return next;
      },
      scripts: Array.from({ length: 6 }, (_, i) =>
        replay('subtitles-none', subtitleArgs(`${VIDEO}?p=${i + 1}`, false)),
      ),
    });
    const text = async (p: number) =>
      (await t.call('bilibili_subtitles', { video: `${VIDEO}?p=${p}` })).text;
    expect(await text(1)).toBe(
      [
        '（B 站登录已失效，取不到字幕，下面是下载音频后的转写。）',
        '《【手工】用纸箱做一只会摆尾巴的猫》的语音转写（可能有错字）：',
        '转写的文字',
      ].join('\n'),
    );
    const expiredLine = 'B 站登录已失效，取不到字幕，要等主人换新的登录信息。';
    expect(await t.call('bilibili_subtitles', { video: `${VIDEO}?p=2` })).toEqual({
      text: `${expiredLine}\n视频有 13 分钟，超过了转写上限 10 分钟。`,
      isError: true,
      details: { ok: false, reason: 'too_long', login: 'login_expired' },
    });
    expect(await text(3)).toBe(`${expiredLine}\n这个视频取不到音频，没法转写。`);
    expect(await text(4)).toBe(`${expiredLine}\n这个视频的音频太大，没法转写。`);
    expect(await text(5)).toBe(`${expiredLine}\n视频里没有人说话。`);
    expect(await text(6)).toBe(`${expiredLine}\n转写失败：请求太频繁。`);

    const failing: BiliResult<string> = { ok: false, failure: 'no_audio', message: 'no file' };
    const missing = setup({
      transcription: true,
      transcript: () => failing,
      scripts: [
        replay('subtitles-login', subtitleArgs(VIDEO, false)),
        replay('subtitles-none', subtitleArgs(`${VIDEO}?p=2`, false)),
      ],
    });
    expect((await missing.call('bilibili_subtitles', { video: VIDEO })).text).toBe(
      '这个视频的字幕要登录才能取，但没有配置 B 站登录。\n这个视频取不到音频，没法转写。',
    );
    // Without a login problem the failure is all there is to say.
    expect(await missing.call('bilibili_subtitles', { video: `${VIDEO}?p=2` })).toEqual({
      text: '这个视频取不到音频，没法转写。',
      isError: true,
      details: { ok: false, reason: 'no_audio' },
    });
  });
});

describe('srtToText', () => {
  it('drops numbers, times and blank lines, joins a cue, and collapses a repeated cue', () => {
    expect(
      srtToText(
        '1\r\n00:00:00,000 --> 00:00:01,000\r\n第一句\r\n\r\n2\n00:00:01,000 --> 00:00:02,000\n  第一句  \n\n\n3\n00:00:02,000 --> 00:00:03,000\n第二句上半\n第二句下半\n\n4\n00:00:03,000 --> 00:00:04,000\n\n5\n00:00:04,000 --> 00:00:05,000\n第一句\n',
      ),
    ).toBe('第一句\n第二句上半 第二句下半\n第一句');
  });
});
