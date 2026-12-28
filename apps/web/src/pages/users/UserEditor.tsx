import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { UserRow } from '../../api/responses.js';
import { Avatar, userAvatar } from '../../components/Avatar.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input, NumberStepper } from '../../components/ui/input.js';
import { Fact, Facts, Frame } from '../../components/ui/page.js';
import { CodeValue, InlineBanner } from '../../components/ui/status.js';
import { Switch } from '../../components/ui/toggle.js';

const editable = (u: UserRow) => ({
  displayName: u.displayName,
  salutation: u.salutation,
  isOperator: u.isOperator,
  isBotManual: u.isBotManual,
  botAllowAtReply: u.botAllowAtReply,
  botCountInPace: u.botCountInPace,
  decisionOddsMultiplier: u.decisionOddsMultiplier,
});

/** What QQ says about the user. */
function UserFacts({ user }: { user: UserRow }) {
  return (
    <Frame title="详情">
      <Facts>
        <Fact label="QQ 用户名">{user.platformUsername?.trim() || '—'}</Fact>
        {user.groupProfiles.length > 0 && (
          <Fact label="群昵称">
            {user.groupProfiles.map((p) => (
              <div key={p.groupId}>
                {p.nickname?.trim() || '—'}
                <span className="ml-2 text-[var(--color-graphite)]">{p.groupName}</span>
              </div>
            ))}
          </Fact>
        )}
        <Fact label="ID">
          <CodeValue copyable>{user.id}</CodeValue>
        </Fact>
        {user.mappings.map((m) => (
          <Fact key={m.id} label="QQ ID">
            <CodeValue copyable>{m.platformUserId}</CodeValue>
            {m.unionOpenid && <CodeValue className="block">{`UnionID ${m.unionOpenid}`}</CodeValue>}
          </Fact>
        ))}
      </Facts>
    </Frame>
  );
}

export function UserEditor({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const qc = useQueryClient();
  const saved = editable(user);
  const [edits, setEdits] = useState<Partial<typeof saved>>({});
  const draft = { ...saved, ...edits };
  const edit = (fields: Partial<typeof saved>) => setEdits((old) => ({ ...old, ...fields }));
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  useUnsavedChanges(changed);

  const saveMut = useMutation({
    mutationFn: async () => {
      await apiFetch(`/api/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(draft) });
      return edits;
    },
    onSuccess: async (sent) => {
      void qc.invalidateQueries({ queryKey: ['entities'] });
      await qc.invalidateQueries({ queryKey: ['users'] });
      setEdits((current) => (current === sent ? {} : current));
    },
  });

  return (
    <>
      <DetailFrame
        status="编辑用户"
        title={user.resolvedName}
        avatar={<Avatar src={userAvatar(user.id)} name={user.resolvedName} size={32} />}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            saveMut.mutate();
          }}
        >
          <Field
            label="备注名"
            help="留空时自动跟随最新群昵称与用户名（优先级：备注名 > 群昵称 > 用户名）。"
          >
            <Input
              value={draft.displayName}
              onChange={(e) => edit({ displayName: e.target.value })}
              placeholder="留空则自动使用群昵称 / 用户名"
            />
          </Field>
          <Field
            label="称呼"
            help="角色对 TA 的称呼，会与显示名同时提供给模型，不会覆盖原本的名字。"
          >
            <Input
              value={draft.salutation ?? ''}
              onChange={(e) => edit({ salutation: e.target.value || null })}
              placeholder="选填"
            />
          </Field>
          <Field label="回复倍率" help="乘在判断的赔率上：2 更容易得到回应，0.5 更不容易">
            <NumberStepper
              ariaLabel="回复倍率"
              value={draft.decisionOddsMultiplier}
              min={0.05}
              max={20}
              step={0.1}
              presets={[0.5, 1, 1.5, 2]}
              onChange={(decisionOddsMultiplier) => edit({ decisionOddsMultiplier })}
            />
          </Field>
          <div className="flex flex-wrap gap-x-7 gap-y-3 pt-1">
            <Switch
              checked={draft.isOperator}
              onChange={(isOperator) => edit({ isOperator })}
              label="管理员"
              help="角色会把这个人当作主人。"
            />
            <Switch
              checked={draft.isBotManual}
              onChange={(isBotManual) => edit({ isBotManual })}
              label="其他机器人"
            />
            {(draft.isBotManual || user.mappings.some((m) => m.isBotPlatform)) && (
              <>
                <Switch
                  checked={draft.botAllowAtReply}
                  onChange={(botAllowAtReply) => edit({ botAllowAtReply })}
                  label="允许回应其 @"
                />
                <Switch
                  checked={draft.botCountInPace}
                  onChange={(botCountInPace) => edit({ botCountInPace })}
                  label="计入群活跃度"
                />
              </>
            )}
          </div>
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
      <UserFacts user={user} />
    </>
  );
}
