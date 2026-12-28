import { OVERVIEW_RANGES } from '@eku-pi/shared';
import { count, desc, inArray } from 'drizzle-orm';
import type { Env, Hono } from 'hono';
import { z } from 'zod';
import { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { accountsWithoutOwner } from '../db/owners.js';
import { accounts, messages, personas, providers, turnSnapshots } from '../db/schema.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import { ownMessagePreview } from '../messages/preview.js';
import { readOverviewStats } from '../overview/stats.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { readQuery } from './http.js';

export interface OverviewRouteDeps {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  messageViews: MessageViewBuilder;
  clock: Clock;
}

const RECENT_TURNS = 40;

const statsQuerySchema = z.strictObject({ range: z.enum(OVERVIEW_RANGES) });
const messageIdsSchema = z.array(z.string());

/** The 运行总览 page. */
export function registerOverviewRoutes<E extends Env>(
  app: Hono<E>,
  { handle, settings, messageViews, clock }: OverviewRouteDeps,
): void {
  const { db } = handle;
  const alerts = new AlertRepository(handle);

  const recentTurns = () => {
    const turns = db
      .select({
        id: turnSnapshots.id,
        entityId: turnSnapshots.entityId,
        triggerType: turnSnapshots.triggerType,
        outcome: turnSnapshots.outcome,
        uncalledSendAnomaly: turnSnapshots.uncalledSendAnomaly,
        sentMessageIdsJson: turnSnapshots.sentMessageIdsJson,
        durationMs: turnSnapshots.durationMs,
        createdAt: turnSnapshots.createdAt,
      })
      .from(turnSnapshots)
      .orderBy(desc(turnSnapshots.createdAt))
      .limit(RECENT_TURNS)
      .all()
      .map(({ sentMessageIdsJson, ...turn }) => ({
        ...turn,
        sentIds: messageIdsSchema.parse(JSON.parse(sentMessageIdsJson)),
      }));
    const sent = new Map(
      db
        .select()
        .from(messages)
        .where(
          inArray(
            messages.id,
            turns.flatMap((t) => t.sentIds),
          ),
        )
        .all()
        .map((row) => [row.id, ownMessagePreview(messageViews, row)]),
    );
    return turns.map(({ sentIds, ...turn }) => ({
      ...turn,
      sent: sentIds.flatMap((id) => sent.get(id) ?? []),
    }));
  };

  // Every page asks for this one, for the number of unread notifications.
  app.get('/api/overview', (c) => {
    const total = (table: typeof providers | typeof personas | typeof accounts) =>
      db.select({ n: count() }).from(table).get()?.n ?? 0;
    return c.json({
      counts: {
        providers: total(providers),
        personas: total(personas),
        accounts: total(accounts),
        unacknowledgedAlerts: alerts.countUnacknowledged(),
      },
      recentAlerts: alerts.list({ acknowledged: false, limit: 8 }),
      accountsWithoutOwner: accountsWithoutOwner(handle),
    });
  });

  app.get('/api/overview/turns', (c) => c.json({ turns: recentTurns() }));

  app.get('/api/overview/stats', (c) => {
    const { range } = statsQuerySchema.parse(readQuery(c));
    return c.json(
      readOverviewStats(handle, { range, now: clock.now(), timeZone: settings.get().timeZone }),
    );
  });
}
