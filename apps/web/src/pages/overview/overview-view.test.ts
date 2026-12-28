import type { ModelRole, OverviewBucket, OverviewStats } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  axisTicks,
  barHeights,
  chartOf,
  headlines,
  medianOf,
  triggerRows,
} from './overview-view.js';

const HOUR = 3_600_000;

function stats(over: Partial<OverviewStats>): OverviewStats {
  return {
    range: '24h',
    timeZone: 'Asia/Tokyo',
    now: 0,
    buckets: [],
    turns: { count: 0, medianMs: null, p90Ms: null },
    roles: [],
    triggers: {},
    chats: [],
    memories: { total: 0, added: 0 },
    media: { total: 0, added: 0 },
    stickers: { total: 0, packs: 0 },
    wakeups: { scheduled: 0, nextAt: null },
    ...over,
  };
}

const bucket = (from: number, over: Partial<OverviewBucket> = {}): OverviewBucket => ({
  from,
  received: 0,
  sent: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  turns: 0,
  medianTurnMs: null,
  ...over,
});

describe('the axis', () => {
  it('reaches the highest value in few round steps', () => {
    expect(axisTicks(63, true)).toEqual([0, 50, 100]);
    expect(axisTicks(60, true)).toEqual([0, 20, 40, 60]);
    expect(axisTicks(0.0224, false)).toEqual([0, 0.01, 0.02, 0.03]);
    expect(axisTicks(0, true)).toEqual([0, 1]);
  });

  it('does not split what is counted', () => {
    expect(axisTicks(2, true)).toEqual([0, 1, 2]);
  });
});

it('names the columns by the clock of the server’s zone', () => {
  const from = Date.parse('2026-12-23T14:00:00Z');
  const { columns } = chartOf(
    stats({ buckets: [bucket(from, { received: 3, sent: 1 }), bucket(from + HOUR)] }),
    'messages',
  );
  expect(columns.map((c) => [c.title, c.tick])).toEqual([
    ['12-23 周三 23:00–24:00', null],
    ['12-24 周四 00:00 至今', '00:00'],
  ]);
  expect(columns[0]?.values).toEqual([3, 1]);
  expect(columns[0]?.rows.map((r) => r.value)).toEqual(['3 条', '1 条']);
});

it('counts the cached part of a prompt once', () => {
  const data = chartOf(
    stats({
      buckets: [bucket(0, { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 })],
    }),
    'tokens',
  );
  expect(data.columns[0]?.values).toEqual([800, 200, 50]);
});

it('says so when nothing was answered yet', () => {
  expect(headlines(stats({})).at(-1)).toMatchObject({ title: '还没有回复' });
});

it('averages from when there was something, per hour of a day and per day otherwise', () => {
  const buckets = [bucket(0), bucket(HOUR, { received: 6 }), bucket(2 * HOUR, { sent: 3 })];
  const note = (range: '24h' | '7d') =>
    headlines(stats({ range, buckets, now: 3 * HOUR }))[0]?.note;
  expect(note('24h')).toBe('平均每小时 4.5 条');
  expect(note('7d')).toBe('平均每天 9.0 条');
});

it('takes the cache hits of the conversations alone, and all tokens', () => {
  const role = (role: ModelRole, inputTokens: number, cachedInputTokens: number) => ({
    role,
    calls: 1,
    inputTokens,
    cachedInputTokens,
    outputTokens: 100,
    costUsd: 0,
  });
  const tokens = (roles: OverviewStats['roles']) =>
    headlines(stats({ roles })).find((h) => h.metric === 'tokens');
  expect(tokens([role('decision', 4000, 0), role('main', 1000, 800)])).toMatchObject({
    title: '用了 5.2k Token',
    detail: '主对话缓存命中 80%',
  });
  expect(tokens([role('decision', 4000, 0)])).toMatchObject({ detail: '主对话缓存命中 —' });
});

it('writes every mark of the money axis with the same digits', () => {
  const { formatAxis } = chartOf(stats({}), 'cost');
  expect([0, 0.05, 0.1].map((n) => formatAxis(n, 0.05))).toEqual(['$0', '$0.05', '$0.10']);
  expect([0.002, 0.01].map((n) => formatAxis(n, 0.002))).toEqual(['$0.002', '$0.010']);
});

it('lists the reasons that started a turn, always in the same order', () => {
  expect(triggerRows({ wakeup: 5, chime: 2, addressed: 1 })).toEqual([
    { trigger: 'addressed', count: 1 },
    { trigger: 'chime', count: 2 },
    { trigger: 'wakeup', count: 5 },
  ]);
});

it('takes the middle of an odd number of values and between the two of an even one', () => {
  expect(medianOf([9, 1, 5])).toBe(5);
  expect(medianOf([1, 9, 3, 5])).toBe(4);
  expect(medianOf([])).toBeNull();
});

it('keeps the usual bars readable next to one that took very long', () => {
  expect(barHeights([10, 20, 30, 600, 1])).toEqual([0.25, 0.5, 0.75, 1, 0.06]);
  expect(barHeights([0, 0])).toEqual([0, 0]);
});
