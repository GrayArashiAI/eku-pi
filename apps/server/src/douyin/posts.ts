import { z } from 'zod';
import { SafeFetchError, type SafeFetcher, type SafeFetchResult } from '../net/safe-fetch.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import { httpsUrl, linkCandidates } from '../util/web-address.js';

/** The page that shared links lead to. It shows public posts, picture posts too, without a login. */
const SHARE_PAGE_URL = 'https://www.iesdouyin.com/share/video/';
const SHORT_LINK_HOST = 'v.douyin.com';

/** Without "Mobile" the share page redirects to the desktop site, which is empty without scripts. */
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Mobile; compatible; eku-pi)';

const POST_HOSTS: ReadonlySet<string> = new Set([
  'douyin.com',
  'www.douyin.com',
  'm.douyin.com',
  'jingxuan.douyin.com',
  'iesdouyin.com',
  'www.iesdouyin.com',
  'm.iesdouyin.com',
]);

/** What a link names: a post, or a short link that leads to something on Douyin. */
export type DouyinRef = { kind: 'post'; id: string } | { kind: 'short'; code: string };

function refOf(address: string): DouyinRef | null {
  const url = URL.parse(address);
  if (!url) return null;
  // Chinese typed right after the link is percent-encoded here, so it ends the code and the id.
  if (url.host === SHORT_LINK_HOST) {
    const code = /^\/([\w-]{1,40})(?![\w-])/.exec(url.pathname)?.[1];
    return code === undefined ? null : { kind: 'short', code };
  }
  if (!POST_HOSTS.has(url.host)) return null;
  const id =
    /^\/(?:share\/|m\/)?(?:video|note|slides)\/(\d{1,20})(?!\w)/.exec(url.pathname)?.[1] ??
    // A post opened over a list keeps the list's address.
    /^\d{1,20}(?!\w)/.exec(url.searchParams.get('modal_id') ?? '')?.[0];
  return id === undefined ? null : { kind: 'post', id };
}

/** The post a link names, also inside the text Douyin's share button copies; null for others. */
export function parseDouyinRef(text: string): DouyinRef | null {
  for (const address of linkCandidates(text)) {
    const ref = refOf(address);
    if (ref) return ref;
  }
  return null;
}

export interface DouyinPost {
  id: string;
  authorName: string;
  /** Epoch ms. */
  postedAt: number | null;
  text: string;
  /** What Douyin shows above the post, such as that the author declared it made with AI. */
  notice: string | null;
  likes: number | null;
  comments: number | null;
  collects: number | null;
  shares: number | null;
  /** The URLs of a picture post; empty for a video. */
  pictures: readonly string[];
  video: { durationSec: number | null; cover: string | null; file: string | null } | null;
}

export type DouyinFailure =
  'not_post' | 'not_found' | 'timeout' | 'fake_ip' | 'unreachable' | 'unreadable';

export type DouyinResult = { ok: true; post: DouyinPost } | { ok: false; reason: DouyinFailure };

const count = z.number().nullish();
const text = z.string().nullish();
const addresses = z.looseObject({ url_list: z.array(z.string()).nullish() }).nullish();

// Only what is shown is read; anything of it may be missing.
const postSchema = z.looseObject({
  aweme_id: z.string(),
  desc: text,
  create_time: count,
  author: z.looseObject({ nickname: text }).nullish(),
  statistics: z
    .looseObject({
      digg_count: count,
      comment_count: count,
      collect_count: count,
      share_count: count,
    })
    .nullish(),
  risk_infos: z.looseObject({ content: text }).nullish(),
  images: z.array(addresses).nullish(),
  video: z.looseObject({ duration: count, cover: addresses, play_addr: addresses }).nullish(),
});
const pageSchema = z.looseObject({
  videoInfoRes: z.looseObject({ item_list: z.array(z.unknown()) }),
});
const routerDataSchema = z.looseObject({ loaderData: z.record(z.string(), z.unknown()) });

type RawPost = z.infer<typeof postSchema>;

/** The last address is the JPEG; the ones before are the same picture as WebP. */
function addressOf(raw: z.infer<typeof addresses>): string | null {
  return httpsUrl(raw?.url_list?.at(-1));
}

function toPost(raw: RawPost): DouyinPost {
  const { statistics: counts, video } = raw;
  const pictures = raw.images ?? [];
  return {
    id: raw.aweme_id,
    authorName: raw.author?.nickname?.trim() || '（没有名字）',
    postedAt: raw.create_time ? raw.create_time * 1000 : null,
    text: raw.desc?.trim() ?? '',
    notice: raw.risk_infos?.content?.trim() || null,
    likes: counts?.digg_count ?? null,
    comments: counts?.comment_count ?? null,
    collects: counts?.collect_count ?? null,
    shares: counts?.share_count ?? null,
    pictures: pictures.map(addressOf).filter((url) => url !== null),
    // The "video" of a picture post is its music.
    video:
      pictures.length === 0 && video
        ? {
            durationSec: video.duration ? Math.round(video.duration / 1000) : null,
            cover: addressOf(video.cover),
            file: addressOf(video.play_addr),
          }
        : null,
  };
}

/** The post in the data the share page hands to its own script. */
function readSharePage(html: string): DouyinResult {
  const data = /window\._ROUTER_DATA\s*=\s*(\{.*?\})\s*;?\s*<\/script>/s.exec(html)?.[1];
  if (data === undefined) return { ok: false, reason: 'unreadable' };
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const router = routerDataSchema.safeParse(json);
  if (!router.success) return { ok: false, reason: 'unreadable' };
  // The key names the page's route, which differs between videos and picture posts.
  for (const part of Object.values(router.data.loaderData)) {
    const page = pageSchema.safeParse(part);
    if (!page.success) continue;
    const [item] = page.data.videoInfoRes.item_list;
    if (item === undefined) return { ok: false, reason: 'not_found' };
    const post = postSchema.safeParse(item);
    return post.success
      ? { ok: true, post: toPost(post.data) }
      : { ok: false, reason: 'unreadable' };
  }
  return { ok: false, reason: 'unreadable' };
}

/** Reads public posts on Douyin from the page its share links lead to. */
export class DouyinPostReader {
  constructor(
    private readonly opts: {
      fetcher: Pick<SafeFetcher, 'fetch'>;
      settings: AppSettingsService;
      clock: Clock;
    },
  ) {}

  /** A halted turn rejects with the signal's reason. */
  async read(ref: DouyinRef, time: ToolTimeSlot): Promise<DouyinResult> {
    try {
      const id = ref.kind === 'post' ? ref.id : await this.expand(ref.code, time);
      if (id === null) return { ok: false, reason: 'not_post' };
      const res = await this.fetch(`${SHARE_PAGE_URL}${id}/`, time);
      if (res.kind !== 'body') {
        throw new Error('The share page fetch followed every redirect yet got one back');
      }
      return readSharePage(res.body.toString('utf8'));
    } catch (err) {
      if (err instanceof SafeFetchError) {
        const { reason } = err;
        return reason === 'timeout' || reason === 'fake_ip'
          ? { ok: false, reason }
          : { ok: false, reason: 'unreachable' };
      }
      if (abortedByDeadline(time.signal)) return { ok: false, reason: 'timeout' };
      throw err;
    }
  }

  /** The id of the post a short link leads to; null when it leads to something else. */
  private async expand(code: string, time: ToolTimeSlot): Promise<string | null> {
    const res = await this.fetch(`https://${SHORT_LINK_HOST}/${code}/`, time, () => 'stop');
    const ref = res.kind === 'redirect' ? refOf(res.location) : null;
    return ref?.kind === 'post' ? ref.id : null;
  }

  private async fetch(
    url: string,
    time: ToolTimeSlot,
    onRedirect?: () => 'stop',
  ): Promise<SafeFetchResult> {
    const { fetcher, settings, clock } = this.opts;
    const s = settings.get().fetchUrl;
    const timeoutMs = stageTimeoutMs(s.timeoutSec * 1000, time.deadline, clock.now());
    if (timeoutMs <= 0) throw new SafeFetchError('timeout', 'the turn has no time left');
    return await fetcher.fetch({
      url,
      accept: 'page',
      limits: {
        timeoutMs,
        maxBytes: s.maxBytes,
        maxRedirects: s.maxRedirects,
        allowedPorts: s.allowedPorts,
      },
      userAgent: USER_AGENT,
      signal: time.signal,
      ...(onRedirect ? { onRedirect } : {}),
    });
  }
}
