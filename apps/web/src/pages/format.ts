export function formatDuration(ms: number): string {
  if (ms < 100) return `${ms} 毫秒`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${Number((bytes / 1_000_000_000).toFixed(2))} GB`;
  if (bytes >= 1_000_000) return `${Number((bytes / 1_000_000).toFixed(2))} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

/** Two digits that say something: most of the amounts are far below a cent. */
export function formatCost(usd: number): string {
  if (usd === 0) return '$0';
  return `$${usd >= 1 ? usd.toFixed(2) : Number(usd.toPrecision(2))}`;
}

export function formatRatio(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(0)}%` : '—';
}

/** Goes behind the tokens it is about. */
export function formatSpeed(tokensPerSecond: number | null): string {
  if (tokensPerSecond === null) return '';
  const digits = tokensPerSecond < 10 ? 1 : 0;
  return `（${tokensPerSecond.toFixed(digits)} tok/s）`;
}

const shortDateTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const day = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
const shortDay = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

/** For lists and logs, where the year is rarely in question. */
export function formatShortDateTime(at: number): string {
  return shortDateTime.format(at);
}

export function formatClock(at: number): string {
  return clock.format(at);
}

export function formatDay(at: number): string {
  return day.format(at);
}

export function formatShortDay(at: number): string {
  return shortDay.format(at);
}

/** Today's times as a clock without seconds, older ones as a date. */
export function formatListTime(at: number, now: number): string {
  return formatDay(at) === formatDay(now) ? formatClock(at).slice(0, 5) : formatShortDay(at);
}
