import { SEARCH_SERVICES } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import { providerHttpError } from '../http-reply.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import {
  parseSearchReply,
  SearchConfigError,
  type SearchRequest,
  SearchResponseError,
  type SearchResult,
  type SearchTransport,
} from './types.js';

const SERVICE = SEARCH_SERVICES.searxng;

// Only the fields read are checked; SearXNG also sends engines, scores, answers and infoboxes.
// content is required but may be empty: many engines give no snippet.
const replySchema = z.looseObject({
  results: z.array(z.looseObject({ title: z.string(), url: z.string(), content: z.string() })),
  /** Name and reason of each engine that failed or is suspended. */
  unresponsive_engines: z.array(z.tuple([z.string()], z.unknown())).default([]),
});

/**
 * A SearXNG instance's JSON API (`GET {base}/search?q=…&format=json`) for the searxng-search
 * model of a searxng row. SearXNG takes no key: an instance behind basic auth gets its header
 * from the row's extra headers, and the row's secret is never sent.
 */
export class SearxngSearchTransport implements SearchTransport {
  readonly findsPictures = false;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'searxng' && step.modelId === SERVICE.modelId;
  }

  async search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult> {
    if (step.provider.baseUrl === null) {
      throw new SearchConfigError(`SearXNG provider ${step.provider.id} has no base URL`);
    }
    const url = new URL(`${step.provider.baseUrl.replace(/\/+$/, '')}/search`);
    url.searchParams.set('q', req.query);
    url.searchParams.set('format', 'json');
    const res = await this.fetchImpl(url.href, {
      method: 'GET',
      headers: new Headers(step.provider.extraHeaders),
      signal,
    });
    const text = await res.text();
    // A stock instance serves only HTML and answers format=json with 403: the instance's
    // configuration, not a credential, so it must not read as an auth failure.
    if (res.status === 403) {
      throw new SearchConfigError(
        'SearXNG refused format=json; the instance must list json under search.formats',
      );
    }
    if (!res.ok)
      throw providerHttpError('SearXNG', res.status, text, res.headers.get('retry-after'));
    const reply = parseSearchReply(text, replySchema);
    // SearXNG answers 200 when its engines refuse it, which must not read as an empty web.
    if (reply.results.length === 0 && reply.unresponsive_engines.length > 0) {
      const engines = reply.unresponsive_engines.map(([name]) => name).join(', ');
      throw new SearchResponseError(`SearXNG found nothing and got no answer from ${engines}`);
    }
    return {
      hits: reply.results
        .slice(0, req.count)
        .map((r) => ({ title: r.title, url: r.url, snippet: r.content })),
    };
  }
}
