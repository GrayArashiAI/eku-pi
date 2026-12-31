import {
  type SandboxPageReplyRequest,
  type SandboxPageReplyResponse,
  type SandboxPageRequest,
  type SandboxPageResponse,
  sandboxErrorResponseSchema,
  sandboxPageReplyResponseSchema,
  sandboxPageResponseSchema,
} from '@eku-pi/shared';
import type { z } from 'zod';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import { errorText } from '../util/error-text.js';
import type { FetchLike } from '../util/fetch.js';

/** The browser could not be reached, or a page did not give what was asked of it. */
export class BrowserError extends Error {
  override name = 'BrowserError';
}

/** The browser in the sandbox. It reaches public addresses only, like the commands there. */
export class SandboxBrowser {
  constructor(
    private readonly opts: {
      baseUrl: string;
      authToken: string;
      health: SandboxHealth;
      fetchImpl?: FetchLike;
    },
  ) {}

  async available(): Promise<boolean> {
    const health = await this.opts.health.get();
    return health.reachable && health.browser;
  }

  /**
   * A page as its scripts left it. Like `reply`, it throws a BrowserError; an abort of the signal
   * rejects with its reason instead.
   */
  page(req: SandboxPageRequest, signal: AbortSignal): Promise<SandboxPageResponse> {
    return this.post('/rpc/page', req, sandboxPageResponseSchema, signal);
  }

  /** What a request that the page makes on its own was answered. */
  reply(req: SandboxPageReplyRequest, signal: AbortSignal): Promise<SandboxPageReplyResponse> {
    return this.post('/rpc/page-reply', req, sandboxPageReplyResponseSchema, signal);
  }

  private async post<T>(
    path: string,
    body: object,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const { baseUrl, authToken, fetchImpl = fetch } = this.opts;
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}` },
        body: JSON.stringify(body),
        signal,
      });
      const answer: unknown = await res.json();
      if (res.ok) return schema.parse(answer);
      throw new Error(sandboxErrorResponseSchema.parse(answer).error);
    } catch (err) {
      signal.throwIfAborted();
      throw new BrowserError(errorText(err));
    }
  }
}
