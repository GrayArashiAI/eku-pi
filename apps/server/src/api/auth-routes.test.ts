import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { AuthService } from '../auth/service.js';
import { harness } from '../test-harness/api-fixture.js';

describe('auth', () => {
  it('completes the OIDC authorization code flow with PKCE and RS256 verification', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    jwk.kid = 'oidc-key-1';
    jwk.use = 'sig';
    jwk.alg = 'RS256';

    let capturedNonce = '';
    const h = await harness({
      configEnv: {
        PUBLIC_ORIGIN: 'https://eku.example.com',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://auth.example.com',
        OIDC_CLIENT_ID: 'eku-pi-prod',
        OIDC_CLIENT_SECRET: 'super-oidc-secret',
        OIDC_SCOPES: 'openid profile',
        OIDC_ALLOWED_ROLES: 'admin',
      },
      auth: (config, handle, clock) =>
        new AuthService(
          config,
          handle,
          clock,
          async (url, init) => {
            const u = String(url);
            if (u.endsWith('/.well-known/openid-configuration')) {
              return new Response(
                JSON.stringify({
                  issuer: 'https://auth.example.com',
                  authorization_endpoint: 'https://auth.example.com/oauth/authorize',
                  token_endpoint: 'https://auth.example.com/oauth/token',
                  jwks_uri: 'https://auth.example.com/oauth/jwks',
                }),
                { status: 200 },
              );
            }
            if (u.endsWith('/oauth/token')) {
              const params = new URLSearchParams(String(init?.body ?? ''));
              expect(params.get('code_verifier')).toBeTruthy();
              expect(params.get('client_secret')).toBe('super-oidc-secret');
              const idToken = await new SignJWT({
                sub: '8a1f4e2c-user',
                username: 'alice',
                displayName: 'Alice',
                role: 'admin',
                nonce: capturedNonce,
              })
                .setProtectedHeader({ alg: 'RS256', kid: 'oidc-key-1' })
                .setIssuer('https://auth.example.com')
                .setAudience('eku-pi-prod')
                .setIssuedAt(Math.floor(clock.now() / 1000))
                .setExpirationTime(Math.floor(clock.now() / 1000) + 600)
                .sign(privateKey);
              return new Response(JSON.stringify({ id_token: idToken, token_type: 'Bearer' }), {
                status: 200,
              });
            }
            throw new Error(`Unexpected fetch: ${u}`);
          },
          { keys: [jwk] },
        ),
    });

    expect((await h.app.request('/api/providers')).status).toBe(401);

    const startRes = await h.app.request('/api/auth/oidc/start');
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get('location') ?? '');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('scope')).toBe('openid profile');
    const state = location.searchParams.get('state') ?? '';
    capturedNonce = location.searchParams.get('nonce') ?? '';

    const stateCookie = startRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    const cbRes = await h.app.request(`/api/auth/oidc/callback?code=auth-code-123&state=${state}`, {
      headers: { cookie: stateCookie },
    });
    expect(cbRes.status).toBe(302);
    const cookie = cbRes.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.startsWith('eku_pi_session='));
    if (cookie === undefined) throw new Error('no session cookie');

    const me = (await (await h.app.request('/api/auth/me', { headers: { cookie } })).json()) as {
      authenticated: boolean;
      principal: { displayName: string };
      version: string | null;
    };
    expect(me.authenticated).toBe(true);
    expect(me.version).toMatch(/^\d+\.\d+\.\d+/);
    // Strangers are not told which version runs here.
    expect(await (await h.app.request('/api/auth/me')).json()).toMatchObject({ version: null });
    expect(me.principal).toEqual({ displayName: 'Alice', avatarUrl: null });
  });

  it('rejects a login body with unknown keys', async () => {
    const h = await harness();
    const res = await h.request('/api/auth/login', 'POST', { password: 'x', remember: true });
    expect(res.status).toBe(400);
  });
});
