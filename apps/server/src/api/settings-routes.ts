import type { SettingsResponse } from '@eku-pi/shared';
import type { Hono } from 'hono';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { systemTimeZone } from '../settings/runtime-settings.js';
import { readJson } from './http.js';

interface SettingsRouteDeps {
  settings: AppSettingsService;
  sandboxHealth: SandboxHealth;
}

/** The 系统设置 page. */
export function registerSettingsRoutes(app: Hono, deps: SettingsRouteDeps): void {
  const settingsDto = (): SettingsResponse => ({
    settings: deps.settings.owner(),
    systemTimeZone: systemTimeZone(),
  });
  app.get('/api/settings', (c) => c.json(settingsDto()));

  app.put('/api/settings', async (c) => {
    // Runtimes are invalidated by the session manager's own listener when the time zone changes.
    deps.settings.replace(await readJson(c));
    return c.json(settingsDto());
  });

  app.get('/api/sandbox/status', async (c) => c.json(await deps.sandboxHealth.get()));
}
