import { headOf } from '@eku-pi/shared';
import type { z } from 'zod';

/** A non-2xx reply of a plain-HTTP provider; the status lets the key pool classify it. */
class ProviderHttpError extends Error {
  override name = 'ProviderHttpError';

  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const ERROR_BODY_EXCERPT_CHARS = 300;
const RETRY_AFTER_SECONDS_RE = /^\d+$/;

/** The start of an error body, which can be a whole HTML page: enough to tell what went wrong. */
export function errorBodyExcerpt(bodyText: string): string {
  return headOf(bodyText, ERROR_BODY_EXCERPT_CHARS) || 'no body';
}

/**
 * A Retry-After header in ms, only in its delta-seconds form: an HTTP date would need the clock,
 * and without a value the key pool backs off exponentially.
 */
export function retryAfterMs(header: string | null): number | undefined {
  return header !== null && RETRY_AFTER_SECONDS_RE.test(header) ? Number(header) * 1000 : undefined;
}

/** The error a non-2xx reply throws, with the start of its body. */
export function providerHttpError(
  service: string,
  status: number,
  bodyText: string,
  retryAfter: string | null,
): ProviderHttpError {
  return new ProviderHttpError(
    status,
    `${service} HTTP ${status}: ${errorBodyExcerpt(bodyText)}`,
    retryAfterMs(retryAfter),
  );
}

/**
 * Reads a reply body as JSON checked against `schema`. Otherwise throws what `fail` makes of
 * 'is not JSON' or 'is missing {path}'; the caller's error carries no status, so the key pool
 * classifies it by its message.
 */
export function parseJsonReply<T>(
  text: string,
  schema: z.ZodType<T>,
  fail: (problem: string) => Error,
): T {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw fail('is not JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join('.') : '(root)';
    throw fail(`is missing ${path}`);
  }
  return parsed.data;
}
