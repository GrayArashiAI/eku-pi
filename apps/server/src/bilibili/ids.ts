const SHORT_LINK_HOSTS: readonly string[] = ['b23.tv', 'bili2233.cn'];

const BILIBILI_DOMAINS: readonly string[] = [
  'bilibili.com',
  'bilibili.cn',
  'bilibili.tv',
  'b23.tv',
  'bili2233.cn',
  'hdslb.com',
  'biliimg.com',
  'bilivideo.com',
  'bilivideo.cn',
  'acgvideo.com',
  'biliapi.net',
  'biliapi.com',
  'biligame.com',
  'bilibilicomics.com',
];

/** URL hostnames are lower-case already; a fully qualified name's trailing dot names the same host. */
function bareHost(hostname: string): string {
  return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
}

/**
 * b23.tv and bili2233.cn (no subdomains): the only Bilibili hosts the app itself requests, to read
 * a short link's redirect.
 */
export function isShortLinkHost(hostname: string): boolean {
  return SHORT_LINK_HOSTS.includes(bareHost(hostname));
}

/**
 * The Bilibili-owned domains and their subdomains: bilibili.com, bilibili.cn, bilibili.tv
 * (Bstation), the short-link hosts, the image and video hosts (hdslb.com, biliimg.com,
 * bilivideo.com, bilivideo.cn, acgvideo.com), the API hosts (biliapi.net, biliapi.com), games
 * (biligame.com) and comics (bilibilicomics.com).
 */
export function isBilibiliHost(hostname: string): boolean {
  const host = bareHost(hostname);
  return BILIBILI_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export type VideoRef =
  | {
      kind: 'video';
      /** Exactly one of bvid and aid is set. */
      bvid: string | null;
      /** The av number, digits only. */
      aid: string | null;
      /** The part (分P), from 1; null when the reference names none. */
      page: number | null;
      /** A time point in whole seconds; null when the reference names none. */
      t: number | null;
    }
  | { kind: 'short'; host: 'b23.tv' | 'bili2233.cn'; code: string };

export type VideoTarget = Extract<VideoRef, { kind: 'video' }>;
export type ShortRef = Extract<VideoRef, { kind: 'short' }>;

// BV ids are "BV" and ten base58 characters.
const BVID = /^BV[1-9A-HJ-NP-Za-km-z]{10}$/;
const AVID = /^av([1-9][0-9]{0,15})$/;
const PAGE = /^[1-9][0-9]{0,4}$/;
const SECONDS = /^\d+(\.\d+)?$/;
const SHORT_CODE = /^[0-9A-Za-z]{1,64}$/;
const VIDEO_HOSTS: readonly string[] = ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'];
const VIDEO_PATH = /^\/video\/([^/]+)\/?$/;
const SHORT_PATH = /^\/([^/]+)\/?$/;
const HTTP_PREFIX = /^https?:\/\//;

function idRef(id: string): VideoTarget | null {
  if (BVID.test(id)) return { kind: 'video', bvid: id, aid: null, page: null, t: null };
  const av = AVID.exec(id);
  if (av?.[1]) return { kind: 'video', bvid: null, aid: av[1], page: null, t: null };
  return null;
}

/** The one value of a query parameter; undefined when absent, null when given more than once. */
function single(url: URL, name: string): string | null | undefined {
  const values = url.searchParams.getAll(name);
  if (values.length === 0) return undefined;
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** An http(s) URL with no credentials and no port of its own, as shared links are. */
function plainWebUrl(url: URL): boolean {
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.port === ''
  );
}

/**
 * Reads a video page URL: bilibili.com, www.bilibili.com or m.bilibili.com with the path
 * /video/{BV id or av id} and an optional trailing slash. Of the query only p (a positive integer)
 * and t (seconds, floored) are kept, and a malformed or repeated one makes the URL no reference;
 * other parameters, tracking ones among them, do not name the video and are dropped.
 */
export function videoRefFromUrl(url: URL): VideoTarget | null {
  if (!plainWebUrl(url) || !VIDEO_HOSTS.includes(url.hostname)) return null;
  const id = VIDEO_PATH.exec(url.pathname)?.[1];
  const ref = id === undefined ? null : idRef(id);
  if (!ref) return null;
  const p = single(url, 'p');
  const t = single(url, 't');
  if (p === null || t === null) return null;
  if (p !== undefined && !PAGE.test(p)) return null;
  if (t !== undefined && !SECONDS.test(t)) return null;
  const seconds = t === undefined ? null : Math.floor(Number(t));
  if (seconds !== null && !Number.isSafeInteger(seconds)) return null;
  return { ...ref, page: p === undefined ? null : Number(p), t: seconds };
}

/**
 * A short link is its host and code and nothing else. A query or fragment is refused, not
 * dropped: the redirect is read for the code alone, and a p or t after b23.tv/BV… would be lost
 * without a trace. Comparing href also catches a bare ? or #, which search and hash leave out.
 */
function shortRefFromUrl(url: URL): ShortRef | null {
  if (!plainWebUrl(url) || !isShortLinkHost(url.hostname) || url.hostname.endsWith('.')) {
    return null;
  }
  if (url.href !== `${url.origin}${url.pathname}`) return null;
  const code = SHORT_PATH.exec(url.pathname)?.[1];
  if (code === undefined || !SHORT_CODE.test(code)) return null;
  return { kind: 'short', host: url.hostname === 'b23.tv' ? 'b23.tv' : 'bili2233.cn', code };
}

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/**
 * One reference, nothing around it (no whitespace, no other text): a BV id, an av id, a video
 * page URL (see videoRefFromUrl), or b23.tv/{code} or bili2233.cn/{code}, nothing after the code,
 * with or without http(s)://. Null for anything else.
 */
export function parseVideoRef(input: string): VideoRef | null {
  // The URL parser would drop surrounding and embedded whitespace without a trace.
  if (input === '' || /\s/u.test(input)) return null;
  const id = idRef(input);
  if (id) return id;
  if (input.startsWith('b23.tv/') || input.startsWith('bili2233.cn/')) {
    const url = parseUrl(`https://${input}`);
    return url && shortRefFromUrl(url);
  }
  if (!HTTP_PREFIX.test(input)) return null;
  const url = parseUrl(input);
  if (!url) return null;
  return isShortLinkHost(url.hostname) ? shortRefFromUrl(url) : videoRefFromUrl(url);
}

/**
 * The id yt-dlp reports for a Bilibili video: its BV id, with _p{n} for one part of a multi-part
 * video. The group is the BV id.
 */
export const YTDLP_VIDEO_ID = /^(BV[1-9A-HJ-NP-Za-km-z]{10})(?:_p[1-9][0-9]*)?$/;

/** The BV id of an id yt-dlp reported; throws for any other id. */
export function bvidOfYtDlpId(id: string): string {
  const bvid = YTDLP_VIDEO_ID.exec(id)?.[1];
  if (bvid === undefined) throw new Error(`Not a BV id: ${id}`);
  return bvid;
}

/** b23.tv/BV… names the video directly; other short codes need the redirect read. */
export function shortRefVideo(ref: ShortRef): VideoTarget | null {
  if (ref.host !== 'b23.tv' || !BVID.test(ref.code)) return null;
  return { kind: 'video', bvid: ref.code, aid: null, page: null, t: null };
}

/** BV… or av…: the id part of the video's page path. */
export function videoId(ref: VideoTarget): string {
  if (ref.bvid !== null) return ref.bvid;
  if (ref.aid !== null) return `av${ref.aid}`;
  throw new Error('A video reference without an id');
}

/** https://www.bilibili.com/video/{id}[?p=N][&t=S] */
export function canonicalVideoUrl(ref: VideoTarget): string {
  const query = [
    ...(ref.page !== null ? [`p=${ref.page}`] : []),
    ...(ref.t !== null ? [`t=${ref.t}`] : []),
  ];
  return `https://www.bilibili.com/video/${videoId(ref)}${query.length > 0 ? `?${query.join('&')}` : ''}`;
}
