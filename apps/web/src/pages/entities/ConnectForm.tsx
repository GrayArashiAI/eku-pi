import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type {
  AccountRow,
  EntityRow,
  GroupRow,
  ModelGroupRow,
  PersonaRow,
  UserRow,
} from '../../api/responses.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { SettingRow } from '../../components/ui/page.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { accountOptions, CONTROL_WIDTH, openGroups } from './entity-view.js';

const CHAT_TYPE_OPTIONS: Array<{ value: 'group' | 'dm'; label: string }> = [
  { value: 'group', label: '群聊' },
  { value: 'dm', label: '私聊' },
];

const MANUAL_DM_TARGET = '__manual_dm__';

/** Connects a chat, with the way to a group that has not written yet. */
export function ConnectForm({
  entities,
  accounts,
  groups,
  users,
  personas,
  modelGroups,
  onClose,
  onDone,
}: {
  entities: readonly EntityRow[];
  accounts: readonly AccountRow[];
  groups: readonly GroupRow[];
  users: readonly UserRow[];
  personas: readonly PersonaRow[];
  modelGroups: readonly ModelGroupRow[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const qc = useQueryClient();
  const [addingGroup, setAddingGroup] = useState(false);
  const [chatType, setChatType] = useState<'group' | 'dm'>('group');
  const [pickedAccountId, setPickedAccountId] = useState('');
  const [pickedGroupId, setPickedGroupId] = useState('');
  const [pickedUserId, setPickedUserId] = useState('');
  const [openId, setOpenId] = useState('');
  const [pickedPersonaId, setPickedPersonaId] = useState('');
  const [pickedModelGroupId, setPickedModelGroupId] = useState('');

  const accountId = pickedAccountId || accounts[0]?.id || '';
  const groupChoices = openGroups(accountId, groups, entities);
  const groupId = (groupChoices.find((g) => g.id === pickedGroupId) ?? groupChoices[0])?.id ?? '';
  const userChoices = users.filter((u) => u.mappings.some((m) => m.accountId === accountId));
  const userId = pickedUserId || userChoices[0]?.id || MANUAL_DM_TARGET;
  const isManualDm = userId === MANUAL_DM_TARGET;
  const personaId = pickedPersonaId || personas[0]?.id || '';
  const modelGroupId = pickedModelGroupId || modelGroups[0]?.id || '';

  const connectMut = useMutation({
    mutationFn: () => {
      const shared = { accountId, personaId, modelGroupId, chatType, enabled: true };
      const target =
        chatType === 'group'
          ? { groupId }
          : isManualDm
            ? { platformTargetId: openId.trim() }
            : { userId };
      return apiFetch('/api/entities', {
        method: 'POST',
        body: JSON.stringify({ ...shared, ...target }),
      });
    },
    onSuccess: () => {
      for (const key of ['entities', 'overview', 'users']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
      onDone(chatType === 'dm' ? '已启用私聊接入' : '已启用群聊接入');
    },
  });

  const canSubmit =
    accountId !== '' &&
    personaId !== '' &&
    modelGroupId !== '' &&
    (chatType === 'group' ? groupId !== '' : !isManualDm || openId.trim() !== '');

  const accountRow = (
    <SettingRow label="机器人账号">
      <Select
        className={CONTROL_WIDTH}
        ariaLabel="机器人账号"
        value={accountId}
        options={accountOptions(accounts)}
        placeholder="选择账号"
        onChange={(next) => {
          setPickedAccountId(next);
          setPickedUserId('');
        }}
      />
    </SettingRow>
  );

  if (addingGroup) {
    return (
      <GroupForm
        accountId={accountId}
        accountRow={accountRow}
        onBack={() => setAddingGroup(false)}
        onAdded={(id) => {
          setPickedGroupId(id);
          setAddingGroup(false);
        }}
      />
    );
  }

  const userOptions: SelectOption[] = [
    ...userChoices.map((u) => ({
      value: u.id,
      label: u.resolvedName,
      hint: u.salutation ? `称呼：${u.salutation}` : undefined,
    })),
    { value: MANUAL_DM_TARGET, label: '手动填写用户 OpenID' },
  ];

  return (
    <DetailFrame title="新增接入" description="搭配好账号、角色和模型组合后启用。">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          connectMut.mutate(undefined, { onSuccess: onClose });
        }}
      >
        <div className="divide-y divide-[var(--color-divider)] -mt-4">
          <SettingRow label="对话类型">
            <SegmentedToggle
              value={chatType}
              options={CHAT_TYPE_OPTIONS}
              onChange={setChatType}
              ariaLabel="对话类型"
            />
          </SettingRow>
          {accountRow}
          {chatType === 'group' ? (
            <SettingRow
              label="群"
              description={
                <>
                  这个账号收到过消息、还没有接入的群。没有列出来的可以
                  <button
                    type="button"
                    className="text-[var(--color-ink)] underline underline-offset-2 decoration-[var(--color-input-edge)] hover:decoration-[var(--color-ink)] cursor-pointer"
                    onClick={() => setAddingGroup(true)}
                  >
                    手动添加
                  </button>
                  。
                </>
              }
            >
              <Select
                className={CONTROL_WIDTH}
                ariaLabel="群"
                value={groupId}
                options={groupChoices.map((g) => ({ value: g.id, label: g.resolvedName }))}
                placeholder="没有可接入的群"
                disabled={groupChoices.length === 0}
                onChange={setPickedGroupId}
              />
            </SettingRow>
          ) : (
            <SettingRow label="用户" description="选择已有用户，或手动填写对方的 OpenID。">
              <Select
                className={CONTROL_WIDTH}
                ariaLabel="用户"
                value={userId}
                options={userOptions}
                placeholder="选择用户"
                onChange={setPickedUserId}
              />
            </SettingRow>
          )}
          {chatType === 'dm' && isManualDm && (
            <SettingRow label="对方的 OpenID" description="对方在当前机器人应用下的 user_openid。">
              <Input
                className={CONTROL_WIDTH}
                aria-label="对方的 OpenID"
                value={openId}
                onChange={(e) => setOpenId(e.target.value)}
                placeholder="user_openid"
                required
              />
            </SettingRow>
          )}
          <SettingRow label="角色设定">
            <Select
              className={CONTROL_WIDTH}
              ariaLabel="角色设定"
              value={personaId}
              options={personas.map((p) => ({ value: p.id, label: p.name }))}
              placeholder="选择角色"
              onChange={setPickedPersonaId}
            />
          </SettingRow>
          <SettingRow label="模型组合">
            <Select
              className={CONTROL_WIDTH}
              ariaLabel="模型组合"
              value={modelGroupId}
              options={modelGroups.map((m) => ({ value: m.id, label: m.name }))}
              placeholder="选择组合"
              onChange={setPickedModelGroupId}
            />
          </SettingRow>
        </div>
        <div className="space-y-3 pt-1">
          {connectMut.isError && (
            <InlineBanner tone="destructive" title={connectMut.error.message} />
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={connectMut.isPending || !canSubmit}>
              启用接入
            </Button>
          </div>
        </div>
      </form>
    </DetailFrame>
  );
}

/** A group added before its first message. */
function GroupForm({
  accountId,
  accountRow,
  onBack,
  onAdded,
}: {
  accountId: string;
  accountRow: ReactNode;
  onBack: () => void;
  onAdded: (id: string) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [openId, setOpenId] = useState('');
  useUnsavedChanges(name !== '' || openId !== '');

  const addMut = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string }>('/api/groups', {
        method: 'POST',
        // Fields are sent as typed, so the server reports stray whitespace.
        body: JSON.stringify({
          accountId,
          platformGroupId: openId,
          ...(name !== '' ? { name } : {}),
        }),
      }),
    onSuccess: async ({ id }) => {
      await qc.invalidateQueries({ queryKey: ['groups'] });
      onAdded(id);
    },
  });

  return (
    <DetailFrame
      title="手动添加群"
      description="机器人收到群里的第一条消息后，群会自动出现；这里用来提前添加。"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          addMut.mutate();
        }}
      >
        <div className="divide-y divide-[var(--color-divider)] -mt-4">
          {accountRow}
          <SettingRow label="QQ 群 OpenID" description="32 位，每个机器人账号看到的不一样。">
            <Input
              className={CONTROL_WIDTH}
              aria-label="QQ 群 OpenID"
              value={openId}
              onChange={(e) => setOpenId(e.target.value)}
              placeholder="群 OpenID"
            />
          </SettingRow>
          <SettingRow label="群名" description="留空时从 QQ 获取。">
            <Input
              className={CONTROL_WIDTH}
              aria-label="群名"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="选填"
            />
          </SettingRow>
        </div>
        <div className="space-y-3 pt-1">
          {addMut.isError && <InlineBanner tone="destructive" title={addMut.error.message} />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onBack}>
              返回
            </Button>
            <Button type="submit" variant="primary" disabled={addMut.isPending || openId === ''}>
              添加
            </Button>
          </div>
        </div>
      </form>
    </DetailFrame>
  );
}
