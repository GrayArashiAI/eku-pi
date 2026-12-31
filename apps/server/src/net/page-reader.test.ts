import type { SandboxPageRequest, SandboxPageResponse } from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import {
  FakeHopClient,
  type FakeHopRoute,
  FakeResolver,
  NO_BROWSER,
} from '../test-harness/fake-net.js';
import { silentLogger } from '../test-harness/session-world.js';
import { ToolDeadlineError, type ToolTimeSlot } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { BrowserError } from './browser.js';
import { PageExtractor } from './page-extractor.js';
import { PageReader, type ReadPageResult } from './page-reader.js';
import { SafeFetcher } from './safe-fetch.js';

const PUBLIC = '93.184.215.14';
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const page = (text: string) =>
  `<html><head><title>标题</title></head><body><p>${text}</p></body></html>`;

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

function reader(routes: Record<string, FakeHopRoute>, extractor?: PageExtractor) {
  const hop = new FakeHopClient(routes);
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'a.example': [PUBLIC], 'b23.tv': [PUBLIC] }),
    hop,
    clock,
  });
  const o = { fetcher, settings, clock, extractor, logger: silentLogger };
  return {
    hop,
    pages: new PageReader({ ...o, browser: NO_BROWSER }),
    /** The same with a browser. */
    withBrowser: (page: (req: SandboxPageRequest) => Promise<SandboxPageResponse>) =>
      new PageReader({ ...o, browser: { available: async () => true, page } }),
  };
}

/** A slot whose budget runs `ms` from now. */
function slot(ms = 600_000, signal = new AbortController().signal): ToolTimeSlot {
  return { signal, deadline: clock.now() + ms };
}

describe('PageReader', () => {
  it('lists the pictures of a page with absolute URLs, its cover first', async () => {
    const html = `<html><head><title>标题</title>
      <meta property="og:image" content="/cover.jpg"></head><body><p>文字</p>
      <img src="/cover.jpg" alt="封面">
      <img src="data:image/gif;base64,R0" data-src="//cdn.example/2.jpg" alt="第二张">
      <img src="/icon.png" alt="图标" width="16">
      <img src="/no-alt.png">
      <img src="/logo.svg?v=2" alt="站标">
      <img src="ftp://a.example/3.jpg" alt="第三张">
      </body></html>`;
    const { pages } = reader({
      'https://a.example/1': { status: 200, headers: HTML, body: html },
    });
    expect(await pages.read('https://a.example/1', slot())).toMatchObject({
      ok: true,
      page: {
        pictures: [
          { url: 'https://a.example/cover.jpg', alt: '封面' },
          { url: 'https://cdn.example/2.jpg', alt: '第二张' },
        ],
      },
    });
  });

  it('reads a page once and serves it from the cache until it expires', async () => {
    const { hop, pages } = reader({
      'https://a.example/1': { status: 200, headers: HTML, body: page('第一页') },
      'https://a.example/redirect': { status: 301, headers: { location: '/1' } },
    });
    const first = await pages.read('https://a.example/1', slot());
    expect(first).toEqual({
      ok: true,
      page: {
        requestedUrl: 'https://a.example/1',
        finalUrl: 'https://a.example/1',
        title: '标题',
        text: '第一页',
        bytesTruncated: false,
        share: { title: null, description: null, siteName: null, image: null },
        pictures: [],
        opened: false,
      },
    });
    expect(hop.exchanges[0]?.request.headers['user-agent']).toBe(
      DEFAULT_SETTINGS.fetchUrl.userAgent,
    );
    expect(await pages.read('https://a.example/1', slot())).toEqual(first);
    expect(hop.urls).toEqual(['https://a.example/1']);

    // Keyed by the requested URL, not the final one.
    const redirected = await pages.read('https://a.example/redirect', slot());
    expect(redirected).toMatchObject({
      ok: true,
      page: { requestedUrl: 'https://a.example/redirect', finalUrl: 'https://a.example/1' },
    });
    expect(hop.urls).toHaveLength(3);

    await clock.advanceBy(DEFAULT_SETTINGS.fetchUrl.cacheSec * 1000);
    await pages.read('https://a.example/1', slot());
    expect(hop.urls).toHaveLength(4);
  });

  it('keeps the most recently used pages up to cacheEntries', async () => {
    const routes: Record<string, FakeHopRoute> = {};
    for (const n of [1, 2, 3]) {
      routes[`https://a.example/${n}`] = { status: 200, headers: HTML, body: page(`页${n}`) };
    }
    const { hop, pages } = reader(routes);
    setFetchUrl({ cacheEntries: 2 });
    const read = (n: number) => pages.read(`https://a.example/${n}`, slot());
    await read(1);
    await read(2);
    await read(1); // hit: 1 is now the most recent
    await read(3); // evicts 2
    expect(hop.urls).toHaveLength(3);
    await read(1);
    expect(hop.urls).toHaveLength(3);
    await read(2);
    expect(hop.urls).toHaveLength(4);
  });

  it('serves a cached page only under the settings it was read with', async () => {
    const { hop, pages } = reader({
      'http://a.example:8080/status': { status: 200, headers: HTML, body: page('状态页') },
    });
    const url = 'http://a.example:8080/status';
    setFetchUrl({ allowedPorts: [80, 443, 8080] });
    expect(await pages.read(url, slot())).toMatchObject({ ok: true, page: { text: '状态页' } });
    // Settings that do not shape the page keep the entry.
    setFetchUrl({ allowedPorts: [80, 443, 8080], timeoutSec: 30, pageChars: 1000 });
    expect(await pages.read(url, slot())).toMatchObject({ ok: true });
    expect(hop.urls).toHaveLength(1);

    // A port taken off the list is refused at once, cached page or not.
    setFetchUrl({ allowedPorts: [80, 443] });
    expect(await pages.read(url, slot())).toEqual({ ok: false, reason: 'port' });
    expect(hop.urls).toHaveLength(1);

    for (const patch of [
      { maxBytes: 100_000 },
      { maxRedirects: 1 },
      { userAgent: 'other-agent' },
      { readabilityMinChars: 0 },
      { readabilityMaxElements: 100 },
      { readabilityMaxDepth: 10 },
    ]) {
      setFetchUrl({ allowedPorts: [80, 443, 8080] });
      await pages.read(url, slot());
      const before = hop.urls.length;
      setFetchUrl({ allowedPorts: [80, 443, 8080], ...patch });
      expect(await pages.read(url, slot())).toMatchObject({ ok: true });
      expect(hop.urls, JSON.stringify(patch)).toHaveLength(before + 1);
    }
  });

  it('refuses Bilibili pages on the first URL and on a redirect', async () => {
    const { hop, pages } = reader({
      'https://a.example/to-bili': {
        status: 302,
        headers: { location: 'https://m.bilibili.com/video/BV1xx411c7mD' },
      },
      'https://b23.tv/abc': { status: 302, headers: { location: 'https://a.example/1' } },
    });
    expect(await pages.read('https://www.bilibili.com/video/BV1xx411c7mD', slot())).toEqual({
      ok: false,
      reason: 'bilibili_host',
    });
    expect(await pages.read('https://b23.tv/abc', slot())).toEqual({
      ok: false,
      reason: 'bilibili_host',
    });
    expect(await pages.read('https://a.example/to-bili', slot())).toEqual({
      ok: false,
      reason: 'bilibili_host',
    });
    expect(hop.urls).toEqual(['https://a.example/to-bili']);
    // Another refused host keeps its own reason.
    expect(await pages.read('http://localhost/', slot())).toEqual({
      ok: false,
      reason: 'blocked_host',
    });
  });

  it('reports failures with their detail and caches none of them', async () => {
    const { hop, pages } = reader({
      'https://a.example/empty': {
        status: 200,
        headers: HTML,
        body: '<html><body> </body></html>',
      },
      'https://a.example/gone': { status: 410, headers: HTML, body: 'gone' },
      'https://a.example/zip': { status: 200, headers: { 'content-type': 'application/zip' } },
    });
    expect(await pages.read('https://a.example/empty', slot())).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(await pages.read('https://a.example/empty', slot())).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(await pages.read('https://a.example/gone', slot())).toEqual({
      ok: false,
      reason: 'http_status',
      detail: { status: 410 },
    });
    expect(await pages.read('https://a.example/zip', slot())).toEqual({
      ok: false,
      reason: 'content_type',
      detail: { contentType: 'application/zip' },
    });
    expect(hop.urls).toHaveLength(4);
  });

  describe('with a browser', () => {
    const ONE = 'https://a.example/1';
    const long = '正文'.repeat(100);
    const route = (body: string, type = HTML) => ({ status: 200, headers: type, body });
    const textOf = (res: ReadPageResult) => (res.ok ? res.page.text : res.reason);

    it('opens a page there when it says next to nothing, once', async () => {
      const asked: SandboxPageRequest[] = [];
      const { hop, withBrowser } = reader({ [ONE]: route(page('加载中')) });
      const pages = withBrowser(async (req) => {
        asked.push(req);
        const html = `<title>真的标题</title><p>${long}</p><img src="/2.jpg" alt="图">`;
        return { finalUrl: 'https://a.example/end', html, truncated: true };
      });
      const res = await pages.read(ONE, slot());
      expect(res).toEqual({
        ok: true,
        page: {
          requestedUrl: ONE,
          finalUrl: 'https://a.example/end',
          title: '真的标题',
          text: long,
          bytesTruncated: true,
          share: { title: null, description: null, siteName: null, image: null },
          pictures: [{ url: 'https://a.example/2.jpg', alt: '图' }],
          opened: true,
        },
      });
      const { maxBytes } = DEFAULT_SETTINGS.fetchUrl;
      expect(asked).toEqual([{ url: ONE, timeoutMs: 25_000, maxBytes }]);
      expect(await pages.read(ONE, slot())).toEqual(res);
      expect(asked).toHaveLength(1);
      expect(hop.urls).toHaveLength(1);
    });

    it('keeps the page as it was when the browser shows no more', async () => {
      const shown = {
        less: { finalUrl: ONE, html: '<p>空</p>', truncated: false },
        bilibili: {
          finalUrl: 'https://www.bilibili.com/',
          html: `<p>${long}</p>`,
          truncated: false,
        },
      };
      for (const answer of Object.values(shown)) {
        let asked = 0;
        const { withBrowser } = reader({ [ONE]: route(page('就这些')) });
        const pages = withBrowser(async () => {
          asked += 1;
          return answer;
        });
        for (let i = 0; i < 2; i++) {
          expect(await pages.read(ONE, slot())).toMatchObject({
            page: { text: '就这些', finalUrl: ONE },
          });
        }
        expect(asked).toBe(1);
      }
    });

    it('gives the page as it was when the browser fails, and asks it again next time', async () => {
      let asked = 0;
      const { withBrowser } = reader({
        [ONE]: route(page('就这些')),
        'https://a.example/': route(''),
      });
      const pages = withBrowser(async () => {
        asked += 1;
        throw new BrowserError('the page answered 403');
      });
      expect(textOf(await pages.read(ONE, slot()))).toBe('就这些');
      expect(textOf(await pages.read(ONE, slot()))).toBe('就这些');
      expect(asked).toBe(2);
      expect(textOf(await pages.read('https://a.example/', slot()))).toBe('empty');
    });

    it('leaves alone what a browser does not help with', async () => {
      const { withBrowser } = reader({
        'https://a.example/long': route(page(long)),
        'https://a.example/text': route('短', { 'content-type': 'text/plain' }),
        'https://a.example/gone': { status: 403, headers: HTML, body: '不行' },
      });
      const pages = withBrowser(() => Promise.reject(new Error('asked')));
      expect(textOf(await pages.read('https://a.example/long', slot()))).toBe(long);
      expect(textOf(await pages.read('https://a.example/text', slot()))).toBe('短');
      expect(textOf(await pages.read('https://a.example/gone', slot()))).toBe('http_status');
      // A card is made of what the page says about itself.
      const { withBrowser: other } = reader({ [ONE]: route(page('短')) });
      const cards = other(() => Promise.reject(new Error('asked')));
      expect(await cards.preview(ONE, slot())).toMatchObject({ ok: true });
    });

    it('stays within the time of the turn', async () => {
      const asked: number[] = [];
      const { withBrowser } = reader({ [ONE]: route(page('短')) });
      const caller = new AbortController();
      const pages = withBrowser(async ({ timeoutMs }) => {
        asked.push(timeoutMs);
        caller.signal.throwIfAborted();
        throw new BrowserError('nothing');
      });
      await pages.read(ONE, slot(4_000));
      expect(textOf(await pages.read(ONE, slot(400)))).toBe('短');
      expect(asked).toEqual([4_000]);
      caller.abort(new ToolDeadlineError('late'));
      expect(textOf(await pages.read(ONE, slot(4_000, caller.signal)))).toBe('短');
      const halted = withBrowser(() => Promise.reject(new Error('halted')));
      await expect(halted.read(ONE, slot())).rejects.toThrow('halted');
    });
  });

  it('marks a page cut at maxBytes', async () => {
    const { pages } = reader({
      'https://a.example/long': {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'a'.repeat(20_000),
      },
    });
    setFetchUrl({ maxBytes: 10_000 });
    const result = await pages.read('https://a.example/long', slot());
    expect(result).toMatchObject({ ok: true, page: { bytesTruncated: true } });
    if (result.ok) expect(result.page.text).toHaveLength(10_000);
  });

  it('times out at the budget deadline when it comes before the fetch timeout', async () => {
    const { hop, pages } = reader({ 'https://a.example/hang': { status: 200, hang: true } });
    expect(await pages.read('https://a.example/hang', slot(0))).toEqual({
      ok: false,
      reason: 'timeout',
    });
    expect(hop.urls).toEqual([]);

    const pending = pages.read('https://a.example/hang', slot(5000));
    await clock.advanceBy(5000);
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });
  });

  it('times out when the slot aborts at its deadline, and passes a halt on', async () => {
    const { pages } = reader({ 'https://a.example/hang': { status: 200, hang: true } });
    const atDeadline = new AbortController();
    const time = slot(60_000, atDeadline.signal);
    const pending = pages.read('https://a.example/hang', time);
    // A real timer can fire while the wall clock still reads a moment before the deadline.
    clock.setNow(time.deadline - 1);
    atDeadline.abort(new ToolDeadlineError('budget spent'));
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });

    const halted = new AbortController();
    const early = pages.read('https://a.example/hang', slot(60_000, halted.signal));
    const reason = new Error('turn halted');
    halted.abort(reason);
    await expect(early).rejects.toBe(reason);
  });

  it('times out on a page that takes too long to parse, and passes a halt on', async () => {
    const url = 'https://a.example/nested';
    const routes = {
      [url]: { status: 200, headers: HTML, body: '<div>'.repeat(400_000) },
    };
    const strict = reader(routes, new PageExtractor({ timeoutMs: 100 }));
    expect(await strict.pages.read(url, slot())).toEqual({ ok: false, reason: 'timeout' });
    expect(await strict.pages.preview(url, slot())).toEqual({ ok: false, reason: 'timeout' });
    expect(strict.hop.urls).toEqual([url, url]);

    const { pages } = reader(routes, new PageExtractor({ timeoutMs: 10_000 }));
    const abortWith = async (reason: Error) => {
      const controller = new AbortController();
      const pending = pages.read(url, slot(600_000, controller.signal));
      setTimeout(() => controller.abort(reason), 50);
      return pending;
    };
    expect(await abortWith(new ToolDeadlineError('budget spent'))).toEqual({
      ok: false,
      reason: 'timeout',
    });
    const halted = new Error('turn halted');
    await expect(abortWith(halted)).rejects.toBe(halted);
  });
});
