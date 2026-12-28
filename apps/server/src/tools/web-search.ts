import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ProviderErrorCategory } from '../providers/key-pool.js';
import {
  type RoleAttempt,
  type RoleScope,
  RoleStepsFailedError,
  RoleUnavailableError,
} from '../providers/role-steps.js';
import type { WebSearchClient } from '../providers/search/client.js';
import type { SearchResult } from '../providers/search/types.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';

export const WEB_SEARCH_TOOL = 'web_search';

const QUERY_MAX_CHARS = 200;

const query = Type.String({ description: '要搜的内容。' });
const webSearchSchema = Type.Object({
  query,
  pictures: Type.Optional(
    Type.Boolean({
      description: 'true 表示还要找相关的图片，结果里会列出图片网址，用 fetch_url 打开。',
    }),
  ),
});
/** `pictures` is optional, so a call by this schema still has the full type. */
const textSearchSchema = Type.Object({ query }) as typeof webSearchSchema;

export type WebSearchDetails =
  | { ok: true; providerId: string; modelId: string; count: number }
  | {
      ok: false;
      reason: 'query' | 'tool_budget' | 'unavailable' | 'failed';
      attempts: readonly RoleAttempt[];
    };

function result(text: string, details: WebSearchDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

/** One line, no surrounding whitespace, 1..200 characters. */
function validQuery(query: string): boolean {
  const length = [...query].length;
  return (
    length >= 1 && length <= QUERY_MAX_CHARS && !/[\r\n]/.test(query) && query.trim() === query
  );
}

function failureText(category: ProviderErrorCategory | undefined): string {
  switch (category) {
    case 'rate_limit':
      return '搜索失败：请求太频繁。';
    case 'auth':
    case 'billing':
      return '搜索失败：密钥或额度有问题。';
    case 'timeout':
      return '搜索失败：超时。';
    default:
      return '搜索失败：服务出错。';
  }
}

function renderPictures(res: SearchResult): string {
  const pictures = res.pictures ?? [];
  if (pictures.length === 0) return '没有找到相关的图片。';
  const lines = pictures.map((p) => `- ${p.description ? `${p.description} ` : ''}${p.url}`);
  return ['相关的图片：', ...lines].join('\n');
}

export function renderSearchResult(query: string, res: SearchResult, pictures = false): string {
  const text = renderText(query, res);
  return pictures ? `${text}\n\n${renderPictures(res)}` : text;
}

function renderText(query: string, res: SearchResult): string {
  if (res.hits.length === 0) return '没有搜到结果。';
  const entries = res.hits.map((hit, i) =>
    [`${i + 1}. ${hit.title}`, hit.url, ...(hit.snippet === '' ? [] : [hit.snippet])].join('\n'),
  );
  return `搜索「${query}」的结果：\n${entries.join('\n\n')}`;
}

/**
 * web_search: the web_search steps of the entity's model group. Its time counts against the
 * turn's external-tool budget instead of the reply timeout.
 */
export function createWebSearchTool(deps: {
  client: WebSearchClient;
  scope: RoleScope;
  settings: AppSettingsService;
  /** The found pictures can be opened, and a step can find some. */
  pictures: boolean;
  time: ToolTime;
}): ToolDefinition<typeof webSearchSchema, WebSearchDetails> {
  return defineTool({
    name: WEB_SEARCH_TOOL,
    label: '联网搜索',
    description:
      '上网搜索。新闻、价格、版本、发售日期、比赛、天气、报错这类会变的信息，先搜再回答。返回标题、网址和摘要；要看全文用 fetch_url 打开网址。',
    parameters: deps.pictures ? webSearchSchema : textSearchSchema,
    async execute(_toolCallId, params, signal) {
      if (!validQuery(params.query)) {
        return result('搜索词不能为空，不能换行，首尾不能有空格，最多 200 个字。', {
          ok: false,
          reason: 'query',
          attempts: [],
        });
      }
      const span = beginSpan(deps.time, signal);
      if (!span) {
        return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget', attempts: [] });
      }
      try {
        const pictures = deps.pictures && params.pictures === true;
        const answer = await deps.client.search(deps.scope, params.query, span, { pictures });
        const res = answer.result;
        return result(renderSearchResult(params.query, res, pictures), {
          ok: true,
          providerId: answer.providerId,
          modelId: answer.modelId,
          count: res.hits.length,
        });
      } catch (err) {
        if (err instanceof RoleUnavailableError) {
          return result(failureText(undefined), {
            ok: false,
            reason: 'unavailable',
            attempts: [],
          });
        }
        if (err instanceof RoleStepsFailedError) {
          return result(failureText(err.attempts[err.attempts.length - 1]?.category), {
            ok: false,
            reason: 'failed',
            attempts: err.attempts,
          });
        }
        throw err;
      } finally {
        span.end();
      }
    },
  });
}
