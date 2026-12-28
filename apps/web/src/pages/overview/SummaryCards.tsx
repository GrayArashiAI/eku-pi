import type { OverviewStats } from '@eku-pi/shared';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Meter } from '../../components/ui/status.js';
import type { NavKey } from '../../nav.js';
import { formatCost, formatRatio } from '../format.js';
import { ROLE_LABELS } from '../model-groups/model-group-view.js';
import { triggerLabel } from '../turn-outcome.js';
import { formatTokens, mainCacheRatio, triggerRows } from './overview-view.js';

const CARD =
  'min-w-0 rounded-[var(--radius-panel)] bg-[var(--color-layer)] border border-[var(--color-hairline)]';

/** A card whose head leads to the page with the whole of it. */
function SummaryCard({
  title,
  description,
  onOpen,
  children,
}: {
  title: string;
  description: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <section className={`${CARD} flex flex-col`}>
      <button
        type="button"
        onClick={onOpen}
        className="group flex items-start justify-between gap-3 p-4 pb-5 text-left cursor-pointer rounded-t-[var(--radius-panel)]"
      >
        <span className="min-w-0">
          <span className="block text-[15px] leading-5 font-medium">{title}</span>
          <span className="block text-[13px] leading-5 text-[var(--color-graphite)] tabular-nums">
            {description}
          </span>
        </span>
        <ChevronRight
          className="w-4 h-4 my-0.5 shrink-0 text-[var(--color-faint)] group-hover:text-[var(--color-ink)] transition-colors"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>
      <div className="flex-1 flex flex-col px-4 pb-4">{children}</div>
    </section>
  );
}

const Nothing = ({ children }: { children: string }) => (
  <p className="py-6 text-center text-[13px] text-[var(--color-graphite)]">{children}</p>
);

/** Which work of the models the tokens went to. */
export function RolesCard({
  stats: { roles },
  onOpen,
}: {
  stats: OverviewStats;
  onOpen: () => void;
}) {
  const sum = (of: (role: OverviewStats['roles'][number]) => number) =>
    roles.reduce((n, r) => n + of(r), 0);
  const tokensOf = (r: OverviewStats['roles'][number]) => r.inputTokens + r.outputTokens;
  const tokens = sum(tokensOf);
  const facts: Array<[string, string]> = [
    ['请求', sum((r) => r.calls).toLocaleString('en-US')],
    ['主对话缓存命中', mainCacheRatio(roles)],
    ['估算费用', formatCost(sum((r) => r.costUsd))],
  ];
  return (
    <SummaryCard title="模型用量" description="各用途占的 Token" onOpen={onOpen}>
      {roles.length === 0 ? (
        <Nothing>这段时间没有用过模型</Nothing>
      ) : (
        <>
          <ul className="pb-3 divide-y divide-[var(--color-hairline)] border-t border-[var(--color-hairline)]">
            {roles.map((r) => (
              <li key={r.role} className="flex items-center gap-3 h-10 text-[13px]">
                <span className="flex-1 min-w-0 truncate font-medium">{ROLE_LABELS[r.role]}</span>
                <span className="tabular-nums text-[var(--color-graphite)]">
                  {tokensOf(r) > 0 ? formatTokens(tokensOf(r)) : `${r.calls} 次`}
                </span>
                <span className="w-11 text-right tabular-nums font-medium">
                  {formatShare(tokensOf(r), tokens)}
                </span>
              </li>
            ))}
          </ul>
          <dl className="mt-auto p-3 space-y-1.5 rounded-[var(--radius-panel)] bg-[var(--color-inset)] border border-[var(--color-hairline)] text-[13px]">
            {facts.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="text-[var(--color-graphite)]">{label}</dt>
                <dd className="font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </SummaryCard>
  );
}

/** Keeps a small share apart from none. */
function formatShare(part: number, whole: number): string {
  if (part === 0) return '—';
  return part / whole < 0.005 ? '<1%' : formatRatio(part, whole);
}

/** Why the turns started. */
export function TriggersCard({ stats, onOpen }: { stats: OverviewStats; onOpen: () => void }) {
  const rows = triggerRows(stats.triggers);
  const all = rows.reduce((n, r) => n + r.count, 0);
  return (
    <SummaryCard title="回复原因" description="每种原因回复了多少次" onOpen={onOpen}>
      {rows.length === 0 ? (
        <Nothing>这段时间没有回复过</Nothing>
      ) : (
        <ul className="divide-y divide-[var(--color-hairline)] border-t border-[var(--color-hairline)]">
          {rows.map((r) => (
            <li key={r.trigger} className="py-3 last:pb-1">
              <p className="flex justify-between gap-3 pb-2 text-[13px]">
                <span className="font-medium">{triggerLabel(r.trigger)}</span>
                <span className="tabular-nums text-[var(--color-graphite)]">
                  {r.count.toLocaleString('en-US')} · {formatShare(r.count, all)}
                </span>
              </p>
              <Meter share={r.count / all} />
            </li>
          ))}
        </ul>
      )}
    </SummaryCard>
  );
}

/** What has gathered over time, each with the way to its page. */
export function KeptCards({
  stats: { memories, media, stickers, wakeups, now, timeZone },
  onNavigate,
}: {
  stats: OverviewStats;
  onNavigate: (tab: NavKey) => void;
}) {
  const nextWakeup =
    wakeups.nextAt === null
      ? '没有待唤醒的'
      : wakeups.nextAt <= now
        ? '马上唤醒'
        : `下次 ${new Intl.DateTimeFormat('zh-CN', {
            timeZone,
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).format(wakeups.nextAt)}`;
  const added = (n: number, unit: string) =>
    n > 0 ? `新增 ${n.toLocaleString('en-US')} ${unit}` : '没有新增';
  const cells: Array<{ page: NavKey; label: string; value: number; detail: string }> = [
    {
      page: 'memories',
      label: '记忆',
      value: memories.total,
      detail: added(memories.added, '条'),
    },
    { page: 'media', label: '媒体库', value: media.total, detail: added(media.added, '个') },
    {
      page: 'stickers',
      label: '表情',
      value: stickers.total,
      detail: `${stickers.packs} 个表情包`,
    },
    { page: 'wakeups', label: '定时唤醒', value: wakeups.scheduled, detail: nextWakeup },
  ];
  return (
    <ul className="grid grid-cols-2 sm:grid-cols-4 gap-3">
      {cells.map((cell) => (
        <li key={cell.page} className="contents">
          <button
            type="button"
            onClick={() => onNavigate(cell.page)}
            className={`${CARD} px-4 py-3 text-left cursor-pointer transition-colors hover:bg-[var(--color-inset)]`}
          >
            <span className="block text-[12px] text-[var(--color-graphite)]">{cell.label}</span>
            <span className="block pt-0.5 text-[20px] leading-7 font-medium tracking-[-0.02em]">
              {cell.value.toLocaleString('en-US')}
            </span>
            <span className="block text-[12px] leading-[18px] text-[var(--color-graphite)] tabular-nums truncate">
              {cell.detail}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
