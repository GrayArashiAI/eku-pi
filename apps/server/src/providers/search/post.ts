import type { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import { providerHttpError } from '../http-reply.js';
import type { ResolvedStep } from '../key-pool.js';
import { parseSearchReply } from './types.js';

/** One search request as JSON with the step's key as a bearer token, and its checked reply. */
export async function postSearch<T>(opts: {
  fetch: FetchLike;
  /** The service's name in an error. */
  service: string;
  url: string;
  step: ResolvedStep;
  body: unknown;
  schema: z.ZodType<T>;
  signal: AbortSignal;
}): Promise<T> {
  const { provider } = opts.step;
  const headers = new Headers(provider.extraHeaders);
  headers.set('content-type', 'application/json');
  // A provider without a secret (a keyless proxy) sends no key header at all.
  if (provider.secret !== '') headers.set('authorization', `Bearer ${provider.secret}`);
  const res = await opts.fetch(opts.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw providerHttpError(opts.service, res.status, text, res.headers.get('retry-after'));
  }
  return parseSearchReply(text, opts.schema);
}

/** The service's own address, or the one the owner gave the row. */
export function searchBaseUrl(step: ResolvedStep, serviceUrl: string): string {
  return (step.provider.baseUrl ?? serviceUrl).replace(/\/+$/, '');
}
