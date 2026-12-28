import { resolveMemberDisplayName, updateGroupSchema, updateUserSchema } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { PlatformAdapter } from '../adapters/platform.js';
import { groupNamesOf, isDmGroup } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import {
  accounts,
  groupMappings,
  groupMemberProfiles,
  groups,
  userMappings,
  users,
} from '../db/schema.js';
import type { Gateway } from '../gateway/gateway.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { Clock } from '../util/clock.js';
import { requireClearableText, requireNoSurroundingSpace } from '../util/http-error.js';
import { readJson } from './http.js';

interface PeopleRouteDeps {
  handle: DatabaseHandle;
  gateway: Gateway;
  sessionManager: EntitySessionManager;
  clock: Clock;
}

/** The 用户与群组 page. */
export function registerPeopleRoutes(app: Hono, deps: PeopleRouteDeps): void {
  const { clock } = deps;
  const identityRepo = new IdentityRepository(deps.handle);

  app.get('/api/users', (c) => {
    const userRows = deps.handle.db.select().from(users).all();
    const mapRows = deps.handle.db.select().from(userMappings).all();
    const profileRows = deps.handle.db.select().from(groupMemberProfiles).all();
    const grpRows = deps.handle.db.select().from(groups).all();
    const gMapRows = deps.handle.db.select().from(groupMappings).all();

    const grpNameById = new Map<string, string>();
    const dmGroupIds = new Set<string>();
    for (const g of grpRows) {
      const gMaps = gMapRows
        .filter((m) => m.groupId === g.id)
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
      if (isDmGroup(gMaps)) dmGroupIds.add(g.id);
      else grpNameById.set(g.id, groupNamesOf(g, gMaps).resolvedName);
    }

    return c.json({
      users: userRows.map((u) => {
        const mappings = mapRows
          .filter((m) => m.userId === u.id)
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
        const platformUsername =
          mappings.find((m) => m.platformUsername?.trim())?.platformUsername ?? null;
        const groupProfiles = profileRows
          .filter((p) => p.userId === u.id && !dmGroupIds.has(p.groupId))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((p) => ({
            groupId: p.groupId,
            groupName: grpNameById.get(p.groupId) ?? p.groupId,
            nickname: p.nickname,
          }));
        const fallbackGroupNick = groupProfiles.find((p) => p.nickname?.trim())?.nickname ?? null;
        const resolvedName = resolveMemberDisplayName({
          manualName: u.displayName,
          groupNickname: platformUsername ? null : fallbackGroupNick,
          platformUsername,
          fallbackId: u.id,
        });

        return {
          ...u,
          resolvedName,
          platformUsername,
          groupProfiles,
          mappings,
        };
      }),
    });
  });

  app.patch('/api/users/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db.select().from(users).where(eq(users.id, id)).get();
    if (!existing) return c.json({ error: '用户不存在' }, 404);
    const body = updateUserSchema.parse(await readJson(c));
    const patch: Partial<typeof users.$inferInsert> = { updatedAt: clock.now() };
    if (body.displayName !== undefined) {
      // An empty name clears the manual name, so the platform name shows again.
      requireNoSurroundingSpace(body.displayName, '备注名');
      patch.displayName = body.displayName;
    }
    if (body.isOperator !== undefined) patch.isOperator = body.isOperator;
    if (body.salutation !== undefined) {
      requireClearableText(body.salutation, '称呼');
      patch.salutation = body.salutation;
    }
    if (body.isBotManual !== undefined) patch.isBotManual = body.isBotManual;
    if (body.botAllowAtReply !== undefined) patch.botAllowAtReply = body.botAllowAtReply;
    if (body.botCountInPace !== undefined) patch.botCountInPace = body.botCountInPace;
    if (body.decisionOddsMultiplier !== undefined) {
      patch.decisionOddsMultiplier = body.decisionOddsMultiplier;
    }

    deps.handle.db.update(users).set(patch).where(eq(users.id, id)).run();

    // {{owner}} puts the owners' names into the prompt. Only a chat whose prompt comes out
    // different starts a new session.
    const { isOperator, displayName } = { ...existing, ...patch };
    const isRenamed = displayName !== existing.displayName;
    if (isOperator !== existing.isOperator || (isOperator && isRenamed)) {
      deps.sessionManager.invalidate({ kind: 'all' });
    }
    return c.json({ ok: true });
  });

  app.get('/api/groups', (c) => {
    const grpRows = deps.handle.db.select().from(groups).all();
    const mapRows = deps.handle.db.select().from(groupMappings).all();

    const realGroups = grpRows
      .map((g) => {
        const mappings = mapRows
          .filter((m) => m.groupId === g.id)
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
        // Hide synthetic DM containers from the Groups list
        if (isDmGroup(mappings)) return null;
        return { ...g, ...groupNamesOf(g, mappings), mappings };
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);

    return c.json({ groups: realGroups });
  });

  app.post('/api/groups', async (c) => {
    const { accountId, platformGroupId, name } = z
      .strictObject({
        accountId: z.string().min(1),
        platformGroupId: z.string().min(1),
        name: z.string().min(1).max(120).optional(),
      })
      .parse(await readJson(c));
    if (name !== undefined) requireNoSurroundingSpace(name, '群名');
    if (!/^(?!dm:)\S+$/.test(platformGroupId)) {
      return c.json({ error: '平台群 ID 不能带空白或以 dm: 开头' }, 400);
    }
    if (
      !deps.handle.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .get()
    ) {
      return c.json({ error: `账号 ${accountId} 不存在` }, 400);
    }
    let fetchedGroupName: string | undefined;
    const adapter = deps.gateway.getAdapter(accountId);
    if (adapter?.fetchGroupInfo) {
      try {
        const info = await adapter.fetchGroupInfo(platformGroupId);
        if (info.ok && info.groupName) fetchedGroupName = info.groupName;
      } catch {
        // best effort
      }
    }
    const { groupId } = identityRepo.resolveOrCreateGroup({
      accountId,
      platformGroupId,
      platformGroupName: fetchedGroupName,
      manualName: name ?? null,
      now: clock.now(),
    });
    return c.json({ id: groupId }, 201);
  });

  app.patch('/api/groups/:id', async (c) => {
    const id = c.req.param('id');
    if (!deps.handle.db.select({ id: groups.id }).from(groups).where(eq(groups.id, id)).get()) {
      return c.json({ error: '群组不存在' }, 404);
    }
    const body = updateGroupSchema.parse(await readJson(c));
    const patch: Partial<typeof groups.$inferInsert> = { updatedAt: clock.now() };
    if (body.name !== undefined) {
      // An empty name clears the manual name, so the platform group name shows again.
      requireNoSurroundingSpace(body.name, '群名');
      patch.name = body.name;
    }
    if (body.notes !== undefined) {
      requireClearableText(body.notes, '备注');
      patch.notes = body.notes;
    }
    deps.handle.db.update(groups).set(patch).where(eq(groups.id, id)).run();
    return c.json({ ok: true });
  });

  app.post('/api/groups/:id/sync-name', async (c) => {
    const id = c.req.param('id');
    const grp = deps.handle.db.select().from(groups).where(eq(groups.id, id)).get();
    if (!grp) return c.json({ error: '群组不存在' }, 404);

    const mappings = deps.handle.db
      .select()
      .from(groupMappings)
      .where(eq(groupMappings.groupId, id))
      .all()
      .filter((m) => !m.platformGroupId.startsWith('dm:'));

    if (mappings.length === 0) {
      return c.json({ error: '该群尚未关联任何平台群 ID，无法从接口获取群名' }, 400);
    }

    let targetMapping: (typeof mappings)[number] | undefined;
    let adapter: PlatformAdapter | undefined;
    for (const m of mappings) {
      const candidate = deps.gateway.getAdapter(m.accountId);
      if (candidate?.fetchGroupInfo) {
        targetMapping = m;
        adapter = candidate;
        break;
      }
    }

    if (!adapter?.fetchGroupInfo || !targetMapping) {
      return c.json({ error: '该群关联的机器人账号当前未上线，请先启动账号后再刷新群名' }, 400);
    }

    const res = await adapter.fetchGroupInfo(targetMapping.platformGroupId, {
      forceRefresh: true,
    });
    if (!res.ok) {
      return c.json({ error: res.error ?? '获取群名失败' }, 400);
    }
    if (!res.groupName) {
      return c.json({ error: '接口返回成功，但未包含群名称' }, 400);
    }

    deps.handle.db
      .update(groupMappings)
      .set({ platformGroupName: res.groupName, lastSeenAt: clock.now() })
      .where(eq(groupMappings.id, targetMapping.id))
      .run();

    return c.json({ ok: true, groupName: res.groupName, hasManualName: Boolean(grp.name.trim()) });
  });
}
