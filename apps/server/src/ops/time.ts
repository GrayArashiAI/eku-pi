import { formatLocalDateTime, parseLocalDateTime } from '../util/zoned-time.js';

/** `2026-12-30T20:15` in the time zone of the app: every time in an answer, and in a query. */
export function opsTime(at: number, timeZone: string): string {
  return formatLocalDateTime(at, timeZone).replace(' ', 'T');
}

/** null for a text that is no such time. */
export function parseOpsTime(text: string, timeZone: string): number | null {
  const parsed = parseLocalDateTime(text.replace('T', ' '), timeZone);
  return parsed.ok ? parsed.at : null;
}
