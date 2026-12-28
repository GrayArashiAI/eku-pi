import {
  createWakeupSchema,
  updateWakeupSchema,
  type WakeupDto,
  wakeupCursorSchema,
  wakeupStatusSchema,
} from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import type { EntityRepository } from '../db/entities.js';
import type { WakeupRow } from '../db/wakeups.js';
import { HttpError } from '../util/http-error.js';
import {
  WakeupError,
  type WakeupErrorCode,
  type WakeupService,
  wakeupErrorText,
  wakeupLabel,
} from '../wakeup/service.js';
import { positiveIntParam, readJson, readQuery } from './http.js';

export interface WakeupRouteDeps {
  wakeups: WakeupService;
  entities: Pick<EntityRepository, 'get'>;
}

const WAKEUP_PAGE_DEFAULT = 50;
const WAKEUP_PAGE_MAX = 200;

const wakeupQuerySchema = z.strictObject({
  entityId: z.string().min(1).optional(),
  status: wakeupStatusSchema.optional(),
  cursor: wakeupCursorSchema.optional(),
  limit: positiveIntParam.pipe(z.number().max(WAKEUP_PAGE_MAX)).optional(),
});

/** The owner never meets the agent-only refusals; they map to 409 should one ever surface. */
const WAKEUP_ERROR_STATUS: Record<WakeupErrorCode, ContentfulStatusCode> = {
  not_found: 404,
  not_scheduled: 409,
  owner_created: 409,
  too_soon: 400,
  too_far: 400,
  prompt_empty: 400,
  prompt_too_long: 400,
  prompt_multiline: 400,
  prompt_space: 400,
  time_format: 400,
  time_nonexistent: 400,
};

function toWakeupDto(row: WakeupRow): WakeupDto {
  return {
    id: row.id,
    entityId: row.entityId,
    label: wakeupLabel(row.no),
    fireAt: row.fireAt,
    prompt: row.prompt,
    status: row.status,
    statusReason: row.statusReason,
    createdBy: row.createdBy,
    originNonOperator: row.originNonOperator,
    turnId: row.turnId,
    createdAt: row.createdAt,
  };
}

/** The service's refusal as the owner's API error, with the text she would get. */
function ownerCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof WakeupError) {
      throw new HttpError(WAKEUP_ERROR_STATUS[err.code], wakeupErrorText(err));
    }
    throw err;
  }
}

/** The 定时唤醒 page. */
export function registerWakeupRoutes<E extends Env>(app: Hono<E>, deps: WakeupRouteDeps): void {
  app.get('/api/wakeups', (c) => {
    const q = wakeupQuerySchema.parse(readQuery(c));
    const limit = q.limit ?? WAKEUP_PAGE_DEFAULT;
    let before: { fireAt: number; id: string } | undefined;
    if (q.cursor !== undefined) {
      const split = q.cursor.indexOf(':');
      before = { fireAt: Number(q.cursor.slice(0, split)), id: q.cursor.slice(split + 1) };
    }
    // One row more than the page tells whether another page follows.
    const rows = deps.wakeups.repo.page({
      entityId: q.entityId,
      status: q.status,
      before,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > limit && last ? `${last.fireAt}:${last.id}` : null;
    return c.json({ wakeups: page.map(toWakeupDto), nextCursor });
  });

  app.post('/api/wakeups', async (c) => {
    const body = createWakeupSchema.parse(await readJson(c));
    if (!deps.entities.get(body.entityId)) throw new HttpError(404, '对话接入不存在');
    const row = ownerCall(() =>
      deps.wakeups.create({
        entityId: body.entityId,
        when: { at: body.at },
        prompt: body.prompt,
        by: 'owner',
        turn: null,
      }),
    );
    return c.json(toWakeupDto(row), 201);
  });

  app.patch('/api/wakeups/:id', async (c) => {
    const body = updateWakeupSchema.parse(await readJson(c));
    const row = ownerCall(() =>
      deps.wakeups.update(
        c.req.param('id'),
        {
          ...(body.at === undefined ? {} : { when: { at: body.at } }),
          ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
        },
        'owner',
        null,
      ),
    );
    return c.json(toWakeupDto(row));
  });

  app.post('/api/wakeups/:id/cancel', (c) => {
    const row = ownerCall(() => deps.wakeups.cancel(c.req.param('id'), 'owner'));
    return c.json(toWakeupDto(row));
  });
}
