import {
  type TranscriptLive,
  type TranscriptMessagePlace,
  type WorkspaceAccess,
  withWorkspaceFiles,
} from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { EntityRepository, EntityRow } from '../db/entities.js';
import type { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import type { Gateway } from '../gateway/gateway.js';
import type { OwnerFiles } from '../media/owner-files.js';
import { parseMessageId } from '../messages/message-view.js';
import type { MessageSearch } from '../transcript/message-search.js';
import type { TranscriptReader } from '../transcript/transcript.js';
import { HttpError } from '../util/http-error.js';
import { positiveIntParam, readJson, readQuery } from './http.js';

/** Turns per page, unless fewer are asked for. */
const PAGE_SIZE = 20;
/** Messages per page of a search. */
const SEARCH_PAGE_SIZE = 30;
/** How often an open page is told what changed. */
const LIVE_TICK_MS = 250;
/** A proxy cuts a connection that stays silent, so an open page hears something this often. */
const LIVE_PING_MS = 15_000;

const id = z.string().min(1);
const limit = positiveIntParam
  .refine((n) => n <= PAGE_SIZE, { message: `最多 ${PAGE_SIZE}` })
  .default(PAGE_SIZE);
const pageQuerySchema = z.union(
  [
    z.strictObject({ entityId: id, before: id.optional(), limit }),
    z.strictObject({ entityId: id, after: id, limit }),
    z.strictObject({ turnId: id, limit }),
  ],
  { error: `要写 entityId（可以再加 before 或 after），或者写 turnId；limit 最多 ${PAGE_SIZE}` },
);

const placeQuerySchema = z.strictObject({ entityId: id, messageId: id });

const searchQuerySchema = z.strictObject({
  q: z.string().trim().min(1).max(100),
  entityId: id.optional(),
  before: z.coerce.number().int().positive().optional(),
});

const ownerMessageSchema = z
  .strictObject({
    text: z.string(),
    /** Files as the character names them: of the chat's workspace, or under /shared. */
    files: z.array(z.string().regex(/^[^\n]+$/)).default([]),
  })
  .refine(({ text, files }) => text.trim() !== '' || files.length > 0, '内容不能为空');

const sendApprovalSchema = z.strictObject({ approved: z.boolean() });

export interface TranscriptRoutesDeps {
  transcript: TranscriptReader;
  messageSearch: MessageSearch;
  /** Follows one chat for one open page: what changed since the last call, undefined at the end. */
  watch: (entityId: string) => () => Promise<Partial<TranscriptLive> | undefined>;
  gateway: Gateway;
  workspaceAccess: (entity: EntityRow) => WorkspaceAccess;
  ownerFiles: Pick<OwnerFiles, 'keep'>;
  entities: EntityRepository;
  snapshots: TurnSnapshotRepository;
  logger: Logger;
}

/**
 * The 对话记录 page: the chats, one chat's sessions page by page, and what the owner writes to
 * her there.
 */
export function registerTranscriptRoutes<E extends Env>(
  app: Hono<E>,
  deps: TranscriptRoutesDeps,
): void {
  const { transcript, messageSearch, watch, gateway, entities, snapshots, logger } = deps;

  app.get('/api/turns/:id', (c) => {
    const found = snapshots.getWithPrompt(c.req.param('id'));
    if (!found) return c.json({ error: '轮次记录不存在' }, 404);
    return c.json({ turn: found.snapshot, systemPromptText: found.systemPromptText });
  });

  app.get('/api/transcript/conversations', async (c) =>
    c.json({ conversations: await transcript.conversations() }),
  );

  app.get('/api/transcript', async (c) => {
    const q = pageQuerySchema.parse(readQuery(c));
    const page =
      'turnId' in q
        ? await transcript.pageAround(q.turnId, q.limit)
        : await transcript.page(q.entityId, q);
    if (!page) return c.json({ error: '找不到这段对话记录' }, 404);
    return c.json(page);
  });

  app.get('/api/transcript/message', async (c) => {
    const { entityId, messageId } = placeQuerySchema.parse(readQuery(c));
    const seq = parseMessageId(messageId);
    if (seq === null) throw new HttpError(400, '消息编号不对');
    const place: TranscriptMessagePlace = { turnId: await transcript.turnShowing(entityId, seq) };
    return c.json(place);
  });

  app.get('/api/transcript/search', (c) => {
    const { q, ...rest } = searchQuerySchema.parse(readQuery(c));
    return c.json(messageSearch.search({ query: q, ...rest, limit: SEARCH_PAGE_SIZE }));
  });

  app.get('/api/transcript/search/:id', (c) => {
    const place = messageSearch.placeOf(c.req.param('id'));
    if (!place) throw new HttpError(404, '这条消息已经不在了');
    return c.json(place);
  });

  app.get('/api/transcript/live', (c) => {
    const { entityId } = z.strictObject({ entityId: id }).parse(readQuery(c));
    if (!entities.get(entityId)) throw new HttpError(404, '对话接入不存在');
    const next = watch(entityId);
    // Tells a proxy to pass every event on at once.
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let silentMs = 0;
      try {
        while (!stream.aborted) {
          const update = await next();
          if (!update) return;
          if (Object.keys(update).length > 0) {
            await stream.writeSSE({ data: JSON.stringify(update) });
            silentMs = 0;
          } else if (silentMs >= LIVE_PING_MS) {
            await stream.write(': ping\n\n');
            silentMs = 0;
          }
          await stream.sleep(LIVE_TICK_MS);
          silentMs += LIVE_TICK_MS;
        }
      } catch (err) {
        // The page connects again.
        logger.warn({ err, entityId }, 'live transcript ended');
      }
    });
  });

  app.post('/api/entities/:id/owner-messages', async (c) => {
    const { text, files } = ownerMessageSchema.parse(await readJson(c));
    const entity = entities.get(c.req.param('id'));
    if (!entity) throw new HttpError(404, '对话接入不存在');
    if (!entity.enabled) throw new HttpError(409, '这个聊天已停用');
    if (!gateway.getAdapter(entity.accountId)) throw new HttpError(409, '机器人账号没有连接');
    if (files.length > 0 && deps.workspaceAccess(entity) === 'off') {
      throw new HttpError(409, '角色用不了文件，先在角色设定的「能力」里打开工作区');
    }
    const message = gateway.sendOwnerMessage(entity.id, withWorkspaceFiles(text, files));
    if (!message) throw new HttpError(409, '这个聊天正在清空上下文或修改，请稍后再试');
    // Not waited for: a video takes a while to be looked through.
    void deps.ownerFiles.keep(entity.id, message);
    return c.json(message, 201);
  });

  app.delete('/api/entities/:id/owner-messages/:messageId', (c) => {
    if (!gateway.removeOwnerMessage(c.req.param('id'), c.req.param('messageId'))) {
      throw new HttpError(409, '这条消息已经交给角色了');
    }
    return c.json({ ok: true });
  });

  app.post('/api/entities/:id/send-approvals/:approvalId', async (c) => {
    const { approved } = sendApprovalSchema.parse(await readJson(c));
    if (!gateway.decideSend(c.req.param('id'), c.req.param('approvalId'), approved)) {
      throw new HttpError(409, '这条消息已经不用确认了');
    }
    return c.json({ ok: true });
  });
}
