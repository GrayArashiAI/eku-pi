import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { cutText, formatAbsoluteTimestamp, sanitizeUntrustedText } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { AppSettingsService } from '../settings/app-settings.js';
import { formatCount } from '../util/text.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';
import {
  type Post,
  type PostFailure,
  type PostMedia,
  parsePostId,
  type XPostReader,
} from '../x/posts.js';
import { FAKE_IP_TEXT } from './fetch-url.js';

export const X_POST_TOOL = 'x_post';

const xPostSchema = Type.Object({
  url: Type.String({
    description: '帖子的网址，例如 https://x.com/用户名/status/数字。',
  }),
});

export type XPostDetails =
  { ok: true; id: string } | { ok: false; reason: PostFailure | 'url' | 'tool_budget' };

function result(text: string, details: XPostDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

function failureText(reason: PostFailure): string {
  switch (reason) {
    case 'not_found':
      return '找不到这个帖子：可能已删除，或者网址不对。';
    case 'private':
      return '这个帖子的作者设了私密，看不了。';
    case 'timeout':
      return '帖子太久没读出来（超时）。';
    case 'fake_ip':
      return FAKE_IP_TEXT;
    case 'unreachable':
    case 'unreadable':
      return '这次没能读出帖子。';
  }
}

const MEDIA_NOUNS = { photo: '图片', gif: '动图', video: '视频' } as const;

function mediaLine(m: PostMedia, withUrls: boolean): string {
  const parts = [
    MEDIA_NOUNS[m.kind],
    ...(m.durationSec !== null ? [`${Math.round(m.durationSec)} 秒`] : []),
    ...(m.alt !== null ? [`说明：${m.alt.replace(/\s+/g, ' ')}`] : []),
    ...(withUrls && m.picture !== null
      ? [m.kind === 'photo' ? m.picture : `封面 ${m.picture}`]
      : []),
    ...(withUrls && m.video !== null ? [`视频文件 ${m.video}`] : []),
  ];
  return `- ${parts.join('，')}`;
}

function renderPost(
  post: Post,
  o: { timeZone: string; maxChars: number; withMediaUrls: boolean },
): string[] {
  const counts = [
    ['回复', post.replies],
    ['转发', post.reposts],
    ['喜欢', post.likes],
    ['浏览', post.views],
  ].flatMap(([noun, n]) => (typeof n === 'number' ? [`${noun} ${formatCount(n)}`] : []));
  const body = post.article
    ? [post.article.title, post.article.text].filter((t) => t !== '').join('\n')
    : post.text;
  return [
    `作者：${post.authorName}（@${post.handle}）`,
    ...(post.postedAt !== null
      ? [`时间：${formatAbsoluteTimestamp(new Date(post.postedAt), o.timeZone)}`]
      : []),
    ...(counts.length > 0 ? [counts.join(' · ')] : []),
    ...(post.sensitive ? ['作者标了敏感内容。'] : []),
    ...(body === ''
      ? ['（没有文字）']
      : [`${post.article ? '长文' : '正文'}：`, cutText(body, o.maxChars)]),
    ...(post.poll
      ? [
          `投票（${formatCount(post.poll.votes)} 票，${post.poll.timeLeft === null ? '已结束' : `还剩 ${post.poll.timeLeft}`}）：`,
          ...post.poll.choices.map((c) => `- ${c.label} ${c.percentage}%`),
        ]
      : []),
    ...(post.media.length > 0
      ? ['附带：', ...post.media.map((m) => mediaLine(m, o.withMediaUrls))]
      : []),
    ...(post.communityNote !== null ? [`社区笔记：${post.communityNote}`] : []),
  ];
}

/**
 * x_post: a post on X with the post it answers and the one it quotes. Its time counts against
 * the turn's external-tool budget.
 */
export function createXPostTool(deps: {
  reader: Pick<XPostReader, 'read'>;
  settings: AppSettingsService;
  /** fetch_url opens pictures and videos here, so the post's are listed with their URLs. */
  opensMedia: boolean;
  time: ToolTime;
}): ToolDefinition<typeof xPostSchema, XPostDetails> {
  return defineTool({
    name: X_POST_TOOL,
    label: '看 X 帖子',
    description: `看 X（推特）上的一条帖子，连同它回复和引用的帖子。${deps.opensMedia ? '帖子里的图片和视频用 fetch_url 打开。' : ''}`,
    parameters: xPostSchema,
    async execute(_toolCallId, params, signal) {
      const id = parsePostId(params.url);
      if (id === null) {
        return result('没认出帖子，要 https://x.com/用户名/status/数字 这样的网址。', {
          ok: false,
          reason: 'url',
        });
      }
      const span = beginSpan(deps.time, signal);
      if (!span) return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
      try {
        const res = await deps.reader.read(id, span);
        if (!res.ok) {
          return result(failureText(res.reason), { ok: false, reason: res.reason });
        }
        const { post } = res;
        const settings = deps.settings.get();
        const o = {
          timeZone: settings.timeZone,
          maxChars: settings.fetchUrl.pageChars,
          withMediaUrls: deps.opensMedia,
        };
        const lines = renderPost(post, o);
        if (post.quote !== null) {
          lines.push('', '它引用的帖子：');
          lines.push(...(post.quote === 'gone' ? ['已经看不到了。'] : renderPost(post.quote, o)));
        }
        if (post.replyingTo) {
          const { handle, postId } = post.replyingTo;
          const parent = postId === null ? null : await deps.reader.read(postId, span);
          lines.push('', `它回复的帖子（@${handle}）：`);
          lines.push(...(parent?.ok ? renderPost(parent.post, o) : ['没能读出来。']));
        }
        return result(sanitizeUntrustedText(lines.join('\n')), { ok: true, id: post.id });
      } finally {
        span.end();
      }
    },
  });
}
