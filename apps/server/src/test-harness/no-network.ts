/**
 * Vitest setup file: a test that reaches for the network fails instead of depending on it.
 * Name lookups throw (IP literals pass, since node resolves them through dns.lookup too), and a
 * socket may connect only to a loopback address or a local pipe. A connection with its own
 * lookup function (the pinned lookup of NodeHopClient) is checked on the address that lookup
 * returns. A test whose code made a call the fake net had not scripted fails as well.
 */
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { afterEach } from 'vitest';
import { takeFakeNetStrays } from './fake-net.js';

afterEach(() => {
  const strays = takeFakeNetStrays();
  if (strays.length > 0) throw new Error(`Unscripted fake net calls:\n${strays.join('\n')}`);
});

function isLoopback(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return address.startsWith('127.');
  if (family === 6) {
    const lower = address.toLowerCase();
    return lower === '::1' || lower.startsWith('::ffff:127.');
  }
  return false;
}

function refuse(what: string): Error {
  return new Error(`Network access in a test: ${what}`);
}

const originalLookup = dns.lookup;
const originalPromiseLookup = dns.promises.lookup;

dns.lookup = ((hostname: string, ...rest: unknown[]) => {
  if (net.isIP(hostname) === 0) throw refuse(`DNS lookup of ${hostname}`);
  return (originalLookup as (...args: unknown[]) => unknown)(hostname, ...rest);
}) as typeof dns.lookup;

dns.promises.lookup = ((hostname: string, ...rest: unknown[]) => {
  if (net.isIP(hostname) === 0) return Promise.reject(refuse(`DNS lookup of ${hostname}`));
  return (originalPromiseLookup as (...args: unknown[]) => unknown)(hostname, ...rest);
}) as typeof dns.promises.lookup;

syncBuiltinESMExports();

type LookupCallback = (err: Error | null, address: unknown, family?: number) => void;
type Lookup = (hostname: string, options: unknown, callback: LookupCallback) => void;

/** Fails the connection when the caller's own lookup returns a non-loopback address. */
function guardedLookup(lookup: Lookup): Lookup {
  return (hostname, options, callback) =>
    lookup(hostname, options, (err, address, family) => {
      if (!err) {
        const list = Array.isArray(address)
          ? address.map((a: { address: string }) => a.address)
          : [String(address)];
        const outside = list.find((a) => !isLoopback(a));
        if (outside !== undefined) {
          callback(refuse(`connection to ${hostname} (${outside})`), undefined);
          return;
        }
      }
      callback(err, address, family);
    });
}

interface ConnectOptions {
  path?: string | null;
  host?: string | null;
  lookup?: Lookup;
}

const originalConnect = net.Socket.prototype.connect;

const connect = originalConnect as (this: net.Socket, ...args: unknown[]) => net.Socket;

// A host name without its own lookup goes through the stubbed dns.lookup and fails there.
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  // net.connect passes its normalized [options, callback] pair as one array argument.
  const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === 'object' && first !== null) {
    const options = first as ConnectOptions;
    // The same truthiness net itself applies: node:http passes path and host as null.
    if (options.path) return connect.apply(this, args);
    const host = options.host || 'localhost';
    if (net.isIP(host) === 0) {
      if (!options.lookup) return connect.apply(this, args);
      const guarded = { ...options, lookup: guardedLookup(options.lookup) };
      return typeof second === 'function'
        ? connect.call(this, guarded, second)
        : connect.call(this, guarded);
    }
    if (!isLoopback(host)) throw refuse(`connection to ${host}`);
    return connect.apply(this, args);
  }
  // connect(path[, listener]) is a local pipe; connect(port[, host][, listener]) a TCP port.
  if (typeof first === 'string' && !/^\d+$/.test(first)) return connect.apply(this, args);
  const host = typeof second === 'string' ? second : 'localhost';
  if (net.isIP(host) !== 0 && !isLoopback(host)) throw refuse(`connection to ${host}`);
  return connect.apply(this, args);
} as typeof net.Socket.prototype.connect;
