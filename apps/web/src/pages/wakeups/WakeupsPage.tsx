import {
  formatAbsoluteTimestamp,
  type SettingsResponse,
  type WakeupDto,
  type WakeupStatus,
} from '@eku-pi/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { EntityRow, WakeupListResponse } from '../../api/responses.js';
import { DetailPane, useDetailPane } from '../../components/DetailPane.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button, RefreshButton } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { FilterSelect, type SelectOption } from '../../components/ui/select.js';
import { EmptyState, InlineBanner, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import type { NavKey } from '../../nav.js';
import { entityOptions } from '../entities/entity-view.js';
import { WakeupForm } from './WakeupForm.js';
import {
  STATUS_FILTER_ORDER,
  STATUS_META,
  wakeupListUrl,
  wakeupStatusText,
} from './wakeup-view.js';

const ALL = 'all';

const STATUS_OPTIONS: SelectOption[] = [
  { value: ALL, label: '全部状态' },
  ...STATUS_FILTER_ORDER.map((s) => ({ value: s, label: STATUS_META[s].label })),
];

function WakeupTable({
  rows,
  timeZone,
  entityLabel,
  onNavigate,
  onEdit,
  onCancel,
}: {
  rows: WakeupDto[];
  timeZone: string;
  entityLabel: (entityId: string) => string;
  onNavigate: (tab: NavKey, turnId?: string) => void;
  onEdit: (row: WakeupDto) => void;
  onCancel: (row: WakeupDto) => void;
}) {
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>提示</th>
          <th className="hidden md:table-cell">对话</th>
          <th className="hidden sm:table-cell">
            <span className="inline-flex items-center gap-1 align-middle">
              唤醒时间
              <HelpTip content={`按系统设置的时区 ${timeZone} 显示，和角色看到的一致。`} />
            </span>
          </th>
          <th>状态</th>
          <th>
            <span className="sr-only">操作</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const { turnId } = row;
          const scheduled = row.status === 'scheduled';
          const from =
            row.createdBy === 'agent'
              ? row.originNonOperator
                ? '角色定的，有群友参与'
                : '角色定的'
              : '管理员定的';
          return (
            <tr key={row.id}>
              <td className="w-full">
                <span className="block [overflow-wrap:anywhere]">{row.prompt}</span>
                <span className="block pt-0.5 text-[12px] leading-4 text-[var(--color-graphite)] tabular-nums">
                  {row.label} · {from}
                  <span className="max-sm:hidden">
                    {' '}
                    · 创建于 {formatAbsoluteTimestamp(new Date(row.createdAt), timeZone)}
                  </span>
                </span>
                <span className="md:hidden block text-[12px] leading-[18px] text-[var(--color-graphite)] tabular-nums">
                  {entityLabel(row.entityId)}
                  <span className="sm:hidden">
                    {' '}
                    · {formatAbsoluteTimestamp(new Date(row.fireAt), timeZone)}
                  </span>
                </span>
              </td>
              <td className="hidden md:table-cell">
                <span className="block max-w-40 truncate" title={entityLabel(row.entityId)}>
                  {entityLabel(row.entityId)}
                </span>
              </td>
              <td className="hidden sm:table-cell whitespace-nowrap tabular-nums">
                {formatAbsoluteTimestamp(new Date(row.fireAt), timeZone)}
              </td>
              <td>
                <StatusDot {...wakeupStatusText(row)} />
              </td>
              <td className="w-0 text-right">
                {(scheduled || turnId !== null) && (
                  <RowMenu
                    label={row.label}
                    items={[
                      scheduled && { label: '编辑', onSelect: () => onEdit(row) },
                      scheduled && { label: '取消唤醒…', onSelect: () => onCancel(row) },
                      turnId !== null && {
                        label: '对话记录',
                        onSelect: () => onNavigate('turns', turnId),
                      },
                    ]}
                  />
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function WakeupsPage({
  onNavigate,
}: {
  onNavigate: (tab: NavKey, turnId?: string) => void;
}) {
  const qc = useQueryClient();
  const [entityFilter, setEntityFilter] = useState<string>(ALL);
  const [statusFilter, setStatusFilter] = useState<string>(ALL);
  const [form, setForm] = useState<'new' | WakeupDto | null>(null);
  const [cancelling, setCancelling] = useState<WakeupDto | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'destructive';
    title: string;
  } | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setForm(null) });
  const open = (next: 'new' | WakeupDto) => {
    setNotice(null);
    setForm(next);
    pane.show();
  };

  const settingsQ = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<SettingsResponse>('/api/settings'),
  });
  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const options = entityOptions(entitiesQ.data?.entities ?? []);
  const labels = new Map(options.map((o) => [o.value, o.label]));
  const entityLabel = (entityId: string) => labels.get(entityId) ?? entityId;

  const listQ = useInfiniteQuery({
    queryKey: ['wakeups', entityFilter, statusFilter],
    queryFn: ({ pageParam }) =>
      apiFetch<WakeupListResponse>(
        wakeupListUrl({
          entityId: entityFilter === ALL ? null : entityFilter,
          status: statusFilter === ALL ? null : (statusFilter as WakeupStatus),
          cursor: pageParam,
        }),
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = listQ.data?.pages.flatMap((p) => p.wakeups) ?? [];
  const filtered = entityFilter !== ALL || statusFilter !== ALL;
  const timeZone = settingsQ.data?.settings.timeZone ?? settingsQ.data?.systemTimeZone;
  const loadError = settingsQ.error ?? entitiesQ.error ?? listQ.error;

  const changed = (title: string) => {
    setNotice({ tone: 'success', title });
    void qc.invalidateQueries({ queryKey: ['wakeups'] });
  };
  const cancelMut = useMutation({
    mutationFn: (id: string) =>
      apiFetch<WakeupDto>(`/api/wakeups/${id}/cancel`, { method: 'POST' }),
    onSuccess: (row) => changed(`${row.label} 已取消`),
    onError: (e) => setNotice({ tone: 'destructive', title: e.message }),
    onSettled: () => setCancelling(null),
  });

  return (
    <div className="page-stack">
      <PageHeader
        title="定时唤醒"
        count={listQ.data && `${rows.length}${listQ.hasNextPage ? '+' : ''}`}
        description="角色给自己定的唤醒，和你在这里定的。到点后角色收到提示，再决定要不要说话。"
        actions={
          <>
            <RefreshButton
              busy={listQ.isFetching}
              onClick={() => void qc.invalidateQueries({ queryKey: ['wakeups'] })}
            />
            <Button
              variant="primary"
              disabled={timeZone === undefined || options.length === 0}
              onClick={() => open('new')}
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
              新建唤醒
            </Button>
          </>
        }
      />

      {loadError && (
        <InlineBanner tone="destructive" title="定时唤醒加载失败" detail={loadError.message} />
      )}
      {notice && <InlineBanner {...notice} />}

      {timeZone === undefined || entitiesQ.isLoading ? (
        !loadError && <SkeletonRows rows={4} />
      ) : (
        <Frame
          toolbar={
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <FilterSelect
                label="对话"
                className="w-48"
                value={entityFilter}
                options={[{ value: ALL, label: '全部对话' }, ...options]}
                onChange={setEntityFilter}
              />
              <FilterSelect
                label="状态"
                className="w-28"
                value={statusFilter}
                options={STATUS_OPTIONS}
                onChange={setStatusFilter}
              />
            </div>
          }
          body={rows.length > 0 ? 'table' : 'card'}
        >
          {listQ.isLoading ? (
            <SkeletonRows rows={4} />
          ) : rows.length === 0 ? (
            !listQ.isError && (
              <EmptyState
                title={filtered ? '没有符合筛选的唤醒' : '还没有定时唤醒'}
                description={
                  filtered
                    ? '换个筛选条件试试。'
                    : '角色在聊天里定的唤醒，和你新建的，都会列在这里。'
                }
              />
            )
          ) : (
            <>
              <WakeupTable
                rows={rows}
                timeZone={timeZone}
                entityLabel={entityLabel}
                onNavigate={onNavigate}
                onEdit={open}
                onCancel={(row) => {
                  setNotice(null);
                  setCancelling(row);
                }}
              />
              {listQ.hasNextPage && (
                <div className="p-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full"
                    disabled={listQ.isFetchingNextPage}
                    onClick={() => void listQ.fetchNextPage()}
                  >
                    {listQ.isFetchingNextPage ? '加载中…' : '加载更多'}
                  </Button>
                </div>
              )}
            </>
          )}
        </Frame>
      )}

      {form !== null && timeZone !== undefined && (
        <DetailPane pane={pane}>
          <WakeupForm
            wakeup={form === 'new' ? null : form}
            entities={options}
            timeZone={timeZone}
            onClose={pane.close}
            onDone={(message) => {
              changed(message);
              pane.close();
            }}
          />
        </DetailPane>
      )}

      <ConfirmDialog
        open={cancelling !== null}
        title={`取消 ${cancelling?.label ?? ''}？`}
        description={
          cancelling === null || timeZone === undefined
            ? undefined
            : `${entityLabel(cancelling.entityId)}，${formatAbsoluteTimestamp(new Date(cancelling.fireAt), timeZone)}：「${cancelling.prompt}」。取消后到点不会再唤醒角色。`
        }
        confirmLabel="取消唤醒"
        cancelLabel="保留"
        busy={cancelMut.isPending}
        onConfirm={() => {
          if (cancelling !== null) cancelMut.mutate(cancelling.id);
        }}
        onClose={() => setCancelling(null)}
      />
    </div>
  );
}
