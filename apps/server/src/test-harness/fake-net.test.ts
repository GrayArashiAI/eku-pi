import { describe, expect, it } from 'vitest';
import { SafeFetchError, SafeFetcher } from '../net/safe-fetch.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  type FakeDnsAnswer,
  FakeHopClient,
  type FakeHopRoute,
  FakeResolver,
  takeFakeNetStrays,
} from './fake-net.js';

const PUBLIC = '93.184.215.14';
const LIMITS = { timeoutMs: 15_000, maxBytes: 2_000_000, maxRedirects: 5, allowedPorts: [80, 443] };

function setup(
  dns: Readonly<Record<string, FakeDnsAnswer>>,
  routes: Readonly<Record<string, FakeHopRoute>>,
) {
  const resolver = new FakeResolver(dns);
  const hop = new FakeHopClient(routes);
  const fetcher = new SafeFetcher({ resolver, hop, clock: new VirtualClock() });
  const reason = async (url: string): Promise<string> => {
    try {
      await fetcher.fetch({ url, accept: 'page', limits: LIMITS, userAgent: 'eku-test' });
    } catch (err) {
      if (err instanceof SafeFetchError) return err.reason;
      throw err;
    }
    throw new Error('expected a SafeFetchError');
  };
  return { resolver, hop, reason };
}

// Each test takes its own strays; the setup file's check fails a test that leaves one behind.
describe('fake net', () => {
  it('records an unscripted lookup that the fetcher reports as an ordinary dns failure', async () => {
    const { resolver, hop, reason } = setup(
      { 'b23.tv': [PUBLIC] },
      {
        'https://b23.tv/abc': { status: 302, headers: { location: 'https://www.bilibili.com/x' } },
      },
    );
    expect(await reason('https://b23.tv/abc')).toBe('dns');
    expect(resolver.calls).toEqual(['b23.tv', 'www.bilibili.com']);
    expect(hop.urls).toEqual(['https://b23.tv/abc']);
    expect(takeFakeNetStrays()).toEqual(['FakeResolver: unexpected lookup of www.bilibili.com']);
  });

  it('records an unscripted request that the fetcher reports as an ordinary connect failure', async () => {
    const { hop, reason } = setup({ 'a.example': [PUBLIC] }, {});
    expect(await reason('https://a.example/page')).toBe('connect');
    expect(hop.urls).toEqual(['https://a.example/page']);
    expect(takeFakeNetStrays()).toEqual([
      'FakeHopClient: unexpected request https://a.example/page',
    ]);
  });

  it('records no stray for a scripted failure', async () => {
    const { resolver, hop, reason } = setup(
      { 'a.example': new Error('ENOTFOUND'), 'b.example': [PUBLIC] },
      { 'https://b.example/': { status: 200, connectError: true } },
    );
    expect(await reason('https://a.example/')).toBe('dns');
    expect(await reason('https://b.example/')).toBe('connect');
    expect(resolver.calls).toEqual(['a.example', 'b.example']);
    expect(hop.urls).toEqual(['https://b.example/']);
  });
});
