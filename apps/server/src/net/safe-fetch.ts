import dns from 'node:dns';
import { pipeline, Readable } from 'node:stream';
import zlib from 'node:zlib';
import { untilAborted } from '../util/abort.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import {
  checkUrlTarget,
  isBlockedAddress,
  isFakeIp,
  type UrlTargetError,
} from './address-policy.js';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface HostResolver {
  resolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]>;
}

/** Every address the system resolver returns, in its own order. */
export class DnsHostResolver implements HostResolver {
  async resolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
    const found = await untilAborted(
      dns.promises.lookup(hostname, { all: true, order: 'verbatim' }),
      signal,
    );
    return found.map((a) => {
      if (a.family !== 4 && a.family !== 6) {
        throw new Error(`Resolver returned address family ${a.family} for ${hostname}`);
      }
      return { address: a.address, family: a.family };
    });
  }
}

export interface HopRequest {
  url: URL;
  /** The checked address; the hop connects to it and to nothing else. */
  address: ResolvedAddress;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

export interface HopResponse {
  status: number;
  /** Lower-case names; repeated headers joined. */
  headers: Readonly<Record<string, string | undefined>>;
  /** Raw, still content-encoded. */
  body: AsyncIterable<Buffer>;
  destroy(): void;
}

/** One HTTP request without redirects, DNS or decoding. */
export interface HopClient {
  send(req: HopRequest): Promise<HopResponse>;
}

export type SafeFetchFailure =
  | UrlTargetError
  | 'dns'
  | 'fake_ip'
  | 'connect'
  | 'too_many_redirects'
  | 'timeout'
  | 'too_large'
  | 'http_status'
  | 'content_type'
  | 'encoding';

export class SafeFetchError extends Error {
  override name = 'SafeFetchError';

  constructor(
    readonly reason: SafeFetchFailure,
    message: string,
    readonly detail?: { status?: number; contentType?: string },
  ) {
    super(message);
  }
}

export interface SafeFetchLimits {
  /** One limit for every hop and the body. */
  timeoutMs: number;
  /** Decoded bytes. */
  maxBytes: number;
  maxRedirects: number;
  allowedPorts: readonly number[];
}

export interface SafeFetchRequest {
  url: string;
  /** A page over maxBytes is cut there; a picture or video over it fails. */
  accept: 'page' | 'image' | 'video';
  limits: SafeFetchLimits;
  userAgent: string;
  signal?: AbortSignal;
  /**
   * Called with each redirect target before it is followed. 'stop' returns it as a redirect result
   * without requesting it (b23.tv expansion); 'refuse' fails with blocked_host.
   */
  onRedirect?: (target: URL) => 'follow' | 'stop' | 'refuse';
  /** Same check for the first URL; 'refuse' fails with blocked_host. */
  checkHost?: (url: URL) => 'allow' | 'refuse';
}

export type SafeFetchResult =
  | {
      kind: 'body';
      finalUrl: string;
      status: number;
      /** The media type, lower-case, without parameters. */
      contentType: string;
      /** The charset parameter of Content-Type, as sent. */
      charset: string | null;
      body: Buffer;
      /** A page longer than maxBytes keeps its first maxBytes bytes. */
      truncated: boolean;
    }
  | { kind: 'redirect'; finalUrl: string; location: string };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const PAGE_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'application/json',
  'application/xml',
  'text/xml',
]);
const UNTYPED = 'application/octet-stream';

const ACCEPTED_TYPES = {
  page: PAGE_TYPES,
  // Some hosts give files no type of their own; what the bytes are is checked when they are stored.
  image: new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', UNTYPED]),
  video: new Set(['video/mp4', UNTYPED]),
} as const;

const ACCEPT = {
  page: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
  image: 'image/*',
  video: 'video/mp4',
} as const;

/** The internal timer's abort reason, told apart from the caller's own abort. */
class FetchTimeout extends Error {}

/** A failure of the connection while the body was read, as opposed to its decoding. */
class BodyReadError extends Error {}

function parseContentType(header: string | undefined): { type: string; charset: string | null } {
  if (header === undefined) return { type: '', charset: null };
  const [type = '', ...params] = header.split(';');
  let charset: string | null = null;
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq < 0) continue;
    if (param.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    const value = param.slice(eq + 1).trim();
    charset = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  }
  return { type: type.trim().toLowerCase(), charset };
}

async function* abortable(
  source: AsyncIterable<Buffer>,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const it = source[Symbol.asyncIterator]();
  while (true) {
    let next: IteratorResult<Buffer>;
    try {
      next = await untilAborted(it.next(), signal);
    } catch (err) {
      if (signal.aborted) throw err;
      throw new BodyReadError(errorText(err), { cause: err });
    }
    if (next.done) return;
    yield next.value;
  }
}

function decoderFor(
  encoding: string | undefined,
): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case '':
    case 'identity':
      return null;
    case 'gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      throw new SafeFetchError('encoding', `unsupported content encoding ${encoding}`);
  }
}

/**
 * HTTP GET for addresses from the open internet only: every hop's URL, DNS answer and address
 * is checked, the connection is pinned to the checked address, and time, redirects and decoded
 * size are bounded. No cookie or credential is ever sent.
 */
export class SafeFetcher {
  private readonly resolver: HostResolver;
  private readonly hop: HopClient;
  private readonly clock: Clock;

  constructor(opts: { resolver: HostResolver; hop: HopClient; clock: Clock }) {
    this.resolver = opts.resolver;
    this.hop = opts.hop;
    this.clock = opts.clock;
  }

  /**
   * Throws SafeFetchError; an abort of the caller's own signal rejects with its reason instead,
   * so the caller tells its own cancellation apart from the fetch's timeout.
   */
  async fetch(req: SafeFetchRequest): Promise<SafeFetchResult> {
    const timeout = new AbortController();
    const timer = this.clock.setTimeout(
      () => timeout.abort(new FetchTimeout(`fetch timed out after ${req.limits.timeoutMs} ms`)),
      req.limits.timeoutMs,
    );
    const signal = req.signal ? AbortSignal.any([req.signal, timeout.signal]) : timeout.signal;
    try {
      return await this.walk(req, signal);
    } catch (err) {
      if (signal.aborted) {
        if (signal.reason instanceof FetchTimeout) {
          throw new SafeFetchError('timeout', signal.reason.message);
        }
        throw signal.reason;
      }
      throw err;
    } finally {
      timer.cancel();
    }
  }

  private async walk(req: SafeFetchRequest, signal: AbortSignal): Promise<SafeFetchResult> {
    const headers = {
      'user-agent': req.userAgent,
      accept: ACCEPT[req.accept],
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'accept-encoding': 'gzip, deflate, br',
    };
    const first = checkUrlTarget(req.url, null, req.limits.allowedPorts);
    if (!first.ok) throw new SafeFetchError(first.error, `refused ${req.url}: ${first.error}`);
    if (req.checkHost?.(first.url) === 'refuse') {
      throw new SafeFetchError('blocked_host', `refused host ${first.url.hostname}`);
    }
    let target = first;
    let redirects = 0;
    while (true) {
      signal.throwIfAborted();
      const address = await this.addressOf(target.url, target.literal, signal);
      const res = await this.send({ url: target.url, address, headers, signal });
      if (REDIRECT_STATUSES.has(res.status)) {
        res.destroy();
        const location = res.headers.location;
        if (location === undefined) {
          throw new SafeFetchError('http_status', `redirect ${res.status} without Location`, {
            status: res.status,
          });
        }
        const next = checkUrlTarget(location, target.url, req.limits.allowedPorts);
        if (!next.ok) throw new SafeFetchError(next.error, `refused redirect: ${next.error}`);
        const decision = req.onRedirect?.(next.url) ?? 'follow';
        if (decision === 'stop') {
          return { kind: 'redirect', finalUrl: target.url.href, location: next.url.href };
        }
        if (decision === 'refuse') {
          throw new SafeFetchError('blocked_host', `refused redirect to ${next.url.hostname}`);
        }
        redirects += 1;
        if (redirects > req.limits.maxRedirects) {
          throw new SafeFetchError(
            'too_many_redirects',
            `more than ${req.limits.maxRedirects} redirects`,
          );
        }
        target = next;
        continue;
      }
      return await this.readBody(req, target.url, res, signal);
    }
  }

  /** Resolves a name once per hop and checks every address it returns. */
  private async addressOf(
    url: URL,
    literal: ResolvedAddress | null,
    signal: AbortSignal,
  ): Promise<ResolvedAddress> {
    if (literal) return literal;
    let addresses: ResolvedAddress[];
    try {
      addresses = await this.resolver.resolve(url.hostname, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      throw new SafeFetchError('dns', `could not resolve ${url.hostname}`);
    }
    const [chosen] = addresses;
    if (!chosen) throw new SafeFetchError('dns', `no address for ${url.hostname}`);
    // One private answer fails the hop: a name that resolves both ways is not a public site.
    if (addresses.some((a) => isFakeIp(a.address))) {
      // Not let through: the proxy resolves the name again, and it may lead into the local network.
      throw new SafeFetchError(
        'fake_ip',
        `${url.hostname} resolves to ${chosen.address}, a fake-ip address of a proxy; use redir-host for this machine`,
      );
    }
    if (addresses.some((a) => isBlockedAddress(a.address))) {
      throw new SafeFetchError('blocked_address', `${url.hostname} resolves to a blocked address`);
    }
    return chosen;
  }

  private async send(req: HopRequest): Promise<HopResponse> {
    try {
      return await untilAborted(this.hop.send(req), req.signal);
    } catch (err) {
      if (req.signal.aborted) throw err;
      throw new SafeFetchError('connect', `could not connect to ${req.url.host}`);
    }
  }

  private async readBody(
    req: SafeFetchRequest,
    url: URL,
    res: HopResponse,
    signal: AbortSignal,
  ): Promise<SafeFetchResult> {
    if (res.status < 200 || res.status > 299) {
      res.destroy();
      throw new SafeFetchError('http_status', `status ${res.status}`, { status: res.status });
    }
    const { type, charset } = parseContentType(res.headers['content-type']);
    if (!ACCEPTED_TYPES[req.accept].has(type)) {
      res.destroy();
      throw new SafeFetchError(
        'content_type',
        `content type ${type || '(none)'}`,
        type ? { contentType: type } : undefined,
      );
    }
    const tooLarge = () =>
      new SafeFetchError('too_large', `more than ${req.limits.maxBytes} bytes`);
    if (req.accept !== 'page' && Number(res.headers['content-length'] ?? 0) > req.limits.maxBytes) {
      res.destroy();
      throw tooLarge();
    }
    let decoder: ReturnType<typeof decoderFor>;
    try {
      decoder = decoderFor(res.headers['content-encoding']);
    } catch (err) {
      res.destroy();
      throw err;
    }

    const raw = Readable.from(abortable(res.body, signal), { objectMode: false });
    const decoded: Readable = decoder ?? raw;
    if (decoder) pipeline(raw, decoder, () => {});
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    try {
      for await (const chunk of decoded as AsyncIterable<Buffer>) {
        const room = req.limits.maxBytes - size;
        if (chunk.length > room) {
          if (req.accept !== 'page') throw tooLarge();
          chunks.push(chunk.subarray(0, room));
          size += room;
          truncated = true;
          break;
        }
        chunks.push(chunk);
        size += chunk.length;
      }
    } catch (err) {
      if (err instanceof SafeFetchError || signal.aborted) throw err;
      if (err instanceof BodyReadError) {
        throw new SafeFetchError('connect', `body read failed: ${err.message}`);
      }
      throw new SafeFetchError('encoding', `could not decode the body: ${String(err)}`);
    } finally {
      // Stops the decoder at the limit, so a compressed bomb is never inflated past it.
      decoded.destroy();
      raw.destroy();
      res.destroy();
    }
    return {
      kind: 'body',
      finalUrl: url.href,
      status: res.status,
      contentType: type,
      charset,
      body: Buffer.concat(chunks, size),
      truncated,
    };
  }
}
