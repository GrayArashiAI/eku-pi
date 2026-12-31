import net from 'node:net';
import type {
  HopClient,
  HopRequest,
  HopResponse,
  HostResolver,
  ResolvedAddress,
} from '../net/safe-fetch.js';
import type { FetchLike } from '../util/fetch.js';

/**
 * Calls no fake had scripted, since the last take. The code under test may turn a fake's
 * refusal into an ordinary dns or connect failure, which is also what a correct refusal looks
 * like, so the thrown error alone cannot fail the test; the vitest setup file takes this list
 * after every test and fails the test when it is not empty.
 */
const strays: string[] = [];

/** Records an unscripted call of any fake and returns the error the fake throws for it. */
export function stray(what: string): Error {
  strays.push(what);
  return new Error(what);
}

/** Returns the unscripted calls recorded so far and forgets them. */
export function takeFakeNetStrays(): string[] {
  return strays.splice(0);
}

/** The sandbox without a browser. */
export const NO_BROWSER = {
  available: async () => false,
  page: () => Promise.reject(stray('page in the browser')),
};

/** A fetch with nothing scripted: every call fails the test. */
export const strayFetch: FetchLike = (input) =>
  Promise.reject(stray(`fetch: unexpected request ${input}`));

/**
 * Addresses per hostname; a function answers by call number (0 first), for answers that change
 * between lookups. An Error answer fails the lookup.
 */
export type FakeDnsAnswer = readonly string[] | Error | ((call: number) => readonly string[]);

/** A resolver over a fixed table; any other name fails the test. */
export class FakeResolver implements HostResolver {
  /** Every hostname looked up, in order, unscripted ones included. */
  readonly calls: string[] = [];

  constructor(private readonly answers: Readonly<Record<string, FakeDnsAnswer>> = {}) {}

  async resolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
    signal.throwIfAborted();
    const call = this.calls.filter((h) => h === hostname).length;
    this.calls.push(hostname);
    const answer = this.answers[hostname];
    if (answer === undefined) throw stray(`FakeResolver: unexpected lookup of ${hostname}`);
    if (answer instanceof Error) throw answer;
    const list = typeof answer === 'function' ? answer(call) : answer;
    return list.map((address) => {
      const family = net.isIP(address);
      if (family !== 4 && family !== 6) throw new Error(`FakeResolver: ${address} is not an IP`);
      return { address, family };
    });
  }
}

export interface FakeHopRoute {
  status: number;
  /** Lower-case names. */
  headers?: Readonly<Record<string, string>>;
  /** Sent as the given chunks; a single Buffer or string is one chunk. */
  body?: string | Buffer | readonly Buffer[];
  /** send() never settles; only the caller's abort ends the wait. */
  hang?: boolean;
  /** The body sends its chunks and then never ends. */
  hangBody?: boolean;
  /** send() fails like a refused connection. */
  connectError?: boolean;
}

/** What a test can check of one fake response after the fetch. */
export interface FakeHopExchange {
  request: HopRequest;
  /** Body chunks the reader pulled. */
  chunksRead: number;
  destroyed: boolean;
}

/** Answers requests by exact URL (href); any other URL fails the test. */
export class FakeHopClient implements HopClient {
  readonly exchanges: FakeHopExchange[] = [];

  constructor(private readonly routes: Readonly<Record<string, FakeHopRoute>> = {}) {}

  /** The hrefs requested, in order, unscripted ones included. */
  get urls(): string[] {
    return this.exchanges.map((e) => e.request.url.href);
  }

  send(req: HopRequest): Promise<HopResponse> {
    const exchange: FakeHopExchange = { request: req, chunksRead: 0, destroyed: false };
    this.exchanges.push(exchange);
    const route = this.routes[req.url.href];
    if (!route) return Promise.reject(stray(`FakeHopClient: unexpected request ${req.url.href}`));
    if (route.hang) return new Promise<HopResponse>(() => {});
    if (route.connectError) {
      return Promise.reject(
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      );
    }
    const chunks =
      route.body === undefined
        ? []
        : typeof route.body === 'string'
          ? [Buffer.from(route.body)]
          : Buffer.isBuffer(route.body)
            ? [route.body]
            : [...route.body];
    const hangBody = route.hangBody === true;
    async function* body(): AsyncGenerator<Buffer> {
      for (const chunk of chunks) {
        exchange.chunksRead += 1;
        yield chunk;
      }
      if (hangBody) await new Promise<never>(() => {});
    }
    return Promise.resolve({
      status: route.status,
      headers: { ...route.headers },
      body: body(),
      destroy: () => {
        exchange.destroyed = true;
      },
    });
  }
}
