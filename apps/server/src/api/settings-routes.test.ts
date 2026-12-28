import { type AppSettings, DEFAULT_APP_SETTINGS } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { loggedIn } from '../test-harness/api-fixture.js';

describe('settings and sandbox status', () => {
  it('replaces the whole settings object and rejects partial or unknown input', async () => {
    const h = await loggedIn();
    const response = (settings: AppSettings) => ({ settings, systemTimeZone: 'Asia/Shanghai' });
    expect((await h.json('/api/settings')).body).toEqual(response(DEFAULT_APP_SETTINGS));

    const { triggerMaxAgeSec: _, ...gatewayWithoutOne } = DEFAULT_APP_SETTINGS.gateway;
    for (const body of [
      { timeZone: 'Asia/Tokyo' },
      { ...DEFAULT_APP_SETTINGS, extra: true },
      // The whole runtime settings hold values the page does not set.
      h.services.settings.get(),
      {
        ...DEFAULT_APP_SETTINGS,
        gateway: { ...DEFAULT_APP_SETTINGS.gateway, triggerMaxAgeSec: '600' },
      },
      { ...DEFAULT_APP_SETTINGS, gateway: gatewayWithoutOne },
    ]) {
      expect((await h.request('/api/settings', 'PUT', body)).status).toBe(400);
    }

    const next: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      timeZone: 'Asia/Tokyo',
      gateway: { ...DEFAULT_APP_SETTINGS.gateway, maxDeliveredMessages: 50 },
    };
    expect(await h.json('/api/settings', 'PUT', next)).toEqual({
      status: 200,
      body: response(next),
    });
    expect(h.services.settings.get()).toMatchObject({
      timeZone: 'Asia/Tokyo',
      gateway: { maxDeliveredMessages: 50 },
    });
    expect((await h.json('/api/settings')).body).toEqual(response(next));
  });

  it('reports the sandbox health as returned by the daemon', async () => {
    const h = await loggedIn();
    const status = await h.json<{ reachable: boolean; isolation: { available: boolean } }>(
      '/api/sandbox/status',
    );
    expect(status.status).toBe(200);
    expect(status.body.reachable).toBe(true);
    expect(status.body.isolation.available).toBe(false);
  });
});
