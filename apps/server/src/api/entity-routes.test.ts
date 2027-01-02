import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import {
  accounts,
  entities,
  groups,
  messages,
  personas,
  userMappings,
  users,
} from '../db/schema.js';
import {
  addGroupEntity,
  FAKE_PROVIDER,
  groupIdOf,
  loggedIn,
  mentionBot,
  seedChat,
  sendCall,
} from '../test-harness/api-fixture.js';
import { createFakeLLMProvider } from '../test-harness/fake-llm.js';
import { MockPlatformAdapter } from '../test-harness/mock-adapter.js';
import type { ServerHarness } from '../test-harness/server-harness.js';

function userIdOf(h: ServerHarness, accountId: string, platformUserId: string): string {
  const row = h.handle.db
    .select({ userId: userMappings.userId })
    .from(userMappings)
    .where(
      and(eq(userMappings.accountId, accountId), eq(userMappings.platformUserId, platformUserId)),
    )
    .get();
  if (!row) throw new Error(`no mapping for ${platformUserId}`);
  return row.userId;
}

function messageCount(h: ServerHarness, groupId: string): number {
  return h.handle.db.select().from(messages).where(eq(messages.groupId, groupId)).all().length;
}

describe('users, groups and entities', () => {
  it('resolves names, syncs a group name and creates a DM entity for a bare openid', async () => {
    const h = await loggedIn();
    const { id: accId } = (
      await h.json<{ id: string }>('/api/accounts', 'POST', {
        name: '测试号',
        appId: '100',
        appSecret: 'sec',
      })
    ).body;
    const { id: perId } = (
      await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' })
    ).body;
    const { id: mgId } = (
      await h.json<{ id: string }>('/api/model-groups', 'POST', { name: '默认组合', roles: {} })
    ).body;
    h.services.gateway.registerAdapter({
      accountId: accId,
      async start() {},
      async stop() {},
      async sendMessage() {
        return { ok: true, sentAt: h.clock.now(), usedMarkdown: false };
      },
      async recallMessage() {
        return { ok: true };
      },
      async fetchGroupInfo(platformGroupId: string) {
        return { ok: true, groupName: `接口群名-${platformGroupId.slice(0, 4)}` };
      },
    });

    const now = h.clock.now();
    const idRepo = new IdentityRepository(h.handle);
    const { userId } = idRepo.resolveOrCreateUser({
      accountId: accId,
      platformUserId: 'u_openid_abc',
      platformUsername: '小林',
      now,
    });
    const { groupId } = idRepo.resolveOrCreateGroup({
      accountId: accId,
      platformGroupId: 'g_openid_xyz',
      now,
    });
    idRepo.ensureMemberProfile({ groupId, userId, nickname: '群内小林', now });

    type UserList = {
      users: Array<{
        id: string;
        displayName: string;
        resolvedName: string;
        salutation: string | null;
      }>;
    };
    const userOf = async () =>
      (await h.json<UserList>('/api/users')).body.users.find((u) => u.id === userId);
    expect(await userOf()).toMatchObject({ displayName: '', resolvedName: '小林' });
    expect(
      (
        await h.request(`/api/users/${userId}`, 'PATCH', {
          displayName: '手动林',
          salutation: '林哥',
          isOperator: false,
        })
      ).status,
    ).toBe(200);
    expect(await userOf()).toMatchObject({
      displayName: '手动林',
      resolvedName: '手动林',
      salutation: '林哥',
    });
    expect((await h.request(`/api/users/${userId}`, 'PATCH', { displayName: '' })).status).toBe(
      200,
    );
    expect(await userOf()).toMatchObject({ displayName: '', resolvedName: '小林' });

    expect(await h.json(`/api/groups/${groupId}/sync-name`, 'POST')).toEqual({
      status: 200,
      body: { ok: true, groupName: '接口群名-g_op', hasManualName: false },
    });

    const dm = (body: Record<string, unknown>) =>
      h.request('/api/entities', 'POST', {
        accountId: accId,
        chatType: 'dm',
        personaId: perId,
        modelGroupId: mgId,
        ...body,
      });
    expect((await dm({ platformTargetId: 'dm:u_openid_abc' })).status).toBe(400);
    expect((await dm({ platformTargetId: 'u_openid abc' })).status).toBe(400);
    expect((await dm({ groupId })).status).toBe(400);
    expect((await dm({ userId })).status).toBe(201);

    const groupsList = await h.json<{ groups: Array<{ id: string; resolvedName: string }> }>(
      '/api/groups',
    );
    expect(groupsList.body.groups).toEqual([
      expect.objectContaining({ id: groupId, resolvedName: '接口群名-g_op' }),
    ]);
    const entityList = await h.json<{
      entities: Array<{ chatType: string; targetLabel: string; targetUserId: string | null }>;
    }>('/api/entities');
    expect(entityList.body.entities).toEqual([
      expect.objectContaining({
        chatType: 'dm',
        targetLabel: '小林',
        targetUserId: userId,
      }),
    ]);
  });

  it('stores user and group text as sent and refuses padded, blank or unknown input', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    chat.adapter.injectGroupMessage({
      platformGroupId: 'G_1',
      platformUserId: 'U1',
      platformUsername: '小红',
      text: '大家好',
    });
    const groupId = groupIdOf(h, chat.accountId, 'G_1');
    const userId = userIdOf(h, chat.accountId, 'U1');
    const userRow = () => h.handle.db.select().from(users).where(eq(users.id, userId)).get();
    const groupRow = () => h.handle.db.select().from(groups).where(eq(groups.id, groupId)).get();
    const patchUser = (body: Record<string, unknown>) =>
      h.request(`/api/users/${userId}`, 'PATCH', body);
    const patchGroup = (body: Record<string, unknown>) =>
      h.request(`/api/groups/${groupId}`, 'PATCH', body);

    expect((await patchUser({ salutation: '红姐' })).status).toBe(200);
    expect((await patchUser({ salutation: '  ' })).status).toBe(400);
    expect((await patchUser({ salutation: '' })).status).toBe(400);
    expect((await patchUser({ displayName: ' 小红 ' })).status).toBe(400);
    expect(userRow()).toMatchObject({ salutation: '红姐', displayName: '' });
    expect((await patchUser({ salutation: null })).status).toBe(200);
    expect(userRow()?.salutation).toBeNull();

    expect((await patchGroup({ notes: ' x ' })).status).toBe(400);
    expect((await patchGroup({ notes: '' })).status).toBe(400);
    expect((await patchGroup({ name: '测试群 ' })).status).toBe(400);
    expect((await patchGroup({ name: '测试群', notes: '备注' })).status).toBe(200);
    expect(groupRow()).toMatchObject({ name: '测试群', notes: '备注' });
    expect((await patchGroup({ name: '', notes: null })).status).toBe(200);
    expect(groupRow()).toMatchObject({ name: '', notes: null });

    expect((await h.request('/api/users/usr_missing', 'PATCH', { salutation: 'x' })).status).toBe(
      404,
    );
    expect((await h.request('/api/groups/grp_missing', 'PATCH', { name: 'x' })).status).toBe(404);
    for (const url of [
      '/api/providers/prv_missing',
      '/api/model-groups/mg_missing',
      '/api/personas/per_missing',
      '/api/sticker-packs/spk_missing',
    ]) {
      expect((await h.request(url, 'DELETE')).status, url).toBe(404);
    }
  });

  it('registers a group only by its platform id under a known account', async () => {
    const h = await loggedIn();
    const { accountId } = await seedChat(h);
    const post = (body: Record<string, unknown>) =>
      h.json<{ id: string; error?: string }>('/api/groups', 'POST', body);

    expect((await post({ accountId: 'acc_missing', platformGroupId: 'G1' })).status).toBe(400);
    expect((await post({ accountId })).status).toBe(400);
    expect((await post({ platformGroupId: 'G1' })).status).toBe(400);
    expect((await post({ name: '手建群' })).status).toBe(400);
    expect((await post({ accountId, platformGroupId: 'dm:G1' })).status).toBe(400);
    expect((await post({ accountId, platformGroupId: 'G1', name: ' 手建群' })).status).toBe(400);
    expect(h.handle.db.select().from(groups).all()).toHaveLength(0);

    const added = await post({ accountId, platformGroupId: 'G2', name: '手建群' });
    expect(added).toEqual({ status: 201, body: { id: groupIdOf(h, accountId, 'G2') } });
    expect(
      h.handle.db.select().from(groups).where(eq(groups.id, added.body.id)).get(),
    ).toMatchObject({ name: '手建群' });
  });

  it('refuses entity fields that do not apply to the chosen target', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    chat.adapter.injectDirectMessage({
      platformUserId: 'U_DM',
      platformUsername: '小绿',
      text: '你好',
    });
    const userId = userIdOf(h, chat.accountId, 'U_DM');
    const { groupId } = await addGroupEntity(h, chat, 'G_1');
    const create = (body: Record<string, unknown>) =>
      h.request('/api/entities', 'POST', {
        accountId: chat.accountId,
        personaId: chat.personaId,
        modelGroupId: chat.modelGroupId,
        ...body,
      });

    expect((await create({ chatType: 'group', groupId, userId })).status).toBe(400);
    expect((await create({ chatType: 'group', groupId, platformTargetId: 'U_DM' })).status).toBe(
      400,
    );
    expect((await create({ chatType: 'dm', userId, platformTargetId: 'U_DM' })).status).toBe(400);
    expect(h.handle.db.select().from(entities).all()).toHaveLength(1);
    expect((await create({ chatType: 'dm', userId })).status).toBe(201);
  });

  it('rebuilds the runtimes of an account whose Markdown switch changes', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G1');
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const patch = (body: Record<string, unknown>) =>
      h.request(`/api/accounts/${chat.accountId}`, 'PATCH', body);
    await patch({ name: '改名', markdownEnabled: true });
    expect(invalidate).not.toHaveBeenCalled();
    await patch({ markdownEnabled: false });
    expect(invalidate.mock.calls).toEqual([[{ kind: 'entity', entityId }]]);
  });

  it('reports unreadable account credentials and accepts a full replacement', async () => {
    const h = await loggedIn();
    const created = await h.json<{ id: string }>('/api/accounts', 'POST', {
      name: '测试号',
      appId: '100',
      appSecret: 'sec',
    });
    const id = created.body.id;
    h.handle.db
      .update(accounts)
      .set({ credentialsEnc: 'garbage' })
      .where(eq(accounts.id, id))
      .run();

    type AccountList = {
      accounts: Array<{ id: string; appId: string | null; credentialsError: string | null }>;
    };
    const listed = async () =>
      (await h.json<AccountList>('/api/accounts')).body.accounts.find((a) => a.id === id);
    expect(await listed()).toMatchObject({ appId: null });
    expect((await listed())?.credentialsError).toContain('无法解密');

    const start = await h.json<{ error: string }>(`/api/accounts/${id}/start`, 'POST');
    expect(start.status).toBe(409);
    expect(start.body.error).toContain('无法解密');
    expect((await h.request(`/api/accounts/${id}`, 'PATCH', { appId: '200' })).status).toBe(400);
    expect(
      (await h.request(`/api/accounts/${id}`, 'PATCH', { appId: '200', appSecret: 'new-sec' }))
        .status,
    ).toBe(200);
    expect(await listed()).toMatchObject({ appId: '200', credentialsError: null });
  });

  it("tells the memory service when a character's memory is switched, and only then", async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' });
    const switched = vi.spyOn(h.services.memory, 'memorySwitched');
    const patch = (capabilities: Record<string, unknown>) =>
      h.request(`/api/personas/${body.id}`, 'PATCH', { capabilities });
    await patch({ webSearchEnabled: false });
    await patch({ memoryEnabled: true });
    expect(switched).not.toHaveBeenCalled();
    await patch({ memoryEnabled: false });
    await patch({ memoryEnabled: true });
    expect(switched.mock.calls).toEqual([
      [body.id, false],
      [body.id, true],
    ]);
  });

  it('keeps both of two saves of a character that arrive together', async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' });
    const patch = (capabilities: Record<string, unknown>) =>
      h.request(`/api/personas/${body.id}`, 'PATCH', { capabilities });
    await Promise.all([patch({ memoryEnabled: false }), patch({ webSearchEnabled: false })]);
    const row = h.handle.db.select().from(personas).where(eq(personas.id, body.id)).get();
    expect(JSON.parse(row?.capabilitiesJson ?? '{}')).toMatchObject({
      memoryEnabled: false,
      webSearchEnabled: false,
    });
  });

  it('tells the memory service which persona a chat has, when it is new or changes', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    const assigned = vi.spyOn(h.services.memory, 'personaAssigned');
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    expect(assigned.mock.calls).toEqual([[entityId]]);
    const other = await h.json<{ id: string }>('/api/personas', 'POST', { name: '另一个' });
    const patch = (body: Record<string, unknown>) =>
      h.request(`/api/entities/${entityId}`, 'PATCH', body);
    await patch({ personaId: chat.personaId });
    await patch({ enabled: false });
    expect(assigned).toHaveBeenCalledTimes(1);
    await patch({ personaId: other.body.id });
    expect(assigned.mock.calls).toEqual([[entityId], [entityId]]);
  });

  it('refuses a second account with the same AppID', async () => {
    const h = await loggedIn();
    const add = (name: string, appId: string) =>
      h.json<{ id: string; error?: string }>('/api/accounts', 'POST', {
        name,
        appId,
        appSecret: 'sec',
      });
    const first = await add('一号', '100');
    const again = await add('重复', '100');
    expect(again.status).toBe(409);
    expect(again.body.error).toContain('一号');
    const second = await add('二号', '200');
    expect(second.status).toBe(201);
    const patch = (id: string, body: Record<string, unknown>) =>
      h.request(`/api/accounts/${id}`, 'PATCH', body);
    expect((await patch(second.body.id, { appId: '100' })).status).toBe(409);
    // Its own AppID again, with a new secret.
    expect((await patch(first.body.id, { appId: '100', appSecret: 'new' })).status).toBe(200);
  });

  it('refuses an entity for a group the account has never seen', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    const other = await h.json<{ id: string }>('/api/accounts', 'POST', {
      name: '主号',
      appId: '200',
      appSecret: 'sec',
    });
    const group = await h.json<{ id: string }>('/api/groups', 'POST', {
      accountId: other.body.id,
      platformGroupId: 'G_1',
    });
    expect(group.status).toBe(201);
    const res = await h.request('/api/entities', 'POST', {
      accountId: chat.accountId,
      groupId: group.body.id,
      personaId: chat.personaId,
      modelGroupId: chat.modelGroupId,
    });
    expect(res.status).toBe(400);
  });

  it('keeps chat history when an entity or its account is deleted', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    const { groupId, entityId } = await addGroupEntity(h, chat, 'G_1');
    expect(messageCount(h, groupId)).toBe(1);

    expect((await h.request(`/api/entities/${entityId}`, 'DELETE')).status).toBe(200);
    expect(h.handle.db.select().from(entities).all()).toHaveLength(0);
    expect(messageCount(h, groupId)).toBe(1);

    await addGroupEntity(h, chat, 'G_1');
    expect((await h.request(`/api/accounts/${chat.accountId}`, 'DELETE')).status).toBe(200);
    expect(h.services.gateway.getAdapter(chat.accountId)).toBeUndefined();
    expect(h.handle.db.select().from(accounts).all()).toHaveLength(0);
    expect(h.handle.db.select().from(entities).all()).toHaveLength(0);
    const kept = h.handle.db.select().from(messages).where(eq(messages.groupId, groupId)).all();
    expect(kept).toHaveLength(2);
    expect(kept.every((m) => m.accountId === null)).toBe(true);
    const list = await h.json<{ groups: unknown[] }>('/api/groups', 'GET');
    expect(list.body.groups).toMatchObject([{ id: groupId, resolvedName: '群 G_1', mappings: [] }]);
    expect((await h.request(`/api/entities/${entityId}`, 'DELETE')).status).toBe(404);
  });
});

describe('switching the account of an entity', () => {
  /** The main bot, which has recorded the same chat on a row of its own. */
  async function secondBot(h: ServerHarness, platformGroupId: string | null) {
    const account = await h.json<{ id: string }>('/api/accounts', 'POST', {
      name: '主号',
      appId: '200',
      appSecret: 'sec',
    });
    const accountId = account.body.id;
    const adapter = new MockPlatformAdapter(
      accountId,
      (event) => {
        h.services.gateway.ingest(event);
      },
      h.clock,
    );
    h.services.gateway.registerAdapter(adapter);
    if (platformGroupId === null) return { accountId, adapter, groupId: null };
    adapter.injectGroupMessage({
      platformGroupId,
      platformUserId: 'M1',
      platformUsername: '小红',
      text: '主号先记下的',
    });
    return { accountId, adapter, groupId: groupIdOf(h, accountId, platformGroupId) };
  }

  it('stops the turn, joins both records and answers through the new bot', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ hang: true }, sendCall('换好了')],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const main = await secondBot(h, 'G_MAIN');
    const { entityId, groupId } = await addGroupEntity(h, chat, 'G_TEST');
    const before = messageCount(h, groupId);
    await mentionBot(h, chat, 'G_TEST');
    await fake.waitForRequests(1);

    const res = await h.json(`/api/entities/${entityId}/switch-account`, 'POST', {
      accountId: main.accountId,
      groupId: main.groupId,
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.services.sessionManager.isRunning(entityId)).toBe(false);
    const list = await h.json<{ entities: Array<Record<string, unknown>> }>('/api/entities');
    expect(list.body.entities).toMatchObject([
      { id: entityId, accountId: main.accountId, groupId, targetLabel: '群 G_MAIN' },
    ]);
    expect(messageCount(h, groupId)).toBe(before + 2);

    await mentionBot(h, { ...chat, adapter: main.adapter }, 'G_MAIN', '在吗');
    await h.services.gateway.whenIdle(entityId);
    expect(chat.adapter.outbound).toHaveLength(0);
    expect(main.adapter.outbound).toMatchObject([
      { request: { platformTargetId: 'G_MAIN' }, result: { ok: true } },
    ]);

    // The record stays with the new bot when the old account goes.
    expect((await h.request(`/api/accounts/${chat.accountId}`, 'DELETE')).status).toBe(200);
    expect(
      h.handle.db.select().from(messages).where(eq(messages.accountId, main.accountId)).all(),
    ).toHaveLength(messageCount(h, groupId));
    expect(h.handle.db.select().from(entities).all()).toHaveLength(1);
  });

  it('refuses without stopping the running turn, and says why', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ hang: true }],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const main = await secondBot(h, null);
    const { entityId } = await addGroupEntity(h, chat, 'G_TEST');
    await mentionBot(h, chat, 'G_TEST');
    await fake.waitForRequests(1);
    const to = (accountId: string) =>
      h.json<{ error: string }>(`/api/entities/${entityId}/switch-account`, 'POST', { accountId });

    expect(await to(chat.accountId)).toEqual({
      status: 409,
      body: { error: '这个对话已经在账号「测试号」上' },
    });
    expect(await to(main.accountId)).toEqual({
      status: 409,
      body: {
        error: '账号「主号」还没有收到过这个群的消息，请先把它拉进群，再在群里 @ 它说一句话',
      },
    });
    expect((await to('acc_none')).status).toBe(404);
    expect(h.services.sessionManager.isRunning(entityId)).toBe(true);
  });
});
