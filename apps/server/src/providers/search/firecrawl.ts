import { SEARCH_SERVICES } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import { postSearch, searchBaseUrl } from './post.js';
import type { SearchRequest, SearchResult, SearchTransport } from './types.js';

const SERVICE = SEARCH_SERVICES.firecrawl;

// Only the fields read are checked. A source without results is left out of the reply.
const replySchema = z.looseObject({
  data: z.looseObject({
    web: z
      .array(
        z.looseObject({
          title: z.string().nullish(),
          url: z.string(),
          description: z.string().nullish(),
        }),
      )
      .nullish(),
    images: z.array(z.looseObject({ title: z.string().nullish(), imageUrl: z.string() })).nullish(),
  }),
});

/** Firecrawl's search API (`POST {base}/v2/search`) for the firecrawl-search model. */
export class FirecrawlSearchTransport implements SearchTransport {
  readonly findsPictures = true;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'firecrawl' && step.modelId === SERVICE.modelId;
  }

  async search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult> {
    const { data } = await postSearch({
      fetch: this.fetchImpl,
      service: SERVICE.label,
      url: `${searchBaseUrl(step, SERVICE.baseUrl)}/v2/search`,
      step,
      body: {
        query: req.query,
        limit: req.count,
        sources: req.pictures ? ['web', 'images'] : ['web'],
      },
      schema: replySchema,
      signal,
    });
    return {
      hits: (data.web ?? []).map((r) => ({
        title: r.title || r.url,
        url: r.url,
        snippet: r.description ?? '',
      })),
      ...(req.pictures
        ? {
            pictures: (data.images ?? []).map((p) => ({
              url: p.imageUrl,
              description: p.title || null,
            })),
          }
        : {}),
    };
  }
}
