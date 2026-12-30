import { setTimeout as sleep } from 'node:timers/promises';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRepository, EntityRow } from '../db/entities.js';
import type { Gateway } from '../gateway/gateway.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import { readChatLog } from '../ops/chat-log.js';
import { type OpsChatDeps, readChats } from '../ops/chats.js';
import { isPending, type OwnerResult } from '../ops/owner-result.js';
import { readOwnerResult } from '../ops/read-owner-result.js';
import { readStatus } from '../ops/status.js';
import { parseOpsTime } from '../ops/time.js';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { TranscriptReader } from '../transcript/transcript.js';
import type { UpdateChecker } from '../updates/update-checker.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { positiveIntParam, readQuery } from './http.js';

const DEFAULT_MESSAGES = 50;
const MAX_MESSAGES = 200;
/** Shorter than the time after which clients and proxies give a request up. */
const RESULT_WAIT_MS = 30_000;
const RESULT_TICK_MS = 250;
const MINUTE_MS = 60_000;

const messagesQuerySchema = z.strictObject({
  limit: positiveIntParam
    .refine((n) => n <= MAX_MESSAGES, { message: `最多 ${MAX_MESSAGES}` })
    .default(DEFAULT_MESSAGES),
  from: z.string().optional(),
  to: z.string().optional(),
});

export interface OpsRouteDeps {
  handle: DatabaseHandle;
  entities: EntityRepository;
  gateway: Gateway;
  transcript: Pick<TranscriptReader, 'approvalOf'>;
  messageViews: MessageViewBuilder;
  settings: AppSettingsService;
  updates: Pick<UpdateChecker, 'status'>;
  sandboxHealth: SandboxHealth;
  clock: Clock;
  /** When the program started. */
  startedAt: number;
}

/**
 * What the `eku` command shows on top of the pages' own routes: how everything runs, what was said
 * in a chat and why she answered or not, and what became of a 后台消息.
 */
export function registerOpsRoutes(app: Hono, deps: OpsRouteDeps): void {
  const { gateway, entities } = deps;
  const timeZone = () => deps.settings.get().timeZone;
  const approvalOf = (entity: EntityRow) => deps.transcript.approvalOf(entity);
  const chatDeps: OpsChatDeps = {
    handle: deps.handle,
    isJudged: (entity) => gateway.isJudged(entity),
    approvalOf,
    ownerMessages: (entityId) => gateway.ownerMessages(entityId),
  };

  app.get('/api/status', async (c) =>
    c.json(await readStatus({ ...deps, ...chatDeps }, timeZone())),
  );

  app.get('/api/chats', (c) => c.json({ chats: readChats(chatDeps) }));

  app.get('/api/entities/:id/messages', (c) => {
    const { limit, from, to } = messagesQuerySchema.parse(readQuery(c));
    const entity = entities.get(c.req.param('id'));
    if (!entity) throw new HttpError(404, '对话接入不存在');
    const range = {
      fromTime: from === undefined ? null : timeOf('from', from),
      // The whole minute.
      toTime: to === undefined ? null : timeOf('to', to) + MINUTE_MS - 1,
      limit,
    };
    return c.json(
      readChatLog(
        { handle: deps.handle, viewBuilder: deps.messageViews },
        entity,
        range,
        timeZone(),
      ),
    );
  });

  const timeOf = (name: string, text: string): number => {
    const at = parseOpsTime(text, timeZone());
    if (at === null) throw new HttpError(400, `${name} 要写成 2026-12-30T20:15 这样的时间`);
    return at;
  };

  const resultOf = (id: string): OwnerResult => {
    const state = gateway.ownerMessage(id);
    if (!state) throw new HttpError(404, '没有这条后台消息：可能已经撤回，或者程序重启过');
    return readOwnerResult(
      {
        handle: deps.handle,
        viewBuilder: deps.messageViews,
        approvalOf: (entityId) => {
          const entity = entities.get(entityId);
          return entity ? approvalOf(entity) : null;
        },
      },
      id,
      state,
    );
  };

  app.get('/api/owner-messages/:id', async (c) =>
    c.json(await whenSettled(() => resultOf(c.req.param('id')), c.req.raw.signal)),
  );
}

/** The result as soon as nothing is left to wait for, at the latest after `waitMs`. */
export async function whenSettled(
  read: () => OwnerResult,
  signal: AbortSignal,
  waitMs = RESULT_WAIT_MS,
): Promise<OwnerResult> {
  // Real time, since it is the other side of a connection that waits.
  const end = performance.now() + waitMs;
  for (;;) {
    const result = read();
    if (!isPending(result) || signal.aborted || performance.now() >= end) return result;
    await sleep(RESULT_TICK_MS);
  }
}
