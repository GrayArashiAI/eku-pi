import {
  DEEPSEEK_SEARCH_MODEL,
  type ModelFallbackStep,
  modelGroupRolesSchema,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../../db/database.js';
import { modelGroups, providerModels, providers } from '../../db/schema.js';
import type { FetchLike } from '../../util/fetch.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import { postSearch } from './post.js';
import {
  SearchConfigError,
  type SearchRequest,
  type SearchResult,
  type SearchTransport,
} from './types.js';

const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';

/** Whether an OpenAI-compatible service is DeepSeek's own API, the only one with the search. */
export function isDeepseekApi(baseUrl: string | null): boolean {
  return baseUrl !== null && URL.parse(baseUrl)?.origin === DEEPSEEK_ORIGIN;
}

// Only the fields read are checked; DeepSeek also sends scores, site names and dates.
const replySchema = z.looseObject({
  results: z.array(
    z.looseObject({
      title: z.string().nullish(),
      url: z.string(),
      snippet: z.string().nullish(),
      summary: z.string().nullish(),
    }),
  ),
});

/**
 * DeepSeek's search API for the deepseek-search model of a DeepSeek row. It is used instead of the
 * deepseek_web_search tool of a chat request, which cannot be combined with a required tool call.
 */
export class DeepseekSearchTransport implements SearchTransport {
  readonly findsPictures = false;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'openai_compat' && step.modelId === DEEPSEEK_SEARCH_MODEL;
  }

  async search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult> {
    if (!isDeepseekApi(step.provider.baseUrl)) {
      throw new SearchConfigError(`Provider ${step.provider.id} is not DeepSeek's own API`);
    }
    const reply = await postSearch({
      fetch: this.fetchImpl,
      service: 'DeepSeek search',
      // The base URL may or may not end in /v1; the search has one address.
      url: `${DEEPSEEK_ORIGIN}/v1/tools/search`,
      step,
      body: { query: req.query, count: req.count, need_content: false },
      schema: replySchema,
      signal,
    });
    return {
      hits: reply.results.map((r) => ({
        title: r.title || r.url,
        // The API numbers the passages of a page in the fragment.
        url: r.url.replace(/#\d+$/, ''),
        snippet: r.snippet || (r.summary ?? ''),
      })),
    };
  }
}

/**
 * The web_search steps of a group that has none: DeepSeek's search, with the key of each of the
 * group's main steps that is DeepSeek's own API.
 */
export function deepseekSearchSteps(
  handle: Pick<DatabaseHandle, 'db'>,
  modelGroupId: string,
): ModelFallbackStep[] {
  const group = handle.db
    .select({ rolesJson: modelGroups.rolesJson })
    .from(modelGroups)
    .where(eq(modelGroups.id, modelGroupId))
    .get();
  if (!group) throw new Error(`Model group ${modelGroupId} not found`);
  const main = modelGroupRolesSchema.parse(JSON.parse(group.rolesJson)).main ?? [];
  const ids = [...new Set(main.map((s) => s.providerId))];
  if (ids.length === 0) return [];
  const searching = new Set(
    handle.db
      .select({ id: providers.id, baseUrl: providers.baseUrl })
      .from(providers)
      .innerJoin(providerModels, eq(providerModels.providerId, providers.id))
      .where(
        and(
          inArray(providers.id, ids),
          eq(providers.kind, 'openai_compat'),
          eq(providerModels.modelId, DEEPSEEK_SEARCH_MODEL),
        ),
      )
      .all()
      .filter((p) => isDeepseekApi(p.baseUrl))
      .map((p) => p.id),
  );
  return ids
    .filter((id) => searching.has(id))
    .map((providerId) => ({ providerId, modelId: DEEPSEEK_SEARCH_MODEL }));
}
