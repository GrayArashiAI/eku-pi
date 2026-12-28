import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeHopClient } from './node-hop.js';
import type { HopResponse } from './safe-fetch.js';

interface Seen {
  host: string | undefined;
  path: string | undefined;
  userAgent: string | undefined;
  remotePort: number | undefined;
}

let server: http.Server;
let port: number;
const seen: Seen[] = [];

beforeEach(async () => {
  seen.length = 0;
  server = http.createServer((req, res) => {
    seen.push({
      host: req.headers.host,
      path: req.url,
      userAgent: req.headers['user-agent'],
      remotePort: req.socket.remotePort,
    });
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/next', 'set-cookie': ['a=1', 'b=2'] });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('你好');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function readAll(res: HopResponse): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res.body) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

describe('NodeHopClient', () => {
  it('connects to the pinned address, never resolving the name, and sends the name as Host', async () => {
    const hop = new NodeHopClient();
    const res = await hop.send({
      url: new URL(`http://example.test:${port}/page?q=1`),
      address: { address: '127.0.0.1', family: 4 },
      headers: { 'user-agent': 'eku-test' },
      signal: new AbortController().signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(await readAll(res)).toBe('你好');
    res.destroy();
    expect(seen).toMatchObject([
      { host: `example.test:${port}`, path: '/page?q=1', userAgent: 'eku-test' },
    ]);
  });

  it('opens a new connection for every hop and joins repeated headers', async () => {
    const hop = new NodeHopClient();
    const send = (path: string) =>
      hop.send({
        url: new URL(`http://example.test:${port}${path}`),
        address: { address: '127.0.0.1', family: 4 },
        headers: {},
        signal: new AbortController().signal,
      });
    const first = await send('/redirect');
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe('/next');
    expect(first.headers['set-cookie']).toBe('a=1, b=2');
    first.destroy();
    const second = await send('/next');
    await readAll(second);
    second.destroy();
    expect(seen).toHaveLength(2);
    expect(seen[0]?.remotePort).not.toBe(seen[1]?.remotePort);
  });

  it('stops on abort and fails a refused connection', async () => {
    const hop = new NodeHopClient();
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(
      hop.send({
        url: new URL(`http://example.test:${port}/`),
        address: { address: '127.0.0.1', family: 4 },
        headers: {},
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(
      hop.send({
        url: new URL(`http://example.test:${closedPort}/`),
        address: { address: '127.0.0.1', family: 4 },
        headers: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('the test network guard', () => {
  it('refuses name lookups and connections off the loopback', async () => {
    await expect(dns.promises.lookup('example.com')).rejects.toThrow(/Network access in a test/);
    expect(() => dns.lookup('example.com', () => {})).toThrow(/Network access in a test/);
    expect(() => net.connect(80, '93.184.215.14')).toThrow(/Network access in a test/);
    // The pinned lookup cannot smuggle a public address past it either.
    await expect(
      new NodeHopClient().send({
        url: new URL('http://example.test/'),
        address: { address: '93.184.215.14', family: 4 },
        headers: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Network access in a test/);
  });
});
