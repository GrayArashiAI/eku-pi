import type { UpdateStatusDto } from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { UpdateChecker } from '../updates/update-checker.js';
import type { UpdateInstaller } from '../updates/update-installer.js';
import { HttpError } from '../util/http-error.js';

/** The version block of the settings page. */
export function registerUpdateRoutes<E extends Env>(
  app: Hono<E>,
  {
    updates,
    updateInstaller,
    sandboxHealth,
  }: {
    updates: Pick<UpdateChecker, 'status' | 'check' | 'isPatchRelease'>;
    /** Null without an updater container. */
    updateInstaller: Pick<UpdateInstaller, 'start' | 'state'> | null;
    sandboxHealth: SandboxHealth;
  },
): void {
  const canInstall = () => updateInstaller !== null && updates.isPatchRelease();

  /** The updater goes on when it cannot download one of the two images, and may leave the old sandbox. */
  const sandboxOutdated = async () => {
    const sandbox = await sandboxHealth.get();
    return sandbox.reachable && sandbox.version !== updates.status().current;
  };

  const status = async (): Promise<UpdateStatusDto> => {
    const install = (await updateInstaller?.state()) ?? { installing: false, installError: null };
    // The two are replaced one after the other, so they differ for a moment in every update.
    const outdated = !install.installing && (await sandboxOutdated());
    return {
      ...updates.status(),
      canInstall: canInstall(),
      sandboxOutdated: outdated,
      canUpdateSandbox: outdated && updateInstaller !== null,
      ...install,
    };
  };

  app.get('/api/update', async (c) => c.json(await status()));

  app.post('/api/update/check', async (c) => {
    await updates.check();
    return c.json(await status());
  });

  app.post('/api/update/install', async (c) => {
    if (!updateInstaller || !(canInstall() || (await sandboxOutdated()))) {
      throw new HttpError(409, '现在没有能在这里安装的新版本');
    }
    await updateInstaller.start();
    return c.json(await status());
  });
}
