import { SANDBOX_MIN_TIMEOUT_MS } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { isBilibiliHost } from '../bilibili/ids.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import { BrowserError, type SandboxBrowser } from './browser.js';
import type { PagePicture, PageShareInfo } from './html-text.js';
import { PageExtractor } from './page-extractor.js';
import {
  SafeFetchError,
  type SafeFetcher,
  type SafeFetchFailure,
  type SafeFetchResult,
} from './safe-fetch.js';

/** A page with less text than this may show the rest only once its scripts have run. */
const SHORT_PAGE_CHARS = 200;
/** A page takes the browser three to fifteen seconds. */
const BROWSER_MS = 25_000;

export type ReadPageFailure = SafeFetchFailure | 'bilibili_host' | 'empty';

export interface ReadPage {
  requestedUrl: string;
  finalUrl: string;
  title: string | null;
  text: string;
  /** The page was longer than fetchUrl.maxBytes and was cut there. */
  bytesTruncated: boolean;
  /** null when the page is not HTML. */
  share: PageShareInfo | null;
  /** Its cover first, then those of its text; absolute http or https URLs. */
  pictures: readonly PagePicture[];
  /** It was opened in the browser too, so this is all there is. */
  opened: boolean;
}

type PageSettings = RuntimeSettings['fetchUrl'];

/** What a card about the page is made of. */
export interface PagePreview extends PageShareInfo {
  finalUrl: string;
}

type ReadFailed = {
  ok: false;
  reason: ReadPageFailure;
  detail?: { status?: number; contentType?: string };
};

export type ReadPageResult = { ok: true; page: ReadPage } | ReadFailed;
export type PagePreviewResult = { ok: true; preview: PagePreview } | ReadFailed;

/**
 * The fetchUrl settings that shape a read page: which hosts and ports it may come from, how much
 * of it is read and how its text is taken. A page read under other values is not served.
 */
function pageSettingsKey(s: PageSettings): string {
  return JSON.stringify([
    s.maxBytes,
    s.maxRedirects,
    s.allowedPorts,
    s.userAgent,
    s.readabilityMinChars,
    s.readabilityMaxElements,
    s.readabilityMaxDepth,
  ]);
}

function absolutePictures(pictures: readonly PagePicture[], base: string): PagePicture[] {
  const out = new Map<string, PagePicture>();
  for (const { url, alt } of pictures) {
    if (!URL.canParse(url, base)) continue;
    const { href, protocol, pathname } = new URL(url, base);
    if (protocol !== 'http:' && protocol !== 'https:') continue;
    // Logos and icons, in formats that cannot be opened.
    if (/\.(?:svg|ico)$/i.test(pathname)) continue;
    const known = out.get(href);
    if (known) known.alt ??= alt;
    else out.set(href, { url: href, alt });
  }
  return [...out.values()];
}

/** One for the process, so its limit on workers holds for every reader together. */
const sharedExtractor = new PageExtractor();

/**
 * The fetch, extraction and cache behind fetch_url and the cards of shared pages. A page that says
 * next to nothing is opened in the browser of the sandbox, where there is one. Bilibili pages
 * are refused, on the first URL and on every redirect: they need the Bilibili tools, and the app
 * requests no Bilibili page itself.
 * Read pages stay in an in-memory LRU keyed by the requested URL, so the next offset of a page
 * needs no new request, as long as the settings that shaped the page are unchanged.
 */
export class PageReader {
  private readonly fetcher: SafeFetcher;
  private readonly browser: Pick<SandboxBrowser, 'available' | 'page'>;
  private readonly settings: AppSettingsService;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly extractor: PageExtractor;
  /** Insertion order is recency order: a hit moves its entry to the end. */
  private readonly cache = new Map<
    string,
    { page: ReadPage; expiresAt: number; settingsKey: string }
  >();

  constructor(opts: {
    fetcher: SafeFetcher;
    browser: Pick<SandboxBrowser, 'available' | 'page'>;
    settings: AppSettingsService;
    clock: Clock;
    logger: Logger;
    extractor?: PageExtractor;
  }) {
    this.fetcher = opts.fetcher;
    this.browser = opts.browser;
    this.settings = opts.settings;
    this.clock = opts.clock;
    this.logger = opts.logger;
    this.extractor = opts.extractor ?? sharedExtractor;
  }

  /** The page's text; a page without any fails as 'empty'. */
  async read(url: string, time: ToolTimeSlot): Promise<ReadPageResult> {
    const s = this.settings.get().fetchUrl;
    const res = await this.load(url, s, time);
    if (!res.ok) return res;
    let { page } = res;
    // Without share info it is not HTML, and has no scripts.
    if (page.text.length < SHORT_PAGE_CHARS && page.share !== null && !page.opened) {
      page = await this.openInBrowser(page, s, time);
    }
    return page.text === '' ? { ok: false, reason: 'empty' } : { ok: true, page };
  }

  /** What the page says for sharing it, a page without readable text included. */
  async preview(url: string, time: ToolTimeSlot): Promise<PagePreviewResult> {
    const res = await this.load(url, this.settings.get().fetchUrl, time);
    if (!res.ok) return res;
    const { finalUrl, title, share } = res.page;
    return {
      ok: true,
      preview: {
        finalUrl,
        title: share?.title ?? title,
        description: share?.description ?? null,
        siteName: share?.siteName ?? null,
        image: share?.image ?? null,
      },
    };
  }

  /**
   * The slot's signal aborting at its deadline is a timeout like the fetch's own; any other abort
   * (the turn was halted) rejects with the signal's reason. A page without text is not cached.
   */
  private async load(url: string, s: PageSettings, time: ToolTimeSlot): Promise<ReadPageResult> {
    const cached = this.cached(url, pageSettingsKey(s));
    if (cached) return { ok: true, page: cached };

    const timeoutMs = stageTimeoutMs(s.timeoutSec * 1000, time.deadline, this.clock.now());
    if (timeoutMs <= 0) return { ok: false, reason: 'timeout' };

    let bilibili = false;
    const refuseBilibili = (target: URL): boolean => {
      if (!isBilibiliHost(target.hostname)) return false;
      bilibili = true;
      return true;
    };
    let page: ReadPage;
    try {
      const res = await this.fetcher.fetch({
        url,
        accept: 'page',
        limits: {
          timeoutMs,
          maxBytes: s.maxBytes,
          maxRedirects: s.maxRedirects,
          allowedPorts: s.allowedPorts,
        },
        userAgent: s.userAgent,
        signal: time.signal,
        checkHost: (target) => (refuseBilibili(target) ? 'refuse' : 'allow'),
        onRedirect: (target) => (refuseBilibili(target) ? 'refuse' : 'follow'),
      });
      if (res.kind !== 'body')
        throw new Error('The page fetch followed every redirect yet got one back');
      page = await this.extract(res, url, s, time.signal);
    } catch (err) {
      if (err instanceof SafeFetchError) {
        const reason = err.reason === 'blocked_host' && bilibili ? 'bilibili_host' : err.reason;
        return err.detail ? { ok: false, reason, detail: err.detail } : { ok: false, reason };
      }
      if (abortedByDeadline(time.signal)) return { ok: false, reason: 'timeout' };
      throw err;
    }
    this.store(page, s);
    return { ok: true, page };
  }

  /** The page as its scripts show it, or as it was when the browser shows no more. */
  private async openInBrowser(
    page: ReadPage,
    s: PageSettings,
    time: ToolTimeSlot,
  ): Promise<ReadPage> {
    const timeoutMs = stageTimeoutMs(BROWSER_MS, time.deadline, this.clock.now());
    if (timeoutMs < SANDBOX_MIN_TIMEOUT_MS || !(await this.browser.available())) return page;
    const url = page.requestedUrl;
    try {
      const res = await this.browser.page({ url, timeoutMs, maxBytes: s.maxBytes }, time.signal);
      const shown = await this.extract(
        {
          kind: 'body',
          finalUrl: res.finalUrl,
          status: 200,
          contentType: 'text/html',
          charset: 'utf-8',
          body: Buffer.from(res.html),
          truncated: res.truncated,
        },
        url,
        s,
        time.signal,
      );
      const refused = isBilibiliHost(new URL(res.finalUrl).hostname);
      const better = !refused && shown.text.length > page.text.length ? shown : page;
      const opened = { ...better, opened: true };
      this.store(opened, s);
      return opened;
    } catch (err) {
      if (err instanceof BrowserError || err instanceof SafeFetchError) {
        this.logger.warn({ error: err.message }, 'The browser could not read a page');
        return page;
      }
      if (abortedByDeadline(time.signal)) return page;
      throw err;
    }
  }

  private async extract(
    res: Extract<SafeFetchResult, { kind: 'body' }>,
    requestedUrl: string,
    s: PageSettings,
    signal: AbortSignal,
  ): Promise<ReadPage> {
    const { readabilityMinChars, readabilityMaxElements, readabilityMaxDepth } = s;
    const limits = { readabilityMinChars, readabilityMaxElements, readabilityMaxDepth };
    const { page, share } = await this.extractor.extract({ page: res, limits }, signal);
    const cover = share?.image ? [{ url: share.image, alt: null }] : [];
    return {
      requestedUrl,
      finalUrl: res.finalUrl,
      title: page.title,
      text: page.text,
      bytesTruncated: res.truncated,
      share,
      pictures: absolutePictures([...cover, ...page.pictures], res.finalUrl),
      opened: false,
    };
  }

  private cached(url: string, settingsKey: string): ReadPage | null {
    const entry = this.cache.get(url);
    if (!entry) return null;
    this.cache.delete(url);
    if (entry.expiresAt <= this.clock.now() || entry.settingsKey !== settingsKey) return null;
    this.cache.set(url, entry);
    return entry.page;
  }

  private store(page: ReadPage, s: PageSettings): void {
    if (page.text === '') return;
    const { cacheSec, cacheEntries } = s;
    this.cache.delete(page.requestedUrl);
    this.cache.set(page.requestedUrl, {
      page,
      expiresAt: this.clock.now() + cacheSec * 1000,
      settingsKey: pageSettingsKey(s),
    });
    for (const key of this.cache.keys()) {
      if (this.cache.size <= cacheEntries) break;
      this.cache.delete(key);
    }
  }
}
