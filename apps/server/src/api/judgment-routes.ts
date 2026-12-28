import { ANSWER_SETTINGS, parsePersonaJudgmentConfig } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Env, Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { personas } from '../db/schema.js';
import { type EstimatedPersona, ThresholdEstimates } from '../judgment/estimates.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { readQuery } from './http.js';

export interface JudgmentRouteDeps {
  handle: DatabaseHandle;
  messageViews: MessageViewBuilder;
  clock: Clock;
}

const id = z.string().min(1);
const setting = z.enum(ANSWER_SETTINGS);
const threshold = z
  .string()
  .regex(/^(0(\.\d+)?|1(\.0+)?)$/)
  .transform(Number);

const estimatesQuerySchema = z.strictObject({ personaId: id });
const changesQuerySchema = z.strictObject({ personaId: id, setting, to: threshold });
const messageQuerySchema = z.strictObject({ personaId: id, setting, messageId: id });

/** The recorded judgments: one request as it was, and what other thresholds would have done. */
export function registerJudgmentRoutes<E extends Env>(
  app: Hono<E>,
  { handle, messageViews, clock }: JudgmentRouteDeps,
): void {
  const logs = new JudgmentLogRepository(handle);
  const estimates = new ThresholdEstimates(handle, messageViews);

  const personaOf = (personaId: string): EstimatedPersona => {
    const row = handle.db.select().from(personas).where(eq(personas.id, personaId)).get();
    if (!row) throw new HttpError(404, '角色不存在');
    return {
      id: row.id,
      name: row.name,
      config: parsePersonaJudgmentConfig(row.judgmentConfigJson),
    };
  };

  app.get('/api/judgment/estimates', (c) => {
    const { personaId } = estimatesQuerySchema.parse(readQuery(c));
    return c.json(estimates.estimates(personaOf(personaId), clock.now()));
  });

  app.get('/api/judgment/changes', (c) => {
    const { personaId, setting, to } = changesQuerySchema.parse(readQuery(c));
    return c.json(estimates.changes(personaOf(personaId), setting, to, clock.now()));
  });

  app.get('/api/judgment/message', (c) => {
    const { personaId, setting, messageId } = messageQuerySchema.parse(readQuery(c));
    const found = estimates.message(personaOf(personaId), setting, messageId);
    if (!found) return c.json({ error: '这条消息没有判断记录' }, 404);
    return c.json(found);
  });

  app.get('/api/judgment/logs/:id', (c) => {
    const detail = logs.getLogDetail(c.req.param('id'));
    if (!detail) return c.json({ error: '判断请求记录不存在' }, 404);
    return c.json(detail);
  });
}
