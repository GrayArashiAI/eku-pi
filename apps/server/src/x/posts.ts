import { z } from 'zod';
import { SafeFetchError, type SafeFetcher } from '../net/safe-fetch.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';

/** FxTwitter reads public posts without a login; X itself offers no such access. */
const FXTWITTER_STATUS_URL = 'https://api.fxtwitter.com/2/status/';

/** X itself, and the mirrors people paste so that a chat app shows a preview. */
const POST_HOSTS: ReadonlySet<string> = new Set(
  ['x.com', 'twitter.com', 'fixupx.com', 'fixvx.com', 'fxtwitter.com', 'vxtwitter.com'].flatMap(
    (host) => [host, `www.${host}`, `mobile.${host}`],
  ),
);

/**
 * The first web address in a text. One that follows a printable ASCII character directly is part
 * of something longer, such as the query of an address written without its scheme.
 */
const WEB_ADDRESS_RE = /(?<![!-~])https?:\/\/\S+/i;

/** The id of the post a link names, or null when it is no link to a post on X. */
export function parsePostId(link: string): string | null {
  const url = URL.parse(WEB_ADDRESS_RE.exec(link)?.[0] ?? `https://${link.trim()}`);
  if (!url || !POST_HOSTS.has(url.host)) return null;
  const segments = url.pathname.split('/').slice(1);
  // Links without the author's name have /i/ or /i/web/ in its place.
  const kindAt = segments[0] === 'i' && segments[1] === 'web' ? 2 : 1;
  if (!/^\w{1,15}$/.test(segments[0] ?? '')) return null;
  const [kind = '', id = ''] = segments.slice(kindAt);
  if (!/^status(es)?$/i.test(kind)) return null;
  // Chinese typed right after the link is percent-encoded here, so it ends the id.
  return /^\d{1,20}(?!\w)/.exec(id)?.[0] ?? null;
}

export interface PostMedia {
  kind: 'photo' | 'video' | 'gif';
  /** The picture, or a video's cover; null when the reply had no https URL for it. */
  picture: string | null;
  /** The MP4 of a video or GIF: the best one within the size that can be opened and sent. */
  video: string | null;
  alt: string | null;
  durationSec: number | null;
}

export interface PostPoll {
  choices: ReadonlyArray<{ label: string; percentage: number }>;
  votes: number;
  /** What is left, as FxTwitter words it; null when the poll has ended. */
  timeLeft: string | null;
}

export interface Post {
  id: string;
  authorName: string;
  handle: string;
  /** Epoch ms. */
  postedAt: number | null;
  text: string;
  /** A long-form article, whose post says nothing but its link. */
  article: { title: string; text: string } | null;
  replies: number | null;
  reposts: number | null;
  likes: number | null;
  views: number | null;
  sensitive: boolean;
  replyingTo: { handle: string; postId: string | null } | null;
  media: readonly PostMedia[];
  /** 'gone': the quoted post cannot be read any more. */
  quote: Post | 'gone' | null;
  poll: PostPoll | null;
  communityNote: string | null;
}

export type PostFailure =
  'not_found' | 'private' | 'timeout' | 'fake_ip' | 'unreachable' | 'unreadable';

export type PostResult = { ok: true; post: Post } | { ok: false; reason: PostFailure };

const count = z.number().nullish();
const text = z.string().nullish();

// Only what is shown is read; anything of it may be missing.
const postFields = {
  id: z.string(),
  text,
  author: z.looseObject({ name: text, screen_name: z.string() }),
  created_timestamp: count,
  replies: count,
  reposts: count,
  likes: count,
  views: count,
  possibly_sensitive: z.boolean().nullish(),
  replying_to: z.looseObject({ screen_name: z.string(), status: text }).nullish(),
  media: z
    .looseObject({
      all: z
        .array(
          z.looseObject({
            type: z.string(),
            url: text,
            thumbnail_url: text,
            altText: text,
            duration: count,
            formats: z
              .array(z.looseObject({ url: text, container: text, bitrate: count }))
              .nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
  poll: z
    .looseObject({
      choices: z.array(z.looseObject({ label: z.string(), percentage: z.number() })),
      total_votes: count,
      ends_at: text,
      time_left_en: text,
    })
    .nullish(),
  community_note: z.looseObject({ text }).nullish(),
  article: z
    .looseObject({
      title: text,
      preview_text: text,
      content: z.looseObject({ blocks: z.array(z.looseObject({ text })).nullish() }).nullish(),
    })
    .nullish(),
};
const quotedSchema = z.looseObject(postFields);
const postSchema = z.looseObject({ ...postFields, quote: z.unknown().optional() });
const replySchema = z.looseObject({ code: z.number(), status: postSchema.nullish() });

type RawPost = z.infer<typeof quotedSchema>;
type RawMedia = NonNullable<NonNullable<RawPost['media']>['all']>[number];

function httpsUrl(url: string | null | undefined): string | null {
  return url && URL.canParse(url) && new URL(url).protocol === 'https:' ? url : null;
}

/**
 * The MP4 with the highest bitrate whose size, estimated from it, is within the limit, or the
 * smallest one when none is.
 */
function videoUrl(m: RawMedia, maxBytes: number): string | null {
  const encodings = (m.formats ?? [])
    .flatMap(({ url, container, bitrate }) => {
      const link = httpsUrl(url);
      return container === 'mp4' && link !== null ? [{ link, bitrate: bitrate ?? 0 }] : [];
    })
    .sort((a, b) => b.bitrate - a.bitrate);
  const fits = (bitrate: number) => (bitrate * (m.duration ?? 0)) / 8 <= maxBytes;
  const chosen = encodings.find((e) => fits(e.bitrate)) ?? encodings.at(-1);
  return chosen ? chosen.link : httpsUrl(m.url);
}

interface PostContext {
  now: number;
  maxVideoBytes: number;
}

function toPost(raw: RawPost, quote: Post['quote'], { now, maxVideoBytes }: PostContext): Post {
  const media: PostMedia[] = [];
  for (const m of raw.media?.all ?? []) {
    if (m.type !== 'photo' && m.type !== 'video' && m.type !== 'gif') continue;
    media.push({
      kind: m.type,
      picture: httpsUrl(m.type === 'photo' ? m.url : m.thumbnail_url),
      video: m.type === 'photo' ? null : videoUrl(m, maxVideoBytes),
      alt: m.altText || null,
      durationSec: m.duration || null,
    });
  }
  const { poll, article } = raw;
  const blocks = (article?.content?.blocks ?? []).map((b) => b.text?.trim() ?? '').filter(Boolean);
  const endsAt = Date.parse(poll?.ends_at ?? '');
  return {
    id: raw.id,
    authorName: raw.author.name?.trim() || raw.author.screen_name,
    handle: raw.author.screen_name,
    postedAt: raw.created_timestamp ? raw.created_timestamp * 1000 : null,
    text: raw.text?.trim() ?? '',
    article: article
      ? { title: article.title ?? '', text: blocks.join('\n') || (article.preview_text ?? '') }
      : null,
    replies: raw.replies ?? null,
    reposts: raw.reposts ?? null,
    likes: raw.likes ?? null,
    views: raw.views ?? null,
    sensitive: raw.possibly_sensitive ?? false,
    replyingTo: raw.replying_to
      ? { handle: raw.replying_to.screen_name, postId: raw.replying_to.status || null }
      : null,
    media,
    quote,
    poll: poll
      ? {
          choices: poll.choices.map(({ label, percentage }) => ({ label, percentage })),
          votes: poll.total_votes ?? 0,
          timeLeft: endsAt <= now ? null : (poll.time_left_en ?? null),
        }
      : null,
    communityNote: raw.community_note?.text || null,
  };
}

function quoteOf(raw: unknown, context: PostContext): Post['quote'] {
  if (raw === null || raw === undefined) return null;
  // A tombstone stands for a post that was deleted, or whose author is private or suspended.
  if ((raw as { type?: unknown }).type === 'tombstone') return 'gone';
  const parsed = quotedSchema.safeParse(raw);
  return parsed.success ? toPost(parsed.data, null, context) : 'gone';
}

/** Reads single posts on X through FxTwitter's public API. */
export class XPostReader {
  constructor(
    private readonly opts: {
      fetcher: Pick<SafeFetcher, 'fetch'>;
      settings: AppSettingsService;
      clock: Clock;
    },
  ) {}

  /** A halted turn rejects with the signal's reason. */
  async read(id: string, time: ToolTimeSlot): Promise<PostResult> {
    const { fetcher, settings, clock } = this.opts;
    const s = settings.get().fetchUrl;
    const timeoutMs = stageTimeoutMs(s.timeoutSec * 1000, time.deadline, clock.now());
    if (timeoutMs <= 0) return { ok: false, reason: 'timeout' };
    let body: string;
    try {
      const res = await fetcher.fetch({
        url: `${FXTWITTER_STATUS_URL}${id}`,
        accept: 'page',
        limits: {
          timeoutMs,
          maxBytes: s.maxBytes,
          maxRedirects: s.maxRedirects,
          allowedPorts: s.allowedPorts,
        },
        userAgent: s.userAgent,
        signal: time.signal,
      });
      if (res.kind !== 'body') {
        throw new Error('The post fetch followed every redirect yet got one back');
      }
      body = res.body.toString('utf8');
    } catch (err) {
      if (err instanceof SafeFetchError) {
        if (err.reason === 'timeout' || err.reason === 'fake_ip') {
          return { ok: false, reason: err.reason };
        }
        if (err.reason === 'http_status') return { ok: false, reason: statusFailure(err) };
        return { ok: false, reason: 'unreachable' };
      }
      if (abortedByDeadline(time.signal)) return { ok: false, reason: 'timeout' };
      throw err;
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    const reply = replySchema.safeParse(json);
    if (!reply.success || !reply.data.status) return { ok: false, reason: 'unreadable' };
    const { status } = reply.data;
    const context = {
      now: clock.now(),
      maxVideoBytes: Math.min(s.videoMaxBytes, settings.get().media.uploadMaxBytes),
    };
    return { ok: true, post: toPost(status, quoteOf(status.quote, context), context) };
  }
}

function statusFailure(err: SafeFetchError): PostFailure {
  switch (err.detail?.status) {
    case 404:
      return 'not_found';
    case 401:
      return 'private';
    default:
      return 'unreachable';
  }
}
