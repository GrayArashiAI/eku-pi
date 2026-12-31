import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { cutText, formatAbsoluteTimestamp, sanitizeUntrustedText } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { DouyinChapterReader, VideoChapters } from '../douyin/chapters.js';
import {
  type DouyinFailure,
  type DouyinPost,
  type DouyinPostReader,
  parseDouyinRef,
} from '../douyin/posts.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { formatCount, formatDuration } from '../util/text.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';
import { FAKE_IP_TEXT } from './fetch-url.js';

export const DOUYIN_POST_TOOL = 'douyin_post';

/** An address is about 300 characters long. */
const MAX_PICTURES = 9;

const douyinPostSchema = Type.Object({
  url: Type.String({ description: '抖音的网址，也可以是分享时复制的整段文字。' }),
});

export type DouyinPostDetails =
  { ok: true; id: string } | { ok: false; reason: DouyinFailure | 'url' | 'tool_budget' };

function result(text: string, details: DouyinPostDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

function failureText(reason: DouyinFailure): string {
  switch (reason) {
    case 'not_post':
      return '这个网址打开的不是抖音的视频或图文，也可能已经失效。';
    case 'not_found':
      return '找不到这个作品：可能已删除、不公开，或者网址不对。';
    case 'timeout':
      return '抖音太久没响应（超时）。';
    case 'fake_ip':
      return FAKE_IP_TEXT;
    case 'unreachable':
    case 'unreadable':
      return '这次没能读出这个作品。';
  }
}

function postLines(post: DouyinPost, o: { timeZone: string; maxChars: number }): string[] {
  const counts = [
    ['赞', post.likes],
    ['评论', post.comments],
    ['收藏', post.collects],
    ['转发', post.shares],
  ].flatMap(([noun, n]) => (typeof n === 'number' ? [`${noun} ${formatCount(n)}`] : []));
  const kind =
    post.pictures.length > 0
      ? [`图文，${post.pictures.length} 张图`]
      : post.video
        ? [
            post.video.durationSec === null
              ? '视频'
              : `视频，时长 ${formatDuration(post.video.durationSec)}`,
          ]
        : [];
  return [
    `作者：${post.authorName}`,
    ...(post.postedAt !== null
      ? [`时间：${formatAbsoluteTimestamp(new Date(post.postedAt), o.timeZone)}`]
      : []),
    ...kind,
    ...(counts.length > 0 ? [counts.join(' · ')] : []),
    ...(post.notice !== null ? [post.notice] : []),
    ...(post.text === '' ? ['（没有文案）'] : ['文案：', cutText(post.text, o.maxChars)]),
  ];
}

function chapterLines({ abstract, chapters }: VideoChapters): string[] {
  return [
    ...(abstract === '' ? [] : [abstract]),
    ...chapters.flatMap((c) => [
      `- ${[
        [...(c.atSec === null ? [] : [formatDuration(c.atSec)]), c.title].join(' '),
        ...(c.detail === '' ? [] : [c.detail]),
      ].join('：')}`,
      ...c.points.map((point) => `  - ${point}`),
    ]),
  ];
}

/** The addresses fetch_url opens. */
function mediaLines(post: DouyinPost, maxVideoSec: number): string[] {
  if (post.pictures.length > 0) {
    const rest = post.pictures.length - MAX_PICTURES;
    return [
      '图片：',
      ...post.pictures.slice(0, MAX_PICTURES).map((url) => `- ${url}`),
      ...(rest > 0 ? [`（还有 ${rest} 张没有列出。）`] : []),
    ];
  }
  const { video } = post;
  if (!video) return [];
  const tooLong = video.durationSec !== null && video.durationSec > maxVideoSec;
  return [
    ...(video.cover !== null ? [`封面：${video.cover}`] : []),
    ...(tooLong
      ? ['（视频太长，画面看不了。）']
      : video.file !== null
        ? [`视频文件：${video.file}`]
        : []),
  ];
}

/**
 * douyin_post: a video or picture post on Douyin, with what Douyin says the video is about. Its
 * time counts against the turn's external-tool budget.
 */
export function createDouyinPostTool(deps: {
  posts: Pick<DouyinPostReader, 'read'>;
  chapters: Pick<DouyinChapterReader, 'read'>;
  settings: AppSettingsService;
  /** fetch_url opens pictures and videos here, so the post's are listed with their addresses. */
  opensMedia: boolean;
  time: ToolTime;
}): ToolDefinition<typeof douyinPostSchema, DouyinPostDetails> {
  return defineTool({
    name: DOUYIN_POST_TOOL,
    label: '看抖音',
    description: `看抖音上的一个视频或图文：文案、作者、时间和点赞数，部分视频还有抖音整理的章节要点。${deps.opensMedia ? '里面的图片和视频用 fetch_url 打开。' : ''}`,
    parameters: douyinPostSchema,
    async execute(_toolCallId, params, signal) {
      const ref = parseDouyinRef(params.url);
      if (ref === null) {
        return result(
          '没认出抖音的网址，要 https://v.douyin.com/… 这样的分享网址，或者视频、图文的网址。',
          {
            ok: false,
            reason: 'url',
          },
        );
      }
      const span = beginSpan(deps.time, signal);
      if (!span) return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
      try {
        const res = await deps.posts.read(ref, span);
        if (!res.ok) {
          return result(failureText(res.reason), { ok: false, reason: res.reason });
        }
        const { post } = res;
        const settings = deps.settings.get();
        const maxChars = settings.fetchUrl.pageChars;
        const lines = postLines(post, { timeZone: settings.timeZone, maxChars });
        if (post.video) {
          const read = await deps.chapters.read(post.id, span);
          if (!read.ok) lines.push('（抖音的章节要点这次没读出来。）');
          else if (read.chapters) {
            lines.push('章节要点：', cutText(chapterLines(read.chapters).join('\n'), maxChars));
          }
          if (!(read.ok && read.chapters) && !deps.opensMedia) {
            lines.push('（只读到这些，没有看到视频里的内容。）');
          }
        }
        if (deps.opensMedia) lines.push(...mediaLines(post, settings.media.videoMaxDurationSec));
        return result(sanitizeUntrustedText(lines.join('\n')), { ok: true, id: post.id });
      } finally {
        span.end();
      }
    },
  });
}
