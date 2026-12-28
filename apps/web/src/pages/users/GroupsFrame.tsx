import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { GroupRow } from '../../api/responses.js';
import { Avatar } from '../../components/Avatar.js';
import {
  DetailFrame,
  DetailPane,
  useDetailPager,
  useDetailPane,
} from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { CodeValue, EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';

function GroupEditor({ group, onClose }: { group: GroupRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(group.name);
  const [notes, setNotes] = useState(group.notes ?? '');
  const changed = name.trim() !== group.name || notes.trim() !== (group.notes ?? '');
  useUnsavedChanges(changed);

  const saveMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/groups/${group.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim(), notes: notes.trim() || null }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['entities'] });
      return qc.invalidateQueries({ queryKey: ['groups'] });
    },
  });

  return (
    <DetailFrame status="编辑群组" title={group.resolvedName} description={`ID ${group.id}`}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
      >
        <Field label="手动群名" help="留空时自动使用 QQ 接口获取的群名。">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="留空则使用接口获取的群名"
          />
        </Field>
        <Field label="备注">
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="选填" />
        </Field>
        {saveMut.isError && <InlineBanner tone="destructive" title={saveMut.error.message} />}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!changed || saveMut.isPending}>
            {saveMut.isSuccess && !changed ? '已保存' : '保存'}
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}

export function GroupsFrame({ groups, loading }: { groups: GroupRow[]; loading: boolean }) {
  const qc = useQueryClient();
  const [openId, setOpenId] = useState<string | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setOpenId(null) });
  const open = (group: GroupRow) => {
    setOpenId(group.id);
    pane.show();
  };
  const pager = useDetailPager({
    pane,
    items: groups,
    itemId: openId,
    idOf: (g) => g.id,
    open,
  });
  const editing = groups.find((g) => g.id === openId);

  const syncMut = useMutation({
    mutationFn: (groupId: string) =>
      apiFetch<{ ok: boolean; groupName: string; hasManualName: boolean }>(
        `/api/groups/${groupId}/sync-name`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['groups'] });
      void qc.invalidateQueries({ queryKey: ['entities'] });
    },
  });
  const synced = syncMut.data;

  return (
    <>
      <Frame
        title="群组"
        count={groups.length}
        toolbar={
          syncMut.isError ? (
            <InlineBanner tone="destructive" title={syncMut.error.message} />
          ) : synced ? (
            <InlineBanner
              tone="success"
              title={
                synced.hasManualName
                  ? `已获取 QQ 群名「${synced.groupName}」（当前仍使用手动群名，清空后才会显示）`
                  : `已从 QQ 获取群名：「${synced.groupName}」`
              }
            />
          ) : undefined
        }
        body={groups.length > 0 ? 'table' : 'card'}
      >
        {loading ? (
          <SkeletonRows rows={3} />
        ) : groups.length === 0 ? (
          <EmptyState
            title="还没有群组"
            description="收到群消息后自动记录，也可在「对话接入」手动添加"
          />
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>群名</th>
                <th className="hidden sm:table-cell">来源</th>
                <th className="hidden lg:table-cell">QQ 群 OpenID</th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const isManual = g.name.trim() !== '';
                const qqName =
                  isManual && g.platformGroupName !== g.name.trim() && g.platformGroupName;
                const syncing = syncMut.isPending && syncMut.variables === g.id;
                const facts = [qqName && `QQ 群名：${qqName}`, g.notes].filter(Boolean);
                return (
                  <tr key={g.id}>
                    <td className="w-full">
                      <div className="flex items-center gap-2.5">
                        <Avatar src={null} name={g.resolvedName} size={28} />
                        <div className="min-w-0">
                          <span className="block font-medium [overflow-wrap:anywhere]">
                            {g.resolvedName}
                          </span>
                          {facts.length > 0 && (
                            <span className="block text-[12px] leading-4 text-[var(--color-graphite)] [overflow-wrap:anywhere]">
                              {facts.join(' · ')}
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="hidden sm:table-cell whitespace-nowrap text-[var(--color-graphite)]">
                      {isManual ? '手动指定' : g.platformGroupName ? 'QQ' : '—'}
                    </td>
                    <td className="hidden lg:table-cell whitespace-nowrap text-[var(--color-graphite)]">
                      {g.mappings.length === 0
                        ? '—'
                        : g.mappings.map((m) => (
                            <CodeValue key={m.id} className="block" copyable>
                              {m.platformGroupId}
                            </CodeValue>
                          ))}
                    </td>
                    <td className="w-0 text-right">
                      <RowMenu
                        label={`「${g.resolvedName}」`}
                        itemId={g.id}
                        items={[
                          { label: '编辑', onSelect: () => open(g) },
                          g.mappings.length > 0 && {
                            label: syncing ? '正在刷新…' : '刷新群名',
                            disabled: syncMut.isPending,
                            onSelect: () => syncMut.mutate(g.id),
                          },
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Frame>
      {editing && (
        <DetailPane pane={pane} pager={pager}>
          <GroupEditor key={editing.id} group={editing} onClose={pane.close} />
        </DetailPane>
      )}
    </>
  );
}
