import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { AccountRow } from '../../api/responses.js';
import { Avatar, accountAvatar } from '../../components/Avatar.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { InlineBanner } from '../../components/ui/status.js';
import { Switch } from '../../components/ui/toggle.js';

/** The credentials of a new bot account, or of the one that is edited. */
export function AccountForm({
  account,
  onClose,
  onDone,
}: {
  account: AccountRow | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const qc = useQueryClient();
  const saved = {
    name: account?.name ?? '',
    appId: account?.appId ?? '',
    appSecret: '',
    markdownEnabled: account?.markdownEnabled ?? true,
  };
  const [draft, setDraft] = useState(saved);
  const edit = (fields: Partial<typeof saved>) => setDraft((old) => ({ ...old, ...fields }));
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  useUnsavedChanges(changed);

  const saveMut = useMutation({
    mutationFn: () => {
      const appSecret = draft.appSecret.trim();
      const body = {
        name: draft.name.trim(),
        appId: draft.appId.trim(),
        markdownEnabled: draft.markdownEnabled,
        ...(appSecret !== '' ? { appSecret } : {}),
      };
      return account
        ? apiFetch(`/api/accounts/${account.id}`, { method: 'PATCH', body: JSON.stringify(body) })
        : apiFetch('/api/accounts', { method: 'POST', body: JSON.stringify(body) });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
      const newCredentials = draft.appSecret.trim() !== '' || draft.appId.trim() !== account?.appId;
      onDone(!account ? '账号已保存' : newCredentials ? '账号已更新，请重新连接' : '账号已更新');
    },
  });

  return (
    <DetailFrame
      status={account && '编辑账号'}
      title={account?.name ?? '添加 QQ 机器人'}
      {...(account
        ? { avatar: <Avatar src={accountAvatar(account.id)} name={account.name} size={32} /> }
        : { description: 'AppID 和 AppSecret 在 QQ 开放平台的「开发设置」里。' })}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate(undefined, { onSuccess: onClose });
        }}
      >
        <Field label="名称">
          <Input value={draft.name} onChange={(e) => edit({ name: e.target.value })} required />
        </Field>
        <Field label="AppID">
          <Input
            value={draft.appId}
            onChange={(e) => edit({ appId: e.target.value })}
            placeholder="QQ 机器人 AppID"
            required
          />
        </Field>
        <Field
          label="AppSecret"
          help={account ? '留空则保持原密钥不变，填新值会覆盖' : '保存后加密存储，界面不显示明文'}
        >
          <Input
            type="password"
            autoComplete="off"
            value={draft.appSecret}
            onChange={(e) => edit({ appSecret: e.target.value })}
            placeholder={account ? '留空保持不变' : '输入 AppSecret'}
            required={!account}
          />
        </Field>
        <Switch
          checked={draft.markdownEnabled}
          onChange={(markdownEnabled) => edit({ markdownEnabled })}
          label="自动使用 Markdown"
          help="含代码块、表格、公式或 @ 时使用 Markdown，普通聊天仍发纯文本"
        />
        {saveMut.isError && <InlineBanner tone="destructive" title={saveMut.error.message} />}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!changed || saveMut.isPending}>
            {account ? '保存' : '添加'}
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}
