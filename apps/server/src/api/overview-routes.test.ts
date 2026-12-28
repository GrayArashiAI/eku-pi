import type { OverviewStats } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { newId } from '../db/ids.js';
import { usageLedger } from '../db/schema.js';
import {
  addGroupEntity,
  FAKE_PROVIDER,
  loggedIn,
  mentionBot,
  seedChat,
  sendCall,
} from '../test-harness/api-fixture.js';
import { createFakeLLMProvider } from '../test-harness/fake-llm.js';

describe('overview', () => {
  it('sums every usage row of each window, however many judgment rows came after', async () => {
    const h = await loggedIn();
    const now = h.clock.now();
    const row = (role: string, ageMs: number, inputTokens: number, costUsd: number) => ({
      id: newId('usg'),
      role,
      modelId: 'm1',
      inputTokens,
      outputTokens: role === 'main' ? 10 : 0,
      estimatedCostUsd: costUsd,
      createdAt: now - ageMs,
    });
    const hour = 60 * 60 * 1000;
    h.handle.db
      .insert(usageLedger)
      .values([
        row('main', 3 * 24 * hour, 1000, 0.5),
        row('main', 2 * hour, 500, 0.25),
        row('main', 8 * 24 * hour, 9999, 9),
      ])
      .run();
    h.handle.db
      .insert(usageLedger)
      .values(Array.from({ length: 2500 }, (_, i) => row('decision', 1000 + i, 100, 0.00001)))
      .run();

    const read = async (range: string) =>
      (await h.json<OverviewStats>(`/api/overview/stats?range=${range}`)).body;
    const day = await read('24h');
    expect(day.roles).toEqual([
      expect.objectContaining({ role: 'decision', calls: 2500, inputTokens: 250_000 }),
      expect.objectContaining({ role: 'main', calls: 1, inputTokens: 500, costUsd: 0.25 }),
    ]);
    expect(day.roles[0]?.costUsd).toBeCloseTo(0.025, 10);
    const week = await read('7d');
    expect(week.roles[1]).toMatchObject({ role: 'main', calls: 2, inputTokens: 1500 });
    // The columns hold the same rows as the totals.
    const sum = (key: 'inputTokens' | 'outputTokens' | 'turns') =>
      week.buckets.reduce((n, b) => n + b[key], 0);
    expect([sum('inputTokens'), sum('outputTokens'), sum('turns')]).toEqual([251_500, 20, 2]);
    expect((await h.request('/api/overview/stats?range=1y')).status).toBe(400);
  });

  it('counts messages, turns and judgments, and quotes what was sent', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [sendCall('来了')],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);

    const { body: stats } = await h.json<OverviewStats>('/api/overview/stats?range=24h');
    expect(stats.chats).toEqual([
      expect.objectContaining({
        entityId,
        received: 2,
        sent: 1,
        lastMessageAt: expect.any(Number),
      }),
    ]);
    expect(stats.chats[0]?.activity.reduce((a, b) => a + b, 0)).toBe(3);
    expect(stats.buckets.reduce((n, b) => n + b.received + b.sent, 0)).toBe(3);
    expect(stats.turns.count).toBe(1);
    expect(stats.triggers).toEqual({ addressed: 1 });

    const recent = await h.json<{ turns: Array<{ sent: string[] }> }>('/api/overview/turns');
    expect(recent.body.turns.map((t) => t.sent)).toEqual([['来了']]);
  });
});

describe('alerts', () => {
  it('lists unread ones apart from read ones, and counts every unread one', async () => {
    const h = await loggedIn();
    const alertRepo = new AlertRepository(h.handle);
    const ids = Array.from({ length: 25 }, (_, i) =>
      alertRepo.record({
        code: 'BILIBILI_BLOCKED',
        severity: 'info',
        source: 't',
        title: `第 ${i} 条`,
        now: h.clock.now() + i,
      }),
    );
    const read = ids[3];
    expect((await h.json(`/api/alerts/${read}/ack`, 'POST')).status).toBe(200);

    type Lists = Record<'unread' | 'read', Array<{ id: string }>>;
    const lists = (await h.json<Lists>('/api/alerts')).body;
    const mine = (list: Array<{ id: string }>) =>
      list.map((a) => a.id).filter((id) => ids.includes(id));
    expect(mine(lists.read)).toEqual([read]);
    expect(mine(lists.unread)).toEqual(ids.filter((id) => id !== read).reverse());

    const overview = await h.json<{ counts: { unacknowledgedAlerts: number } }>('/api/overview');
    expect(overview.body.counts.unacknowledgedAlerts).toBe(lists.unread.length);
  });

  it('marks everything read that the page had shown, and nothing newer', async () => {
    const h = await loggedIn();
    const alerts = new AlertRepository(h.handle);
    const record = (title: string, now: number, again = false) =>
      alerts.record({
        code: again ? 'ENV_KEY_MISSING' : 'BILIBILI_BLOCKED',
        severity: 'info',
        source: 't',
        title,
        now,
        ...(again ? { countInto: 'any' } : {}),
      });
    const t = h.clock.now();
    record('旧的', t + 1);
    const again = record('又出现的', t + 2, true);
    record('看到的最后一条', t + 3);
    const newer = record('之后来的', t + 4);
    record('又出现的', t + 5, true);

    expect((await h.json('/api/alerts/ack', 'POST', { upTo: t + 3 })).status).toBe(200);
    const { unread } = (await h.json<{ unread: Array<{ id: string }> }>('/api/alerts')).body;
    expect(new Set(unread.map((a) => a.id))).toEqual(new Set([newer, again]));
    expect((await h.json('/api/alerts/ack', 'POST', {})).status).toBe(400);
  });
});
