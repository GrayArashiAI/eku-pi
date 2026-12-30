import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { AccountRow, GroupRow, UserRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { PageHeader } from '../../components/ui/page.js';
import { InlineBanner } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { GroupsFrame } from './GroupsFrame.js';
import { UsersFrame } from './UsersFrame.js';
import { metByAccount } from './user-view.js';

/** The tab of users and groups whose account was deleted. */
const NO_ACCOUNT = 'none';

export function UsersGroupsPage() {
  const [chosenTab, setChosenTab] = useState<string | null>(null);

  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
  });
  const usersQ = useQuery({
    queryKey: ['users'],
    queryFn: () => apiFetch<{ users: UserRow[] }>('/api/users'),
  });
  const groupsQ = useQuery({
    queryKey: ['groups'],
    queryFn: () => apiFetch<{ groups: GroupRow[] }>('/api/groups'),
  });

  const accounts = accountsQ.data?.accounts ?? [];
  const allUsers = usersQ.data?.users ?? [];
  const allGroups = groupsQ.data?.groups ?? [];
  const left = metByAccount(allUsers, allGroups, null);
  const tabs = [
    ...accounts.map((a) => ({ value: a.id, label: a.name })),
    ...(left.users.length > 0 || left.groups.length > 0
      ? [{ value: NO_ACCOUNT, label: '没有账号' }]
      : []),
  ];
  const tab = tabs.find((t) => t.value === chosenTab)?.value ?? tabs[0]?.value ?? NO_ACCOUNT;
  const { users, groups } = tab === NO_ACCOUNT ? left : metByAccount(allUsers, allGroups, tab);
  const queries = [accountsQ, usersQ, groupsQ];
  const loading = queries.some((q) => q.isLoading);
  const failed = queries.filter((q) => q.isError);

  return (
    <div className="page-stack">
      <PageHeader
        title="用户与群组"
        description="机器人账号遇到过的人和群。在这里改备注名、称呼、管理员身份和群名。"
      />

      {tabs.length > 1 && (
        <div className="max-w-full overflow-x-auto">
          <SegmentedToggle
            ariaLabel="机器人账号"
            value={tab}
            options={tabs}
            onChange={setChosenTab}
          />
        </div>
      )}

      {tab !== NO_ACCOUNT && users.length > 0 && !users.some((u) => u.isOperator) && (
        <InlineBanner
          tone="warning"
          title="还没有设置管理员，角色不知道谁是主人"
          detail="点自己右边的编辑按钮，打开「管理员」。"
        />
      )}

      {failed[0] && (
        <InlineBanner
          tone="destructive"
          title="用户与群组加载失败"
          detail={failed[0].error?.message}
          action={
            <Button size="sm" onClick={() => failed.forEach((q) => void q.refetch())}>
              重试
            </Button>
          }
        />
      )}
      {queries.every((q) => q.data !== undefined || q.isLoading) && (
        <>
          <UsersFrame key={`users-${tab}`} users={users} loading={loading} />
          <GroupsFrame key={`groups-${tab}`} groups={groups} loading={loading} />
        </>
      )}
    </div>
  );
}
