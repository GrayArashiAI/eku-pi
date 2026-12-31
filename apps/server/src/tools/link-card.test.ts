import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BiliResult, VideoInfo } from '../bilibili/service.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { PageReader } from '../net/page-reader.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import {
  FakeHopClient,
  type FakeHopRoute,
  FakeResolver,
  NO_BROWSER,
} from '../test-harness/fake-net.js';
import { silentLogger } from '../test-harness/session-world.js';
import { ToolBudgetExhaustedError, type ToolTime } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { type CardSources, LinkCards } from './link-card.js';

const HTML = { 'content-type': 'text/html; charset=utf-8' };
const VIDEO = 'https://www.bilibili.com/video/BV1FakeVidA1';
const INFO: VideoInfo = {
  id: 'BV1FakeVidA1',
  page: null,
  t: null,
  title: '纸箱猫',
  uploader: '纸箱工坊',
  publishedAt: null,
  durationSec: 60,
  views: 123_456,
  likes: null,
  comments: null,
  description: '用纸箱\n做一只猫',
  cover: 'http://i0.hdslb.com/bfs/archive/a.jpg',
  url: VIDEO,
};
const BOTH: CardSources = { videos: true, pages: true };

let handle: DatabaseHandle;
beforeEach(() => {
  handle = openDatabase(':memory:');
});
afterEach(() => {
  handle.close();
});

function setup(
  o: {
    video?: BiliResult<VideoInfo>;
    routes?: Record<string, FakeHopRoute>;
    exhausted?: boolean;
  } = {},
) {
  const clock = new VirtualClock();
  const settings = new AppSettingsService(handle, clock);
  const spans = { open: 0, begun: 0 };
  const time: ToolTime = {
    begin: (signal) => {
      if (o.exhausted) throw new ToolBudgetExhaustedError('used up');
      spans.open += 1;
      spans.begun += 1;
      return {
        signal,
        deadline: clock.now() + 600_000,
        end: () => {
          spans.open -= 1;
        },
      };
    },
  };
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'a.example': ['93.184.215.14'] }),
    hop: new FakeHopClient(o.routes ?? {}),
    clock,
  });
  const cards = new LinkCards({
    bilibili: {
      videoInfo: async () => {
        if (!o.video) throw new Error('No video scripted');
        return o.video;
      },
    },
    pages: new PageReader({
      fetcher,
      browser: NO_BROWSER,
      settings,
      clock,
      logger: silentLogger,
    }),
    time,
    clock,
  });
  return {
    spans,
    prepare: (link: string, sources = BOTH) => cards.prepare(link, sources, undefined),
  };
}

const page = (head: string, body = '<p>正文</p>') => ({
  status: 200,
  headers: HTML,
  body: `<!doctype html><html><head>${head}</head><body>${body}</body></html>`,
});

describe('LinkCards', () => {
  it('makes a video card with a scaled https cover', async () => {
    const h = setup({ video: { ok: true, value: INFO } });
    const res = await h.prepare(` ${VIDEO} `);
    expect(res).toMatchObject({
      ok: true,
      card: {
        payload: {
          title: '纸箱猫',
          description: '用纸箱 做一只猫',
          url: VIDEO,
          coverUrl: 'https://i0.hdslb.com/bfs/archive/a.jpg@480w_270h_1c.jpg',
        },
        row: { kind: 'card', label: '纸箱猫', cardApp: 'bilibili', cardStatus: 'resolved' },
      },
    });
    expect(h.spans).toEqual({ open: 0, begun: 1 });
  });

  it('replaces a description that says nothing, and cuts long texts to the limits', async () => {
    const facts = setup({ video: { ok: true, value: { ...INFO, description: '-' } } });
    expect(await facts.prepare(VIDEO)).toMatchObject({
      card: { payload: { description: 'UP主 纸箱工坊 · 播放 12.3万' } },
    });
    const long = setup({
      video: {
        ok: true,
        value: { ...INFO, title: '猫'.repeat(60), description: '😀a'.repeat(200) },
      },
    });
    const res = await long.prepare(VIDEO);
    if (!res.ok) throw new Error(res.reason);
    expect(res.card.payload.title).toBe(`${'猫'.repeat(49)}…`);
    expect(res.card.payload.description.length).toBeLessThanOrEqual(200);
    expect(res.card.payload.description).toMatch(/^(😀a)+😀?…$/u);
    expect(res.card.row.label).toBe('猫'.repeat(60));
  });

  it('makes a page card from its sharing tags, or from the plainer ones', async () => {
    const h = setup({
      routes: {
        'https://a.example/og': page(
          '<title>整页标题</title><meta property="og:title" content="分享&amp;标题">' +
            '<meta property="og:description" content="一句简介"><meta property="og:image" content="/c.png">',
          '',
        ),
        'https://a.example/plain': page(
          '<title>整页标题</title><meta name="description" content="……">' +
            '<meta property="og:site_name" content="某站"><meta name="twitter:image" content="http://img.example/c.png">',
        ),
      },
    });
    expect(await h.prepare('https://a.example/og')).toMatchObject({
      ok: true,
      card: {
        payload: {
          title: '分享&标题',
          description: '一句简介',
          url: 'https://a.example/og',
          coverUrl: 'https://a.example/c.png',
        },
        row: { kind: 'card', label: '分享&标题｜https://a.example/og' },
      },
    });
    expect(await h.prepare('https://a.example/plain')).toMatchObject({
      card: {
        payload: {
          title: '整页标题',
          description: '某站',
          coverUrl: 'https://img.example/c.png',
        },
      },
    });
  });

  it('says why there is no card', async () => {
    const routes = {
      'https://a.example/bare': page('<title>没有图</title>'),
      'http://a.example/http': page('<title>t</title><meta property="og:image" content="/c.png">'),
      'https://a.example/gone': { status: 404, headers: HTML, body: '' },
    };
    const h = setup({ routes, video: { ok: true, value: { ...INFO, cover: null } } });
    const reasons: Array<[string, CardSources, string]> = [
      ['https://a.example/bare', BOTH, '这个网页没有封面图。'],
      ['http://a.example/http', BOTH, '只有 https 网址能做成卡片。'],
      ['https://a.example/gone', BOTH, '网页返回了错误 404。'],
      ['https://www.bilibili.com/read/cv1', BOTH, 'B 站的网页里只有视频能做成卡片。'],
      [VIDEO, BOTH, '没有取到这个视频的封面。'],
      [VIDEO, { videos: false, pages: true }, '这里不能分享 B 站视频的卡片。'],
      ['https://a.example/bare', { videos: true, pages: false }, '只有 B 站视频能做成卡片。'],
    ];
    for (const [link, sources, reason] of reasons) {
      expect(await h.prepare(link, sources), link).toEqual({ ok: false, reason });
    }
    expect(h.spans.open).toBe(0);

    const missing = setup({ video: { ok: false, failure: 'not_found', message: '' } });
    expect(await missing.prepare(VIDEO)).toEqual({
      ok: false,
      reason: '找不到这个视频：可能已删除，或者网址不对。',
    });
    expect(await setup({ exhausted: true }).prepare(VIDEO)).toEqual({
      ok: false,
      reason: '这一轮查资料的时间已经用完，这次没有执行。',
    });
  });
});
