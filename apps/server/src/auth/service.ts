import crypto from 'node:crypto';
import { eq, lte } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createLocalJWKSet, createRemoteJWKSet, type JSONWebKeySet, jwtVerify } from 'jose';
import { SecretCipher } from '../config/crypto.js';
import type { AppConfig } from '../config/env.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { authSessions } from '../db/schema.js';
import { type Clock, RealClock } from '../util/clock.js';
import { LoginBackoff } from './login-backoff.js';
import { isLoopbackAddress, isLoopbackHostHeader } from './loopback.js';

export const SESSION_COOKIE_NAME = 'eku_pi_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const KNOWN_BROWSER_COOKIE_NAME = 'eku_pi_known_browser';
/** The only request that reads it. */
const KNOWN_BROWSER_COOKIE_PATH = '/api/auth/login';
/** The longest that browsers keep a cookie. */
const KNOWN_BROWSER_TTL_SECONDS = 400 * 24 * 60 * 60;
const OIDC_FLOW_TTL_MS = 10 * 60 * 1000;
/** A provider that accepts a connection but never answers would leave the browser on a blank page. */
const OIDC_REQUEST_TIMEOUT_MS = 10_000;
const OIDC_FLOW_COOKIE_NAME = 'eku_pi_oidc_login';
const OIDC_COOKIE_PATH = '/api/auth/oidc';

interface AuthenticatedPrincipal {
  displayName: string;
  /** At the login provider or where that says; null without one. */
  pictureUrl: string | null;
}

/** The login the callback names is unknown to this browser or took too long. */
export class OidcLoginExpiredError extends Error {
  constructor() {
    super('OIDC login expired or started in another browser');
    this.name = 'OidcLoginExpiredError';
  }
}

/** The provider knows the account, but the allowlists do not let it in. */
export class OidcAccountRefusedError extends Error {
  constructor(
    readonly subject: string,
    readonly reason: string,
  ) {
    super(`OIDC account refused: ${reason}`);
    this.name = 'OidcAccountRefusedError';
  }
}

export type LocalLoginResult =
  | { ok: true; token: string }
  /** `failures` counts this source's wrong passwords in a row; 0 when local login is off. */
  | { ok: false; reason: 'wrong'; failures: number }
  | { ok: false; reason: 'blocked'; retryAfterSeconds: number };

/** A login that was started and not finished yet. */
export interface OidcFlow {
  state: string;
  codeVerifier: string;
  nonce: string;
  createdAt: number;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64url');
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** The address in a `picture` claim. A data: URL, or a path without a host, is none to ask at. */
function pictureUrlOf(claim: unknown): string | null {
  if (typeof claim !== 'string' || !URL.canParse(claim)) return null;
  return /^https?:$/.test(new URL(claim).protocol) ? claim : null;
}

async function bodyOf(res: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop ends the download.
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`The OIDC provider sent more than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** What a session was granted under: when any of it changes, the stored sessions stop matching. */
function credentialFingerprint(config: AppConfig): string {
  const { oidc } = config;
  switch (config.authMode) {
    case 'local':
      return JSON.stringify(['local', config.localAdminPassword]);
    case 'oidc':
      return JSON.stringify([
        'oidc',
        oidc.issuer,
        oidc.clientId,
        oidc.allowedRoles,
        oidc.allowedSubjects,
      ]);
    case 'dev_bypass':
      return JSON.stringify(['dev_bypass']);
  }
}

/**
 * Whether a dev_bypass request comes from this machine. Behind a local reverse proxy every socket
 * address is loopback, so the visitors its X-Forwarded-For names must be too.
 */
function isLocalRequest(c: Context, remoteAddress: string | undefined): boolean {
  const forwarded = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return (
    isLoopbackAddress(remoteAddress) &&
    forwarded.every(isLoopbackAddress) &&
    isLoopbackHostHeader(c.req.header('host'))
  );
}

export class AuthService {
  private discoveryCache: { doc: OidcDiscoveryDoc; fetchedAt: number } | null = null;
  private remoteJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private readonly backoff: LoginBackoff;
  private readonly fingerprint: string;
  private readonly cipher: SecretCipher;

  constructor(
    private readonly config: AppConfig,
    private readonly handle: DatabaseHandle,
    private readonly clock: Clock = new RealClock(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly overrideJwks?: JSONWebKeySet,
  ) {
    this.backoff = new LoginBackoff(clock);
    this.fingerprint = credentialFingerprint(config);
    this.cipher = new SecretCipher(config.masterKey);
  }

  getAuthMode() {
    return this.config.authMode;
  }

  /** The provider's name for the login button; empty without OIDC or without a name. */
  getOidcProviderName(): string {
    return this.config.authMode === 'oidc' ? this.config.oidc.providerName : '';
  }

  private getRedirectUri(): string {
    return `${this.config.publicOrigin}/api/auth/oidc/callback`;
  }

  private async getOidcDiscovery(): Promise<OidcDiscoveryDoc> {
    const issuer = this.config.oidc.issuer;
    if (!issuer) {
      throw new Error('OIDC_ISSUER is not configured');
    }
    if (this.discoveryCache && this.clock.now() - this.discoveryCache.fetchedAt < 3_600_000) {
      return this.discoveryCache.doc;
    }
    const res = await this.fetchImpl(`${issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch OIDC discovery from ${issuer} (${res.status})`);
    }
    const doc = (await res.json()) as OidcDiscoveryDoc;
    this.discoveryCache = { doc, fetchedAt: this.clock.now() };
    return doc;
  }

  async startOidcLogin(): Promise<{ authorizationUrl: string; flow: OidcFlow }> {
    const clientId = this.config.oidc.clientId;
    if (!clientId) throw new Error('OIDC_CLIENT_ID is not configured');

    const discovery = await this.getOidcDiscovery();
    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const codeChallenge = sha256Base64Url(codeVerifier);

    // The endpoint may have a query of its own.
    const url = new URL(discovery.authorization_endpoint);
    const params = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: this.getRedirectUri(),
      scope: this.config.oidc.scopes,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);

    return {
      authorizationUrl: url.href,
      flow: { state, codeVerifier, nonce, createdAt: this.clock.now() },
    };
  }

  /**
   * The browser that starts a login keeps it, encrypted, and only that browser can finish it.
   * Starting one needs no session, so nothing is kept here that strangers could fill up.
   */
  setOidcFlowCookie(c: Context, flow: OidcFlow): void {
    setCookie(c, OIDC_FLOW_COOKIE_NAME, this.cipher.encrypt(JSON.stringify(flow)), {
      httpOnly: true,
      // The provider sends the browser back with a cross-site navigation, which Strict would strip.
      sameSite: 'Lax',
      secure: this.secureCookies(),
      path: OIDC_COOKIE_PATH,
      maxAge: Math.floor(OIDC_FLOW_TTL_MS / 1000),
    });
  }

  /** Throws unless this browser started the login the callback names; its cookie is used up. */
  takeOidcFlowCookie(c: Context, state: string | undefined): OidcFlow {
    const flow = this.readOidcFlow(getCookie(c, OIDC_FLOW_COOKIE_NAME));
    if (!flow || flow.state !== state) throw new OidcLoginExpiredError();
    deleteCookie(c, OIDC_FLOW_COOKIE_NAME, { path: OIDC_COOKIE_PATH });
    if (this.clock.now() - flow.createdAt > OIDC_FLOW_TTL_MS) throw new OidcLoginExpiredError();
    return flow;
  }

  private readOidcFlow(cookie: string | undefined): OidcFlow | null {
    if (!cookie) return null;
    try {
      return JSON.parse(this.cipher.decrypt(cookie)) as OidcFlow;
    } catch {
      // Not written by this server, or under another master key.
      return null;
    }
  }

  async handleOidcCallback(code: string, flow: OidcFlow): Promise<string> {
    const clientId = this.config.oidc.clientId;
    if (!clientId) throw new Error('OIDC_CLIENT_ID is not configured');
    const discovery = await this.getOidcDiscovery();

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.getRedirectUri(),
      code_verifier: flow.codeVerifier,
      client_id: clientId,
    });
    if (this.config.oidc.clientSecret) {
      form.set('client_secret', this.config.oidc.clientSecret);
    }

    const tokenRes = await this.fetchImpl(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      throw new Error(`OIDC token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
    }

    const tokens = (await tokenRes.json()) as { id_token?: string };
    if (!tokens.id_token) {
      throw new Error('OIDC token response did not contain id_token');
    }

    let jwks: ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;
    if (this.overrideJwks) {
      jwks = createLocalJWKSet(this.overrideJwks);
    } else {
      if (!this.remoteJwks) {
        this.remoteJwks = createRemoteJWKSet(new URL(discovery.jwks_uri));
      }
      jwks = this.remoteJwks;
    }

    const { payload } = await jwtVerify(tokens.id_token, jwks, {
      issuer: discovery.issuer,
      audience: clientId,
      currentDate: new Date(this.clock.now()),
    });

    if (payload.nonce !== flow.nonce) {
      throw new Error('OIDC nonce mismatch');
    }

    const sub = String(payload.sub ?? '');
    if (!sub) throw new Error('OIDC id_token missing sub claim');

    // Read from the id_token only. `role` and `groups` are not standard claims: a provider that
    // sends neither leaves everyone a plain member, whom OIDC_ALLOWED_ROLES then refuses.
    const displayName = String(
      payload.displayName ?? payload.name ?? payload.username ?? payload.preferred_username ?? sub,
    );
    const role = typeof payload.role === 'string' ? payload.role : 'member';
    const groups = Array.isArray(payload.groups) ? payload.groups.map(String) : [];

    // With both lists set, an account has to pass both.
    if (
      this.config.oidc.allowedSubjects.length > 0 &&
      !this.config.oidc.allowedSubjects.includes(sub)
    ) {
      throw new OidcAccountRefusedError(sub, 'subject is not in OIDC_ALLOWED_SUBJECTS');
    }
    if (this.config.oidc.allowedRoles.length > 0) {
      const hasAllowedRole =
        this.config.oidc.allowedRoles.includes(role) ||
        groups.some((g) => this.config.oidc.allowedRoles.includes(g));
      if (!hasAllowedRole) {
        throw new OidcAccountRefusedError(
          sub,
          `neither role "${role}" nor a group is in OIDC_ALLOWED_ROLES`,
        );
      }
    }

    return this.createSession({
      subject: sub,
      displayName,
      pictureUrl: pictureUrlOf(payload.picture),
    });
  }

  /**
   * What the provider has at one of its own addresses, or the address elsewhere that it leads to. A
   * provider in the local network can be reached like this, as for the login, and nothing else there.
   */
  async fetchFromProvider(
    url: string,
    limits: { maxBytes: number; maxRedirects: number },
  ): Promise<{ body: Buffer } | { elsewhere: string }> {
    const { issuer } = this.config.oidc;
    const signal = AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS);
    let at = url;
    for (let redirects = 0; redirects <= limits.maxRedirects; redirects++) {
      if (!issuer || new URL(at).origin !== new URL(issuer).origin) return { elsewhere: at };
      const res = await this.fetchImpl(at, { redirect: 'manual', signal });
      if (res.ok) return { body: await bodyOf(res, limits.maxBytes) };
      await res.body?.cancel();
      const location = res.headers.get('location');
      if (res.status < 300 || res.status > 399 || location === null) {
        throw new Error(`The OIDC provider answered ${res.status}`);
      }
      at = new URL(location, at).href;
    }
    throw new Error('The OIDC provider redirected too often');
  }

  /**
   * `address` is the socket address; a forwarded one is the client's own claim. A browser that
   * `knownBrowser` names is counted apart from its address.
   */
  loginLocal(
    password: string,
    address: string | undefined,
    browserId: string | null = null,
  ): LocalLoginResult {
    if (this.config.authMode !== 'local') return { ok: false, reason: 'wrong', failures: 0 };
    const source = browserId === null ? (address ?? 'unknown') : `browser:${browserId}`;
    const retryAfterSeconds = this.backoff.retryAfterSeconds(source);
    if (retryAfterSeconds > 0) return { ok: false, reason: 'blocked', retryAfterSeconds };
    const expected = this.config.localAdminPassword;
    if (!expected || !timingSafeEquals(password, expected)) {
      return { ok: false, reason: 'wrong', failures: this.backoff.recordFailure(source) };
    }
    this.backoff.reset(source);
    const token = this.createSession({
      subject: 'local-admin',
      displayName: '管理员',
      pictureUrl: null,
    });
    return { ok: true, token };
  }

  /** The id of a browser that has logged in with the current password, null for any other. */
  knownBrowser(c: Context): string | null {
    const [id, signature] = (getCookie(c, KNOWN_BROWSER_COOKIE_NAME) ?? '').split('.');
    if (!id || !signature) return null;
    return timingSafeEquals(signature, this.sign(`browser:${id}`)) ? id : null;
  }

  /**
   * Behind a reverse proxy every visitor has the same address. A browser that has logged in before
   * therefore gets a mark, so that a stranger's wrong passwords do not keep it out. The mark is no
   * login: it only gives the browser a count of its own, which a stolen one is bound by too.
   */
  rememberBrowser(c: Context, knownId: string | null): void {
    const id = knownId ?? crypto.randomBytes(16).toString('base64url');
    setCookie(c, KNOWN_BROWSER_COOKIE_NAME, `${id}.${this.sign(`browser:${id}`)}`, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: this.secureCookies(),
      path: KNOWN_BROWSER_COOKIE_PATH,
      maxAge: KNOWN_BROWSER_TTL_SECONDS,
    });
  }

  /**
   * The row id of a session. The cookie's token itself is not stored, so a copy of the database
   * holds no usable login.
   */
  private storedSessionId(token: string): string {
    return this.sign(token);
  }

  /** Holds until the master key or the login settings change. */
  private sign(text: string): string {
    return crypto
      .createHmac('sha256', this.config.masterKey)
      .update(`${this.fingerprint}:${text}`, 'utf8')
      .digest('base64url');
  }

  private secureCookies(): boolean {
    return this.config.publicOrigin.startsWith('https://');
  }

  /** Returns the token for the cookie. */
  private createSession(principal: AuthenticatedPrincipal & { subject: string }): string {
    const now = this.clock.now();
    this.handle.db.delete(authSessions).where(lte(authSessions.expiresAt, now)).run();
    const token = `${newId('ses')}_${crypto.randomBytes(16).toString('base64url')}`;
    this.handle.db
      .insert(authSessions)
      .values({
        id: this.storedSessionId(token),
        ...principal,
        expiresAt: now + SESSION_TTL_MS,
        createdAt: now,
      })
      .run();
    return token;
  }

  destroySession(token: string | undefined): void {
    if (!token) return;
    this.handle.db
      .delete(authSessions)
      .where(eq(authSessions.id, this.storedSessionId(token)))
      .run();
  }

  setSessionCookie(c: Context, token: string): void {
    setCookie(c, SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: this.secureCookies(),
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
  }

  clearSessionCookie(c: Context): void {
    deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
  }

  resolvePrincipal(c: Context, remoteAddress?: string): AuthenticatedPrincipal | null {
    if (this.config.authMode === 'dev_bypass') {
      if (!isLocalRequest(c, remoteAddress)) return null;
      return { displayName: '本地开发管理员', pictureUrl: null };
    }

    const token = getCookie(c, SESSION_COOKIE_NAME);
    if (!token) return null;
    const row = this.handle.db
      .select()
      .from(authSessions)
      .where(eq(authSessions.id, this.storedSessionId(token)))
      .get();
    if (!row || row.expiresAt <= this.clock.now()) {
      if (row) this.destroySession(token);
      return null;
    }
    return { displayName: row.displayName, pictureUrl: row.pictureUrl };
  }

  requireAuthMiddleware(getRemoteAddress?: (c: Context) => string | undefined): MiddlewareHandler {
    return async (c, next) => {
      if (!this.resolvePrincipal(c, getRemoteAddress?.(c))) {
        if (this.config.authMode === 'dev_bypass') {
          return c.json({ error: 'dev_bypass mode only permits loopback requests' }, 403);
        }
        return c.json({ error: '登录已过期，请重新登录' }, 401);
      }
      await next();
    };
  }
}
