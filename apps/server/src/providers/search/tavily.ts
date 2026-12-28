import { SEARCH_SERVICES } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import { postSearch, searchBaseUrl } from './post.js';
import type { SearchRequest, SearchResult, SearchTransport } from './types.js';

const SERVICE = SEARCH_SERVICES.tavily;

// Only the fields read are checked; Tavily also sends scores, the request id and timings.
const replySchema = z.looseObject({
  results: z.array(z.looseObject({ title: z.string(), url: z.string(), content: z.string() })),
  images: z
    .array(
      z.union([
        z.string().transform((url) => ({ url, description: null })),
        z.looseObject({ url: z.string(), description: z.string().nullish() }),
      ]),
    )
    .nullish(),
});

/** Tavily's search API (`POST {base}/search`) for the tavily-search model of a tavily row. */
export class TavilySearchTransport implements SearchTransport {
  readonly findsPictures = true;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'tavily' && step.modelId === SERVICE.modelId;
  }

  async search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult> {
    const reply = await postSearch({
      fetch: this.fetchImpl,
      service: SERVICE.label,
      url: `${searchBaseUrl(step, SERVICE.baseUrl)}/search`,
      step,
      body: {
        query: req.query,
        max_results: req.count,
        search_depth: 'basic',
        include_answer: false,
        include_raw_content: false,
        ...(req.pictures ? { include_images: true, include_image_descriptions: true } : {}),
      },
      schema: replySchema,
      signal,
    });
    return {
      hits: reply.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content })),
      ...(req.pictures
        ? {
            pictures: (reply.images ?? []).map((p) => ({
              url: p.url,
              description: p.description ?? null,
            })),
          }
        : {}),
    };
  }
}
