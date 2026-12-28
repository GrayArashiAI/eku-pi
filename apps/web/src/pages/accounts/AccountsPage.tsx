import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { AccountRow } from '../../api/responses.js';
import { Avatar, accountAvatar } from '../../components/Avatar.js';
import { DetailPane, useDetailPane } from '../../components/DetailPane.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import { Switch } from '../../components/ui/toggle.js';
import { AccountForm } from './AccountForm.js';
import { accountStatus } from './account-status.js';

export function AccountsPage() {
  const qc = useQueryClient();
  const [form, setForm] = useState<'new' | { id: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AccountRow | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'destructive';
    title: string;
  } | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setForm(null) });
  const open = (next: 'new' | { id: string }) => {
    setNotice(null);
    setForm(next);
    pane.show();
  };

  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
    refetchInterval: 10_000,
  });
  const accounts = accountsQ.data?.accounts ?? [];

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['accounts'] });
    void qc.invalidateQueries({ queryKey: ['overview'] });
  };
  const fail = (e: Error) => setNotice({ tone: 'destructive', title: e.message });

  const connectMut = useMutation({
    mutationFn: ({ id, connect }: { id: string; connect: boolean }) =>
      apiFetch(`/api/accounts/${id}/${connect ? 'start' : 'stop'}`, { method: 'POST' }),
    onSuccess: (_, { connect }) =>
      setNotice(connect ? { tone: 'success', title: '正在连接…' } : null),
    onError: fail,
    onSettled: refresh,
  });
  const markdownMut = useMutation({
    mutationFn: (input: { id: string; markdownEnabled: boolean }) =>
      apiFetch(`/api/accounts/${input.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ markdownEnabled: input.markdownEnabled }),
      }),
    onSuccess: refresh,
    onError: fail,
  });
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/accounts/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setNotice({ tone: 'success', title: '账号已删除' });
      refresh();
    },
    onError: fail,
    onSettled: () => setDeleteTarget(null),
  });

  const editing =
    form === null || form === 'new' ? null : (accounts.find((a) => a.id === form.id) ?? null);
  const addButton = (
    <Button variant="primary" onClick={() => open('new')}>
      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
      添加账号
    </Button>
  );

  return (
    <div className="page-stack">
      <PageHeader
        title="机器人账号"
        count={accountsQ.data && accounts.length}
        description="支持 QQ 官方机器人（WebSocket 模式），断线会自动重连。"
        actions={accounts.length > 0 && addButton}
      />

      {accountsQ.isError && (
        <InlineBanner
          tone="destructive"
          title="机器人账号加载失败"
          detail={accountsQ.error.message}
        />
      )}
      {notice && <InlineBanner {...notice} />}

      {accountsQ.isLoading ? (
        <SkeletonRows rows={3} />
      ) : accounts.length === 0 ? (
        !accountsQ.isError && (
          <Frame>
            <EmptyState
              title="还没有账号"
              description="填写 QQ 机器人的 AppID 和 AppSecret 即可连接。"
              action={addButton}
            />
          </Frame>
        )
      ) : (
        <Frame body="table">
          <table className="data-table">
            <thead>
              <tr>
                <th>账号</th>
                <th className="hidden sm:table-cell">状态</th>
                <th className="hidden sm:table-cell">
                  <span className="inline-flex items-center gap-1 align-middle">
                    Markdown
                    <HelpTip content="含代码块、表格、公式或 @ 时使用 Markdown，普通聊天仍发纯文本" />
                  </span>
                </th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => {
                // An account in error can still be trying to reconnect, so it offers both.
                const canStop = ['connected', 'connecting', 'error'].includes(account.status);
                const canConnect = account.status === 'error' || !canStop;
                const problems = [account.credentialsError, account.lastError].filter(Boolean);
                return (
                  <tr key={account.id}>
                    <td className="w-full">
                      <div className="flex items-center gap-2.5">
                        <Avatar src={accountAvatar(account.id)} name={account.name} size={28} />
                        <div className="min-w-0">
                          <span className="block font-medium [overflow-wrap:anywhere]">
                            {account.name}
                          </span>
                          {account.appId !== null && (
                            <span className="block text-[12px] leading-4 text-[var(--color-graphite)] tabular-nums">
                              AppID {account.appId}
                            </span>
                          )}
                          <span className="block sm:hidden pt-0.5 text-[12px] leading-4">
                            <StatusDot {...accountStatus(account.status)} />
                          </span>
                          {problems.map((problem) => (
                            <span
                              key={problem}
                              className="block pt-0.5 text-[12px] leading-4 text-[var(--color-destructive-fg)] [overflow-wrap:anywhere]"
                            >
                              {problem}
                            </span>
                          ))}
                        </div>
                      </div>
                    </td>
                    <td className="hidden sm:table-cell">
                      <StatusDot {...accountStatus(account.status)} />
                    </td>
                    <td className="hidden sm:table-cell">
                      <span className="inline-flex">
                        <Switch
                          checked={account.markdownEnabled}
                          onChange={(markdownEnabled) =>
                            markdownMut.mutate({ id: account.id, markdownEnabled })
                          }
                          ariaLabel={`「${account.name}」自动使用 Markdown`}
                        />
                      </span>
                    </td>
                    <td>
                      <div className="flex items-center justify-end gap-1.5">
                        {canStop && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={connectMut.isPending}
                            onClick={() => connectMut.mutate({ id: account.id, connect: false })}
                          >
                            停止
                          </Button>
                        )}
                        {canConnect && (
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={connectMut.isPending}
                            onClick={() => connectMut.mutate({ id: account.id, connect: true })}
                          >
                            连接
                          </Button>
                        )}
                        <RowMenu
                          label={`「${account.name}」`}
                          items={[
                            { label: '编辑', onSelect: () => open({ id: account.id }) },
                            { label: '删除…', onSelect: () => setDeleteTarget(account) },
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Frame>
      )}

      {form !== null && (form === 'new' || editing) && (
        <DetailPane pane={pane}>
          <AccountForm
            account={editing}
            onClose={pane.close}
            onDone={(title) => {
              setNotice({ tone: 'success', title });
              pane.close();
            }}
          />
        </DetailPane>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`删除账号「${deleteTarget?.name ?? ''}」？`}
        description="账号会断开连接，它的对话接入会一起移除，聊天记录也不再显示。要保留哪个对话，请先在「对话接入」里把它换到别的账号。"
        confirmLabel="删除账号"
        busy={deleteMut.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteMut.mutate(deleteTarget.id);
        }}
      />
    </div>
  );
}
