import { expect, it } from 'vitest';
import { formatLocalDateTime } from '../util/zoned-time.js';
import { bucketStarts } from './buckets.js';

const local = (starts: number[], timeZone: string) =>
  starts.map((at) => formatLocalDateTime(at, timeZone));

it('ends the day with the hour that is running', () => {
  const now = Date.parse('2026-12-23T15:20:00Z');
  const starts = local(bucketStarts('24h', now, 'Asia/Tokyo'), 'Asia/Tokyo');
  expect(starts).toHaveLength(24);
  expect(starts[0]).toBe('2026-12-23 01:00');
  expect(starts.at(-1)).toBe('2026-12-24 00:00');
});

it('cuts the week at six-hour marks and the month at midnight of the zone', () => {
  const now = Date.parse('2026-12-23T15:20:00Z');
  const week = local(bucketStarts('7d', now, 'Asia/Kolkata'), 'Asia/Kolkata');
  expect(week).toHaveLength(28);
  expect(week.slice(-3)).toEqual(['2026-12-23 06:00', '2026-12-23 12:00', '2026-12-23 18:00']);
  const month = local(bucketStarts('30d', now, 'Asia/Tokyo'), 'Asia/Tokyo');
  expect(month).toHaveLength(30);
  expect(month[0]).toBe('2026-11-25 00:00');
  expect(month.at(-1)).toBe('2026-12-24 00:00');
});

it('keeps days whole when the clocks change', () => {
  const now = Date.parse('2026-03-09T16:00:00Z');
  const starts = bucketStarts('30d', now, 'America/New_York');
  const hours = starts.slice(1).map((at, i) => (at - (starts[i] ?? 0)) / 3_600_000);
  expect(hours.at(-1)).toBe(23);
  expect(local(starts, 'America/New_York').every((at) => at.endsWith('00:00'))).toBe(true);
  // 02:00 did not exist on that day.
  const day = local(
    bucketStarts('24h', Date.parse('2026-03-08T12:00:00Z'), 'America/New_York'),
    'America/New_York',
  );
  expect(day).toHaveLength(24);
  expect(day).not.toContain('2026-03-08 02:00');
});
