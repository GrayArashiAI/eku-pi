import type { OverviewBucket, OverviewStats, TriggerType } from '@eku-pi/shared';
import { formatCost, formatDuration, formatRatio } from '../format.js';

/** What the chart can show, one at a time. */
export type OverviewMetric = 'messages' | 'tokens' | 'cost' | 'turnTime';

/** `rest` is the grey part of a column that the other parts are read against. */
export type SeriesTone = 'rest' | 'accent' | 'contrast';

export interface ChartSeries {
  label: string;
  tone: SeriesTone;
}

export interface ChartColumn {
  key: number;
  /** The time it stands for. */
  title: string;
  /** What stands under the axis, on some of the columns. */
  tick: string | null;
  /** A value per series, from the axis up. */
  values: number[];
  /** All that is known about it: the series first, then what the column does not show. */
  rows: Array<{ label: string; value: string; tone?: SeriesTone }>;
}

export interface ChartData {
  series: ChartSeries[];
  columns: ChartColumn[];
  formatAxis: (value: number, step: number) => string;
  /** Only full steps make sense on the axis. */
  whole: boolean;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatRelTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/** The marks of an axis from 0 to at least `max`, in steps that read easily. */
export function axisTicks(max: number, whole: boolean): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const factor = [1, 2, 5, 10].find((f) => f * power >= rough) ?? 10;
  const step = whole ? Math.max(1, factor * power) : factor * power;
  const count = Math.ceil(max / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

interface LocalTime {
  /** 12-24 */
  day: string;
  weekday: string;
  hour: number;
}

function localTimes(timeZone: string): (at: number) => LocalTime {
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
    return {
      day: `${parts.month}-${parts.day}`,
      weekday: parts.weekday ?? '',
      hour: Number(parts.hour),
    };
  };
}

const clock = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

/** When each column is, and which ones carry a mark under the axis. */
function columnTimes(stats: OverviewStats): Array<{ title: string; tick: string | null }> {
  const local = localTimes(stats.timeZone);
  return stats.buckets.map((bucket, i) => {
    const start = local(bucket.from);
    const date = `${start.day} ${start.weekday}`;
    if (stats.range === '30d') {
      return { title: date, tick: (stats.buckets.length - 1 - i) % 5 === 0 ? start.day : null };
    }
    const next = stats.buckets[i + 1];
    const end = next ? `–${clock(local(next.from).hour || 24)}` : ' 至今';
    return {
      title: `${date} ${clock(start.hour)}${end}`,
      tick:
        stats.range === '24h'
          ? start.hour % 3 === 0
            ? clock(start.hour)
            : null
          : start.hour === 0
            ? start.day
            : null,
    };
  });
}

const trimmed = (text: string) => text.replace(/\.?0+(?=[kM]$)/, '');

const METRICS: Record<
  OverviewMetric,
  Omit<ChartData, 'columns'> & {
    column: (b: OverviewBucket) => { values: number[]; texts: string[]; more?: [string, string][] };
  }
> = {
  messages: {
    series: [
      { label: '收到', tone: 'rest' },
      { label: '发出', tone: 'accent' },
    ],
    whole: true,
    formatAxis: (n) => n.toLocaleString('en-US'),
    column: (b) => ({
      values: [b.received, b.sent],
      texts: [`${b.received} 条`, `${b.sent} 条`],
    }),
  },
  tokens: {
    series: [
      { label: '缓存命中', tone: 'rest' },
      { label: '其他输入', tone: 'accent' },
      { label: '输出', tone: 'contrast' },
    ],
    whole: true,
    formatAxis: (n) => trimmed(formatTokens(n)),
    column: (b) => {
      const values = [b.cachedInputTokens, b.inputTokens - b.cachedInputTokens, b.outputTokens];
      return { values, texts: values.map(formatTokens) };
    },
  },
  cost: {
    series: [{ label: '估算费用', tone: 'accent' }],
    whole: false,
    formatAxis: (usd, step) =>
      usd === 0 ? '$0' : `$${usd.toFixed(Math.max(2, -Math.floor(Math.log10(step))))}`,
    column: (b) => ({ values: [b.costUsd], texts: [formatCost(b.costUsd)] }),
  },
  turnTime: {
    series: [{ label: '耗时中位数', tone: 'accent' }],
    whole: false,
    formatAxis: (s) => `${s} 秒`,
    column: (b) => ({
      values: [(b.medianTurnMs ?? 0) / 1000],
      texts: [b.medianTurnMs === null ? '—' : formatDuration(b.medianTurnMs)],
      more: [['回复', `${b.turns} 轮`]],
    }),
  },
};

export function chartOf(stats: OverviewStats, metric: OverviewMetric): ChartData {
  const { column, ...rest } = METRICS[metric];
  const times = columnTimes(stats);
  return {
    ...rest,
    columns: stats.buckets.map((bucket, i) => {
      const { values, texts, more = [] } = column(bucket);
      return {
        key: bucket.from,
        title: times[i]?.title ?? '',
        tick: times[i]?.tick ?? null,
        values,
        rows: [
          ...rest.series.map((s, k) => ({ label: s.label, tone: s.tone, value: texts[k] ?? '' })),
          ...more.map(([label, value]) => ({ label, value })),
        ],
      };
    }),
  };
}

const HOUR_MS = 60 * 60 * 1000;

/** What the window holds per hour or per day, from the first column with anything in it. */
function average(
  { range, buckets, now }: OverviewStats,
  amountOf: (bucket: OverviewBucket) => number,
  format: (value: number) => string,
): string {
  const values = buckets.map(amountOf);
  const first = buckets[values.findIndex((v) => v > 0)];
  if (!first) return '';
  const [unit, name] = range === '24h' ? [HOUR_MS, '小时'] : [24 * HOUR_MS, '天'];
  const units = Math.max(1, (now - first.from) / unit);
  return `平均每${name} ${format(values.reduce((a, b) => a + b, 0) / units)}`;
}

const grouped = (n: number) => n.toLocaleString('en-US');

/**
 * How much of the conversations' input the caches served. The other uses would only blur it: their
 * prompts have little in common from one request to the next, and some of their models have no cache.
 */
export function mainCacheRatio(roles: OverviewStats['roles']): string {
  const main = roles.find((r) => r.role === 'main');
  return formatRatio(main?.cachedInputTokens ?? 0, main?.inputTokens ?? 0);
}

export interface Headline {
  metric: OverviewMetric;
  label: string;
  /** The figure as a sentence, and what explains it. */
  title: string;
  detail: string;
  /** Stands under the chart. */
  note: string;
}

/** The figure of each metric over the whole window. */
export function headlines(stats: OverviewStats): Headline[] {
  const sum = (key: 'received' | 'sent' | 'costUsd') =>
    stats.buckets.reduce((n, b) => n + b[key], 0);
  const received = sum('received');
  const sent = sum('sent');
  const cost = formatCost(sum('costUsd'));
  const tokens = formatTokens(stats.roles.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0));
  const mainCost = stats.roles.find((r) => r.role === 'main')?.costUsd ?? 0;
  const { count, medianMs, p90Ms } = stats.turns;
  return [
    {
      metric: 'messages',
      label: '消息',
      title: `发出 ${grouped(sent)} 条消息`,
      detail: `收到 ${grouped(received)} 条`,
      note: average(
        stats,
        (b) => b.received + b.sent,
        (n) => `${n < 10 ? n.toFixed(1) : grouped(Math.round(n))} 条`,
      ),
    },
    {
      metric: 'tokens',
      label: 'Token 用量',
      title: `用了 ${tokens} Token`,
      detail: `主对话缓存命中 ${mainCacheRatio(stats.roles)}`,
      note: average(
        stats,
        (b) => b.inputTokens + b.outputTokens,
        (n) => formatTokens(Math.round(n)),
      ),
    },
    {
      metric: 'cost',
      label: '估算费用',
      title: `费用约 ${cost}`,
      detail: `主对话 ${formatCost(mainCost)}`,
      note: average(stats, (b) => b.costUsd, formatCost),
    },
    {
      metric: 'turnTime',
      label: '回复耗时',
      title: medianMs === null ? '还没有回复' : `回复耗时 ${formatDuration(medianMs)}`,
      detail: `${grouped(count)} 轮回复的中位数`,
      note: p90Ms === null ? '' : `90% 在 ${formatDuration(p90Ms)}内`,
    },
  ];
}

export function medianOf(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const [low, high] = [sorted[Math.ceil(mid) - 1], sorted[Math.floor(mid)]];
  return low === undefined || high === undefined ? null : (low + high) / 2;
}

/**
 * How high each value stands in a strip of bars, from 0 to 1. The median stands half way up, so
 * one that took much longer fills its bar instead of flattening the others.
 */
export function barHeights(values: readonly number[]): number[] {
  const top = (medianOf(values) ?? 0) * 2;
  return values.map((v) => (top > 0 ? Math.min(1, Math.max(0.06, v / top)) : 0));
}

const TRIGGER_ORDER: TriggerType[] = ['addressed', 'follow', 'chime', 'wakeup', 'owner'];

/** The reasons that started a turn. */
export function triggerRows(
  triggers: OverviewStats['triggers'],
): Array<{ trigger: TriggerType; count: number }> {
  return TRIGGER_ORDER.flatMap((trigger) => {
    const count = triggers[trigger] ?? 0;
    return count === 0 ? [] : [{ trigger, count }];
  });
}
