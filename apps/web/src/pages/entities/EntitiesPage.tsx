import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type {
  AccountRow,
  EntityRow,
  GroupRow,
  ModelGroupRow,
  PersonaRow,
  UserRow,
} from '../../api/responses.js';
import { Avatar, accountAvatar, chatAvatar } from '../../components/Avatar.js';
import { DetailPane, useDetailPane } from '../../components/DetailPane.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import { Switch } from '../../components/ui/toggle.js';
import type { NavKey } from '../../nav.js';
import { ConnectForm } from './ConnectForm.js';
import { EntityEditor } from './EntityEditor.js';
import { chatKind, RESET_CONFIRM_TEXT } from './entity-view.js';
import { WorkspacePanel } from './WorkspacePanel.js';

const AT_ONLY_HELP =
  'QQ 只把 @ 机器人的消息发过来。群主在手机 QQ 的机器人设置里打开「获取群内全部消息」后，这里会自动更新。';

const ENABLED_HELP = '停用后不再判断和回复，消息照常记录。';

type SheetContent = 'new' | { id: string; show: 'form' | 'files' };

type Notice = { tone: 'success' | 'destructive'; title: string };

export function EntitiesPage({
  onNavigate,
}: {
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const qc = useQueryClient();
  /** What the sheet holds: the form of a new chat, or one chat's own form or files. */
  const [form, setForm] = useState<SheetContent | null>(null);
  const [asking, setAsking] = useState<{
    kind: 'reset' | 'delete';
    id: string;
    label: string;
  } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setForm(null) });
  const open = (next: SheetContent) => {
    setNotice(null);
    setForm(next);
    pane.show();
  };
  const finish = (title: string) => {
    setNotice({ tone: 'success', title });
    pane.close();
  };

  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
  });
  const groupsQ = useQuery({
    queryKey: ['groups'],
    queryFn: () => apiFetch<{ groups: GroupRow[] }>('/api/groups'),
  });
  const usersQ = useQuery({
    queryKey: ['users'],
    queryFn: () => apiFetch<{ users: UserRow[] }>('/api/users'),
  });
  const personasQ = useQuery({
    queryKey: ['personas'],
    queryFn: () => apiFetch<{ personas: PersonaRow[] }>('/api/personas'),
  });
  const modelGroupsQ = useQuery({
    queryKey: ['model-groups'],
    queryFn: () => apiFetch<{ modelGroups: ModelGroupRow[] }>('/api/model-groups'),
  });

  const entities = entitiesQ.data?.entities ?? [];
  const accounts = accountsQ.data?.accounts ?? [];
  const groups = groupsQ.data?.groups ?? [];
  const personas = personasQ.data?.personas ?? [];
  const modelGroups = modelGroupsQ.data?.modelGroups ?? [];
  const fail = (e: Error) => setNotice({ tone: 'destructive', title: e.message });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['entities'] });
    void qc.invalidateQueries({ queryKey: ['overview'] });
  };
  const toggleMut = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      apiFetch(`/api/entities/${input.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: input.enabled }),
      }),
    onSuccess: refresh,
    onError: fail,
  });
  const askedMut = useMutation({
    mutationFn: ({ kind, id }: { kind: 'reset' | 'delete'; id: string }) =>
      kind === 'reset'
        ? apiFetch(`/api/entities/${id}/reset-session`, { method: 'POST' })
        : apiFetch(`/api/entities/${id}`, { method: 'DELETE' }),
    onSuccess: (_, { kind }) => {
      setNotice({ tone: 'success', title: kind === 'reset' ? '对话上下文已清空' : '已移除接入' });
      refresh();
    },
    onError: fail,
    onSettled: () => setAsking(null),
  });

  const picked = form !== null && form !== 'new' && entities.find((e) => e.id === form.id);
  const addButton = (
    <Button variant="primary" onClick={() => open('new')}>
      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
      新增接入
    </Button>
  );

  return (
    <div className="page-stack">
      <PageHeader
        title="对话接入"
        count={entitiesQ.data && entities.length}
        description="将机器人账号、角色设定与模型组合绑定到群聊或私聊，每个对话的上下文和工作区互相独立。"
        actions={entities.length > 0 && addButton}
      />

      {entitiesQ.isError && (
        <InlineBanner
          tone="destructive"
          title="对话接入加载失败"
          detail={entitiesQ.error.message}
        />
      )}
      {notice && <InlineBanner {...notice} />}

      {entitiesQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : entities.length === 0 ? (
        !entitiesQ.isError && (
          <Frame>
            <EmptyState
              title="还没有接入的对话"
              description="选择群聊或私聊，搭配账号、角色和模型组合后启用。"
              action={addButton}
            />
          </Frame>
        )
      ) : (
        <Frame body="table">
          <table className="data-table">
            <thead>
              <tr>
                <th>对话</th>
                <th className="hidden md:table-cell">账号</th>
                <th className="hidden sm:table-cell">角色</th>
                <th className="hidden sm:table-cell">模型组合</th>
                <th>
                  <span className="inline-flex items-center gap-1 align-middle">
                    启用
                    <HelpTip content={ENABLED_HELP} />
                  </span>
                </th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entities.map((ent) => {
                const label = ent.targetLabel;
                const account = accounts.find((a) => a.id === ent.accountId)?.name ?? ent.accountId;
                const persona = personas.find((p) => p.id === ent.personaId)?.name ?? ent.personaId;
                const models =
                  modelGroups.find((m) => m.id === ent.modelGroupId)?.name ?? ent.modelGroupId;
                const dim = ent.enabled ? '' : 'opacity-55';
                return (
                  <tr key={ent.id}>
                    <td className="w-1/3 max-sm:w-full">
                      <div className={`flex items-center gap-2.5 ${dim}`}>
                        <Avatar src={chatAvatar(ent)} name={label} size={28} />
                        <div className="min-w-0">
                          <span className="block font-medium [overflow-wrap:anywhere]">
                            {label}
                          </span>
                          <span className="flex flex-wrap items-center gap-x-1 text-[12px] leading-4 text-[var(--color-graphite)]">
                            {chatKind(ent)}
                            {ent.chatType === 'group' && ent.isAtOnlyGroup && (
                              <HelpTip content={AT_ONLY_HELP} />
                            )}
                            <span className="sm:hidden">· {persona}</span>
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="hidden md:table-cell">
                      <span className={`inline-flex items-center gap-2 ${dim}`}>
                        <Avatar src={accountAvatar(ent.accountId)} name={account} />
                        {account}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell">
                      <span className={dim}>{persona}</span>
                    </td>
                    <td className="hidden sm:table-cell">
                      <span className={dim}>{models}</span>
                    </td>
                    <td className="w-20">
                      <span className="inline-flex" title={ent.enabled ? '停用' : '启用'}>
                        <Switch
                          checked={ent.enabled}
                          disabled={toggleMut.isPending && toggleMut.variables.id === ent.id}
                          onChange={(enabled) => {
                            setNotice(null);
                            toggleMut.mutate({ id: ent.id, enabled });
                          }}
                          ariaLabel={`启用「${label}」`}
                        />
                      </span>
                    </td>
                    <td className="w-0 text-right">
                      <RowMenu
                        label={`「${label}」`}
                        items={[
                          { label: '编辑', onSelect: () => open({ id: ent.id, show: 'form' }) },
                          { label: '对话记录', onSelect: () => onNavigate('turns', ent.id) },
                          {
                            label: '工作区文件',
                            onSelect: () => open({ id: ent.id, show: 'files' }),
                          },
                          {
                            label: '清空上下文…',
                            onSelect: () => setAsking({ kind: 'reset', id: ent.id, label }),
                          },
                          {
                            label: '移除接入…',
                            onSelect: () => setAsking({ kind: 'delete', id: ent.id, label }),
                          },
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Frame>
      )}

      {form !== null && (
        <DetailPane pane={pane}>
          {form === 'new' ? (
            <ConnectForm
              entities={entities}
              accounts={accounts}
              groups={groups}
              users={usersQ.data?.users ?? []}
              personas={personas}
              modelGroups={modelGroups}
              onClose={pane.close}
              onDone={finish}
            />
          ) : (
            picked &&
            (form.show === 'files' ? (
              <WorkspacePanel entity={picked} />
            ) : (
              <EntityEditor
                key={picked.id}
                entity={picked}
                entities={entities}
                accounts={accounts}
                groups={groups}
                personas={personas}
                modelGroups={modelGroups}
                onClose={pane.close}
                onSaved={finish}
              />
            ))
          )}
        </DetailPane>
      )}

      <ConfirmDialog
        open={asking !== null}
        title={
          asking?.kind === 'reset'
            ? `清空「${asking.label}」的对话上下文？`
            : `移除「${asking?.label ?? ''}」的接入？`
        }
        description={
          asking?.kind === 'reset'
            ? RESET_CONFIRM_TEXT
            : '角色将不再响应该对话。历史记录和工作区文件仍会保留在主机上。'
        }
        confirmLabel={asking?.kind === 'reset' ? '清空上下文' : '移除接入'}
        tone={asking?.kind === 'reset' ? 'primary' : 'destructive'}
        busy={askedMut.isPending}
        onClose={() => setAsking(null)}
        onConfirm={() => {
          if (asking) askedMut.mutate(asking);
        }}
      />
    </div>
  );
}
