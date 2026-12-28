import type { Hono } from 'hono';
import { z } from 'zod';
import { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import type { Clock } from '../util/clock.js';
import { readJson } from './http.js';

interface AlertRouteDeps {
  handle: DatabaseHandle;
  clock: Clock;
}

/** The 通知 page. */
export function registerAlertRoutes(app: Hono, deps: AlertRouteDeps): void {
  const { clock } = deps;
  const alertRepo = new AlertRepository(deps.handle);

  app.get('/api/alerts', (c) =>
    c.json({
      unread: alertRepo.list({ acknowledged: false, limit: 200 }),
      read: alertRepo.list({ acknowledged: true }),
    }),
  );

  app.post('/api/alerts/ack', async (c) => {
    const { upTo } = z.strictObject({ upTo: z.int().nonnegative() }).parse(await readJson(c));
    alertRepo.acknowledgeUpTo(upTo, clock.now());
    return c.json({ ok: true });
  });

  app.post('/api/alerts/:id/ack', (c) => {
    alertRepo.acknowledge(c.req.param('id'), clock.now());
    return c.json({ ok: true });
  });
}
