import { formatAbsoluteTimestamp } from '@eku-pi/shared';

const DAY_MS = 86_400_000;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

/** 'YYYY-MM-DD HH:mm' of the instant in `timeZone`, the form chat timestamps use. */
export function formatLocalDateTime(at: number, timeZone: string): string {
  return formatAbsoluteTimestamp(new Date(at), timeZone);
}

/** Minutes the zone's wall clock is ahead of UTC at `at`. */
function offsetMinutesAt(at: number, timeZone: string): number {
  const m = LOCAL_DATE_TIME.exec(formatLocalDateTime(at, timeZone));
  if (!m) throw new Error(`Unexpected local time format in ${timeZone}`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return Math.round((wall - Math.floor(at / 60_000) * 60_000) / 60_000);
}

/**
 * 'YYYY-MM-DD HH:mm' in `timeZone` → epoch ms. A time a DST fold shows twice resolves to the
 * earlier instant; a time a DST gap skips is 'nonexistent'. Anything but a real calendar date and
 * a 24-hour time in exactly that form is 'format'.
 */
export function parseLocalDateTime(
  text: string,
  timeZone: string,
): { ok: true; at: number } | { ok: false; error: 'format' | 'nonexistent' } {
  const m = LOCAL_DATE_TIME.exec(text);
  if (!m) return { ok: false, error: 'format' };
  const [year, month, day, hour, minute] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  // Four-digit years only, with a year to spare at each end, so every instant probed below
  // (a day either side, in any zone offset) still formats with four digits.
  if (year < 1001 || year > 9997) return { ok: false, error: 'format' };
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wall);
  // Date.UTC rolls over (02-30 → 03-02, 24:00 → next day); a rolled-over value was not a date.
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute
  ) {
    return { ok: false, error: 'format' };
  }
  // Every offset the zone uses within a day of the wall time; a transition that makes the time
  // ambiguous or skipped lies inside that window.
  const offsets = new Set(
    [wall - DAY_MS, wall, wall + DAY_MS].map((t) => offsetMinutesAt(t, timeZone)),
  );
  const matches = [...offsets]
    .map((offset) => wall - offset * 60_000)
    .filter((at) => formatLocalDateTime(at, timeZone) === text)
    .sort((a, b) => a - b);
  const at = matches[0];
  return at === undefined ? { ok: false, error: 'nonexistent' } : { ok: true, at };
}

/**
 * The first instant of the local calendar day that `at` falls on in `timeZone`. Where a DST gap
 * swallows midnight, the day starts at the first wall minute after the gap.
 */
export function startOfLocalDay(at: number, timeZone: string): number {
  const date = formatLocalDateTime(at, timeZone).slice(0, 10);
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    const hh = String(Math.floor(minute / 60)).padStart(2, '0');
    const mm = String(minute % 60).padStart(2, '0');
    const parsed = parseLocalDateTime(`${date} ${hh}:${mm}`, timeZone);
    if (parsed.ok) return parsed.at;
  }
  throw new Error(`No wall time of ${date} exists in ${timeZone}`);
}
