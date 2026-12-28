import type { Logger } from 'pino';
import { z } from 'zod';
import type { UrlCacheRepository } from '../db/url-cache.js';
import { SafeFetchError, type SafeFetcher } from '../net/safe-fetch.js';
import type { RoleScope } from '../providers/role-steps.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import type { AudioTranscriber } from './audio.js';
import {
  bvidOfYtDlpId,
  canonicalVideoUrl,
  isShortLinkHost,
  parseVideoRef,
  type ShortRef,
  shortRefVideo,
  type VideoTarget,
  videoId,
  videoRefFromUrl,
  YTDLP_VIDEO_ID,
} from './ids.js';
import { searchArgs } from './search.js';
import type { SessdataStore } from './sessdata.js';
import { pickSubtitle, srtToText } from './subtitles.js';
import {
  hasControlCharacter,
  parseYtDlpJson,
  type YtDlpFailure,
  type YtDlpResult,
  type YtDlpRunner,
} from './yt-dlp.js';

export interface VideoInfo {
  /** BV id as yt-dlp reports it, without the _pN suffix. */
  id: string;
  page: number | null;
  /** Time point from the reference, seconds; not part of cache keys. */
  t: number | null;
  title: string;
  uploader: string | null;
  /** Epoch ms. */
  publishedAt: number | null;
  durationSec: number | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  description: string;
  /** The cover picture's URL, as Bilibili gives it. */
  cover: string | null;
  /** The canonical page URL with the reference's p and t. */
  url: string;
}

export interface SpeechText {
  source: 'uploader' | 'ai' | 'transcribed';
  language: string | null;
  text: string;
  /** Why subtitles were not used when source is 'transcribed'. */
  fallbackReason: 'none' | 'login_missing' | 'login_expired' | null;
}

export type BiliFailure =
  | YtDlpFailure
  | 'invalid_ref'
  | 'short_link'
  | 'no_subtitles'
  | 'login_missing'
  | 'login_expired'
  | 'too_long'
  | 'audio_too_large'
  | 'no_audio'
  | 'no_speech'
  | 'transcribe_failed'
  | 'empty_search';

type LoginFailure = 'login_missing' | 'login_expired';

export type BiliResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      failure: BiliFailure;
      message: string;
      cooldownUntil?: number;
      /** Set on a transcription failure when the login had kept the subtitles away first. */
      login?: LoginFailure;
    };

type Failure = Extract<BiliResult<never>, { ok: false }>;

const SEARCH_QUERY_MAX_CHARS = 100;

/** No line breaks or other control characters, no surrounding whitespace, 1..100 characters. */
export function validBilibiliQuery(query: string): boolean {
  const length = [...query].length;
  return (
    length >= 1 &&
    length <= SEARCH_QUERY_MAX_CHARS &&
    !hasControlCharacter(query) &&
    query.trim() === query
  );
}

const count = z.number().int().nonnegative().nullish();

// yt-dlp's info dict: only the fields read are checked, and every one but id and title may be
// missing or null. Formats, headers and cookies are never read.
const infoSchema = z.looseObject({
  id: z.string().regex(YTDLP_VIDEO_ID),
  title: z.string(),
  uploader: z.string().nullish(),
  timestamp: z.number().int().nullish(),
  duration: z.number().nonnegative().nullish(),
  view_count: count,
  like_count: count,
  comment_count: count,
  description: z.string().nullish(),
  thumbnail: z.string().nullish(),
});
type InfoJson = z.infer<typeof infoSchema>;

// A search entry has the title, uploader, date, length and views; the rest is missing.
const searchSchema = z.looseObject({ entries: z.array(infoSchema) });

const subtitlesSchema = infoSchema.extend({
  subtitles: z
    .record(z.string(), z.array(z.looseObject({ ext: z.string(), data: z.string().optional() })))
    .nullish(),
});

/** What bili_meta keeps: the video's own fields; page, t and url come from the reference. */
const metaPayloadSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  uploader: z.string().nullable(),
  publishedAt: z.number().nullable(),
  durationSec: z.number().nullable(),
  views: z.number().nullable(),
  likes: z.number().nullable(),
  comments: z.number().nullable(),
  description: z.string(),
  cover: z.string().nullable(),
});
type MetaPayload = z.infer<typeof metaPayloadSchema>;

const speechSchema = z.strictObject({
  source: z.enum(['uploader', 'ai', 'transcribed']),
  language: z.string().nullable(),
  text: z.string(),
  fallbackReason: z.enum(['none', 'login_missing', 'login_expired']).nullable(),
});

/** What bili_subtitles keeps: the text with the video it was read for. */
const subtitlePayloadSchema = z.strictObject({ meta: metaPayloadSchema, speech: speechSchema });

const shortPayloadSchema = z.strictObject({
  bvid: z.string().nullable(),
  aid: z.string().nullable(),
  page: z.number().int().positive().nullable(),
  t: z.number().int().nonnegative().nullable(),
});

function metaOf(info: InfoJson): MetaPayload {
  return {
    id: bvidOfYtDlpId(info.id),
    title: info.title,
    uploader: info.uploader ?? null,
    publishedAt: info.timestamp == null ? null : info.timestamp * 1000,
    durationSec: info.duration == null ? null : Math.round(info.duration),
    views: info.view_count ?? null,
    likes: info.like_count ?? null,
    comments: info.comment_count ?? null,
    description: info.description ?? '',
    cover: info.thumbnail ?? null,
  };
}

/** The info of a video as the reference named it: its part, time point and page URL. */
function infoFor(meta: MetaPayload, ref: { page: number | null; t: number | null }): VideoInfo {
  return {
    ...meta,
    page: ref.page,
    t: ref.t,
    url: canonicalVideoUrl({ kind: 'video', bvid: meta.id, aid: null, page: ref.page, t: ref.t }),
  };
}

/** Cache key of a video part; the time point does not change what the part is. */
function partKey(id: string, page: number | null): string {
  return `${id}:p${page ?? 1}`;
}

/**
 * The Bilibili tools' service: references, short links, video info, search and the spoken text,
 * all through yt-dlp. The app itself requests only b23.tv and bili2233.cn, to read a short
 * link's redirect.
 */
export class BilibiliService {
  constructor(
    private readonly opts: {
      runner: Pick<YtDlpRunner, 'run' | 'status'>;
      fetcher: SafeFetcher;
      cache: UrlCacheRepository;
      audio: Pick<AudioTranscriber, 'transcribe'>;
      sessdata: Pick<SessdataStore, 'markExpired' | 'loginState'>;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  /** The probe's result; a run whose spawn fails later does not change it. */
  available(): boolean {
    return this.opts.runner.status().available;
  }

  /**
   * A login is stored, expired or not. Bilibili gives subtitles only to a login; an expired one
   * counts, so she can say what is wrong with it.
   */
  hasLogin(): boolean {
    return this.opts.sessdata.loginState() !== 'missing';
  }

  async resolve(input: string, time: ToolTimeSlot): Promise<BiliResult<VideoTarget>> {
    const ref = parseVideoRef(input);
    if (!ref) return { ok: false, failure: 'invalid_ref', message: 'not a video reference' };
    if (ref.kind === 'video') return { ok: true, value: ref };
    const direct = shortRefVideo(ref);
    if (direct) return { ok: true, value: direct };
    return this.expand(ref, time);
  }

  async videoInfo(input: string, time: ToolTimeSlot): Promise<BiliResult<VideoInfo>> {
    const resolved = await this.resolve(input, time);
    if (!resolved.ok) return resolved;
    const ref = resolved.value;
    const { cache, clock } = this.opts;
    const cached = cache.get(
      'bili_meta',
      partKey(videoId(ref), ref.page),
      metaPayloadSchema,
      clock.now(),
    );
    if (cached) return { ok: true, value: infoFor(cached, ref) };

    const s = this.opts.settings.get().bilibili;
    const res = await this.opts.runner.run(
      {
        args: ['-J', '--no-playlist', '--skip-download', canonicalVideoUrl({ ...ref, t: null })],
        mode: 'video',
        useLogin: false,
        timeoutMs: stageTimeoutMs(s.runTimeoutSec * 1000, time.deadline, clock.now()),
        signal: time.signal,
      },
      async (exit) => metaOf(parseYtDlpJson(exit.stdout, infoSchema)),
    );
    if (!res.ok) return this.runFailure(res, time);
    this.storeMeta(res.value, ref);
    return { ok: true, value: infoFor(res.value, ref) };
  }

  async search(query: string, count: number, time: ToolTimeSlot): Promise<BiliResult<VideoInfo[]>> {
    if (!validBilibiliQuery(query)) {
      throw new Error('A Bilibili search query must be checked first');
    }
    const { clock } = this.opts;
    const s = this.opts.settings.get().bilibili;
    const res = await this.opts.runner.run(
      {
        args: searchArgs(query, count),
        mode: 'search',
        useLogin: false,
        timeoutMs: stageTimeoutMs(s.runTimeoutSec * 1000, time.deadline, clock.now()),
        signal: time.signal,
      },
      async (exit) => parseYtDlpJson(exit.stdout, searchSchema).entries.map(metaOf),
    );
    if (!res.ok) return this.runFailure(res, time);
    if (res.value.length === 0) {
      return { ok: false, failure: 'empty_search', message: 'no entries' };
    }
    return { ok: true, value: res.value.map((meta) => infoFor(meta, { page: null, t: null })) };
  }

  /**
   * The video's spoken text: the uploader's or Bilibili's AI subtitles, or with `transcribe` a
   * transcription of its audio when there are none. A login problem is reported either way.
   */
  async speech(
    input: string,
    scope: RoleScope,
    transcribe: boolean,
    time: ToolTimeSlot,
  ): Promise<BiliResult<{ info: VideoInfo; speech: SpeechText }>> {
    const resolved = await this.resolve(input, time);
    if (!resolved.ok) return resolved;
    const ref = resolved.value;
    const { cache, clock } = this.opts;
    const key = partKey(videoId(ref), ref.page);
    const cached = cache.get('bili_subtitles', key, subtitlePayloadSchema, clock.now());
    if (cached && this.loginStillApplies(cached.speech)) {
      return { ok: true, value: { info: infoFor(cached.meta, ref), speech: cached.speech } };
    }

    const s = this.opts.settings.get().bilibili;
    const res = await this.opts.runner.run(
      {
        args: [
          '-J',
          '--no-playlist',
          '--skip-download',
          '--write-subs',
          '--sub-langs',
          'all,-danmaku',
          canonicalVideoUrl({ ...ref, t: null }),
        ],
        mode: 'video',
        useLogin: true,
        timeoutMs: stageTimeoutMs(s.runTimeoutSec * 1000, time.deadline, clock.now()),
        signal: time.signal,
      },
      async (exit) => {
        const json = parseYtDlpJson(exit.stdout, subtitlesSchema);
        return {
          meta: metaOf(json),
          track: pickSubtitle(json.subtitles ?? {}),
          loginWarning: exit.loginWarning,
          login: exit.login,
        };
      },
    );
    if (!res.ok) return this.runFailure(res, time);
    const { meta, track } = res.value;
    this.storeMeta(meta, ref);
    const info = infoFor(meta, ref);

    let login: LoginFailure | null = null;
    const cookie = res.value.login;
    if (res.value.loginWarning && cookie.state === 'sent') {
      // Only the value this run sent: the owner may have saved a new one meanwhile.
      this.opts.sessdata.markExpired(cookie.updatedAt);
      login = 'login_expired';
    } else if (res.value.loginWarning && cookie.state === 'missing') {
      login = 'login_missing';
    } else if (cookie.state === 'expired') {
      login = 'login_expired';
    }

    const subtitleText = track ? srtToText(track.srt) : '';
    if (track && subtitleText !== '') {
      const speech: SpeechText = {
        source: track.source,
        language: track.language,
        text: subtitleText,
        fallbackReason: null,
      };
      this.storeSpeech(key, meta, speech);
      return { ok: true, value: { info, speech } };
    }
    if (!transcribe) {
      return login
        ? { ok: false, failure: login, message: 'subtitles need a valid login' }
        : { ok: false, failure: 'no_subtitles', message: 'the video has no subtitles' };
    }
    const transcript = await this.opts.audio.transcribe(info, scope, time);
    if (!transcript.ok) return login ? { ...transcript, login } : transcript;
    const speech: SpeechText = {
      source: 'transcribed',
      language: null,
      text: transcript.value,
      fallbackReason: login ?? 'none',
    };
    this.storeSpeech(key, meta, speech);
    return { ok: true, value: { info, speech } };
  }

  /**
   * A transcript stored because the login was missing or expired stands only while it still is:
   * once the owner has stored a working value, the subtitles may be there to read.
   */
  private loginStillApplies(speech: SpeechText): boolean {
    switch (speech.fallbackReason) {
      case 'login_missing':
        return this.opts.sessdata.loginState() === 'missing';
      case 'login_expired':
        return this.opts.sessdata.loginState() === 'expired';
      case 'none':
      case null:
        return true;
    }
  }

  /** Reads a short link's redirect; only b23.tv and bili2233.cn are ever requested. */
  private async expand(ref: ShortRef, time: ToolTimeSlot): Promise<BiliResult<VideoTarget>> {
    const { cache, clock } = this.opts;
    const key = `${ref.host}/${ref.code}`;
    const cached = cache.get('b23_expand', key, shortPayloadSchema, clock.now());
    if (cached) return { ok: true, value: { kind: 'video', ...cached } };

    const f = this.opts.settings.get().fetchUrl;
    const timeoutMs = stageTimeoutMs(f.timeoutSec * 1000, time.deadline, clock.now());
    if (timeoutMs <= 0) return { ok: false, failure: 'timeout', message: 'no time left to expand' };
    const shortLink: Failure = {
      ok: false,
      failure: 'short_link',
      message: 'the short link did not lead to a video',
    };
    let location: string;
    try {
      const res = await this.opts.fetcher.fetch({
        url: `https://${ref.host}/${ref.code}`,
        accept: 'page',
        limits: {
          timeoutMs,
          maxBytes: f.maxBytes,
          maxRedirects: f.maxRedirects,
          allowedPorts: f.allowedPorts,
        },
        userAgent: f.userAgent,
        signal: time.signal,
        // A video page is the answer and is never requested; another short link is followed;
        // anything else, other Bilibili pages included, is refused.
        onRedirect: (target) =>
          videoRefFromUrl(target) ? 'stop' : isShortLinkHost(target.hostname) ? 'follow' : 'refuse',
      });
      if (res.kind !== 'redirect') return shortLink;
      location = res.location;
    } catch (err) {
      if (err instanceof SafeFetchError) {
        this.opts.logger.info({ reason: err.reason, link: key }, 'Short link expansion failed');
        return shortLink;
      }
      if (abortedByDeadline(time.signal)) {
        return { ok: false, failure: 'timeout', message: 'the tool budget ran out' };
      }
      throw err;
    }
    const target = videoRefFromUrl(new URL(location));
    if (!target) return shortLink;
    const ttlMs = this.opts.settings.get().bilibili.shortLinkCacheDays * 86_400_000;
    const now = clock.now();
    const { bvid, aid, page, t } = target;
    cache.put('b23_expand', key, { bvid, aid, page, t }, now + ttlMs, now);
    return { ok: true, value: target };
  }

  /** A run that did not succeed; a halted turn rejects with its reason instead. */
  private runFailure(
    res: Extract<YtDlpResult<unknown>, { ok: false }>,
    time: ToolTimeSlot,
  ): Failure {
    if (res.failure === 'aborted' && time.signal.aborted) {
      if (abortedByDeadline(time.signal)) {
        return { ok: false, failure: 'timeout', message: 'the tool budget ran out' };
      }
      throw time.signal.reason;
    }
    return res;
  }

  private storeMeta(meta: MetaPayload, ref: { page: number | null; aid?: string | null }): void {
    const sec = this.opts.settings.get().bilibili.metaCacheSec;
    const now = this.opts.clock.now();
    const keys = new Set([partKey(meta.id, ref.page)]);
    // A reference by av number is looked up by that number next time.
    if (ref.aid != null) keys.add(partKey(`av${ref.aid}`, ref.page));
    for (const key of keys) this.opts.cache.put('bili_meta', key, meta, now + sec * 1000, now);
  }

  private storeSpeech(key: string, meta: MetaPayload, speech: SpeechText): void {
    const hours = this.opts.settings.get().bilibili.subtitleCacheHours;
    const now = this.opts.clock.now();
    this.opts.cache.put('bili_subtitles', key, { meta, speech }, now + hours * 3_600_000, now);
  }
}
