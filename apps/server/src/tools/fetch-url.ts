import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { headOf, sanitizeUntrustedText, sliceEnd } from '@eku-pi/shared';
import { Type } from 'typebox';
import { parseDouyinRef } from '../douyin/posts.js';
import type { OpenableKind, OpenedMedia, OpenMediaResult } from '../media/opened-media.js';
import type { PagePicture } from '../net/html-text.js';
import type { PageReader, ReadPageResult } from '../net/page-reader.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';
import { parsePostId } from '../x/posts.js';

export const FETCH_URL_TOOL = 'fetch_url';

const fetchUrlSchema = Type.Object({
  url: Type.String({ description: '网址，以 http:// 或 https:// 开头。' }),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: '从正文第几个字开始读，默认 0；上一段结果的末尾会写下一段的 offset。',
    }),
  ),
});

type ReadFailure = Extract<ReadPageResult, { ok: false }>;
type MediaFailure = Extract<OpenMediaResult, { ok: false }>;

export type FetchUrlDetails =
  | {
      ok: true;
      finalUrl: string;
      offset: number;
      end: number;
      total: number;
      bytesTruncated: boolean;
    }
  | { ok: true; contentId: string }
  | {
      ok: false;
      reason:
        | ReadFailure['reason']
        | MediaFailure['reason']
        | 'x_post'
        | 'douyin_post'
        | 'offset'
        | 'tool_budget';
    };

function result(text: string, details: FetchUrlDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

/** The owner reads this too, through what she says or in the transcript. */
export const FAKE_IP_TEXT =
  '打不开：主机的代理用了 fake-ip，所有网址都解析到 198.18 开头的假地址。需要管理员改成 redir-host，或者让这台主机不走 fake-ip。';

/** What the model reads when a page could not be read. */
export function pageFailureText(failure: ReadFailure, bilibiliTools: boolean): string {
  switch (failure.reason) {
    case 'invalid_url':
      return '网址格式不对。';
    case 'scheme':
      return '只能打开 http 和 https 网址。';
    case 'credentials':
      return '网址里不能带用户名和密码。';
    case 'port':
      return '不能打开这个端口。';
    case 'blocked_address':
    case 'blocked_host':
      return '这个网址指向内网或本机，不能打开。';
    case 'fake_ip':
      return FAKE_IP_TEXT;
    case 'bilibili_host':
      return bilibiliTools ? 'B 站视频用 bilibili_video 查。' : 'B 站的网页打不开。';
    case 'dns':
      return '找不到这个网站。';
    case 'connect':
      return '连不上这个网站。';
    case 'too_many_redirects':
      return '跳转次数太多，没有打开。';
    case 'timeout':
      return '网页太久没响应。';
    case 'http_status': {
      const status = failure.detail?.status;
      if (status === undefined) throw new Error('An http_status failure without its status');
      return `网页返回了错误 ${status}。`;
    }
    case 'content_type': {
      const type = failure.detail?.contentType;
      return type === undefined
        ? '这是未知类型的文件，不是网页，读不了。'
        : `这是 ${type} 文件，不是网页，读不了。`;
    }
    case 'encoding':
      return '网页的编码读不了。';
    case 'empty':
      return '网页里没有读到文字。';
    case 'too_large':
      // Pages are cut at the byte limit instead; only pictures and videos fail with it.
      throw new Error('A page read failed with too_large');
  }
}

/** What the model reads when a picture or video could not be opened. */
export function mediaFailureText(failure: MediaFailure, kind: OpenableKind): string {
  const noun = kind === 'video' ? '视频' : '图片';
  switch (failure.reason) {
    case 'not_media':
    case 'content_type':
      return `这个网址给的不是能打开的${noun}。`;
    case 'too_large':
      return `${noun}太大，没有打开。`;
    case 'timeout':
      return `${noun}太久没下载完。`;
    case 'http_status': {
      const status = failure.detail?.status;
      if (status === undefined) throw new Error('An http_status failure without its status');
      return `${noun}网址返回了错误 ${status}。`;
    }
    default:
      return pageFailureText({ ok: false, reason: failure.reason }, false);
  }
}

/** What fetch_url opens at an address whose type is not a page's; null for any other file. */
function openableKind(read: ReadPageResult): OpenableKind | null {
  if (read.ok || read.reason !== 'content_type') return null;
  const type = read.detail?.contentType;
  if (type === 'video/mp4') return 'video';
  return type?.startsWith('image/') ? 'image' : null;
}

function pictureLines(pictures: readonly PagePicture[]): string[] {
  if (pictures.length === 0) return [];
  return [
    '网页里的图片：',
    ...pictures.map(
      ({ url, alt }) =>
        `- ${alt === null ? '' : `${headOf(sanitizeUntrustedText(alt), 100)} `}${url}`,
    ),
  ];
}

/**
 * fetch_url: reads a public page's text through the SSRF-safe fetcher and returns it a slice
 * at a time; the next slice of the same page comes from the reader's cache. A picture or an MP4
 * is opened into the library and comes back as its #id and description. Its time counts against
 * the turn's external-tool budget instead of the reply timeout.
 */
export function createFetchUrlTool(deps: {
  reader: Pick<PageReader, 'read'>;
  settings: AppSettingsService;
  /** The Bilibili tools are registered too, so Bilibili pages are pointed to them. */
  bilibiliTools: boolean;
  /** x_post is registered too, so links to posts on X are pointed to it. */
  xPostTool: boolean;
  /** The same for douyin_post and links to Douyin. */
  douyinTool: boolean;
  /** Opens pictures and videos for the entity; null where she could not tell what one shows. */
  media: { opener: Pick<OpenedMedia, 'open'>; entityId: string } | null;
  time: ToolTime;
}): ToolDefinition<typeof fetchUrlSchema, FetchUrlDetails> {
  const { media } = deps;
  const elsewhere = [
    ...(deps.bilibiliTools ? ['B 站视频用 bilibili_video。'] : []),
    ...(deps.xPostTool ? ['X 帖子用 x_post。'] : []),
    ...(deps.douyinTool ? ['抖音用 douyin_post。'] : []),
  ].join('');
  const pointToPostTool = (url: string) => {
    if (deps.xPostTool && parsePostId(url) !== null) {
      return result('X 帖子用 x_post 看。', { ok: false, reason: 'x_post' });
    }
    if (deps.douyinTool && parseDouyinRef(url) !== null) {
      return result('抖音用 douyin_post 看。', { ok: false, reason: 'douyin_post' });
    }
    return null;
  };
  return defineTool({
    name: FETCH_URL_TOOL,
    label: '打开网页',
    description: media
      ? `打开一个网址：网页读出正文，图片和 MP4 视频给出 #编号和描述。只能打开公开的 http 和 https 网址；压缩包这类文件读不了。${elsewhere}正文很长时分段返回，用 offset 继续读。`
      : `打开一个网页，读出正文。只能打开公开的 http 和 https 网页；图片、视频、压缩包这类文件读不了。${elsewhere}正文很长时分段返回，用 offset 继续读。`,
    parameters: fetchUrlSchema,
    async execute(_toolCallId, params, signal) {
      const pointed = pointToPostTool(params.url);
      if (pointed) return pointed;
      const span = beginSpan(deps.time, signal);
      if (!span) return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
      let read: ReadPageResult;
      try {
        read = await deps.reader.read(params.url, span);
        const kind = media ? openableKind(read) : null;
        if (media && kind) {
          const opened = await media.opener.open(params.url, kind, media.entityId, span);
          return opened.ok
            ? result(opened.line, { ok: true, contentId: opened.contentId })
            : result(mediaFailureText(opened, kind), { ok: false, reason: opened.reason });
        }
      } finally {
        span.end();
      }
      if (!read.ok) {
        return result(pageFailureText(read, deps.bilibiliTools), {
          ok: false,
          reason: read.reason,
        });
      }
      const { page } = read;
      const ended = pointToPostTool(page.finalUrl);
      if (ended) return ended;
      const total = page.text.length;
      const offset = params.offset ?? 0;
      if (offset >= total) {
        return result(`offset 超过了正文长度（共 ${total} 字）。`, { ok: false, reason: 'offset' });
      }
      const { pageChars, pagePictures } = deps.settings.get().fetchUrl;
      const end = sliceEnd(page.text, Math.min(total, offset + pageChars));
      const lines = [
        `标题：${page.title ?? '（没有标题）'}`,
        `网址：${page.finalUrl}`,
        `正文（第 ${offset + 1}–${end} 字，共 ${total} 字）：`,
        page.text.slice(offset, end),
      ];
      if (end < total) lines.push(`（还有 ${total - end} 字，用 offset=${end} 读下一段。）`);
      if (page.bytesTruncated) lines.push('（网页太大，只读了前面一部分。）');
      if (media && offset === 0) lines.push(...pictureLines(page.pictures.slice(0, pagePictures)));
      return result(lines.join('\n'), {
        ok: true,
        finalUrl: page.finalUrl,
        offset,
        end,
        total,
        bytesTruncated: page.bytesTruncated,
      });
    },
  });
}
