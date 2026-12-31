import crypto from 'node:crypto';
import type { OidcLoginFailure } from '@eku-pi/shared';
import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  type AuthService,
  OidcAccountRefusedError,
  OidcLoginExpiredError,
  SESSION_COOKIE_NAME,
} from '../auth/service.js';
import type { AppConfig } from '../config/env.js';
import { HttpError } from '../util/http-error.js';
import { VERSION } from '../version.js';
import { readJson } from './http.js';

interface AuthRouteDeps {
  config: AppConfig;
  auth: AuthService;
  logger: Logger;
  getRemoteAddress?: (c: Context) => string | undefined;
}

/** Another picture gets another address, so the browser may keep each for long. */
function avatarUrlOf(pictureUrl: string | null): string | null {
  if (pictureUrl === null) return null;
  const version = crypto.createHash('sha256').update(pictureUrl).digest('hex').slice(0, 12);
  return `/api/me/avatar?v=${version}`;
}

/** Who is logged in, and the login itself; open to everyone. */
export function registerAuthRoutes(app: Hono, deps: AuthRouteDeps): void {
  app.get('/api/auth/me', (c) => {
    const principal = deps.auth.resolvePrincipal(c, deps.getRemoteAddress?.(c));
    return c.json({
      authenticated: Boolean(principal),
      authMode: deps.auth.getAuthMode(),
      oidcProviderName: deps.auth.getOidcProviderName(),
      principal: principal && {
        displayName: principal.displayName,
        avatarUrl: avatarUrlOf(principal.pictureUrl),
      },
      version: principal ? VERSION : null,
    });
  });

  app.post('/api/auth/login', async (c) => {
    const body = z.strictObject({ password: z.string().min(1) }).parse(await readJson(c));
    const address = deps.getRemoteAddress?.(c);
    const browserId = deps.auth.knownBrowser(c);
    const login = deps.auth.loginLocal(body.password, address, browserId);
    if (!login.ok) {
      if (login.reason === 'blocked') {
        c.header('Retry-After', String(login.retryAfterSeconds));
        return c.json({ error: `密码错误次数过多，请等 ${login.retryAfterSeconds} 秒再试` }, 429);
      }
      if (login.failures > 0) {
        deps.logger.warn({ address, failures: login.failures }, 'Login with a wrong password');
      }
      return c.json({ error: '管理员密码错误或当前未启用本地登录模式' }, 401);
    }
    deps.auth.setSessionCookie(c, login.token);
    deps.auth.rememberBrowser(c, browserId);
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    deps.auth.destroySession(getCookie(c, SESSION_COOKIE_NAME));
    deps.auth.clearSessionCookie(c);
    return c.json({ ok: true });
  });

  // The browser opens these two as pages, so a failure returns it to the login page, which shows
  // the text for the reason.
  const loginFailed = (c: Context, reason: OidcLoginFailure) => c.redirect(`/?login=${reason}`);

  app.get('/api/auth/oidc/start', async (c) => {
    if (deps.auth.getAuthMode() !== 'oidc') throw new HttpError(404, '没有启用 SSO 登录');
    try {
      const { authorizationUrl, flow } = await deps.auth.startOidcLogin();
      deps.auth.setOidcFlowCookie(c, flow);
      return c.redirect(authorizationUrl);
    } catch (err) {
      deps.logger.error({ err }, 'OIDC login could not start');
      return loginFailed(c, 'failed');
    }
  });

  app.get('/api/auth/oidc/callback', async (c) => {
    try {
      const flow = deps.auth.takeOidcFlowCookie(c, c.req.query('state'));
      const code = c.req.query('code');
      if (!code) {
        deps.logger.warn(
          { error: c.req.query('error'), description: c.req.query('error_description') },
          'The OIDC provider did not complete the login',
        );
        return loginFailed(c, 'cancelled');
      }
      deps.auth.setSessionCookie(c, await deps.auth.handleOidcCallback(code, flow));
      return c.redirect('/');
    } catch (err) {
      if (err instanceof OidcLoginExpiredError) {
        deps.logger.warn(
          { publicOrigin: deps.config.publicOrigin },
          'OIDC login expired, or was not started in this browser at PUBLIC_ORIGIN',
        );
        return loginFailed(c, 'expired');
      }
      if (err instanceof OidcAccountRefusedError) {
        deps.logger.warn({ sub: err.subject, reason: err.reason }, 'OIDC account refused');
        return loginFailed(c, 'refused');
      }
      deps.logger.error({ err }, 'OIDC login failed');
      return loginFailed(c, 'failed');
    }
  });
}
