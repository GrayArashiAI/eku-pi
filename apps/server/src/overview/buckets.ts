import type { OverviewRange } from '@eku-pi/shared';
import { formatLocalDateTime, parseLocalDateTime } from '../util/zoned-time.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const COLUMNS: Record<OverviewRange, { count: number; everyHours: number }> = {
  '24h': { count: 24, everyHours: 1 },
  '7d': { count: 28, everyHours: 6 },
  '30d': { count: 30, everyHours: 24 },
};

/** A time that a DST change skips is the instant the clocks go on at. */
function instantOf(date: string, hour: number, timeZone: string): number {
  for (let h = hour; h < 24; h++) {
    const parsed = parseLocalDateTime(`${date} ${String(h).padStart(2, '0')}:00`, timeZone);
    if (parsed.ok) return parsed.at;
  }
  throw new Error(`${date} has no hour from ${hour} on in ${timeZone}`);
}

/**
 * Where the columns of a chart begin, oldest first: at full hours or at midnight of the zone's own
 * clock, the last one being the hour or day of `now`.
 */
export function bucketStarts(range: OverviewRange, now: number, timeZone: string): number[] {
  const { count, everyHours } = COLUMNS[range];
  const today = Date.parse(`${formatLocalDateTime(now, timeZone).slice(0, 10)}T00:00:00Z`);
  const days = Math.ceil((count * everyHours) / 24);
  const starts = new Set<number>();
  for (let back = days; back >= 0; back--) {
    const date = new Date(today - back * DAY_MS).toISOString().slice(0, 10);
    for (let hour = 0; hour < 24; hour += everyHours) {
      starts.add(instantOf(date, hour, timeZone));
    }
  }
  return [...starts].filter((at) => at <= now).slice(-count);
}
