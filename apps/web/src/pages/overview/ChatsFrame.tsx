import type { OverviewChat } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { EntityRow } from '../../api/responses.js';
import { Avatar, chatAvatar } from '../../components/Avatar.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame } from '../../components/ui/page.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import type { NavKey } from '../../nav.js';
import { chatKind, RESET_CONFIRM_TEXT } from '../entities/entity-view.js';
import { MiniBars } from './BarChart.js';
import { formatRelTime } from './overview-view.js';

/** How busy each connected chat is, the one with the newest message first. */
export function ChatsFrame({
  entities,
  activity,
  onNavigate,
}: {
  entities: readonly EntityRow[];
  /** By entity. */
  activity: ReadonlyMap<string, OverviewChat>;
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const qc = useQueryClient();
  const [resetTarget, setResetTarget] = useState<{ id: string; label: string } | null>(null);
  const resetSessionMut = useMutation({
    mutationFn: (entityId: string) =>
      apiFetch(`/api/entities/${entityId}/reset-session`, { method: 'POST' }),
    onSettled: () => setResetTarget(null),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['entities'] }),
  });

  const chats = entities
    .map((entity) => ({ entity, name: entity.targetLabel, stats: activity.get(entity.id) }))
    .sort((a, b) => (b.stats?.lastMessageAt ?? 0) - (a.stats?.lastMessageAt ?? 0));

  return (
    <Frame
      title="已接入对话"
      count={chats.length}
      action={
        <Button size="sm" onClick={() => onNavigate('entities')}>
          管理对话
        </Button>
      }
      toolbar={
        resetSessionMut.isError && (
          <InlineBanner
            tone="destructive"
            title="清空上下文失败"
            detail={resetSessionMut.error.message}
          />
        )
      }
      body="table"
    >
      <table className="data-table">
        <thead>
          <tr>
            <th>对话</th>
            <th className="hidden sm:table-cell">消息</th>
            <th className="hidden sm:table-cell text-right!">收到</th>
            <th className="hidden sm:table-cell text-right!">发出</th>
            <th className="hidden sm:table-cell">最近消息</th>
            <th>状态</th>
            <th>
              <span className="sr-only">操作</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {chats.map(({ entity, name, stats }) => {
            const last = stats?.lastMessageAt ? formatRelTime(stats.lastMessageAt) : '—';
            return (
              <tr key={entity.id}>
                <td className="w-full max-w-0">
                  <div className="flex items-center gap-2.5">
                    <Avatar src={chatAvatar(entity)} name={name} size={28} />
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onNavigate('turns', entity.id)}
                        className="block max-w-full truncate font-medium text-left cursor-pointer hover:underline"
                        title={`${name}：打开对话记录`}
                      >
                        {name}
                      </button>
                      <span className="block truncate text-[12px] leading-4 text-[var(--color-graphite)] tabular-nums">
                        <span className="max-sm:hidden">{chatKind(entity)}</span>
                        <span className="sm:hidden">
                          收到 {stats?.received ?? 0} · 发出 {stats?.sent ?? 0} · {last}
                        </span>
                      </span>
                    </div>
                  </div>
                </td>
                <td className="hidden sm:table-cell">
                  {stats && <MiniBars values={stats.activity} />}
                </td>
                <td className="hidden sm:table-cell text-right tabular-nums">
                  {stats?.received.toLocaleString('en-US')}
                </td>
                <td className="hidden sm:table-cell text-right tabular-nums">
                  {stats?.sent.toLocaleString('en-US')}
                </td>
                <td className="hidden sm:table-cell whitespace-nowrap tabular-nums text-[var(--color-graphite)]">
                  {last}
                </td>
                <td className="whitespace-nowrap">
                  <StatusDot
                    tone={entity.enabled ? 'success' : 'neutral'}
                    label={entity.enabled ? '启用中' : '已停用'}
                  />
                </td>
                <td className="w-0 text-right">
                  <RowMenu
                    label={`「${name}」`}
                    items={[
                      {
                        label: '对话记录',
                        onSelect: () => onNavigate('turns', entity.id),
                      },
                      {
                        label: '清空上下文…',
                        disabled: resetSessionMut.isPending,
                        onSelect: () => setResetTarget({ id: entity.id, label: name }),
                      },
                    ]}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ConfirmDialog
        open={resetTarget !== null}
        title={`清空「${resetTarget?.label ?? ''}」的对话上下文？`}
        description={RESET_CONFIRM_TEXT}
        confirmLabel="清空上下文"
        tone="primary"
        busy={resetSessionMut.isPending}
        onClose={() => setResetTarget(null)}
        onConfirm={() => {
          if (resetTarget) resetSessionMut.mutate(resetTarget.id);
        }}
      />
    </Frame>
  );
}
