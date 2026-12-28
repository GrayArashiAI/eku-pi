import type { WakeupDto } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { accounts, entities, modelGroups, personas } from '../db/schema.js';
import { serve } from '../test-harness/process-api-fixture.js';
import type { ServerHarness } from '../test-harness/server-harness.js';

describe('/api/wakeups', () => {
  // 16:00 in Asia/Shanghai, the default time zone.
  const NOW = Date.parse('2026-12-18T08:00:00Z');

  /** A group entity stored directly; the wakeup routes need nothing else. */
  function addEntity(h: ServerHarness, platformGroupId = 'G_1'): string {
    const now = h.clock.now();
    const accountId = newId('acc');
    h.handle.db
      .insert(accounts)
      .values({
        id: accountId,
        platform: 'mock',
        name: 'bot',
        credentialsEnc: 'x',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const personaId = newId('per');
    h.handle.db
      .insert(personas)
      .values({ id: personaId, name: '艾可', createdAt: now, updatedAt: now })
      .run();
    const modelGroupId = newId('mg');
    h.handle.db
      .insert(modelGroups)
      .values({ id: modelGroupId, name: 'mg', createdAt: now, updatedAt: now })
      .run();
    const { groupId } = new IdentityRepository(h.handle).resolveOrCreateGroup({
      accountId,
      platformGroupId,
      now,
    });
    const id = newId('ent');
    h.handle.db
      .insert(entities)
      .values({
        id,
        accountId,
        groupId,
        personaId,
        modelGroupId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return id;
  }

  const create = (h: ServerHarness, entityId: string, at: string, prompt = '问阿光显卡修好没有') =>
    h.json<WakeupDto>('/api/wakeups', 'POST', { entityId, at, prompt });

  it('creates, changes and cancels the owner wakeups', async () => {
    const h = await serve();
    const entityId = addEntity(h);
    expect(h.clock.now()).toBe(NOW);

    const created = await create(h, entityId, '2026-12-18 18:00');
    expect(created).toEqual({
      status: 201,
      body: {
        id: expect.any(String),
        entityId,
        label: 'w1',
        fireAt: Date.parse('2026-12-18T10:00:00Z'),
        prompt: '问阿光显卡修好没有',
        status: 'scheduled',
        statusReason: null,
        createdBy: 'owner',
        originNonOperator: false,
        turnId: null,
        createdAt: NOW,
      },
    });
    const id = created.body.id;
    for (const at of ['2026-12-18 19:00', '2026-12-18 20:00']) {
      expect((await create(h, entityId, at)).status).toBe(201);
    }

    const moved = await h.json<WakeupDto>(`/api/wakeups/${id}`, 'PATCH', {
      at: '2026-12-18 21:30',
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({
      fireAt: Date.parse('2026-12-18T13:30:00Z'),
      prompt: '问阿光显卡修好没有',
    });
    const reworded = await h.json<WakeupDto>(`/api/wakeups/${id}`, 'PATCH', {
      prompt: '问阿光显卡到底修好没有',
    });
    expect(reworded.body).toMatchObject({
      fireAt: Date.parse('2026-12-18T13:30:00Z'),
      prompt: '问阿光显卡到底修好没有',
      originNonOperator: false,
    });

    const cancelled = await h.json<WakeupDto>(`/api/wakeups/${id}/cancel`, 'POST');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      status: 'cancelled',
      statusReason: 'cancelled_by_owner',
    });
    expect(await h.json(`/api/wakeups/${id}/cancel`, 'POST')).toEqual({
      status: 409,
      body: { error: 'w1 已经取消了，不能再改。' },
    });
    expect(await h.json(`/api/wakeups/${id}`, 'PATCH', { prompt: '甲' })).toEqual({
      status: 409,
      body: { error: 'w1 已经取消了，不能再改。' },
    });
  });

  it('refuses what the service refuses with its text, and bad requests with 400', async () => {
    const h = await serve();
    const entityId = addEntity(h);
    const refused = async (res: Promise<{ status: number; body: unknown }>) => {
      const { status, body } = await res;
      return [status, (body as { error?: string }).error];
    };
    expect(await refused(create(h, 'ent_missing', '2026-12-18 18:00'))).toEqual([
      404,
      '对话接入不存在',
    ]);
    expect(await refused(create(h, entityId, '2026-12-18 16:00'))).toEqual([
      400,
      '时间至少要在 1 分钟之后。',
    ]);
    expect(await refused(create(h, entityId, '2027-12-18 16:01'))).toEqual([
      400,
      '最远只能定到 365 天之后。',
    ]);
    expect(await refused(create(h, entityId, '2026-12-18 18:00', ''))).toEqual([
      400,
      '提示不能为空，最多 300 个字。',
    ]);
    expect(await refused(create(h, entityId, '2026-12-18 18:00', '甲\n乙'))).toEqual([
      400,
      '提示只能写一行。',
    ]);
    expect(await refused(create(h, entityId, '2026-12-18 18:00', '甲 '))).toEqual([
      400,
      '提示首尾不能有空格。',
    ]);
    expect((await create(h, entityId, '2026-12-18 9:00')).status).toBe(400);
    expect(
      (
        await h.json('/api/wakeups', 'POST', {
          entityId,
          at: '2026-12-18 18:00',
          prompt: '甲',
          by: 'agent',
        })
      ).status,
    ).toBe(400);

    const { body } = await create(h, entityId, '2026-12-18 18:00');
    expect((await h.json(`/api/wakeups/${body.id}`, 'PATCH', {})).status).toBe(400);
    expect(await refused(h.json('/api/wakeups/wku_missing', 'PATCH', { prompt: '甲' }))).toEqual([
      404,
      '没有 wku_missing。',
    ]);
    expect(await refused(h.json('/api/wakeups/wku_missing/cancel', 'POST'))).toEqual([
      404,
      '没有 wku_missing。',
    ]);
    for (const query of [
      'limit=0',
      'limit=201',
      'limit=1.5',
      'cursor=abc',
      'status=done',
      'kind=wakeup',
      'limit=2&limit=3',
    ]) {
      expect((await h.request(`/api/wakeups?${query}`)).status, query).toBe(400);
    }
  });

  it('pages by fire time and id, listing rows with the same time exactly once', async () => {
    const h = await serve();
    const entityId = addEntity(h);
    const other = addEntity(h, 'G_2');
    const ids: string[] = [];
    for (const prompt of ['甲', '乙', '丙']) {
      ids.push((await create(h, entityId, '2026-12-18 18:00', prompt)).body.id);
    }
    const later = (await create(h, entityId, '2026-12-18 19:00', '丁')).body.id;
    const elsewhere = (await create(h, other, '2026-12-18 20:00', '戊')).body.id;
    await h.json(`/api/wakeups/${ids[0]}/cancel`, 'POST');

    type Page = { wakeups: WakeupDto[]; nextCursor: string | null };
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const res = await h.json<Page>(`/api/wakeups?entityId=${entityId}&limit=2${query}`);
      expect(res.status).toBe(200);
      pages.push(res.body);
      cursor = res.body.nextCursor;
    } while (cursor !== null);

    const sameTime = [...ids].sort().reverse();
    expect(pages.map((p) => p.wakeups.map((w) => w.id))).toEqual([
      [later, sameTime[0]],
      [sameTime[1], sameTime[2]],
    ]);
    expect(pages[0]?.nextCursor).toBe(`${Date.parse('2026-12-18T10:00:00Z')}:${sameTime[0]}`);

    const all = await h.json<Page>('/api/wakeups');
    expect(all.body.wakeups.map((w) => w.id)).toEqual([elsewhere, later, ...sameTime]);
    expect(all.body.nextCursor).toBeNull();
    const cancelled = await h.json<Page>('/api/wakeups?status=cancelled');
    expect(cancelled.body.wakeups.map((w) => w.id)).toEqual([ids[0]]);
  });
});
