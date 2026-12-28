import net from 'node:net';

/** An IP address of this machine's loopback interface, also in its IPv4-mapped IPv6 form. */
export function isLoopbackAddress(ip: string | undefined): boolean {
  if (ip === undefined) return false;
  if (ip === '::1') return true;
  const v4 = ip.replace(/^::ffff:/i, '');
  return net.isIPv4(v4) && v4.startsWith('127.');
}

/** A loopback address or `localhost`, without a port; IPv6 with or without brackets. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  return bare === 'localhost' || isLoopbackAddress(bare);
}

/**
 * Whether a Host header names this machine. A web page can point its own name at 127.0.0.1 and
 * then reach a local server under it; only the header still shows that name.
 */
export function isLoopbackHostHeader(header: string | undefined): boolean {
  if (header === undefined) return false;
  const host = header.replace(/:\d*$/, '').toLowerCase();
  // Browsers resolve *.localhost to this machine without asking a name server.
  return isLoopbackHost(host) || host.endsWith('.localhost');
}
