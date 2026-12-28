import {
  DEFAULT_MODEL_GROUP_OPTIONS,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
  type ModelGroupOptions,
  type PersonaMemorySettings,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { groups, memories, personas } from '../db/schema.js';
import { addGroupEntity, loggedIn, seedChat } from '../test-harness/api-fixture.js';

describe('personas', () => {
  it('stores partial configs, rejects unknown keys and merges patches', async () => {
    const h = await loggedIn();
    expect(
      (
        await h.request('/api/personas', 'POST', {
          name: '小助手',
          judgmentConfig: { wakeThreshold: 0.5, unknownKey: 1 },
        })
      ).status,
    ).toBe(400);

    const created = await h.json<{ id: string }>('/api/personas', 'POST', {
      name: '小助手',
      judgmentConfig: { waitMinSec: 1 },
      memoryConfig: { forgetAfterDays: { news: 3 } },
    });
    expect(created.status).toBe(201);
    const stored = h.handle.db
      .select()
      .from(personas)
      .where(eq(personas.id, created.body.id))
      .get();
    expect(JSON.parse(stored?.judgmentConfigJson ?? '')).toEqual({ waitMinSec: 1 });

    const patched = await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
      judgmentConfig: { waitMaxSec: 5 },
      memoryConfig: { forgetAfterDays: { personal: 30 } },
    });
    expect(patched.status).toBe(200);
    // Merged with the stored partial, so waitMinSec 10 > waitMaxSec 5 is caught.
    expect(
      (
        await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
          judgmentConfig: { waitMinSec: 10 },
        })
      ).status,
    ).toBe(400);

    const list = await h.json<{
      personas: Array<{
        id: string;
        judgmentConfig: { waitMinSec: number; waitMaxSec: number; wakeThreshold: number };
        memoryConfig: { forgetAfterDays: Record<string, number> };
      }>;
    }>('/api/personas');
    const persona = list.body.personas.find((p) => p.id === created.body.id);
    expect(persona?.judgmentConfig).toMatchObject({
      waitMinSec: 1,
      waitMaxSec: 5,
      wakeThreshold: 0.8,
    });
    expect(persona?.memoryConfig.forgetAfterDays).toMatchObject({ news: 3, personal: 30 });
    expect((await h.request('/api/personas/per_missing', 'PATCH', { name: 'x' })).status).toBe(404);
  });

  it('round-trips judgment rules, and null removes a judgment override', async () => {
    const h = await loggedIn();
    const rules = '“艾可”也是一款手游里的角色名，大家聊那个游戏时提到它不算叫我。';
    const created = await h.json<{ id: string }>('/api/personas', 'POST', {
      name: '艾可',
      judgmentRules: rules,
      judgmentConfig: { wakeThreshold: 0.6, followThreshold: 0.4, waitMinSec: 15, waitMaxSec: 30 },
      capabilities: { workspace: 'off' },
    });
    expect(created.status).toBe(201);
    type Listed = {
      personas: Array<{
        id: string;
        judgmentRules: string;
        capabilities: { workspace: string };
        judgmentConfig: { wakeThreshold: number; followThreshold: number; waitMaxSec: number };
        judgmentConfigOverrides: Record<string, number>;
      }>;
    };
    const find = async () =>
      (await h.json<Listed>('/api/personas')).body.personas.find((p) => p.id === created.body.id);
    expect(await find()).toMatchObject({
      judgmentRules: rules,
      capabilities: { workspace: 'off' },
      judgmentConfig: { wakeThreshold: 0.6, followThreshold: 0.4 },
    });
    // The editor tells an override from a default by this list, even when the values agree.
    expect((await find())?.judgmentConfigOverrides).toEqual({
      wakeThreshold: 0.6,
      followThreshold: 0.4,
      waitMinSec: 15,
      waitMaxSec: 30,
    });

    const patched = await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
      judgmentRules: '',
      judgmentConfig: { wakeThreshold: null, followThreshold: 0.45 },
    });
    expect(patched.status).toBe(200);
    const stored = h.handle.db
      .select()
      .from(personas)
      .where(eq(personas.id, created.body.id))
      .get();
    expect(JSON.parse(stored?.judgmentConfigJson ?? '')).toEqual({
      followThreshold: 0.45,
      waitMinSec: 15,
      waitMaxSec: 30,
    });
    expect(await find()).toMatchObject({
      judgmentRules: '',
      judgmentConfig: { wakeThreshold: 0.8, followThreshold: 0.45 },
      judgmentConfigOverrides: { followThreshold: 0.45, waitMinSec: 15, waitMaxSec: 30 },
    });

    // A removed waitMaxSec falls back to the default 20, which the merged waitMinSec must not
    // exceed: 25 is refused, the stored 15 passes.
    expect(
      (
        await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
          judgmentConfig: { waitMinSec: 25, waitMaxSec: null },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
          judgmentConfig: { waitMaxSec: null },
        })
      ).status,
    ).toBe(200);
    expect((await find())?.judgmentConfig.waitMaxSec).toBe(20);

    for (const bad of [
      { name: 'x', judgmentConfig: { wakeThreshold: null } },
      { name: 'x', judgmentRules: 'a'.repeat(2001) },
      { name: 'x', capabilities: { thinkingChoiceLevels: ['low'] } },
      { name: 'x', protocolPromptOverride: '' },
    ]) {
      expect((await h.request('/api/personas', 'POST', bad)).status).toBe(400);
    }
  });

  it('lists the memory defaults beside the overrides, and null removes a memory override', async () => {
    const h = await loggedIn();
    const created = await h.json<{ id: string }>('/api/personas', 'POST', {
      name: '艾可',
      memoryConfig: { maxEntriesPerNotebook: 80, forgetAfterDays: { news: 3, personal: 30 } },
    });
    expect(created.status).toBe(201);
    type Listed = {
      defaultMemoryConfig: PersonaMemorySettings;
      personas: Array<{
        id: string;
        memoryConfig: PersonaMemorySettings;
        memoryConfigOverrides: Record<string, unknown>;
      }>;
    };
    const list = async () => (await h.json<Listed>('/api/personas')).body;
    const find = async () => (await list()).personas.find((p) => p.id === created.body.id);
    expect((await list()).defaultMemoryConfig).toEqual(DEFAULT_PERSONA_MEMORY_SETTINGS);
    expect((await find())?.memoryConfigOverrides).toEqual({
      maxEntriesPerNotebook: 80,
      forgetAfterDays: { news: 3, personal: 30 },
    });

    const patch = (memoryConfig: unknown) =>
      h.request(`/api/personas/${created.body.id}`, 'PATCH', { memoryConfig });
    expect(
      (await patch({ maxEntriesPerNotebook: null, forgetAfterDays: { news: null } })).status,
    ).toBe(200);
    const stored = () =>
      JSON.parse(
        h.handle.db.select().from(personas).where(eq(personas.id, created.body.id)).get()
          ?.memoryConfigJson ?? '',
      );
    expect(stored()).toEqual({ forgetAfterDays: { personal: 30 } });
    expect(await find()).toMatchObject({
      memoryConfig: {
        maxEntriesPerNotebook: 300,
        forgetAfterDays: { ...DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays, personal: 30 },
      },
      memoryConfigOverrides: { forgetAfterDays: { personal: 30 } },
    });
    // Removing the last category drops the key; a value and a null in one patch both apply.
    expect(
      (await patch({ forgetAfterDays: { personal: null }, maxEntriesPerNotebook: 500 })).status,
    ).toBe(200);
    expect(stored()).toEqual({ maxEntriesPerNotebook: 500 });

    for (const bad of [
      { forgetAfterDays: null },
      { enabled: false },
      { maxEntriesPerNotebook: 0 },
      { extractBatchSize: 80 },
      { forgetAfterDays: { news: 0 } },
      { forgetAfterDays: { weather: 2 } },
    ]) {
      expect((await patch(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(
      (
        await h.request('/api/personas', 'POST', {
          name: 'x',
          memoryConfig: { maxEntriesPerNotebook: null },
        })
      ).status,
    ).toBe(400);
    expect(stored()).toEqual({ maxEntriesPerNotebook: 500 });
  });

  it('keeps the options of a model group a patch does not name', async () => {
    const h = await loggedIn();
    const created = await h.json<{ id: string }>('/api/model-groups', 'POST', {
      name: '默认',
      options: { thinkingChoiceLevels: ['low', 'high'] },
    });
    expect(created.status).toBe(201);
    const options = async () =>
      (
        await h.json<{ modelGroups: Array<{ id: string; options: ModelGroupOptions }> }>(
          '/api/model-groups',
        )
      ).body.modelGroups.find((g) => g.id === created.body.id)?.options;
    const patch = async (body: unknown) =>
      (await h.request(`/api/model-groups/${created.body.id}`, 'PATCH', body)).status;
    expect(await options()).toEqual({
      ...DEFAULT_MODEL_GROUP_OPTIONS,
      thinkingChoiceLevels: ['low', 'high'],
    });
    expect(await patch({ name: '日常' })).toBe(200);
    expect(await patch({ options: { lookupThinkingFloor: null } })).toBe(200);
    expect(await options()).toEqual({
      thinkingChoiceLevels: ['low', 'high'],
      lookupThinkingFloor: null,
      judgmentImageMode: 'text_description',
    });
    expect(await patch({ options: { thinkingChoiceLevels: ['low', 'low'] } })).toBe(400);
    expect(await patch({ options: { workspace: 'off' } })).toBe(400);
  });

  it('reloads the sessions of a persona only for what a session holds', async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' });
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const patch = async (input: unknown) =>
      (await h.request(`/api/personas/${body.id}`, 'PATCH', input)).status;
    expect(await patch({ judgmentRules: '规则', judgmentConfig: { wakeThreshold: 0.7 } })).toBe(
      200,
    );
    expect(await patch({ memoryConfig: { extractDecisionGate: 0.5 } })).toBe(200);
    expect(invalidate).not.toHaveBeenCalled();
    expect(await patch({ judgmentRules: '', background: '来自名古屋。' })).toBe(200);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ kind: 'persona', personaId: body.id });
  });

  it('deletes a persona together with its ended memories, and not one with active ones', async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' });
    const now = h.clock.now();
    h.handle.db.insert(groups).values({ id: 'grp_1', createdAt: now, updatedAt: now }).run();
    const memory = (id: string, status: string) =>
      h.handle.db
        .insert(memories)
        .values({
          id,
          groupId: 'grp_1',
          personaId: body.id,
          category: 'group_meme',
          content: '群里周六开黑',
          aboutGroup: true,
          sourceLastMsgAt: now,
          lastReviewedAt: now,
          halfLifeFactor: 1,
          origin: 'extracted',
          status,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    memory('mem_active', 'active');
    memory('mem_forgotten', 'forgotten');
    const refused = await h.json<{ error: string }>(`/api/personas/${body.id}`, 'DELETE');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('1 条记忆');

    h.handle.db
      .update(memories)
      .set({ status: 'deleted' })
      .where(eq(memories.id, 'mem_active'))
      .run();
    expect((await h.request(`/api/personas/${body.id}`, 'DELETE')).status).toBe(200);
    expect(h.handle.db.select().from(memories).all()).toEqual([]);
    expect(h.handle.db.select().from(personas).all()).toEqual([]);
  });

  it('refuses to delete a persona or a model group an entity uses', async () => {
    const h = await loggedIn();
    const chat = await seedChat(h);
    await addGroupEntity(h, chat, 'G_1');
    for (const [path, error] of [
      [
        `/api/personas/${chat.personaId}`,
        '该角色仍被 1 个对话接入使用，请先改用其他角色或删除这些接入',
      ],
      [
        `/api/model-groups/${chat.modelGroupId}`,
        '还有 1 个对话接入在使用这个组合，请先给它们换成别的组合',
      ],
    ] as const) {
      expect(await h.json(path, 'DELETE')).toEqual({ status: 409, body: { error } });
    }
  });
});
