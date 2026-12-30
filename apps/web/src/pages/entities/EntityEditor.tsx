import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type {
  AccountRow,
  EntityRow,
  GroupRow,
  ModelGroupRow,
  PersonaRow,
} from '../../api/responses.js';
import { Avatar, chatAvatar } from '../../components/Avatar.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { SettingRow } from '../../components/ui/page.js';
import { Select } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { accountMove, accountOptions, CONTROL_WIDTH, chatKind } from './entity-view.js';

/** The settings of one chat. */
export function EntityEditor({
  entity,
  entities,
  accounts,
  groups,
  personas,
  modelGroups,
  onClose,
  onSaved,
}: {
  entity: EntityRow;
  entities: readonly EntityRow[];
  accounts: readonly AccountRow[];
  groups: readonly GroupRow[];
  personas: readonly PersonaRow[];
  modelGroups: readonly ModelGroupRow[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const qc = useQueryClient();
  const [accountId, setAccountId] = useState(entity.accountId);
  const [pickedGroupId, setPickedGroupId] = useState<string | null>(null);
  const [personaId, setPersonaId] = useState(entity.personaId);
  const [modelGroupId, setModelGroupId] = useState(entity.modelGroupId);
  const [confirming, setConfirming] = useState(false);

  const isMoving = accountId !== entity.accountId;
  const accountName = accounts.find((a) => a.id === accountId)?.name ?? accountId;
  const move =
    isMoving && entity.chatType === 'group'
      ? accountMove(entity, accountId, groups, entities)
      : null;
  // A DM needs no choice: the server finds the chat with the same person.
  const needsGroup = move !== null && !move.isShared;
  const newGroupId = needsGroup ? (pickedGroupId ?? move.suggestedId) : null;
  const isConfigChanged = personaId !== entity.personaId || modelGroupId !== entity.modelGroupId;
  useUnsavedChanges(isMoving || isConfigChanged);

  const saveMut = useMutation({
    mutationFn: async () => {
      // First, because it is the part that can be refused; then nothing else has changed yet.
      if (isMoving) {
        await apiFetch(`/api/entities/${entity.id}/switch-account`, {
          method: 'POST',
          body: JSON.stringify({
            accountId,
            ...(newGroupId !== null ? { groupId: newGroupId } : {}),
          }),
        });
      }
      if (isConfigChanged) {
        await apiFetch(`/api/entities/${entity.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ personaId, modelGroupId }),
        });
      }
    },
    onSuccess: () =>
      onSaved(
        isMoving
          ? `「${entity.targetLabel}」已换到账号「${accountName}」`
          : '配置已更新，下一轮对话生效',
      ),
    onSettled: () => {
      setConfirming(false);
      for (const key of ['entities', 'overview', 'groups']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });

  const save = () => saveMut.mutate(undefined, { onSuccess: onClose });

  return (
    <DetailFrame
      status="编辑对话接入"
      title={entity.targetLabel}
      description={chatKind(entity)}
      avatar={<Avatar src={chatAvatar(entity)} name={entity.targetLabel} size={32} />}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (isMoving) setConfirming(true);
          else save();
        }}
      >
        <div className="divide-y divide-[var(--color-divider)] -mt-4">
          <SettingRow
            label="机器人账号"
            description="换账号时，聊天记录和记忆会一起带过去，当前上下文会清空。"
          >
            <Select
              className={CONTROL_WIDTH}
              ariaLabel="机器人账号"
              value={accountId}
              options={accountOptions(accounts)}
              onChange={(next) => {
                setAccountId(next);
                setPickedGroupId(null);
              }}
            />
          </SettingRow>
          {needsGroup && (
            <SettingRow
              label={`「${accountName}」那边的群`}
              description={
                move.candidates.length > 0
                  ? '同一个 QQ 群，每个机器人看到的群 ID 不一样，所以要指明是哪一个。两边的聊天记录会按时间合并。'
                  : `「${accountName}」还没有收到过这个群的消息。请先把它拉进群，再在群里 @ 它说一句话。`
              }
            >
              <Select
                className={CONTROL_WIDTH}
                ariaLabel={`「${accountName}」那边的群`}
                value={newGroupId ?? ''}
                options={move.candidates.map((g) => ({
                  value: g.id,
                  label: g.resolvedName,
                  hint: g.lastMessageSeq > 0 ? `${g.lastMessageSeq} 条消息` : '没有消息',
                }))}
                placeholder={move.candidates.length > 0 ? '选择群' : '没有可选的群'}
                disabled={move.candidates.length === 0}
                onChange={setPickedGroupId}
              />
            </SettingRow>
          )}
          <SettingRow label="角色设定">
            <Select
              className={CONTROL_WIDTH}
              ariaLabel="角色设定"
              value={personaId}
              options={personas.map((p) => ({ value: p.id, label: p.name }))}
              onChange={setPersonaId}
            />
          </SettingRow>
          <SettingRow label="模型组合">
            <Select
              className={CONTROL_WIDTH}
              ariaLabel="模型组合"
              value={modelGroupId}
              options={modelGroups.map((m) => ({ value: m.id, label: m.name }))}
              onChange={setModelGroupId}
            />
          </SettingRow>
        </div>

        <div className="space-y-3 pt-1">
          {saveMut.error && <InlineBanner tone="destructive" title={saveMut.error.message} />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={saveMut.isPending} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={
                saveMut.isPending ||
                !(isMoving || isConfigChanged) ||
                (needsGroup && newGroupId === null)
              }
            >
              保存
            </Button>
          </div>
        </div>

        <ConfirmDialog
          open={confirming}
          title={`把「${entity.targetLabel}」换到账号「${accountName}」？`}
          description={
            needsGroup
              ? '两边的聊天记录会按时间合并，合并后不能再拆开。当前上下文会清空，记忆会保留。'
              : '聊天记录和记忆会一起带过去，当前上下文会清空。'
          }
          confirmLabel="更换账号"
          tone="primary"
          busy={saveMut.isPending}
          onClose={() => setConfirming(false)}
          onConfirm={save}
        />
      </form>
    </DetailFrame>
  );
}
