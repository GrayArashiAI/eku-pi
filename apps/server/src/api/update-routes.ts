import type { Env, Hono } from 'hono';
import type { UpdateChecker } from '../updates/update-checker.js';

/** The version block of the settings page. */
export function registerUpdateRoutes<E extends Env>(
  app: Hono<E>,
  { updates }: { updates: Pick<UpdateChecker, 'status' | 'check'> },
): void {
  app.get('/api/update', (c) => c.json(updates.status()));

  app.post('/api/update/check', async (c) => c.json(await updates.check()));
}
