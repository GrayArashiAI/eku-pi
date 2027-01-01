import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../api/client.js';
import type { AlertRow, AlertsResponse } from '../api/responses.js';
import { Button, LinkButton } from '../components/ui/button.js';
import { Fact, Facts, Frame, PageHeader } from '../components/ui/page.js';
import { Dot, EmptyState, InlineBanner, SkeletonRows } from '../components/ui/status.js';
import { formatNotificationCategory, severityMark } from './alert-categories.js';
import { formatShortDateTime } from './format.js';
import { ReleaseLink } from './updates.js';

function safePrettyDetail(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function AlertDetail({ alert }: { alert: AlertRow }) {
  const hasDetail = Boolean(alert.detailJson && alert.detailJson !== '{}');
  return (
    <div className="mx-4 mb-3 sm:ml-10 p-3 space-y-3 rounded-[var(--radius-panel)] bg-[var(--color-inset)]">
      <Facts>
        <Fact label="时间">
          {new Date(alert.createdAt).toLocaleString('zh-CN')}
          {alert.count > 1 &&
            alert.lastAt !== null &&
            `，共 ${alert.count} 次，最近一次 ${new Date(alert.lastAt).toLocaleString('zh-CN')}`}
        </Fact>
        <Fact label="代码">{alert.code}</Fact>
        <Fact label="来源">{alert.source}</Fact>
      </Facts>
      {alert.code === 'UPDATE_AVAILABLE' ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] leading-5">
          <ReleaseLink version={(JSON.parse(alert.detailJson) as { version: string }).version} />
          <LinkButton href="#/settings/update">去更新</LinkButton>
        </div>
      ) : alert.code === 'SANDBOX_MEMORY_LOW' || alert.code === 'SANDBOX_VERSION' ? (
        <p className="text-[13px] leading-5">
          {(JSON.parse(alert.detailJson) as { fix: string }).fix}
        </p>
      ) : (
        hasDetail && (
          <pre className="font-mono text-[12px] leading-[18px] overflow-x-auto">
            {safePrettyDetail(alert.detailJson)}
          </pre>
        )
      )}
    </div>
  );
}

/** A line per notification; it opens for the technical side of it. */
function AlertList({
  alerts,
  onRead,
  busy = false,
}: {
  alerts: readonly AlertRow[];
  /** Given for the unread ones. */
  onRead?: (id: string) => void;
  busy?: boolean;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <ul className="divide-y divide-[var(--color-divider)]">
      {alerts.map((alert) => {
        const open = openId === alert.id;
        return (
          <li key={alert.id}>
            <div className="flex items-center gap-1 pr-2">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenId(open ? null : alert.id)}
                className="group flex-1 min-w-0 flex items-start gap-2.5 pl-4 pr-2 py-2.5 text-left cursor-pointer"
              >
                <span className="flex h-5 items-center">
                  <Dot {...severityMark(alert.severity)} />
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-[13px] leading-5 [overflow-wrap:anywhere] ${onRead ? 'font-medium' : ''}`}
                  >
                    {alert.title}
                  </span>
                  <span className="block text-[12px] leading-4 text-[var(--color-graphite)] tabular-nums">
                    {formatNotificationCategory(alert.code)}
                    {alert.count > 1 && ` · ${alert.count} 次`}
                    <span className="sm:hidden">
                      {' '}
                      · {formatShortDateTime(alert.lastAt ?? alert.createdAt)}
                    </span>
                  </span>
                </span>
                <span className="max-sm:hidden shrink-0 text-[13px] leading-5 text-[var(--color-graphite)] tabular-nums">
                  {formatShortDateTime(alert.lastAt ?? alert.createdAt)}
                </span>
                <ChevronRight
                  className={`w-4 h-4 my-0.5 shrink-0 text-[var(--color-faint)] group-hover:text-[var(--color-ink)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </button>
              {onRead && (
                <Button size="sm" disabled={busy} onClick={() => onRead(alert.id)}>
                  标记已读
                </Button>
              )}
            </div>
            {open && <AlertDetail alert={alert} />}
          </li>
        );
      })}
    </ul>
  );
}

export function AlertsPage() {
  const qc = useQueryClient();
  const alertsQ = useQuery({
    queryKey: ['alerts'],
    queryFn: () => apiFetch<AlertsResponse>('/api/alerts'),
  });
  const onSettled = () =>
    Promise.all(['alerts', 'overview'].map((key) => qc.invalidateQueries({ queryKey: [key] })));
  const readMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/alerts/${id}/ack`, { method: 'POST' }),
    onSettled,
  });
  const readAllMut = useMutation({
    // One that came after the page was loaded has not been seen, and stays unread.
    mutationFn: (seen: readonly AlertRow[]) =>
      apiFetch('/api/alerts/ack', {
        method: 'POST',
        body: JSON.stringify({ upTo: Math.max(...seen.map((a) => a.lastAt ?? a.createdAt)) }),
      }),
    onSettled,
  });
  const readError = readMut.error ?? readAllMut.error;
  const busy = readMut.isPending || readAllMut.isPending;
  const unread = alertsQ.data?.unread ?? [];
  const read = alertsQ.data?.read ?? [];

  return (
    <div className="page-stack">
      <PageHeader
        title="通知"
        description="记录连接异常、模型不可用、凭证缺失等提醒。标记已读后会移到下面。"
        actions={
          unread.length > 1 && (
            <Button disabled={busy} onClick={() => readAllMut.mutate(unread)}>
              全部标记已读
            </Button>
          )
        }
      />

      {alertsQ.isError && (
        <InlineBanner tone="destructive" title="通知加载失败" detail={alertsQ.error.message} />
      )}
      {readError && (
        <InlineBanner tone="destructive" title="标记已读失败" detail={readError.message} />
      )}

      {alertsQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : (
        alertsQ.data && (
          <>
            {unread.length > 0 ? (
              <Frame title="未读" count={unread.length} body="list">
                <AlertList alerts={unread} onRead={readMut.mutate} busy={busy} />
              </Frame>
            ) : (
              <Frame title="未读">
                <EmptyState title="没有未读通知" />
              </Frame>
            )}
            {read.length > 0 && (
              <Frame title="已读" body="list">
                <AlertList alerts={read} />
              </Frame>
            )}
          </>
        )
      )}
    </div>
  );
}
