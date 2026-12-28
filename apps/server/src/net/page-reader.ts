import { isBilibiliHost } from '../bilibili/ids.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import type { PagePicture, PageShareInfo } from './html-text.js';
import { PageExtractor } from './page-extractor.js';
import { SafeFetchError, type SafeFetcher, type SafeFetchFailure } from './safe-fetch.js';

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
}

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
function pageSettingsKey(s: RuntimeSettings['fetchUrl']): string {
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
 * The fetch, extraction and cache behind fetch_url and the cards of shared pages. Bilibili pages
 * are refused, on the first URL and on every redirect: they need the Bilibili tools, and the app
 * requests no Bilibili page itself.
 * Read pages stay in an in-memory LRU keyed by the requested URL, so the next offset of a page
 * needs no new request, as long as the settings that shaped the page are unchanged.
 */
export class PageReader {
  private readonly fetcher: SafeFetcher;
  private readonly settings: AppSettingsService;
  private readonly clock: Clock;
  private readonly extractor: PageExtractor;
  /** Insertion order is recency order: a hit moves its entry to the end. */
  private readonly cache = new Map<
    string,
    { page: ReadPage; expiresAt: number; settingsKey: string }
  >();

  constructor(opts: {
    fetcher: SafeFetcher;
    settings: AppSettingsService;
    clock: Clock;
    extractor?: PageExtractor;
  }) {
    this.fetcher = opts.fetcher;
    this.settings = opts.settings;
    this.clock = opts.clock;
    this.extractor = opts.extractor ?? sharedExtractor;
  }

  /** The page's text; a page without any fails as 'empty'. */
  async read(url: string, time: ToolTimeSlot): Promise<ReadPageResult> {
    const res = await this.load(url, time);
    return res.ok && res.page.text === '' ? { ok: false, reason: 'empty' } : res;
  }

  /** What the page says for sharing it, a page without readable text included. */
  async preview(url: string, time: ToolTimeSlot): Promise<PagePreviewResult> {
    const res = await this.load(url, time);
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
  private async load(url: string, time: ToolTimeSlot): Promise<ReadPageResult> {
    const s = this.settings.get().fetchUrl;
    const settingsKey = pageSettingsKey(s);
    const cached = this.cached(url, settingsKey);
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
      const limits = {
        readabilityMinChars: s.readabilityMinChars,
        readabilityMaxElements: s.readabilityMaxElements,
        readabilityMaxDepth: s.readabilityMaxDepth,
      };
      const { page: extracted, share } = await this.extractor.extract(
        { page: res, limits },
        time.signal,
      );
      const cover = share?.image ? [{ url: share.image, alt: null }] : [];
      page = {
        requestedUrl: url,
        finalUrl: res.finalUrl,
        title: extracted.title,
        text: extracted.text,
        bytesTruncated: res.truncated,
        share,
        pictures: absolutePictures([...cover, ...extracted.pictures], res.finalUrl),
      };
    } catch (err) {
      if (err instanceof SafeFetchError) {
        const reason = err.reason === 'blocked_host' && bilibili ? 'bilibili_host' : err.reason;
        return err.detail ? { ok: false, reason, detail: err.detail } : { ok: false, reason };
      }
      if (abortedByDeadline(time.signal)) return { ok: false, reason: 'timeout' };
      throw err;
    }
    if (page.text !== '') this.store(page, settingsKey, s.cacheSec, s.cacheEntries);
    return { ok: true, page };
  }

  private cached(url: string, settingsKey: string): ReadPage | null {
    const entry = this.cache.get(url);
    if (!entry) return null;
    this.cache.delete(url);
    if (entry.expiresAt <= this.clock.now() || entry.settingsKey !== settingsKey) return null;
    this.cache.set(url, entry);
    return entry.page;
  }

  private store(page: ReadPage, settingsKey: string, cacheSec: number, cacheEntries: number): void {
    this.cache.delete(page.requestedUrl);
    this.cache.set(page.requestedUrl, {
      page,
      expiresAt: this.clock.now() + cacheSec * 1000,
      settingsKey,
    });
    for (const key of this.cache.keys()) {
      if (this.cache.size <= cacheEntries) break;
      this.cache.delete(key);
    }
  }
}
