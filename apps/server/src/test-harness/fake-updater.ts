import type { FetchLike } from '../util/fetch.js';

/** The two endpoints of the updater container (Watchtower) that the server uses. */
export class FakeUpdater {
  /** Requests as "METHOD path", in order. */
  readonly calls: string[] = [];
  /** Answers every request instead, when set. */
  answer: (() => Response | Promise<Response>) | null = null;
  /** Results of finished updates, oldest first. */
  readonly entries: ({ timestamp: string } & Record<string, unknown>)[] = [];

  constructor(private readonly token: string) {}

  /** Ends the running update at a time, with the counts and containers of a history entry. */
  finish(at: number, result: Record<string, unknown> = {}): void {
    this.entries.push({
      timestamp: new Date(at).toISOString(),
      ...{ scanned: 2, updated: 0, failed: 0, restarted: 0, skipped: 0, stale: 0 },
      ...result,
    });
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    this.calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (this.answer) return this.answer();
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${this.token}`) {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === '/v1/update' && init?.method === 'POST') {
      // The server is gone before an update that it waits for would end.
      if (url.searchParams.get('async') !== 'true') throw new Error('waits for its own restart');
      return new Response(null, { status: 202 });
    }
    if (url.pathname === '/v1/history') {
      const since = Date.parse(url.searchParams.get('since') ?? '');
      const entries = this.entries.filter((e) => Date.parse(e.timestamp) >= since);
      return Response.json({ entries, count: entries.length, api_version: 'v1' });
    }
    return new Response(null, { status: 404 });
  };
}
