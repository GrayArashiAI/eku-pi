import net from 'node:net';
import type { ResolvedAddress } from './safe-fetch.js';

// Private, loopback, link-local, shared, reserved, documentation, benchmarking, multicast and
// broadcast space: nothing a public web page lives at, and everything an internal service might.
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT; 100.100.100.200 is a cloud metadata address
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local; 169.254.169.254 is the usual metadata address
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4], // includes 255.255.255.255
];

// Ranges that embed or tunnel to IPv4 (6to4, Teredo, local NAT64) are blocked whole, since the
// IPv4 side cannot be checked; ::/96, ::ffff:0:0/96 and 64:ff9b::/96 are handled before these.
const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7], // includes fd00:ec2::254, a cloud metadata address
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const blockList = new net.BlockList();
for (const [address, prefix] of BLOCKED_IPV4) blockList.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of BLOCKED_IPV6) blockList.addSubnet(address, prefix, 'ipv6');

/** The eight 16-bit groups of an IPv6 address that net.isIPv6 accepted. */
function ipv6Groups(text: string): number[] {
  let hex = text;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const bytes = tail.split('.').map(Number);
    const [a = 0, b = 0, c = 0, d = 0] = bytes;
    hex = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = hex.split('::');
  const parse = (part: string | undefined) =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : [];
  if (halves.length === 1) return parse(halves[0]);
  const head = parse(halves[0]);
  const rest = parse(halves[1]);
  return [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
}

function ipv4FromGroups(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** True for every address fetch_url must never reach. IPv4 dotted or IPv6 text, no zone id. */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, 'ipv4');
  if (family !== 6) throw new Error(`Not an IP address: ${address}`);
  // A zone id ties the address to a local interface; a resolver can still return one.
  if (address.includes('%')) return true;
  const g = ipv6Groups(address);
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = g;
  const zeroTo = (n: number) => g.slice(0, n).every((v) => v === 0);
  // ::/96 holds the unspecified address, loopback and the IPv4-compatible form.
  if (zeroTo(6)) return true;
  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) reach the embedded IPv4 address.
  if (zeroTo(5) && g5 === 0xffff) return isBlockedAddress(ipv4FromGroups(g6, g7));
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedAddress(ipv4FromGroups(g6, g7));
  }
  return blockList.check(address, 'ipv6');
}

/**
 * Whether the address is one that proxy software such as Clash hands out for every name in its
 * fake-ip mode: 198.18.0.0/15 is for benchmarks, so no public site resolves to it.
 */
export function isFakeIp(address: string): boolean {
  return /^198\.1[89]\./.test(address);
}

export type UrlTargetError =
  'invalid_url' | 'scheme' | 'credentials' | 'port' | 'blocked_address' | 'blocked_host';

const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443 };

/** The URL parser strips C0 controls and spaces at either end, and tabs and line breaks anywhere. */
function dropsCharacters(raw: string): boolean {
  const first = raw.charCodeAt(0);
  const last = raw.charCodeAt(raw.length - 1);
  return first <= 0x20 || last <= 0x20 || /[\t\n\r]/.test(raw);
}

/**
 * Parses and checks one hop's URL; IP-literal hosts are checked here, names after DNS. Numeric
 * host forms (2130706433, 0x7f.1, 127.1) reach this check as the dotted address the URL parser
 * makes of them. Characters the parser would drop without a trace (surrounding spaces and
 * control characters, tabs and line breaks anywhere) make the URL invalid instead.
 */
export function checkUrlTarget(
  raw: string,
  base: URL | null,
  allowedPorts: readonly number[],
): { ok: true; url: URL; literal: ResolvedAddress | null } | { ok: false; error: UrlTargetError } {
  if (dropsCharacters(raw)) return { ok: false, error: 'invalid_url' };
  // A zone id ([fe80::1%25eth0]) is not valid WHATWG URL syntax, so it fails here as well.
  const url = URL.parse(raw, base ?? undefined);
  if (!url) return { ok: false, error: 'invalid_url' };
  const defaultPort = DEFAULT_PORTS[url.protocol];
  if (defaultPort === undefined) return { ok: false, error: 'scheme' };
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'credentials' };
  const port = url.port === '' ? defaultPort : Number(url.port);
  if (!allowedPorts.includes(port)) return { ok: false, error: 'port' };

  const host = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, error: 'blocked_host' };
  }
  let literal: ResolvedAddress | null = null;
  if (url.hostname.startsWith('[')) {
    literal = { address: url.hostname.slice(1, -1), family: 6 };
  } else if (net.isIPv4(url.hostname)) {
    literal = { address: url.hostname, family: 4 };
  }
  if (literal && isBlockedAddress(literal.address)) {
    return { ok: false, error: 'blocked_address' };
  }
  return { ok: true, url, literal };
}
