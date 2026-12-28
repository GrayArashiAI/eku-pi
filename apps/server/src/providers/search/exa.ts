import { SEARCH_SERVICES } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import { postSearch, searchBaseUrl } from './post.js';
import type { SearchRequest, SearchResult, SearchTransport } from './types.js';

const SERVICE = SEARCH_SERVICES.exa;

// Only the fields read are checked; Exa also sends ids, dates, authors and the request's cost.
const replySchema = z.looseObject({
  results: z.array(
    z.looseObject({
      title: z.string().nullish(),
      url: z.string(),
      highlights: z.array(z.string()).nullish(),
    }),
  ),
});

/**
 * Exa's search API (`POST {base}/search`) for the exa-search model of an exa row. The highlights
 * are the passages of a page that match the query; without asking for them a result has no text.
 */
export class ExaSearchTransport implements SearchTransport {
  readonly findsPictures = false;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'exa' && step.modelId === SERVICE.modelId;
  }

  async search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult> {
    const reply = await postSearch({
      fetch: this.fetchImpl,
      service: SERVICE.label,
      url: `${searchBaseUrl(step, SERVICE.baseUrl)}/search`,
      step,
      body: {
        query: req.query,
        type: 'auto',
        numResults: req.count,
        contents: { highlights: { maxCharacters: req.snippetMaxChars } },
      },
      schema: replySchema,
      signal,
    });
    return {
      hits: reply.results.map((r) => ({
        title: r.title || r.url,
        url: r.url,
        snippet: (r.highlights ?? []).join(' … '),
      })),
    };
  }
}
