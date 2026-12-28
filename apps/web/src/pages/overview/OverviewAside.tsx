import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { apiFetch } from '../../api/client.js';
import type { AlertRow, RecentTurn } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { Count } from '../../components/ui/page.js';
import { Dot, InlineBanner, StatusDot, Tag } from '../../components/ui/status.js';
import type { NavKey } from '../../nav.js';
import { formatNotificationCategory, severityMark } from '../alert-categories.js';
import { formatDuration } from '../format.js';
import { outcomeMeta, triggerLabel } from '../turn-outcome.js';
import { barHeights, formatRelTime, medianOf } from './overview-view.js';

function AsideSection({
  title,
  count,
  description,
  onOpen,
  children,
}: {
  title: string;
  count?: number;
  description?: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] leading-5 font-medium">
            {title}
            <Count value={count} />
          </h2>
          {description && (
            <p className="text-[13px] leading-5 text-[var(--color-graphite)] tabular-nums">
              {description}
            </p>
          )}
        </div>
        <Button size="sm" aria-label={`查看全部${title}`} onClick={onOpen}>
          查看全部
        </Button>
      </div>
      {children}
    </section>
  );
}

const ROWS = 6;

/** The last replies: how long each took, and what the newest ones said. */
export function RecentTurns({
  turns,
  chatName,
  onNavigate,
}: {
  /** The newest first. */
  turns: readonly RecentTurn[];
  chatName: (entityId: string | null) => string;
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const times = turns.map((t) => t.durationMs);
  const median = medianOf(times);
  const heights = barHeights(times);
  return (
    <AsideSection
      title="最近回复"
      description={
        median === null
          ? '还没有回复'
          : `最近 ${turns.length} 轮，耗时中位数 ${formatDuration(median)}`
      }
      onOpen={() => onNavigate('turns')}
    >
      {turns.length > 0 && (
        <>
          {/* The same turns can be reached from the list below and its page. */}
          <div aria-hidden="true" className="flex gap-1 h-8 mt-4">
            {turns
              .map((turn, i) => ({ turn, height: heights[i] ?? 0 }))
              .reverse()
              .map(({ turn, height }) => (
                <button
                  key={turn.id}
                  type="button"
                  tabIndex={-1}
                  title={`${chatName(turn.entityId)} · ${formatDuration(turn.durationMs)} · ${formatRelTime(turn.createdAt)}`}
                  onClick={() => onNavigate('turns', turn.id)}
                  className="group flex-1 max-w-2 flex flex-col gap-0.5 cursor-pointer"
                >
                  <span className="flex-1 rounded-[1px] bg-[var(--color-inset)] group-hover:bg-[var(--color-track)]" />
                  <span
                    className={`rounded-[1px] ${
                      outcomeMeta(turn).tone === 'destructive'
                        ? 'bg-[var(--color-destructive)]'
                        : 'bg-[var(--color-chart-rest)] group-hover:bg-[var(--color-contrast)]'
                    }`}
                    style={{ height: `${height * 100}%` }}
                  />
                </button>
              ))}
          </div>
          <ul className="mt-3 -mx-2">
            {turns.slice(0, ROWS).map((turn) => (
              <li key={turn.id}>
                <TurnRow
                  turn={turn}
                  chat={chatName(turn.entityId)}
                  onOpen={() => onNavigate('turns', turn.id)}
                />
              </li>
            ))}
          </ul>
        </>
      )}
    </AsideSection>
  );
}

function TurnRow({ turn, chat, onOpen }: { turn: RecentTurn; chat: string; onOpen: () => void }) {
  const outcome = outcomeMeta(turn);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="block w-full px-2 py-2 rounded-[var(--radius-control)] text-left cursor-pointer transition-colors hover:bg-[var(--color-veil)]"
    >
      <span className="flex items-center gap-2 min-w-0">
        <Tag>{triggerLabel(turn.triggerType)}</Tag>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{chat}</span>
        {outcome.tone !== 'success' && <StatusDot {...outcome} />}
        <span className="shrink-0 text-[12px] text-[var(--color-graphite)] tabular-nums">
          {formatRelTime(turn.createdAt)}
        </span>
      </span>
      <span
        className={`mt-0.5 line-clamp-2 text-[13px] leading-5 [overflow-wrap:anywhere] ${
          turn.sent.length > 0 ? 'text-[var(--color-graphite)]' : 'text-[var(--color-faint)]'
        }`}
      >
        {turn.sent.length > 0
          ? turn.sent.join(' ')
          : turn.triggerType === 'owner'
            ? '在后台回答'
            : '没有发送消息'}
      </span>
    </button>
  );
}

/** The unread notifications on one line of time. */
export function UnreadAlerts({
  alerts,
  count,
  onOpen,
}: {
  alerts: readonly AlertRow[];
  count: number;
  onOpen: () => void;
}) {
  const qc = useQueryClient();
  const readMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/alerts/${id}/ack`, { method: 'POST' }),
    onSettled: () =>
      Promise.all(['overview', 'alerts'].map((key) => qc.invalidateQueries({ queryKey: [key] }))),
  });
  return (
    <AsideSection title="未读通知" count={count} onOpen={onOpen}>
      {readMut.isError && (
        <div className="mt-3">
          <InlineBanner tone="destructive" title="标记已读失败" detail={readMut.error.message} />
        </div>
      )}
      <ol className="mt-4">
        {alerts.map((alert) => (
          <li key={alert.id} className="group/row relative flex gap-3 pb-5 last:pb-0">
            <span
              aria-hidden="true"
              className="absolute left-[7px] top-5 bottom-[-2px] w-px bg-[var(--color-hairline)] group-last/row:hidden"
            />
            <span className="flex size-4 my-0.5 shrink-0 items-center justify-center rounded-full bg-[var(--color-inset)]">
              <Dot {...severityMark(alert.severity)} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">
                {alert.title}
              </p>
              <p className="text-[12px] leading-[18px] text-[var(--color-graphite)] tabular-nums">
                {formatNotificationCategory(alert.code)} ·{' '}
                {formatRelTime(alert.lastAt ?? alert.createdAt)}
              </p>
            </div>
            <Button
              size="icon"
              variant="ghost"
              className="-mt-1"
              aria-label={`把「${alert.title}」标记已读`}
              title="标记已读"
              disabled={readMut.isPending}
              onClick={() => readMut.mutate(alert.id)}
            >
              <Check className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ol>
    </AsideSection>
  );
}
