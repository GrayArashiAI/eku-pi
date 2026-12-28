import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isBilibiliHost } from '../bilibili/ids.js';
import {
  type FakeDnsAnswer,
  FakeHopClient,
  type FakeHopRoute,
  FakeResolver,
} from '../test-harness/fake-net.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  SafeFetchError,
  SafeFetcher,
  type SafeFetchFailure,
  type SafeFetchRequest,
  type SafeFetchResult,
} from './safe-fetch.js';

const LIMITS = { timeoutMs: 15_000, maxBytes: 2_000_000, maxRedirects: 5, allowedPorts: [80, 443] };
const PUBLIC = '93.184.215.14';
const HTML = { 'content-type': 'text/html; charset=utf-8' };

function setup(
  dns: Readonly<Record<string, FakeDnsAnswer>>,
  routes: Readonly<Record<string, FakeHopRoute>>,
) {
  const resolver = new FakeResolver(dns);
  const hop = new FakeHopClient(routes);
  const clock = new VirtualClock();
  const fetcher = new SafeFetcher({ resolver, hop, clock });
  const fetch = (url: string, patch: Partial<SafeFetchRequest> = {}) =>
    fetcher.fetch({ url, accept: 'page', limits: LIMITS, userAgent: 'eku-test', ...patch });
  return { resolver, hop, clock, fetch };
}

async function failure(
  promise: Promise<SafeFetchResult>,
): Promise<{ reason: SafeFetchFailure; detail: unknown }> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof SafeFetchError) return { reason: err.reason, detail: err.detail };
    throw err;
  }
  throw new Error('expected a SafeFetchError');
}

const body = (result: SafeFetchResult) => {
  if (result.kind !== 'body') throw new Error(`expected a body, got ${result.kind}`);
  return result;
};

describe('SafeFetcher', () => {
  it('fetches a page through the checked address with the fixed headers', async () => {
    const { hop, resolver, fetch } = setup(
      { 'example.com': [PUBLIC] },
      { 'https://example.com/a': { status: 200, headers: HTML, body: '<p>你好</p>' } },
    );
    const result = body(await fetch('https://example.com/a'));
    expect(result).toEqual({
      kind: 'body',
      finalUrl: 'https://example.com/a',
      status: 200,
      contentType: 'text/html',
      charset: 'utf-8',
      body: Buffer.from('<p>你好</p>'),
      truncated: false,
    });
    expect(resolver.calls).toEqual(['example.com']);
    const [exchange] = hop.exchanges;
    expect(exchange?.request.address).toEqual({ address: PUBLIC, family: 4 });
    expect(exchange?.request.headers).toEqual({
      'user-agent': 'eku-test',
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'accept-encoding': 'gzip, deflate, br',
    });
    expect(exchange?.destroyed).toBe(true);
  });

  it('asks for images only when fetching an image, and takes the four picture types', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { hop, fetch } = setup(
      { 'img.example': [PUBLIC] },
      {
        'https://img.example/a.png': {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: png,
        },
        'https://img.example/a.svg': {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
          body: '<svg/>',
        },
        'https://img.example/untyped': {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body: png,
        },
      },
    );
    const result = body(await fetch('https://img.example/a.png', { accept: 'image' }));
    expect(result.body).toEqual(png);
    expect(hop.exchanges[0]?.request.headers.accept).toBe('image/*');
    expect(await failure(fetch('https://img.example/a.svg', { accept: 'image' }))).toEqual({
      reason: 'content_type',
      detail: { contentType: 'image/svg+xml' },
    });
    for (const accept of ['image', 'video'] as const) {
      expect(body(await fetch('https://img.example/untyped', { accept })).body).toEqual(png);
    }
    expect((await failure(fetch('https://img.example/untyped'))).reason).toBe('content_type');
    // A page fetch does not take a picture.
    expect((await failure(fetch('https://img.example/a.png'))).reason).toBe('content_type');
  });

  it('fails the hop when any DNS answer is private, and on no answer', async () => {
    const { hop, fetch } = setup(
      {
        'mixed.example': [PUBLIC, '10.0.0.5'],
        'mapped.example': ['2606:4700::1', '::ffff:192.168.1.1'],
        'proxied.example': ['198.19.3.4'],
        'empty.example': [],
        'broken.example': new Error('ENOTFOUND'),
      },
      {},
    );
    expect((await failure(fetch('https://mixed.example/'))).reason).toBe('blocked_address');
    expect((await failure(fetch('https://mapped.example/'))).reason).toBe('blocked_address');
    expect((await failure(fetch('https://proxied.example/'))).reason).toBe('fake_ip');
    expect((await failure(fetch('https://empty.example/'))).reason).toBe('dns');
    expect((await failure(fetch('https://broken.example/'))).reason).toBe('dns');
    expect(hop.exchanges).toEqual([]);
  });

  it('checks literals without DNS and never sends to a blocked one', async () => {
    const { resolver, hop, fetch } = setup(
      {},
      { 'http://8.8.8.8/': { status: 200, headers: HTML, body: 'ok' } },
    );
    expect(body(await fetch('http://8.8.8.8/')).body.toString()).toBe('ok');
    expect(hop.exchanges[0]?.request.address).toEqual({ address: '8.8.8.8', family: 4 });
    for (const url of [
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://2130706433/',
      'http://169.254.169.254/',
    ]) {
      expect((await failure(fetch(url))).reason, url).toBe('blocked_address');
    }
    expect((await failure(fetch('http://localhost/'))).reason).toBe('blocked_host');
    expect((await failure(fetch('ftp://example.com/'))).reason).toBe('scheme');
    expect((await failure(fetch('http://u:p@example.com/'))).reason).toBe('credentials');
    expect((await failure(fetch('http://example.com:8080/'))).reason).toBe('port');
    expect((await failure(fetch('not a url'))).reason).toBe('invalid_url');
    expect(resolver.calls).toEqual([]);
    expect(hop.exchanges).toHaveLength(1);
  });

  it('resolves once per hop and connects to that answer, so a rebinding resolver cannot switch it', async () => {
    const { resolver, hop, fetch } = setup(
      // Public on the first lookup, private on any later one.
      { 'rebind.example': (call) => (call === 0 ? [PUBLIC] : ['127.0.0.1']) },
      { 'https://rebind.example/': { status: 200, headers: HTML, body: 'hi' } },
    );
    expect(body(await fetch('https://rebind.example/')).body.toString()).toBe('hi');
    expect(resolver.calls).toEqual(['rebind.example']);
    expect(hop.exchanges.map((e) => e.request.address.address)).toEqual([PUBLIC]);
  });

  it('checks each redirect target as a new first hop', async () => {
    const { resolver, hop, fetch } = setup(
      { 'a.example': [PUBLIC], 'b.example': [PUBLIC], 'internal.example': ['192.168.0.10'] },
      {
        'https://a.example/to-literal': {
          status: 302,
          headers: { location: 'http://10.1.2.3/admin' },
        },
        'https://a.example/to-name': {
          status: 301,
          headers: { location: 'https://internal.example/' },
        },
        'https://a.example/x/relative': { status: 307, headers: { location: '../y?z=1' } },
        'https://a.example/y?z=1': { status: 303, headers: { location: 'https://b.example/done' } },
        'https://b.example/done': { status: 200, headers: HTML, body: 'done' },
      },
    );
    expect((await failure(fetch('https://a.example/to-literal'))).reason).toBe('blocked_address');
    expect((await failure(fetch('https://a.example/to-name'))).reason).toBe('blocked_address');
    expect(hop.exchanges.every((e) => e.destroyed)).toBe(true);
    expect(hop.urls).toEqual(['https://a.example/to-literal', 'https://a.example/to-name']);

    resolver.calls.length = 0;
    const done = body(await fetch('https://a.example/x/relative'));
    expect(done.finalUrl).toBe('https://b.example/done');
    expect(hop.urls.slice(2)).toEqual([
      'https://a.example/x/relative',
      'https://a.example/y?z=1',
      'https://b.example/done',
    ]);
    // Each hop resolved its own name once.
    expect(resolver.calls).toEqual(['a.example', 'a.example', 'b.example']);
  });

  it('checks the scheme, credentials and port of each redirect target', async () => {
    const cases = [
      ['http://b.example:6379/', 'port'],
      ['https://b.example:8443/', 'port'],
      ['ftp://b.example/file', 'scheme'],
      ['file:///etc/passwd', 'scheme'],
      ['https://user:pw@b.example/', 'credentials'],
      ['https://user@b.example/', 'credentials'],
    ] as const;
    const routes: Record<string, FakeHopRoute> = {};
    cases.forEach(([location], i) => {
      routes[`https://a.example/${i}`] = { status: 302, headers: { location } };
    });
    const { resolver, hop, fetch } = setup(
      { 'a.example': [PUBLIC], 'b.example': [PUBLIC] },
      routes,
    );
    for (const [i, [location, reason]] of cases.entries()) {
      const seen: string[] = [];
      const onRedirect = (target: URL) => {
        seen.push(target.href);
        return 'follow' as const;
      };
      expect(
        (await failure(fetch(`https://a.example/${i}`, { onRedirect }))).reason,
        location,
      ).toBe(reason);
      // Refused before the caller's check, a lookup or a request.
      expect(seen, location).toEqual([]);
    }
    expect(hop.urls).toEqual(cases.map((_, i) => `https://a.example/${i}`));
    expect(resolver.calls.every((name) => name === 'a.example')).toBe(true);
  });

  it('stops after maxRedirects and fails a redirect without Location', async () => {
    const loop: Record<string, FakeHopRoute> = {};
    for (let i = 0; i < 4; i += 1) {
      loop[`https://a.example/${i}`] = { status: 302, headers: { location: `/${i + 1}` } };
    }
    loop['https://a.example/4'] = { status: 200, headers: HTML, body: 'end' };
    loop['https://a.example/nowhere'] = { status: 302 };
    const { hop, fetch } = setup({ 'a.example': [PUBLIC] }, loop);
    const limits = (maxRedirects: number) => ({ limits: { ...LIMITS, maxRedirects } });
    expect(body(await fetch('https://a.example/0', limits(4))).body.toString()).toBe('end');
    expect(await failure(fetch('https://a.example/0', limits(3)))).toMatchObject({
      reason: 'too_many_redirects',
    });
    // The hop past the limit is never requested.
    expect(hop.urls.slice(5)).toEqual([
      'https://a.example/0',
      'https://a.example/1',
      'https://a.example/2',
      'https://a.example/3',
    ]);
    expect((await failure(fetch('https://a.example/0', limits(0)))).reason).toBe(
      'too_many_redirects',
    );
    expect(await failure(fetch('https://a.example/nowhere'))).toEqual({
      reason: 'http_status',
      detail: { status: 302 },
    });
  });

  it('lets the caller stop at or refuse a redirect target', async () => {
    const { hop, fetch } = setup(
      { 'b23.tv': [PUBLIC], 'a.example': [PUBLIC] },
      {
        'https://b23.tv/abc': {
          status: 302,
          headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD?share=1' },
        },
        'https://a.example/go': { status: 301, headers: { location: 'https://b23.tv/abc' } },
      },
    );
    const stopped = await fetch('https://b23.tv/abc', { onRedirect: () => 'stop' });
    expect(stopped).toEqual({
      kind: 'redirect',
      finalUrl: 'https://b23.tv/abc',
      location: 'https://www.bilibili.com/video/BV1xx411c7mD?share=1',
    });
    const seen: string[] = [];
    const refuse = (target: URL) => {
      seen.push(target.href);
      return isBilibiliHost(target.hostname) ? ('refuse' as const) : ('follow' as const);
    };
    expect((await failure(fetch('https://a.example/go', { onRedirect: refuse }))).reason).toBe(
      'blocked_host',
    );
    expect(seen).toEqual(['https://b23.tv/abc']);
    // Refused before any request to the Bilibili host.
    expect(hop.urls).toEqual(['https://b23.tv/abc', 'https://a.example/go']);
  });

  it('refuses a Bilibili first URL before DNS', async () => {
    const { resolver, hop, fetch } = setup({}, {});
    const checkHost = (url: URL): 'allow' | 'refuse' =>
      isBilibiliHost(url.hostname) ? 'refuse' : 'allow';
    expect(
      (await failure(fetch('https://www.bilibili.com/video/BV1xx411c7mD', { checkHost }))).reason,
    ).toBe('blocked_host');
    expect(resolver.calls).toEqual([]);
    expect(hop.exchanges).toEqual([]);
  });

  it('times out on the clock across hops and body', async () => {
    const { clock, hop, fetch } = setup(
      { 'slow.example': [PUBLIC] },
      {
        'https://slow.example/hang': { status: 200, hang: true },
        'https://slow.example/drip': {
          status: 200,
          headers: HTML,
          body: [Buffer.from('a')],
          hangBody: true,
        },
      },
    );
    for (const url of ['https://slow.example/hang', 'https://slow.example/drip']) {
      const pending = failure(fetch(url));
      await clock.advanceBy(LIMITS.timeoutMs - 1);
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled, url).toBe(false);
      await clock.advanceBy(1);
      expect(await pending, url).toEqual({ reason: 'timeout', detail: undefined });
    }
    expect(hop.exchanges[1]?.destroyed).toBe(true);
    expect(clock.pendingCount()).toBe(0);
  });

  it('rejects with the caller’s own abort reason, not a timeout', async () => {
    const { clock, fetch } = setup(
      { 'slow.example': [PUBLIC] },
      { 'https://slow.example/hang': { status: 200, hang: true } },
    );
    const controller = new AbortController();
    const pending = fetch('https://slow.example/hang', { signal: controller.signal });
    const reason = new Error('turn cancelled');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(clock.pendingCount()).toBe(0);
  });

  it('fails a non-2xx status and a refused type without reading the body', async () => {
    const { hop, fetch } = setup(
      { 'a.example': [PUBLIC] },
      {
        'https://a.example/404': { status: 404, headers: HTML, body: 'missing' },
        'https://a.example/zip': {
          status: 200,
          headers: { 'content-type': 'application/zip' },
          body: 'PK',
        },
        'https://a.example/untyped': { status: 200, body: 'x' },
        'https://a.example/refused': { status: 200, connectError: true },
      },
    );
    expect(await failure(fetch('https://a.example/404'))).toEqual({
      reason: 'http_status',
      detail: { status: 404 },
    });
    expect(await failure(fetch('https://a.example/zip'))).toEqual({
      reason: 'content_type',
      detail: { contentType: 'application/zip' },
    });
    expect(await failure(fetch('https://a.example/untyped'))).toEqual({
      reason: 'content_type',
      detail: undefined,
    });
    expect(hop.exchanges.map((e) => [e.chunksRead, e.destroyed])).toEqual([
      [0, true],
      [0, true],
      [0, true],
    ]);
    expect((await failure(fetch('https://a.example/refused'))).reason).toBe('connect');
  });

  it('takes the page types with parameters and any case', async () => {
    const types = [
      'text/plain',
      'TEXT/HTML; charset="GBK"',
      'application/xhtml+xml',
      'text/markdown',
      'application/json',
      'application/xml',
      'text/xml',
    ];
    const routes: Record<string, FakeHopRoute> = {};
    types.forEach((type, i) => {
      routes[`https://a.example/${i}`] = {
        status: 200,
        headers: { 'content-type': type },
        body: 'x',
      };
    });
    const { fetch } = setup({ 'a.example': [PUBLIC] }, routes);
    const seen = [];
    for (let i = 0; i < types.length; i += 1) {
      const result = body(await fetch(`https://a.example/${i}`));
      seen.push([result.contentType, result.charset]);
    }
    expect(seen).toEqual([
      ['text/plain', null],
      ['text/html', 'GBK'],
      ['application/xhtml+xml', null],
      ['text/markdown', null],
      ['application/json', null],
      ['application/xml', null],
      ['text/xml', null],
    ]);
  });

  it('stops a gzip bomb at maxBytes: a page keeps what was read, a picture fails', async () => {
    // Streams buffer 64 KB outside Windows, so the bomb has to be larger than that.
    const compressed = zlib.gzipSync(Buffer.alloc(150 * 1024 * 1024), { level: 9 });
    expect(compressed.length).toBeGreaterThan(130_000);
    expect(compressed.length).toBeLessThan(180_000);
    const chunks: Buffer[] = [];
    for (let i = 0; i < compressed.length; i += 512) chunks.push(compressed.subarray(i, i + 512));
    const { hop, fetch } = setup(
      { 'bomb.example': [PUBLIC] },
      {
        'https://bomb.example/page': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'gzip' },
          body: chunks,
        },
        'https://bomb.example/pic': {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-encoding': 'gzip' },
          body: chunks,
        },
      },
    );
    const limits = { ...LIMITS, maxBytes: 100_000 };
    const page = body(await fetch('https://bomb.example/page', { limits }));
    expect(page.truncated).toBe(true);
    expect(page.body.length).toBe(100_000);
    expect(page.body.every((b) => b === 0)).toBe(true);
    expect(await failure(fetch('https://bomb.example/pic', { accept: 'image', limits }))).toEqual({
      reason: 'too_large',
      detail: undefined,
    });
    for (const exchange of hop.exchanges) {
      expect(exchange.destroyed).toBe(true);
      // Only the start of the compressed stream is ever pulled.
      expect(exchange.chunksRead).toBeLessThan(chunks.length);
    }
  });

  it('decodes br and deflate, and fails an unknown encoding or a corrupt stream', async () => {
    const text = '页面内容 '.repeat(100);
    const { hop, fetch } = setup(
      { 'a.example': [PUBLIC] },
      {
        'https://a.example/br': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'br' },
          body: zlib.brotliCompressSync(Buffer.from(text)),
        },
        'https://a.example/deflate': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'Deflate' },
          body: zlib.deflateSync(Buffer.from(text)),
        },
        'https://a.example/identity': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'identity' },
          body: text,
        },
        'https://a.example/zstd': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'zstd' },
          body: 'x',
        },
        'https://a.example/corrupt': {
          status: 200,
          headers: { ...HTML, 'content-encoding': 'gzip' },
          body: 'not gzip at all',
        },
      },
    );
    for (const path of ['br', 'deflate', 'identity']) {
      const result = body(await fetch(`https://a.example/${path}`));
      expect(result.body.toString(), path).toBe(text);
      expect(result.truncated).toBe(false);
    }
    expect((await failure(fetch('https://a.example/zstd'))).reason).toBe('encoding');
    expect(hop.exchanges[3]).toMatchObject({ chunksRead: 0, destroyed: true });
    expect((await failure(fetch('https://a.example/corrupt'))).reason).toBe('encoding');
  });

  it('cuts a plain page at maxBytes and fails a plain picture over it', async () => {
    const { fetch } = setup(
      { 'a.example': [PUBLIC] },
      {
        'https://a.example/long': {
          status: 200,
          headers: HTML,
          body: [Buffer.alloc(6000, 'a'), Buffer.alloc(6000, 'b')],
        },
        'https://a.example/exact': { status: 200, headers: HTML, body: Buffer.alloc(10_000, 'c') },
        'https://a.example/big.gif': {
          status: 200,
          headers: { 'content-type': 'image/gif' },
          body: Buffer.alloc(10_001),
        },
      },
    );
    const limits = { ...LIMITS, maxBytes: 10_000 };
    const long = body(await fetch('https://a.example/long', { limits }));
    expect([long.body.length, long.truncated]).toEqual([10_000, true]);
    expect(long.body.subarray(5999, 6001).toString()).toBe('ab');
    const exact = body(await fetch('https://a.example/exact', { limits }));
    expect([exact.body.length, exact.truncated]).toEqual([10_000, false]);
    expect(
      (await failure(fetch('https://a.example/big.gif', { accept: 'image', limits }))).reason,
    ).toBe('too_large');
  });
});
