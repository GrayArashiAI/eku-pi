import { describe, expect, it } from 'vitest';
import { checkUrlTarget, isBlockedAddress } from './address-policy.js';

const PORTS = [80, 443];

describe('isBlockedAddress', () => {
  it('blocks every IPv4 range at its edges and allows the addresses beside them', () => {
    const cases: Array<[string, boolean]> = [
      ['0.0.0.0', true],
      ['0.255.255.255', true],
      ['1.0.0.0', false],
      ['9.255.255.255', false],
      ['10.0.0.0', true],
      ['10.255.255.255', true],
      ['11.0.0.0', false],
      ['100.63.255.255', false],
      ['100.64.0.0', true],
      ['100.127.255.255', true],
      ['100.128.0.0', false],
      ['126.255.255.255', false],
      ['127.0.0.0', true],
      ['127.255.255.255', true],
      ['128.0.0.0', false],
      ['169.253.255.255', false],
      ['169.254.0.0', true],
      ['169.254.255.255', true],
      ['169.255.0.0', false],
      ['172.15.255.255', false],
      ['172.16.0.0', true],
      ['172.31.255.255', true],
      ['172.32.0.0', false],
      ['191.255.255.255', false],
      ['192.0.0.0', true],
      ['192.0.0.255', true],
      ['192.0.1.0', false],
      ['192.0.2.0', true],
      ['192.0.2.255', true],
      ['192.0.3.0', false],
      ['192.88.98.255', false],
      ['192.88.99.0', true],
      ['192.88.99.255', true],
      ['192.88.100.0', false],
      ['192.167.255.255', false],
      ['192.168.0.0', true],
      ['192.168.255.255', true],
      ['192.169.0.0', false],
      ['198.17.255.255', false],
      ['198.18.0.0', true],
      ['198.19.255.255', true],
      ['198.20.0.0', false],
      ['198.51.99.255', false],
      ['198.51.100.0', true],
      ['198.51.100.255', true],
      ['198.51.101.0', false],
      ['203.0.112.255', false],
      ['203.0.113.0', true],
      ['203.0.113.255', true],
      ['203.0.114.0', false],
      ['223.255.255.255', false],
      ['224.0.0.0', true],
      ['239.255.255.255', true],
      ['240.0.0.0', true],
      ['255.255.255.255', true],
      ['8.8.8.8', false],
      ['93.184.215.14', false],
    ];
    for (const [address, blocked] of cases) {
      expect(isBlockedAddress(address), address).toBe(blocked);
    }
  });

  it('blocks the cloud metadata addresses', () => {
    for (const address of ['169.254.169.254', '100.100.100.200', 'fd00:ec2::254']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('blocks IPv6 special ranges and checks embedded IPv4 through its own rules', () => {
    const cases: Array<[string, boolean]> = [
      ['::', true],
      ['::1', true],
      ['::8.8.8.8', true], // IPv4-compatible
      ['::ffff:127.0.0.1', true],
      ['::ffff:7f00:1', true],
      ['::ffff:a9fe:a9fe', true],
      ['::ffff:8.8.8.8', false],
      ['::ffff:808:808', false],
      ['64:ff9b::a00:1', true],
      ['64:ff9b::7f00:1', true],
      ['64:ff9b::808:808', false],
      ['64:ff9b::8.8.8.8', false],
      ['64:ff9b:1::1', true],
      ['100::1', true],
      ['2001::1', true],
      ['2001:0:ffff:ffff::1', true],
      ['2001:db8::1', true],
      ['2002:7f00:1::', true],
      ['2002:808:808::1', true],
      ['fc00::1', true],
      ['fdff:ffff::1', true],
      ['fe80::1', true],
      ['febf::1', true],
      ['fec0::1', true],
      ['ff02::1', true],
      ['2001:4860:4860::8888', false],
      ['2606:4700:4700::1111', false],
      ['2400:3200::1', false],
    ];
    for (const [address, blocked] of cases) {
      expect(isBlockedAddress(address), address).toBe(blocked);
    }
  });

  it('blocks an address with a zone id and throws on text that is not an address', () => {
    expect(isBlockedAddress('fe80::1%eth0')).toBe(true);
    expect(isBlockedAddress('2001:4860:4860::8888%1')).toBe(true);
    expect(() => isBlockedAddress('example.com')).toThrow(/Not an IP address/);
    expect(() => isBlockedAddress('')).toThrow(/Not an IP address/);
  });
});

describe('checkUrlTarget', () => {
  const error = (raw: string, ports: readonly number[] = PORTS) => {
    const result = checkUrlTarget(raw, null, ports);
    return result.ok ? null : result.error;
  };

  it('checks numeric host forms as the IPv4 address the URL parser makes of them', () => {
    for (const raw of [
      'http://2130706433/',
      'http://0x7f000001/',
      'http://017700000001/',
      'http://127.1/',
      'http://0x7f.1/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[0:0:0:0:0:ffff:7f00:1]/',
    ]) {
      expect(error(raw), raw).toBe('blocked_address');
    }
    const ok = checkUrlTarget('http://134744072/', null, PORTS);
    expect(ok).toMatchObject({ ok: true, literal: { address: '8.8.8.8', family: 4 } });
    expect(checkUrlTarget('https://[2001:4860:4860::8888]/', null, PORTS)).toMatchObject({
      ok: true,
      literal: { address: '2001:4860:4860::8888', family: 6 },
    });
  });

  it('refuses a zone id, localhost names, other schemes and credentials', () => {
    expect(error('http://[fe80::1%25eth0]/')).toBe('invalid_url');
    expect(error('http://localhost/')).toBe('blocked_host');
    expect(error('http://localhost./')).toBe('blocked_host');
    expect(error('http://LOCALHOST/')).toBe('blocked_host');
    expect(error('http://a.localhost/')).toBe('blocked_host');
    expect(error('http://a.localhost./')).toBe('blocked_host');
    expect(error('http://notlocalhost/')).toBeNull();
    expect(error('file:///etc/passwd')).toBe('scheme');
    expect(error('ftp://example.com/')).toBe('scheme');
    expect(error('data:text/html,hi')).toBe('scheme');
    expect(error('javascript:alert(1)')).toBe('scheme');
    expect(error('http://user:pw@example.com/')).toBe('credentials');
    expect(error('http://user@example.com/')).toBe('credentials');
    expect(error('http://:pw@example.com/')).toBe('credentials');
  });

  it('allows only the listed ports, the scheme default included', () => {
    expect(error('http://example.com:8080/')).toBe('port');
    expect(error('http://example.com:8080/', [80, 443, 8080])).toBeNull();
    expect(error('http://example.com/', [443])).toBe('port');
    expect(error('https://example.com/', [443])).toBeNull();
    expect(error('https://example.com:443/', [443])).toBeNull();
    expect(error('http://example.com:443/', [443])).toBeNull();
  });

  it('refuses what is not a URL, and characters the parser would drop silently', () => {
    for (const raw of [
      'not a url',
      '',
      'example.com/page',
      ' http://example.com/',
      'http://example.com/ ',
      'http://exa\tmple.com/',
      'http://example.com/a\nb',
      'http://example.com/\r',
      '\u0000http://example.com/',
      'http://exa mple.com/',
    ]) {
      expect(error(raw), JSON.stringify(raw)).toBe('invalid_url');
    }
  });

  it('resolves a relative target against the base and leaves names to DNS', () => {
    const base = new URL('https://example.com/a/b');
    const result = checkUrlTarget('../c?x=1', base, PORTS);
    expect(result).toMatchObject({ ok: true, literal: null });
    if (result.ok) expect(result.url.href).toBe('https://example.com/c?x=1');
    expect(checkUrlTarget('//10.0.0.1/', base, PORTS)).toEqual({
      ok: false,
      error: 'blocked_address',
    });
    expect(checkUrlTarget('http://internal.example/', null, PORTS)).toMatchObject({
      ok: true,
      literal: null,
    });
  });
});
