import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import type { Context } from 'hono';
import { exportJWK, generateKeyPair, type JSONWebKeySet, SignJWT } from 'jose';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../auth/service.js';
import { type AppConfig, loadConfig } from '../config/env.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { authSessions } from '../db/schema.js';
import { writePreparedMedia } from '../media/commit.js';
import { FakeHopClient, FakeResolver } from '../test-harness/fake-net.js';
import { solidPng } from '../test-harness/media-fixtures.js';
import {
  createServerHarness,
  type ServerHarness,
  type ServerHarnessOptions,
  TEST_ADMIN_PASSWORD,
} from '../test-harness/server-harness.js';
import type { VirtualClock } from '../util/virtual-clock.js';
import { createServerApp } from './app.js';

let tmpDir: string;
const cleanups: Array<() => unknown> = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-access-'));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface Access {
  h: ServerHarness;
  app: ReturnType<typeof createServerApp>;
  logs: Array<Record<string, unknown>>;
}

/** The harness's server once more, with a log the test can read. */
async function access(
  opts: Partial<ServerHarnessOptions> = {},
  getRemoteAddress: (c: Context) => string | undefined = () => '10.0.0.8',
): Promise<Access> {
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async () => Response.json({}, { status: 503 }),
    ...opts,
  });
  cleanups.push(() => h.close());
  const logs: Access['logs'] = [];
  const logger = pino({ level: 'info' }, { write: (line: string) => logs.push(JSON.parse(line)) });
  const app = createServerApp({
    ...h.services,
    config: h.config,
    handle: h.handle,
    cipher: h.cipher,
    auth: opts.auth?.(h.config, h.handle, h.clock) ?? new AuthService(h.config, h.handle, h.clock),
    clock: h.clock,
    env: {},
    logger,
    onStartAccount: h.services.startAccount,
    onStopAccount: h.services.stopAccount,
    getRemoteAddress,
  });
  return { h, app, logs };
}

type App = Access['app'];

const login = (app: App, password: string, headers: Record<string, string> = {}) =>
  app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password }) });

const cookieNamed = (res: Response, name: string): string =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${name}=`))
    ?.split(';')[0] ?? '';

const BYPASS = { configEnv: { AUTH_MODE: 'dev_bypass' } };

describe('dev_bypass', () => {
  const local = { host: 'localhost:3000' };

  it('lets in only a known loopback socket address', async () => {
    let address: string | undefined = '127.0.0.1';
    const { app } = await access(BYPASS, () => address);
    const status = async (headers: Record<string, string>) =>
      (await app.request('/api/settings', { headers })).status;

    expect(await status(local)).toBe(200);
    expect(await status({ host: '127.0.0.1:3000' })).toBe(200);
    for (address of ['192.168.1.50', undefined]) {
      expect(await status(local)).toBe(403);
      expect(await status({ ...local, 'x-forwarded-for': '127.0.0.1' })).toBe(403);
      const me = await app.request('/api/auth/me', { headers: local });
      expect(await me.json()).toMatchObject({ authenticated: false, principal: null });
    }
  });

  it('refuses a visitor of a local reverse proxy and a page under another host name', async () => {
    const { app } = await access(BYPASS, () => '::ffff:127.0.0.1');
    const status = async (headers: Record<string, string>) =>
      (await app.request('/api/settings', { headers })).status;

    expect(await status({ ...local, 'x-forwarded-for': '127.0.0.1, ::1' })).toBe(200);
    expect(await status({ ...local, 'x-forwarded-for': '127.0.0.1, 10.0.0.4' })).toBe(403);
    expect(await status({ ...local, 'x-forwarded-for': 'unknown' })).toBe(403);
    expect(await status({ host: 'rebind.example.com:3000' })).toBe(403);
    expect(await status({})).toBe(403);
  });

  it('accepts writes that come through the Vite dev proxy', async () => {
    // changeOrigin replaces Host with the proxy's target and leaves Origin as the page's.
    const proxied = { host: '127.0.0.1:3000', origin: 'http://localhost:5173' };
    const ack = (app: App, headers: Record<string, string>) =>
      app.request('/api/alerts/ack', { method: 'POST', headers, body: '{"upTo":0}' });
    const { app } = await access(BYPASS, () => '127.0.0.1');
    expect((await ack(app, { ...proxied, 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    // A browser without Sec-Fetch-Site needs PUBLIC_ORIGIN to name the page's address.
    expect((await ack(app, proxied)).status).toBe(403);

    const named = await access(
      { configEnv: { ...BYPASS.configEnv, PUBLIC_ORIGIN: 'http://localhost:5173' } },
      () => '127.0.0.1',
    );
    expect((await ack(named.app, proxied)).status).toBe(200);
  });
});

describe('requests from other websites', () => {
  it('refuses a write unless its headers say it comes from this site', async () => {
    const { app } = await access({ configEnv: { PUBLIC_ORIGIN: 'https://eku.example.com' } });
    const post = async (headers: Record<string, string>) =>
      app.request('/api/auth/logout', {
        method: 'POST',
        headers: { host: 'nas:3000', ...headers },
      });

    const cases: Array<[Record<string, string>, number]> = [
      [{ 'sec-fetch-site': 'same-origin' }, 200],
      [{ 'sec-fetch-site': 'none' }, 200],
      [{ 'sec-fetch-site': 'same-site' }, 403],
      [{ 'sec-fetch-site': 'cross-site' }, 403],
      // Sec-Fetch-Site decides alone where a browser sends it.
      [{ 'sec-fetch-site': 'cross-site', origin: 'https://eku.example.com' }, 403],
      [{ 'sec-fetch-site': 'same-origin', origin: 'http://elsewhere.example.com' }, 200],
      [{ origin: 'https://eku.example.com' }, 200],
      [{ origin: 'http://nas:3000' }, 200],
      [{ origin: 'http://nas:3000', host: 'NAS:3000' }, 200],
      [{ origin: 'http://nas:8080' }, 403],
      [{ origin: 'https://other.example.com' }, 403],
      [{ origin: 'null' }, 403],
      [{}, 200],
    ];
    for (const [headers, status] of cases) {
      const res = await post(headers);
      expect(res.status, JSON.stringify(headers)).toBe(status);
      if (status === 403) expect(await res.json()).toEqual({ error: expect.any(String) });
    }
  });

  it('covers every changing method and leaves reads alone', async () => {
    const { app } = await access();
    const headers = { 'sec-fetch-site': 'cross-site' };
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await app.request('/api/settings', { method, headers })).status, method).toBe(403);
    }
    expect((await app.request('/api/health', { headers })).status).toBe(200);
    expect((await app.request('/api/settings', { headers })).status).toBe(401);
  });
});

describe('local login', () => {
  it('makes an address wait after five wrong passwords and logs each of them', async () => {
    let address = '10.0.0.8';
    const { app, h, logs } = await access({}, () => address);
    for (let i = 0; i < 5; i++) expect((await login(app, `wrong-${i}`)).status).toBe(401);

    const blocked = await login(app, TEST_ADMIN_PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('1');
    expect(await blocked.json()).toEqual({ error: '密码错误次数过多，请等 1 秒再试' });
    // The forwarded address is the client's own claim.
    const spoofed = await login(app, TEST_ADMIN_PASSWORD, { 'x-forwarded-for': '10.0.0.77' });
    expect(spoofed.status).toBe(429);
    address = '10.0.0.9';
    expect((await login(app, TEST_ADMIN_PASSWORD)).status).toBe(200);
    address = '10.0.0.8';

    await h.clock.advanceBy(1000);
    expect((await login(app, 'wrong-again')).status).toBe(401);
    expect((await login(app, TEST_ADMIN_PASSWORD)).headers.get('retry-after')).toBe('2');
    await h.clock.advanceBy(2000);
    expect((await login(app, TEST_ADMIN_PASSWORD)).status).toBe(200);
    expect((await login(app, 'wrong')).status).toBe(401);
    expect((await login(app, TEST_ADMIN_PASSWORD)).status).toBe(200);

    const warnings = logs.filter((l) => l.level === 40);
    expect(warnings).toHaveLength(7);
    expect(warnings[4]).toMatchObject({ address: '10.0.0.8', failures: 5 });
    expect(JSON.stringify(logs)).not.toContain('wrong-');
  });

  it('counts a browser that has logged in before apart from its address', async () => {
    const { app } = await access({}, () => '172.18.0.1');
    const first = await login(app, TEST_ADMIN_PASSWORD);
    const mark = first.headers.getSetCookie().find((v) => v.startsWith('eku_pi_known_browser='));
    expect(mark).toMatch(/; Path=\/api\/auth\/login; HttpOnly; SameSite=Strict$/);
    expect(mark).toContain('; Max-Age=34560000;');
    const cookie = mark?.split(';')[0] ?? '';

    // It is no login by itself.
    expect((await app.request('/api/settings', { headers: { cookie } })).status).toBe(401);

    for (let i = 0; i < 5; i++) await login(app, 'guess');
    expect((await login(app, TEST_ADMIN_PASSWORD)).status).toBe(429);
    const again = await login(app, TEST_ADMIN_PASSWORD, { cookie });
    expect(again.status).toBe(200);
    // The browser keeps its id, and its success does not end the wait of the others.
    expect(again.headers.getSetCookie().map((v) => v.split(';')[0])).toContain(cookie);
    expect((await login(app, TEST_ADMIN_PASSWORD)).status).toBe(429);

    for (let i = 0; i < 5; i++) {
      expect((await login(app, 'guess', { cookie })).status).toBe(401);
    }
    expect((await login(app, TEST_ADMIN_PASSWORD, { cookie })).status).toBe(429);
  });

  it('takes a made-up mark, or one from before a password change, for an unknown browser', async () => {
    const markOf = async (app: App, password: string) =>
      (await login(app, password)).headers
        .getSetCookie()
        .map((v) => v.split(';')[0] ?? '')
        .find((v) => v.startsWith('eku_pi_known_browser=')) ?? '';
    const before = await access({ configEnv: { LOCAL_ADMIN_PASSWORD: 'an-older-password' } });
    const old = await markOf(before.app, 'an-older-password');
    const { app } = await access();
    const own = await markOf(app, TEST_ADMIN_PASSWORD);
    const signature = own.split('.')[1];

    for (let i = 0; i < 5; i++) await login(app, 'guess');
    for (const cookie of [
      old,
      `eku_pi_known_browser=another.${signature}`,
      'eku_pi_known_browser=another.',
      'eku_pi_known_browser=another',
      'eku_pi_known_browser=',
    ]) {
      expect((await login(app, TEST_ADMIN_PASSWORD, { cookie })).status, cookie).toBe(429);
    }
    expect((await login(app, TEST_ADMIN_PASSWORD, { cookie: own })).status).toBe(200);
  });

  it('refuses a login body over 16 KB', async () => {
    const { app } = await access();
    const body = (size: number) => ({
      method: 'POST',
      body: JSON.stringify({ password: 'x'.repeat(size) }),
    });
    expect((await app.request('/api/auth/login', body(15_000))).status).toBe(401);
    const res = await app.request('/api/auth/login', body(17_000));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: '请求内容过大' });
  });
});

describe('sessions', () => {
  const authFor = (env: Record<string, string>, handle: DatabaseHandle): AuthService => {
    const config: AppConfig = loadConfig(
      { NODE_ENV: 'test', SANDBOX_TOKEN_FILE: '/token', ...env },
      () => 'access-test-sandbox-token-0123456789',
    );
    return new AuthService(config, handle);
  };
  const principalOf = (auth: AuthService, token: string) =>
    auth.resolvePrincipal({
      req: { raw: { headers: new Headers({ cookie: `eku_pi_session=${token}` }) } },
    } as unknown as Context);
  const LOCAL = { AUTH_MODE: 'local', LOCAL_ADMIN_PASSWORD: 'first-password' };

  const signIn = (auth: AuthService, password: string): string => {
    const result = auth.loginLocal(password, '10.0.0.8');
    if (!result.ok) throw new Error('login refused');
    return result.token;
  };

  it('stores no usable token and ends every session when the credentials change', () => {
    const handle = openDatabase(':memory:');
    cleanups.push(() => handle.close());
    const auth = authFor(LOCAL, handle);
    const token = signIn(auth, 'first-password');

    expect(principalOf(auth, token)).toEqual({ displayName: '管理员', pictureUrl: null });
    const stored = handle.db.select().from(authSessions).all();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(principalOf(auth, stored[0]?.id ?? '')).toBeNull();

    // The same settings after a restart keep the login.
    expect(principalOf(authFor(LOCAL, handle), token)).not.toBeNull();
    const oidc = {
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://auth.example.com',
      OIDC_CLIENT_ID: 'eku',
      OIDC_ALLOWED_ROLES: 'admin',
    };
    for (const env of [
      { ...LOCAL, LOCAL_ADMIN_PASSWORD: 'second-password' },
      { ...LOCAL, EKU_MASTER_KEY: Buffer.alloc(32, 9).toString('base64') },
      oidc,
    ]) {
      expect(principalOf(authFor(env, handle), token)).toBeNull();
    }

    auth.destroySession(token);
    expect(handle.db.select().from(authSessions).all()).toHaveLength(0);
  });
});

describe('OIDC login', () => {
  const ISSUER = 'https://auth.example.com';
  const OIDC_ENV = {
    PUBLIC_ORIGIN: 'https://eku.example.com',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: ISSUER,
    OIDC_CLIENT_ID: 'eku',
    OIDC_ALLOWED_ROLES: 'admin',
  };

  /**
   * A provider that signs in as `claims`, or answers the token request with `tokenError`, and has
   * the `pictures`, by address. A string is where the provider redirects to.
   */
  async function provider(
    claims: Record<string, unknown>,
    {
      tokenError,
      pictures = {},
      ...opts
    }: Partial<ServerHarnessOptions> & {
      tokenError?: string;
      pictures?: Record<string, Buffer | string | null>;
    } = {},
  ) {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwks: JSONWebKeySet = {
      keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }],
    };
    let nonce = '';
    const auth = (config: AppConfig, handle: DatabaseHandle, clock: VirtualClock) =>
      new AuthService(
        config,
        handle,
        clock,
        async (url, init) => {
          if (String(url).endsWith('/.well-known/openid-configuration')) {
            return Response.json({
              issuer: ISSUER,
              authorization_endpoint: `${ISSUER}/authorize?policy=p1`,
              token_endpoint: `${ISSUER}/token`,
              jwks_uri: `${ISSUER}/jwks`,
            });
          }
          const picture = pictures[String(url)];
          if (picture === null) throw new TypeError('fetch failed');
          if (typeof picture === 'string') {
            // Otherwise fetch goes there by itself, whatever the address is.
            expect(init?.redirect).toBe('manual');
            return new Response(null, { status: 302, headers: { location: picture } });
          }
          if (picture !== undefined) return new Response(new Uint8Array(picture));
          if (tokenError !== undefined) return new Response(tokenError, { status: 400 });
          const now = Math.floor(clock.now() / 1000);
          const idToken = await new SignJWT({ ...claims, nonce })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(ISSUER)
            .setAudience('eku')
            .setIssuedAt(now)
            .setExpirationTime(now + 600)
            .sign(privateKey);
          return Response.json({ id_token: idToken });
        },
        jwks,
      );
    const a = await access({ configEnv: OIDC_ENV, auth, ...opts });
    const start = async () => {
      const res = await a.app.request('/api/auth/oidc/start');
      const location = new URL(res.headers.get('location') ?? '');
      expect(location.searchParams.get('policy')).toBe('p1');
      const own = location.searchParams.get('nonce') ?? '';
      const useNonce = () => {
        nonce = own;
      };
      useNonce();
      return {
        useNonce,
        state: location.searchParams.get('state') ?? '',
        cookie: cookieNamed(res, 'eku_pi_oidc_login'),
        setCookie: res.headers.get('set-cookie') ?? '',
      };
    };
    const callback = async (query: string, cookie = '') =>
      a.app.request(`/api/auth/oidc/callback?${query}`, { headers: { cookie } });
    return { ...a, start, callback };
  }

  it('tells the login page what the provider is called', async () => {
    const nameIn = async (configEnv: Record<string, string>) => {
      const { app } = await access({ configEnv });
      const me = (await (await app.request('/api/auth/me')).json()) as { oidcProviderName: string };
      return me.oidcProviderName;
    };
    expect(await nameIn({ ...OIDC_ENV, OIDC_PROVIDER_NAME: ' Example ID ' })).toBe('Example ID');
    expect(await nameIn(OIDC_ENV)).toBe('');
    expect(await nameIn({ OIDC_PROVIDER_NAME: 'Example ID' })).toBe('');
  });

  it('finishes a login only in the browser that started it', async () => {
    const { start, callback } = await provider({ sub: 'u1', role: 'admin' });
    const mine = await start();
    expect(mine.setCookie).toMatch(/HttpOnly/);
    expect(mine.setCookie).toMatch(/SameSite=Lax/);
    expect(mine.setCookie).toMatch(/Secure/);
    expect(mine.setCookie).toMatch(/Max-Age=600/);

    const query = `code=c&state=${mine.state}`;
    const other = await start();
    for (const res of [
      await callback(query),
      await callback(query, 'eku_pi_oidc_login=forged'),
      await callback(query, other.cookie),
      await callback('code=c', mine.cookie),
    ]) {
      expect(res.headers.get('location')).toBe('/?login=expired');
      expect(cookieNamed(res, 'eku_pi_session')).toBe('');
    }
    // The cookie does not show the code verifier to whoever reads it.
    expect(decodeURIComponent(mine.cookie)).not.toContain('codeVerifier');
    mine.useNonce();

    const done = await callback(query, mine.cookie);
    expect(done.status).toBe(302);
    expect(done.headers.get('location')).toBe('/');
    expect(cookieNamed(done, 'eku_pi_session')).not.toBe('');
    expect(cookieNamed(done, 'eku_pi_oidc_login')).toBe('eku_pi_oidc_login=');
  });

  it('turns away an account the allowlists refuse and logs its sub', async () => {
    const { start, callback, logs } = await provider({ sub: 'stranger-42', role: 'member' });
    const { state, cookie } = await start();
    const res = await callback(`code=c&state=${state}`, cookie);
    expect(res.headers.get('location')).toBe('/?login=refused');
    expect(cookieNamed(res, 'eku_pi_session')).toBe('');
    expect(await res.text()).not.toContain('stranger-42');
    expect(logs).toContainEqual(expect.objectContaining({ level: 40, sub: 'stranger-42' }));
  });

  it('keeps the provider’s error text in the log', async () => {
    const { start, callback, logs } = await provider(
      {},
      {
        tokenError: 'invalid_client: secret detail',
      },
    );
    const { state, cookie } = await start();
    const res = await callback(`code=c&state=${state}`, cookie);
    expect(res.headers.get('location')).toBe('/?login=failed');
    expect(await res.text()).not.toContain('secret detail');
    expect(JSON.stringify(logs)).toContain('secret detail');

    const next = await start();
    const denied = await callback(
      `error=access_denied&error_description=details&state=${next.state}`,
      next.cookie,
    );
    expect(denied.headers.get('location')).toBe('/?login=cancelled');
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 40, error: 'access_denied', description: 'details' }),
    );
  });

  it('shows the picture the provider names, from there or from elsewhere', async () => {
    const png = await solidPng(8, 8, [1, 2, 3]);
    const elsewhere = 'https://pictures.example.net/a.png';
    const hopClient = new FakeHopClient({
      [elsewhere]: { status: 200, headers: { 'content-type': 'image/png' }, body: png },
    });
    /** Signs in with that `picture` claim and asks for what the page then shows. */
    const shown = async (picture: unknown) => {
      const { app, start, callback } = await provider(
        { sub: 'u1', role: 'admin', picture },
        {
          pictures: {
            [`${ISSUER}/avatar/u1?v=1`]: png,
            [`${ISSUER}/avatar/page`]: Buffer.from('<svg/>'),
            [`${ISSUER}/avatar/down`]: null,
            [`${ISSUER}/avatar/large`]: Buffer.concat([png, Buffer.alloc(1_000_000)]),
            [`${ISSUER}/avatar/moved`]: '/avatar/u1?v=1',
            [`${ISSUER}/avatar/hosted`]: elsewhere,
            [`${ISSUER}/avatar/inside`]: 'https://nas.example.net/a.png',
            [`${ISSUER}/avatar/loop`]: '/avatar/loop',
          },
          hopClient,
          hostResolver: new FakeResolver({
            'pictures.example.net': ['93.184.216.34'],
            'nas.example.net': ['192.168.1.9'],
          }),
        },
      );
      expect((await app.request('/api/me/avatar')).status).toBe(401);
      const { state, cookie } = await start();
      const done = await callback(`code=c&state=${state}`, cookie);
      const headers = { cookie: cookieNamed(done, 'eku_pi_session') };
      const me = (await (await app.request('/api/auth/me', { headers })).json()) as {
        principal: { avatarUrl: string | null };
      };
      const res = await app.request('/api/me/avatar', { headers });
      return [me.principal.avatarUrl, res.status, res.headers.get('content-type')];
    };
    const address = expect.stringMatching(/^\/api\/me\/avatar\?v=[0-9a-f]{12}$/);
    const json = 'application/json';

    // The provider may be in the local network, so its own pictures come the way the login does.
    expect(await shown(`${ISSUER}/avatar/u1?v=1`)).toEqual([address, 200, 'image/png']);
    expect(hopClient.urls).toEqual([]);
    expect(await shown(elsewhere)).toEqual([address, 200, 'image/png']);
    expect(hopClient.urls).toEqual([elsewhere]);
    // A redirect counts as the address that it leads to.
    expect(await shown(`${ISSUER}/avatar/moved`)).toEqual([address, 200, 'image/png']);
    expect(hopClient.urls).toEqual([elsewhere]);
    expect(await shown(`${ISSUER}/avatar/hosted`)).toEqual([address, 200, 'image/png']);
    expect(hopClient.urls).toEqual([elsewhere, elsewhere]);
    for (const failing of ['page', 'down', 'large', 'inside', 'loop']) {
      expect(await shown(`${ISSUER}/avatar/${failing}`)).toEqual([address, 502, json]);
    }
    expect(hopClient.urls).toEqual([elsewhere, elsewhere]);
    for (const none of [undefined, 7, '/avatar/u1', 'data:image/png;base64,AA==']) {
      expect(await shown(none)).toEqual([null, 404, json]);
    }
  });

  it('lets a login finish within ten minutes, however many others start', async () => {
    const { start, callback, h } = await provider({ sub: 'u1', role: 'admin' });
    const mine = await start();
    for (let i = 0; i < 20; i++) await start();
    mine.useNonce();
    h.clock.setNow(h.clock.now() + 10 * 60_000);
    const query = `code=c&state=${mine.state}`;
    expect((await callback(query, mine.cookie)).headers.get('location')).toBe('/');
    h.clock.setNow(h.clock.now() + 1);
    expect((await callback(query, mine.cookie)).headers.get('location')).toBe('/?login=expired');
  });
});

describe('response headers', () => {
  it('sends the web app’s files with a policy and finds nothing outside its folder', async () => {
    const dist = path.join(tmpDir, 'dist');
    fs.mkdirSync(dist);
    fs.mkdirSync(`${dist}-private`);
    fs.writeFileSync(path.join(dist, 'index.html'), '<title>app</title>');
    fs.writeFileSync(path.join(dist, 'NOTICES.md'), '# Licences · 许可');
    fs.writeFileSync(path.join(`${dist}-private`, 'secret.txt'), 'secret');
    const { app } = await access({ configEnv: { WEB_DIST_DIR: dist } });

    const page = await app.request('/');
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const policy = page.headers.get('content-security-policy');
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.has('strict-transport-security')).toBe(false);

    const notices = await app.request('/NOTICES.md');
    expect(notices.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await notices.text()).toContain('许可');

    const url = 'http://localhost/..%2Fdist-private/secret.txt';
    expect(await (await app.request(url)).text()).toBe('<title>app</title>');
  });

  it('keeps JSON out of caches and leaves the headers of files as they are', async () => {
    const { app, h } = await access();
    for (const url of ['/api/health', '/api/auth/me', '/api/settings', '/api/nowhere']) {
      expect((await app.request(url)).headers.get('cache-control'), url).toBe('no-store');
    }

    const cookie = cookieNamed(await login(app, TEST_ADMIN_PASSWORD), 'eku_pi_session');
    const upload = await h.services.mediaAnalyzer.prepareUpload(
      await solidPng(8, 8, [200, 30, 30]),
    );
    if (!upload.ok) throw new Error('upload refused');
    writePreparedMedia(h.handle, upload.prepared, h.clock.now());
    upload.prepared.release();
    const file = await app.request(`/api/media/${upload.prepared.stored.contentId}/file`, {
      headers: { cookie },
    });
    expect(file.status).toBe(200);
    expect(file.headers.get('cache-control')).toBe('private, max-age=604800, immutable');
    expect(file.headers.get('content-security-policy')).toBe("default-src 'none'");
    await file.arrayBuffer();
  });
});

describe('over a real socket', () => {
  function send(
    port: number,
    opts: { path: string; method?: string; headers?: Record<string, string>; chunks?: string[] },
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: opts.path, method: opts.method, headers: opts.headers },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (part: string) => {
            body += part;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      for (const chunk of opts.chunks ?? []) req.write(chunk);
      req.end();
    });
  }

  async function listen(app: App): Promise<number> {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return (server.address() as AddressInfo).port;
  }
  const socketAddress = (c: Context) =>
    (c.env as { incoming: http.IncomingMessage }).incoming.socket.remoteAddress;

  it('serves dev_bypass under localhost and refuses a rebound name', async () => {
    const { app } = await access(BYPASS, socketAddress);
    const port = await listen(app);
    expect((await send(port, { path: '/api/settings' })).status).toBe(200);
    const rebound = await send(port, {
      path: '/api/settings',
      headers: { host: `rebind.example.com:${port}` },
    });
    expect(rebound.status).toBe(403);
  });

  it('limits a login body of undeclared length and still reads a small one', async () => {
    const { app } = await access({}, socketAddress);
    const port = await listen(app);
    const post = { path: '/api/auth/login', method: 'POST' };
    const small = await send(port, {
      ...post,
      chunks: ['{"password":', JSON.stringify(TEST_ADMIN_PASSWORD), '}'],
    });
    expect(small).toEqual({ status: 200, body: '{"ok":true}' });
    const large = await send(port, { ...post, chunks: ['{"password":"', 'x'.repeat(20_000)] });
    expect(large.status).toBe(413);
  });
});
