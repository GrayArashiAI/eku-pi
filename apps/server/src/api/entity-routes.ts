import {
  createEntitySchema,
  resolveMemberDisplayName,
  switchEntityAccountSchema,
  updateEntitySchema,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { Logger } from 'pino';
import { AlertRepository } from '../db/alerts.js';
import { groupNamesOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { AccountSwitchError, EntityAccountSwitch } from '../db/entity-account.js';
import { IdentityRepository, MergeConflictError } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  accounts,
  entities,
  groupMappings,
  groups,
  modelGroups,
  personas,
  userMappings,
  users,
} from '../db/schema.js';
import type { Gateway } from '../gateway/gateway.js';
import type { MemoryService } from '../memory/service.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { HttpError } from '../util/http-error.js';
import { requireAccount } from './account-routes.js';
import { readJson } from './http.js';
import { retireEntity } from './retire-entity.js';

function groupMergeConflictMessage(err: MergeConflictError): string {
  switch (err.reason) {
    case 'same_account':
      return '两个群在同一个机器人账号下都有聊天或对话接入，无法合并；没有做任何修改';
    case 'dm_with_group':
      return '私聊不能和群聊合并；没有做任何修改';
  }
}

/** Why the entity stays on its account, for the page; null for an error that is no refusal. */
function accountSwitchRefusal(
  err: unknown,
  entity: { chatType: string },
  accountName: string,
): string | null {
  if (err instanceof MergeConflictError) return groupMergeConflictMessage(err);
  if (!(err instanceof AccountSwitchError)) return null;
  switch (err.reason) {
    case 'same_account':
      return `这个对话已经在账号「${accountName}」上`;
    case 'chat_unknown':
      return entity.chatType === 'dm'
        ? `对方还没有和账号「${accountName}」说过话，请先让对方发一条消息`
        : `账号「${accountName}」还没有收到过这个群的消息，请先把它拉进群，再在群里 @ 它说一句话`;
    case 'already_connected':
      return `账号「${accountName}」已经接入了这个对话，请先移除那一条接入`;
  }
}

interface EntityRouteDeps {
  handle: DatabaseHandle;
  gateway: Gateway;
  sessionManager: EntitySessionManager;
  memory: MemoryService;
  logger: Logger;
  clock: Clock;
}

/** The chats she is connected to. */
export function registerEntityRoutes(app: Hono, deps: EntityRouteDeps): void {
  const { clock } = deps;
  const identityRepo = new IdentityRepository(deps.handle);
  const entityRepo = new EntityRepository(deps.handle);
  const accountSwitch = new EntityAccountSwitch(deps.handle, new IdentityRepository(deps.handle));
  const alertRepo = new AlertRepository(deps.handle);

  /**
   * An account switch drops the sessions of its chats, so their views have left her context up to
   * their newest rows. It is already committed: a failure here is reported, not returned.
   */
  const releaseMovedViews = (entityIds: readonly string[], targetGroupId: string) => {
    try {
      deps.memory.releaseForEntities(entityIds, 'account_switch');
      // A moved span can be released as far as its view goes already, so no release rises.
      deps.memory.requestReleased(targetGroupId);
    } catch (err) {
      deps.logger.error(
        { err, entityIds },
        'Failed to release memory positions after a chat moved',
      );
      alertRepo.record({
        code: 'MEMORY_POSITION_FAILED',
        severity: 'warn',
        source: 'api:account_switch',
        title: '记录记忆整理位置失败',
        detail: { entityIds, error: errorText(err) },
        now: clock.now(),
      });
    }
  };

  app.get('/api/entities', (c) => {
    const rows = deps.handle.db.select().from(entities).all();
    const grpRows = deps.handle.db.select().from(groups).all();
    const gMapRows = deps.handle.db.select().from(groupMappings).all();
    const uRows = deps.handle.db.select().from(users).all();
    const uMapRows = deps.handle.db.select().from(userMappings).all();

    const grpById = new Map(grpRows.map((g) => [g.id, g]));
    const userById = new Map(uRows.map((u) => [u.id, u]));

    return c.json({
      entities: rows.map((e) => {
        const g = grpById.get(e.groupId);
        const maps = gMapRows
          .filter((m) => m.groupId === e.groupId)
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
        const accMap = maps.find((m) => m.accountId === e.accountId) ?? maps[0];

        if (e.chatType === 'dm') {
          const rawTargetId = accMap?.platformGroupId.replace(/^dm:/, '') ?? '';
          const matchedUserMap = rawTargetId
            ? (uMapRows.find(
                (m) => m.accountId === e.accountId && m.platformUserId === rawTargetId,
              ) ?? uMapRows.find((m) => m.platformUserId === rawTargetId))
            : undefined;
          const u = matchedUserMap ? userById.get(matchedUserMap.userId) : undefined;
          const targetLabel = u
            ? resolveMemberDisplayName({
                manualName: u.displayName,
                platformUsername: matchedUserMap?.platformUsername,
                fallbackId: rawTargetId || u.id,
              })
            : rawTargetId
              ? `用户 ${rawTargetId.slice(0, 8)}`
              : '私聊用户';
          return { ...e, targetLabel, targetUserId: u?.id ?? null };
        }
        return {
          ...e,
          targetLabel: groupNamesOf(g, maps, accMap).resolvedName,
          targetUserId: null,
        };
      }),
    });
  });

  const requirePersonaAndModelGroup = (personaId?: string, modelGroupId?: string) => {
    if (
      personaId !== undefined &&
      !deps.handle.db
        .select({ id: personas.id })
        .from(personas)
        .where(eq(personas.id, personaId))
        .get()
    ) {
      throw new HttpError(400, `角色 ${personaId} 不存在`);
    }
    if (
      modelGroupId !== undefined &&
      !deps.handle.db
        .select({ id: modelGroups.id })
        .from(modelGroups)
        .where(eq(modelGroups.id, modelGroupId))
        .get()
    ) {
      throw new HttpError(400, `模型组合 ${modelGroupId} 不存在`);
    }
  };

  app.post('/api/entities', async (c) => {
    const body = createEntitySchema.parse(await readJson(c));
    if (
      !deps.handle.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, body.accountId))
        .get()
    ) {
      return c.json({ error: `账号 ${body.accountId} 不存在` }, 400);
    }
    requirePersonaAndModelGroup(body.personaId, body.modelGroupId);
    const now = clock.now();
    const id = newId('ent');

    // Fields that do not apply to the request are refused, so none is silently ignored.
    const dmLookup = body.chatType === 'dm' && body.groupId === undefined;
    if (!dmLookup && (body.userId !== undefined || body.platformTargetId !== undefined)) {
      return c.json({ error: '已选择群组时不能再填写用户或对方平台用户 ID' }, 400);
    }
    if (body.userId !== undefined && body.platformTargetId !== undefined) {
      return c.json({ error: '用户和对方平台用户 ID 只能填写一个' }, 400);
    }

    let targetGroupId = body.groupId;
    if (dmLookup) {
      let platformUserId: string;
      if (body.platformTargetId !== undefined) {
        // The DM container is keyed `dm:<openid>`; the caller gives the bare openid.
        if (!/^(?!dm:)\S+$/.test(body.platformTargetId)) {
          return c.json({ error: '对方平台用户 ID 只填 openid 本身，不能带空白或 dm: 前缀' }, 400);
        }
        platformUserId = body.platformTargetId;
      } else if (body.userId !== undefined) {
        const sameAcc = deps.handle.db
          .select({ platformUserId: userMappings.platformUserId })
          .from(userMappings)
          .where(
            and(eq(userMappings.userId, body.userId), eq(userMappings.accountId, body.accountId)),
          )
          .get();
        if (!sameAcc) {
          return c.json(
            {
              error:
                '该用户尚未在当前机器人账号下产生过记录，请先让对方发一条消息，或直接填写对方的平台用户 ID',
            },
            400,
          );
        }
        platformUserId = sameAcc.platformUserId;
      } else {
        return c.json({ error: '私聊接入需要选择用户或填写对方平台用户 ID' }, 400);
      }

      identityRepo.resolveOrCreateUser({
        accountId: body.accountId,
        platformUserId,
        now,
      });
      const dmContainer = identityRepo.resolveOrCreateGroup({
        accountId: body.accountId,
        platformGroupId: `dm:${platformUserId}`,
        now,
      });
      targetGroupId = dmContainer.groupId;
    }

    if (!targetGroupId) {
      return c.json({ error: '请选择目标群组' }, 400);
    }

    // A turn sends to the platform id of this account's mapping, so the chat must be known to it.
    const mapping = deps.handle.db
      .select({ platformGroupId: groupMappings.platformGroupId })
      .from(groupMappings)
      .where(
        and(eq(groupMappings.groupId, targetGroupId), eq(groupMappings.accountId, body.accountId)),
      )
      .get();
    if (!mapping) {
      return c.json(
        {
          error: '该群尚未在当前机器人账号下出现过，请先让机器人收到这个群的消息或用平台群 ID 添加',
        },
        400,
      );
    }
    if (mapping.platformGroupId.startsWith('dm:') !== (body.chatType === 'dm')) {
      return c.json({ error: '会话类型与所选群组不一致' }, 400);
    }

    deps.handle.db
      .insert(entities)
      .values({
        id,
        accountId: body.accountId,
        groupId: targetGroupId,
        personaId: body.personaId,
        modelGroupId: body.modelGroupId,
        chatType: body.chatType,
        enabled: body.enabled,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    deps.memory.personaAssigned(id);
    void deps.gateway.recheckReceiveScope(id);
    return c.json({ id }, 201);
  });

  const requireEntity = (id: string) => {
    const row = entityRepo.get(id);
    if (!row) throw new HttpError(404, '对话接入不存在');
    return row;
  };

  app.patch('/api/entities/:id', async (c) => {
    const id = c.req.param('id');
    const body = updateEntitySchema.parse(await readJson(c));
    const existing = requireEntity(id);
    requirePersonaAndModelGroup(body.personaId, body.modelGroupId);
    deps.handle.db
      .update(entities)
      .set({ ...body, updatedAt: clock.now() })
      .where(eq(entities.id, id))
      .run();
    if (body.personaId !== undefined && body.personaId !== existing.personaId) {
      deps.memory.personaAssigned(id);
    }
    deps.sessionManager.invalidate({ kind: 'entity', entityId: id });
    // Stored first, so ingest schedules nothing for it while the running turn is stopped.
    if (body.enabled === false && existing.enabled) await deps.gateway.forgetEntity(id);
    return c.json({ ok: true });
  });

  app.post('/api/entities/:id/switch-account', async (c) => {
    const entity = requireEntity(c.req.param('id'));
    const body = switchEntityAccountSchema.parse(await readJson(c));
    const account = requireAccount(deps.handle, body.accountId);
    const request = {
      entityId: entity.id,
      accountId: account.id,
      // Nobody picks a DM chat by hand: it is the one with the same person.
      groupId:
        body.groupId ??
        (entity.chatType === 'dm' ? accountSwitch.dmChatOf(entity, account.id, clock.now()) : null),
    };
    // Checked before quiesce, which aborts the running turns: a refused switch leaves them alone.
    // run checks again in its own transaction.
    let mergeGroupId: string | null;
    try {
      mergeGroupId = accountSwitch.check(request).mergeGroupId;
    } catch (err) {
      const refusal = accountSwitchRefusal(err, entity, account.name);
      if (refusal === null) throw err;
      return c.json({ error: refusal }, 409);
    }
    const moving = [entity.groupId, ...(mergeGroupId !== null ? [mergeGroupId] : [])];
    const affected =
      mergeGroupId === null
        ? [entity.id]
        : moving.flatMap((groupId) => entityRepo.listByGroup(groupId)).map((e) => e.id);
    const move = () =>
      deps.gateway.quiesce(affected, () => {
        const moved = accountSwitch.run(request, clock.now());
        for (const entityId of moved.affectedEntityIds) {
          deps.sessionManager.invalidate({ kind: 'entity', entityId });
        }
        return moved;
      });
    // No memory run of either record may go on with the spans that are replaced.
    const held = moving.reduce<() => ReturnType<typeof move>>(
      (next, groupId) => () => deps.memory.quiesceGroup(groupId, next),
      move,
    );
    try {
      const { affectedEntityIds } = await held();
      releaseMovedViews(affectedEntityIds, entity.groupId);
      void deps.gateway.recheckReceiveScope(entity.id);
      return c.json({ ok: true });
    } catch (err) {
      // Something changed while the turns were stopping; the transaction refused the switch.
      const refusal = accountSwitchRefusal(err, entity, account.name);
      if (refusal === null) throw err;
      return c.json({ error: `${refusal}；正在生成的回复已取消` }, 409);
    }
  });

  app.post('/api/entities/:id/reset-session', async (c) => {
    const id = c.req.param('id');
    requireEntity(id);
    await deps.gateway.resetEntity(id);
    return c.json({ ok: true });
  });

  app.delete('/api/entities/:id', async (c) => {
    const id = c.req.param('id');
    requireEntity(id);
    // Disabled first, so a message arriving while the turn stops cannot schedule a new one.
    deps.handle.db
      .update(entities)
      .set({ enabled: false, updatedAt: clock.now() })
      .where(eq(entities.id, id))
      .run();
    await retireEntity(deps, id);
    deps.handle.db.delete(entities).where(eq(entities.id, id)).run();
    return c.json({ ok: true });
  });
}
