import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { HopClient, HopRequest, HopResponse } from './safe-fetch.js';

/**
 * One request over node:http/https. Connects to req.address only: the lookup option ignores DNS
 * and returns the pinned address, so nothing resolves the name again between the check and the
 * connection. TLS still uses the URL's hostname for SNI and the certificate check. Every request
 * gets its own agent without keep-alive, and no proxy is used.
 */
export class NodeHopClient implements HopClient {
  send(req: HopRequest): Promise<HopResponse> {
    const { url, address } = req;
    const secure = url.protocol === 'https:';
    if (!secure && url.protocol !== 'http:') {
      return Promise.reject(new Error(`NodeHopClient cannot request ${url.protocol}`));
    }
    const agent = secure
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false });
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) callback(null, [{ address: address.address, family: address.family }]);
      else callback(null, address.address, address.family);
    };
    const options: http.RequestOptions = {
      protocol: url.protocol,
      // URL keeps an IPv6 literal in brackets; the request options take it bare.
      hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
      port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: req.headers,
      agent,
      lookup,
      signal: req.signal,
    };
    return new Promise<HopResponse>((resolve, reject) => {
      const request = (secure ? https : http).request(options, (res) => {
        const headers: Record<string, string | undefined> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          headers[name] = Array.isArray(value) ? value.join(', ') : value;
        }
        resolve({
          status: res.statusCode ?? 0,
          headers,
          body: res,
          destroy: () => {
            res.destroy();
            request.destroy();
            agent.destroy();
          },
        });
      });
      request.on('error', (err) => {
        agent.destroy();
        reject(err);
      });
      request.end();
    });
  }
}
