import type { OverviewRange, OverviewStats } from '@eku-pi/shared';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, type ReactNode, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type {
  AccountRow,
  EntityRow,
  ModelGroupRow,
  OverviewResponse,
  RecentTurn,
} from '../../api/responses.js';
import { Avatar, accountAvatar } from '../../components/Avatar.js';
import { Button, RefreshButton } from '../../components/ui/button.js';
import { PageHeader } from '../../components/ui/page.js';
import { InlineBanner, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import type { NavKey } from '../../nav.js';
import { accountStatus } from '../accounts/account-status.js';
import { BarChart } from './BarChart.js';
import { ChatsFrame } from './ChatsFrame.js';
import { RecentTurns, UnreadAlerts } from './OverviewAside.js';
import { chartOf, headlines, type OverviewMetric } from './overview-view.js';
import { SetupSteps } from './SetupSteps.js';
import { KeptCards, RolesCard, TriggersCard } from './SummaryCards.js';

const RANGES: Array<{ value: OverviewRange; label: string }> = [
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
];

const METRICS: Array<{ value: OverviewMetric; label: string }> = [
  { value: 'messages', label: '消息' },
  { value: 'tokens', label: 'Token' },
  { value: 'cost', label: '费用' },
  { value: 'turnTime', label: '耗时' },
];

const ALERT_ROWS = 5;

export function OverviewPage({
  onNavigate,
}: {
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const qc = useQueryClient();
  const [range, setRange] = useState<OverviewRange>('24h');
  const [metric, setMetric] = useState<OverviewMetric>('messages');

  const overviewQ = useQuery({
    queryKey: ['overview'],
    queryFn: () => apiFetch<OverviewResponse>('/api/overview'),
    refetchInterval: 15_000,
  });
  const statsQ = useQuery({
    queryKey: ['overview', 'stats', range],
    queryFn: () => apiFetch<OverviewStats>(`/api/overview/stats?range=${range}`),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const turnsQ = useQuery({
    queryKey: ['overview', 'turns'],
    queryFn: () => apiFetch<{ turns: RecentTurn[] }>('/api/overview/turns'),
    refetchInterval: 15_000,
  });
  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
    refetchInterval: 15_000,
  });

  const data = overviewQ.data;
  const stats = statsQ.data;
  const entities = entitiesQ.data?.entities;
  const accounts = accountsQ.data?.accounts ?? [];

  const names = new Map((entities ?? []).map((ent) => [ent.id, ent.targetLabel]));
  // A turn outlives its chat's connection.
  const chatName = (entityId: string | null) =>
    names.get(entityId ?? '') ?? (entities ? '已删除的对话' : '—');

  const error = overviewQ.error ?? statsQ.error ?? turnsQ.error ?? entitiesQ.error;
  const banner = error && (
    <InlineBanner tone="destructive" title="运行总览加载失败" detail={error.message} />
  );

  if (entities?.length === 0) {
    return (
      <div className="page-stack">
        <PageHeader title="运行总览" />
        {banner}
        <Setup overview={data} onNavigate={onNavigate} />
      </div>
    );
  }
  if (!stats || !entities || !data) {
    return (
      <div className="page-stack">
        <PageHeader title="运行总览" />
        {banner ?? <SkeletonRows rows={8} />}
      </div>
    );
  }

  const { accountsWithoutOwner } = data;
  const headline = headlines(stats).find((h) => h.metric === metric);
  const fetching = overviewQ.isFetching || statsQ.isFetching || turnsQ.isFetching;
  return (
    <div className="space-y-6">
      {banner}
      {accountsWithoutOwner.length > 0 && (
        <InlineBanner
          tone="warning"
          title={`机器人账号${accountsWithoutOwner.map((name) => `「${name}」`).join('')}还没有设置管理员，角色不知道谁是主人`}
          detail="先和机器人说句话，再到「用户与群组」里把自己设为管理员。"
          action={
            <Button size="sm" variant="outline" onClick={() => onNavigate('users-groups')}>
              去设置
            </Button>
          }
        />
      )}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_336px] gap-x-12 gap-y-11 items-start">
        <div className="min-w-0 space-y-11">
          <div>
            <header className="relative flex flex-wrap items-start justify-between gap-x-6 gap-y-3 pb-5">
              <div className="min-w-0 max-sm:pr-12">
                <h1 className="text-[21px] leading-7 font-medium tracking-[-0.01em]">
                  {headline?.title}
                </h1>
                <p className="flex flex-wrap items-center gap-x-1.5 text-[13px] leading-5 text-[var(--color-graphite)] tabular-nums">
                  {headline?.detail}
                  {accounts.map((account) => (
                    <Fragment key={account.id}>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1.5">
                        <Avatar src={accountAvatar(account.id)} name={account.name} size={16} />
                        {account.name}
                        <StatusDot {...accountStatus(account.status)} />
                      </span>
                    </Fragment>
                  ))}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 max-w-full">
                <SegmentedToggle
                  ariaLabel="图表显示"
                  value={metric}
                  options={METRICS}
                  onChange={setMetric}
                />
                <SegmentedToggle
                  ariaLabel="统计范围"
                  value={range}
                  options={RANGES}
                  onChange={setRange}
                />
                <div className="max-sm:absolute max-sm:top-0 max-sm:right-0">
                  <RefreshButton
                    busy={fetching}
                    onClick={() => void qc.invalidateQueries({ queryKey: ['overview'] })}
                  />
                </div>
              </div>
            </header>
            <Fading fades={statsQ.isPlaceholderData}>
              <BarChart
                label={`${headline?.label ?? ''}的变化`}
                data={chartOf(stats, metric)}
                note={headline?.note ?? ''}
              />
            </Fading>
          </div>
          <Fading fades={statsQ.isPlaceholderData}>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <RolesCard stats={stats} onOpen={() => onNavigate('model-groups')} />
              <TriggersCard stats={stats} onOpen={() => onNavigate('turns')} />
            </div>
            <div className="pt-3">
              <KeptCards stats={stats} onNavigate={onNavigate} />
            </div>
          </Fading>
          <ChatsFrame
            entities={entities}
            activity={new Map(stats.chats.map((chat) => [chat.entityId, chat]))}
            onNavigate={onNavigate}
          />
        </div>
        <aside className="min-w-0 space-y-11">
          {turnsQ.data ? (
            <RecentTurns turns={turnsQ.data.turns} chatName={chatName} onNavigate={onNavigate} />
          ) : (
            !turnsQ.isError && <SkeletonRows rows={6} />
          )}
          {data.recentAlerts.length > 0 && (
            <UnreadAlerts
              alerts={data.recentAlerts.slice(0, ALERT_ROWS)}
              count={data.counts.unacknowledgedAlerts}
              onOpen={() => onNavigate('alerts')}
            />
          )}
        </aside>
      </div>
    </div>
  );
}

/** Paler while the figures of another range are on their way. */
function Fading({ fades, children }: { fades: boolean; children: ReactNode }) {
  return <div className={`transition-opacity ${fades ? 'opacity-60' : ''}`}>{children}</div>;
}

/** The steps to the first chat, with what is done of them. */
function Setup({
  overview,
  onNavigate,
}: {
  overview: OverviewResponse | undefined;
  onNavigate: (tab: NavKey) => void;
}) {
  const modelGroupsQ = useQuery({
    queryKey: ['model-groups'],
    queryFn: () => apiFetch<{ modelGroups: ModelGroupRow[] }>('/api/model-groups'),
  });
  return (
    <SetupSteps
      counts={{
        providers: overview?.counts.providers ?? 0,
        modelGroups: modelGroupsQ.data?.modelGroups.length ?? 0,
        personas: overview?.counts.personas ?? 0,
        accounts: overview?.counts.accounts ?? 0,
      }}
      onNavigate={onNavigate}
    />
  );
}
