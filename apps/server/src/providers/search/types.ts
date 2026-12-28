import type { z } from 'zod';
import { parseJsonReply } from '../http-reply.js';
import type { ResolvedStep } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchPicture {
  url: string;
  description: string | null;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Only when the request asked for pictures. */
  pictures?: SearchPicture[];
}

export interface SearchRequest {
  query: string;
  count: number;
  /** Longest snippet shown, for a service that can be told how much to send. */
  snippetMaxChars: number;
  /** Pictures that match the query are wanted too; a transport that finds none leaves them out. */
  pictures: boolean;
}

export interface SearchTransport {
  /** Whether its results can carry pictures. */
  readonly findsPictures: boolean;
  accepts(step: StepMatch): boolean;
  search(req: SearchRequest, step: ResolvedStep, signal: AbortSignal): Promise<SearchResult>;
}

/**
 * A 2xx reply without a field the transport needs. It carries no status and its message matches
 * no pattern of classifyProviderError, so it classifies as unknown: the next step is tried and
 * nothing cools down, since the provider answered.
 */
export class SearchResponseError extends Error {
  override name = 'SearchResponseError';
}

/**
 * The service refuses the request for a reason the owner fixes in the service's configuration or
 * in the app's settings. Like SearchResponseError it classifies as unknown, so it is neither an
 * auth failure nor a cooldown nor a retired model.
 */
export class SearchConfigError extends Error {
  override name = 'SearchConfigError';
}

/** Reads a reply body as JSON checked against `schema`; throws SearchResponseError otherwise. */
export function parseSearchReply<T>(text: string, schema: z.ZodType<T>): T {
  return parseJsonReply(
    text,
    schema,
    (problem) => new SearchResponseError(`search reply ${problem}`),
  );
}
