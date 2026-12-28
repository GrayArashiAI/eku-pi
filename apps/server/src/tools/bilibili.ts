import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { headOf, sliceEnd } from '@eku-pi/shared';
import { Type } from 'typebox';
import {
  type BilibiliService,
  type BiliFailure,
  type BiliResult,
  type SpeechText,
  type VideoInfo,
  validBilibiliQuery,
} from '../bilibili/service.js';
import type { RoleScope } from '../providers/role-steps.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { formatCount } from '../util/text.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';
import { formatLocalDateTime } from '../util/zoned-time.js';

export const BILIBILI_VIDEO_TOOL = 'bilibili_video';
export const BILIBILI_SEARCH_TOOL = 'bilibili_search';
export const BILIBILI_SUBTITLES_TOOL = 'bilibili_subtitles';

const VIDEO_PARAM = 'BV 号、av 号、视频网址或 b23.tv 短链。';
const SUBTITLES_WITH_TRANSCRIPTION =
  '读 B 站视频里说了什么，问视频内容时用它，不要只看标题和简介就下结论。先给 UP 主上传的中文字幕，没有就给 B 站的 AI 字幕，都没有就下载音频转写成文字（要等一会儿）。很长时分段返回，用 offset 继续读。';
const SUBTITLES_ONLY =
  '读 B 站视频的字幕，问视频内容时用它，不要只看标题和简介就下结论。先给 UP 主上传的中文字幕，没有就给 B 站的 AI 字幕。没有字幕的视频读不了。很长时分段返回，用 offset 继续读。';

const videoSchema = Type.Object({
  video: Type.String({ description: VIDEO_PARAM }),
});

const searchSchema = Type.Object({
  query: Type.String({ description: '搜索词。' }),
});

const subtitlesSchema = Type.Object({
  video: Type.String({ description: VIDEO_PARAM }),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: '从第几个字开始读，默认 0；上一段结果的末尾会写下一段的 offset。',
    }),
  ),
});

type Failure = Extract<BiliResult<never>, { ok: false }>;
type FailureReason = BiliFailure | 'tool_budget';

export type BilibiliVideoDetails =
  { ok: true; id: string; page: number | null } | { ok: false; reason: FailureReason };

export type BilibiliSearchDetails =
  { ok: true; count: number } | { ok: false; reason: FailureReason | 'query' };

export type BilibiliSubtitlesDetails =
  | {
      ok: true;
      id: string;
      page: number | null;
      source: SpeechText['source'];
      fallbackReason: SpeechText['fallbackReason'];
      offset: number;
      end: number;
      total: number;
    }
  | {
      ok: false;
      reason: FailureReason | 'offset';
      /** Subtitles were refused for the login before the transcription failed. */
      login?: 'login_missing' | 'login_expired';
    };

function result<D extends { ok: boolean }>(text: string, details: D) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

const LOGIN_TEXT = {
  login_expired: 'B 站登录已失效，取不到字幕，要等主人换新的登录信息。',
  login_missing: '这个视频的字幕要登录才能取，但没有配置 B 站登录。',
} as const;

/** What the model reads when a Bilibili lookup failed. */
export function bilibiliFailureText(failure: Failure, now: number): string {
  const text = reasonText(failure, now);
  // A transcription that failed after the login kept the subtitles away still names the login:
  // a working login is what would make the subtitles readable.
  return failure.login ? `${LOGIN_TEXT[failure.login]}\n${text}` : text;
}

function reasonText(failure: Failure, now: number): string {
  switch (failure.failure) {
    case 'invalid_ref':
      return '没认出视频：要 BV 号、av 号、视频网址或 b23.tv 短链，前后不要有别的字。';
    case 'short_link':
      return '短链没能展开成视频网址。';
    case 'blocked':
      return 'B 站拦截了这次请求（412）。先别再查 B 站，过一会儿再说。';
    case 'cooling_down':
      return `B 站刚拦截过请求，${coolingMinutes(failure, now)} 分钟内先别查 B 站。`;
    case 'login_expired':
    case 'login_missing':
      return LOGIN_TEXT[failure.failure];
    case 'no_subtitles':
      return '这个视频没有字幕。';
    case 'not_found':
      return '找不到这个视频：可能已删除，或者网址不对。';
    case 'members_only':
      return '这个视频要大会员或充电才能看。';
    case 'timeout':
      return 'B 站这次没响应（超时）。';
    case 'unavailable':
      return 'B 站工具现在用不了。';
    case 'output_too_large':
    case 'failed':
      return `出错了：${failure.message}`;
    case 'too_long':
      // The transcriber writes this one, with the duration and the limit in it.
      return failure.message;
    case 'no_audio':
      return '这个视频取不到音频，没法转写。';
    case 'audio_too_large':
      return '这个视频的音频太大，没法转写。';
    case 'no_speech':
      return '视频里没有人说话。';
    case 'transcribe_failed':
      return `转写失败：${failure.message}。`;
    case 'empty_search':
      return 'B 站没有搜到视频。';
    case 'aborted':
      // The service turns an aborted run into a timeout or the turn's own abort.
      throw new Error('An aborted Bilibili run reached the tool');
  }
}

function coolingMinutes(failure: Failure, now: number): number {
  const until = failure.cooldownUntil;
  if (until === undefined) throw new Error('A cooling_down failure without its end');
  return Math.max(1, Math.ceil((until - now) / 60_000));
}

/** A refused search says nothing about videos: those are still looked up by their link. */
function searchFailureText(failure: Failure, now: number, webSearch: boolean): string {
  const other = webSearch ? '想找视频就用 web_search 搜，搜索词里带上「B站」。' : '';
  switch (failure.failure) {
    case 'blocked':
      return `B 站这会儿不让搜索。${other}`;
    case 'cooling_down':
      return `B 站刚拒绝过搜索，${coolingMinutes(failure, now)} 分钟内搜不了。${other}`;
    default:
      return bilibiliFailureText(failure, now);
  }
}

/** H:MM:SS from an hour on, M:SS below. */
function formatDuration(totalSec: number): string {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function cutDescription(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${headOf(text, maxChars)}…`;
}

export function renderVideoInfo(
  info: VideoInfo,
  opts: { timeZone: string; descriptionMaxChars: number },
): string {
  const lines = [`《${info.title}》`];
  if (info.uploader !== null) lines.push(`UP主：${info.uploader}`);
  if (info.publishedAt !== null) {
    lines.push(`发布：${formatLocalDateTime(info.publishedAt, opts.timeZone)}`);
  }
  if (info.durationSec !== null) lines.push(`时长：${formatDuration(info.durationSec)}`);
  const stats = [
    ...(info.views !== null ? [`播放 ${formatCount(info.views)}`] : []),
    ...(info.likes !== null ? [`点赞 ${formatCount(info.likes)}`] : []),
    ...(info.comments !== null ? [`评论 ${formatCount(info.comments)}`] : []),
  ];
  if (stats.length > 0) lines.push(stats.join('｜'));
  lines.push(`网址：${info.url}`);
  if (info.page !== null) lines.push(`分P：第 ${info.page} P`);
  if (info.t !== null) lines.push(`时间点：${formatDuration(info.t)}`);
  const description = opts.descriptionMaxChars > 0 ? info.description : '';
  if (description !== '') {
    lines.push(`简介：${cutDescription(description, opts.descriptionMaxChars)}`);
  }
  return lines.join('\n');
}

export function renderSearchResults(
  query: string,
  entries: readonly VideoInfo[],
  timeZone: string,
): string {
  const lines = [`B 站搜索「${query}」：`];
  entries.forEach((info, i) => {
    const parts = [
      `${i + 1}. 《${info.title}》`,
      ...(info.uploader !== null ? [`UP主 ${info.uploader}`] : []),
      ...(info.publishedAt !== null
        ? [formatLocalDateTime(info.publishedAt, timeZone).slice(0, 10)]
        : []),
      ...(info.durationSec !== null ? [formatDuration(info.durationSec)] : []),
      ...(info.views !== null ? [`播放 ${formatCount(info.views)}`] : []),
    ];
    lines.push(parts.join('｜'), info.url);
  });
  return lines.join('\n');
}

function speechHeader(title: string, speech: SpeechText): string[] {
  switch (speech.source) {
    case 'uploader':
      if (speech.language === null) throw new Error('An uploader track without its language');
      return [`《${title}》的字幕（UP 主上传，${speech.language}）：`];
    case 'ai':
      return [`《${title}》的字幕（B 站 AI 生成，可能有错字）：`];
    case 'transcribed': {
      const reason =
        speech.fallbackReason === 'login_missing'
          ? '（没有配置 B 站登录，取不到字幕，下面是下载音频后的转写。）'
          : speech.fallbackReason === 'login_expired'
            ? '（B 站登录已失效，取不到字幕，下面是下载音频后的转写。）'
            : '（视频没有字幕，下面是下载音频后的转写。）';
      return [reason, `《${title}》的语音转写（可能有错字）：`];
    }
  }
}

/**
 * bilibili_video, bilibili_search and, where they can be read, bilibili_subtitles: Bilibili
 * through yt-dlp only. Their time counts against the turn's external-tool budget instead of the
 * reply timeout.
 */
export function createBilibiliTools(deps: {
  service: Pick<BilibiliService, 'videoInfo' | 'search' | 'speech'>;
  scope: RoleScope;
  settings: AppSettingsService;
  /** false leaves bilibili_subtitles out: neither a login nor the transcription is there. */
  subtitles: boolean;
  /** The transcription fallback is usable for this entity's model group. */
  transcription: boolean;
  /** web_search is there too, so a refused search points to it. */
  webSearch: boolean;
  time: ToolTime;
  clock: Clock;
}): ToolDefinition[] {
  const failed = (failure: Failure) => bilibiliFailureText(failure, deps.clock.now());

  const video = defineTool({
    name: BILIBILI_VIDEO_TOOL,
    label: 'B 站视频',
    description: '查 B 站视频的信息：标题、UP 主、发布时间、时长、播放数据和简介。',
    parameters: videoSchema,
    async execute(_toolCallId, params, signal) {
      const span = beginSpan(deps.time, signal);
      if (!span) {
        return result<BilibiliVideoDetails>(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
      }
      let res: BiliResult<VideoInfo>;
      try {
        res = await deps.service.videoInfo(params.video, span);
      } finally {
        span.end();
      }
      if (!res.ok) {
        return result<BilibiliVideoDetails>(failed(res), { ok: false, reason: res.failure });
      }
      const settings = deps.settings.get();
      const text = renderVideoInfo(res.value, {
        timeZone: settings.timeZone,
        descriptionMaxChars: settings.bilibili.descriptionMaxChars,
      });
      return result<BilibiliVideoDetails>(text, {
        ok: true,
        id: res.value.id,
        page: res.value.page,
      });
    },
  });

  const search = defineTool({
    name: BILIBILI_SEARCH_TOOL,
    label: 'B 站搜索',
    description:
      '在 B 站搜视频，返回前几条结果的标题、UP 主、时长、播放数和网址。聊天里的 B 站卡片只有标题时，按标题搜。',
    parameters: searchSchema,
    async execute(_toolCallId, params, signal) {
      if (!validBilibiliQuery(params.query)) {
        return result<BilibiliSearchDetails>(
          '搜索词不能为空，不能换行，不能有控制字符，首尾不能有空格，最多 100 个字。',
          { ok: false, reason: 'query' },
        );
      }
      const span = beginSpan(deps.time, signal);
      if (!span) {
        return result<BilibiliSearchDetails>(TOOL_BUDGET_TEXT, {
          ok: false,
          reason: 'tool_budget',
        });
      }
      let res: BiliResult<VideoInfo[]>;
      try {
        const count = deps.settings.get().bilibili.searchResults;
        res = await deps.service.search(params.query, count, span);
      } finally {
        span.end();
      }
      if (!res.ok) {
        return result<BilibiliSearchDetails>(
          searchFailureText(res, deps.clock.now(), deps.webSearch),
          { ok: false, reason: res.failure },
        );
      }
      const text = renderSearchResults(params.query, res.value, deps.settings.get().timeZone);
      return result<BilibiliSearchDetails>(text, { ok: true, count: res.value.length });
    },
  });

  const subtitles = defineTool({
    name: BILIBILI_SUBTITLES_TOOL,
    label: 'B 站字幕',
    description: deps.transcription ? SUBTITLES_WITH_TRANSCRIPTION : SUBTITLES_ONLY,
    parameters: subtitlesSchema,
    async execute(_toolCallId, params, signal) {
      const span = beginSpan(deps.time, signal);
      if (!span) {
        return result<BilibiliSubtitlesDetails>(TOOL_BUDGET_TEXT, {
          ok: false,
          reason: 'tool_budget',
        });
      }
      let res: BiliResult<{ info: VideoInfo; speech: SpeechText }>;
      try {
        res = await deps.service.speech(params.video, deps.scope, deps.transcription, span);
      } finally {
        span.end();
      }
      if (!res.ok) {
        return result<BilibiliSubtitlesDetails>(failed(res), {
          ok: false,
          reason: res.failure,
          ...(res.login ? { login: res.login } : {}),
        });
      }
      const { info, speech } = res.value;
      const total = speech.text.length;
      const offset = params.offset ?? 0;
      if (offset >= total) {
        return result<BilibiliSubtitlesDetails>(`offset 超过了总字数（共 ${total} 字）。`, {
          ok: false,
          reason: 'offset',
        });
      }
      const maxChars = deps.settings.get().bilibili.subtitleMaxChars;
      const end = sliceEnd(speech.text, Math.min(total, offset + maxChars));
      const lines = [...speechHeader(info.title, speech), speech.text.slice(offset, end)];
      if (end < total) {
        lines.push(
          `（第 ${offset + 1}–${end} 字，共 ${total} 字。还有 ${total - end} 字，用 offset=${end} 读下一段。）`,
        );
      }
      return result<BilibiliSubtitlesDetails>(lines.join('\n'), {
        ok: true,
        id: info.id,
        page: info.page,
        source: speech.source,
        fallbackReason: speech.fallbackReason,
        offset,
        end,
        total,
      });
    },
  });

  return deps.subtitles ? [video, search, subtitles] : [video, search];
}
