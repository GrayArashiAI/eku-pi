import type { UpdateStatusDto } from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import type { UpdateChecker } from '../updates/update-checker.js';
import type { UpdateInstaller } from '../updates/update-installer.js';
import { HttpError } from '../util/http-error.js';

/** The version block of the settings page. */
export function registerUpdateRoutes<E extends Env>(
  app: Hono<E>,
  {
    updates,
    updateInstaller,
  }: {
    updates: Pick<UpdateChecker, 'status' | 'check' | 'isPatchRelease'>;
    /** Null without an updater container. */
    updateInstaller: Pick<UpdateInstaller, 'start' | 'state'> | null;
  },
): void {
  const canInstall = () => updateInstaller !== null && updates.isPatchRelease();

  const status = async (): Promise<UpdateStatusDto> => ({
    ...updates.status(),
    canInstall: canInstall(),
    ...((await updateInstaller?.state()) ?? { installing: false, installError: null }),
  });

  app.get('/api/update', async (c) => c.json(await status()));

  app.post('/api/update/check', async (c) => {
    await updates.check();
    return c.json(await status());
  });

  app.post('/api/update/install', async (c) => {
    if (!updateInstaller || !canInstall()) throw new HttpError(409, '现在没有能在这里安装的新版本');
    await updateInstaller.start();
    return c.json(await status());
  });
}
