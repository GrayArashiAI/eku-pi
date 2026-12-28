import { Pencil } from 'lucide-react';
import { useState } from 'react';
import type { UserRow } from '../../api/responses.js';
import { Avatar, userAvatar } from '../../components/Avatar.js';
import { DetailPane, useDetailPager, useDetailPane } from '../../components/DetailPane.js';
import { Button } from '../../components/ui/button.js';
import { SearchInput } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { FilterSelect } from '../../components/ui/select.js';
import { CodeValue, EmptyState, SkeletonRows, Tag } from '../../components/ui/status.js';
import { UserEditor } from './UserEditor.js';
import { filterUsers, groupNames, groupsOf, inGroup, isBot, nicknameIn } from './user-view.js';

const ALL_GROUPS = 'all';

/** Rows before the rest is asked for; the groups below stay within reach. */
const COLLAPSED_ROWS = 20;

function Names({ names }: { names: string[] }) {
  if (names.length === 0) return <span className="text-[var(--color-faint)]">—</span>;
  return (
    <span className="block max-w-56 truncate" title={names.join('\n')}>
      {names.join('、')}
    </span>
  );
}

/** What the columns that a phone has no room for say, under the name. */
function SmallFact({ label, value }: { label: string; value: string | null }) {
  if (value === null) return null;
  return (
    <div className="sm:hidden mt-0.5 text-[12px] text-[var(--color-graphite)] [overflow-wrap:anywhere]">
      {label}：{value}
    </div>
  );
}

export function UsersFrame({ users, loading }: { users: UserRow[]; loading: boolean }) {
  const [query, setQuery] = useState('');
  const [chosenGroup, setChosenGroup] = useState(ALL_GROUPS);
  const [showAll, setShowAll] = useState(false);
  const allGroups = groupsOf(users);
  const group = allGroups.find((g) => g.id === chosenGroup)?.id ?? ALL_GROUPS;
  const found = filterUsers(group === ALL_GROUPS ? users : inGroup(users, group), query);
  const shown = showAll ? found : found.slice(0, COLLAPSED_ROWS);
  const isOneGroup = group !== ALL_GROUPS;
  const filtered = isOneGroup || query.trim() !== '';

  const [openId, setOpenId] = useState<string | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setOpenId(null) });
  const open = (user: UserRow) => {
    setOpenId(user.id);
    pane.show();
  };
  const pager = useDetailPager({
    pane,
    items: found,
    itemId: openId,
    idOf: (u) => u.id,
    open,
  });
  // Among all of them: a save can make the open one fail the search.
  const editing = users.find((u) => u.id === openId);

  const list = (
    <Frame
      title="用户"
      count={filtered ? `${found.length} / ${users.length}` : users.length}
      action={
        users.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {allGroups.length > 0 && (
              <FilterSelect
                label="所在群"
                className="w-40"
                value={group}
                options={[
                  { value: ALL_GROUPS, label: '全部' },
                  ...allGroups.map((g) => ({ value: g.id, label: g.name })),
                ]}
                onChange={setChosenGroup}
              />
            )}
            <SearchInput
              className="w-64 max-w-full"
              aria-label="搜索用户"
              placeholder="搜索名字、群或 ID"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )
      }
      body={shown.length > 0 ? 'table' : 'card'}
    >
      {loading ? (
        <SkeletonRows rows={4} />
      ) : users.length === 0 ? (
        <EmptyState title="还没有用户" description="收到消息后会自动记录" />
      ) : shown.length === 0 ? (
        <EmptyState title="没有找到用户" description="换个名字、群名或 ID 试试。" />
      ) : (
        <>
          <table className="data-table">
            <thead>
              <tr>
                <th>名称</th>
                <th className="hidden sm:table-cell">称呼</th>
                {isOneGroup ? (
                  <th className="hidden sm:table-cell">群昵称</th>
                ) : (
                  <th className="hidden md:table-cell">所在群</th>
                )}
                <th>回复倍率</th>
                <th className="hidden xl:table-cell">ID</th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((u) => {
                const nickname = isOneGroup ? nicknameIn(u, group) : null;
                return (
                  <tr key={u.id}>
                    <td>
                      <div className="flex items-center gap-2.5">
                        <Avatar src={userAvatar(u.id)} name={u.resolvedName} size={28} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="font-medium [overflow-wrap:anywhere]">
                              {u.resolvedName}
                            </span>
                            {u.isOperator && <Tag>管理员</Tag>}
                            {isBot(u) && <Tag>机器人</Tag>}
                          </div>
                          <SmallFact label="称呼" value={u.salutation} />
                          <SmallFact
                            label="群昵称"
                            value={nickname === u.resolvedName ? null : nickname}
                          />
                        </div>
                      </div>
                    </td>
                    <td className="hidden sm:table-cell">
                      <Names names={u.salutation ? [u.salutation] : []} />
                    </td>
                    {isOneGroup ? (
                      <td className="hidden sm:table-cell">
                        <Names names={nickname ? [nickname] : []} />
                      </td>
                    ) : (
                      <td className="hidden md:table-cell text-[var(--color-graphite)]">
                        <Names names={groupNames(u)} />
                      </td>
                    )}
                    <td
                      className={`tabular-nums ${u.decisionOddsMultiplier === 1 ? 'text-[var(--color-faint)]' : ''}`}
                    >
                      {u.decisionOddsMultiplier}
                    </td>
                    <td className="hidden xl:table-cell whitespace-nowrap text-[var(--color-graphite)]">
                      <CodeValue>{u.id}</CodeValue>
                    </td>
                    <td className="w-0 text-right">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="-my-1"
                        aria-label={`编辑 ${u.resolvedName}`}
                        title="编辑"
                        data-detail-item={u.id}
                        onClick={() => open(u)}
                      >
                        <Pencil className="w-4 h-4" strokeWidth={1.75} />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {found.length > COLLAPSED_ROWS && (
            <div className="p-1">
              <Button
                size="sm"
                variant="ghost"
                className="w-full"
                aria-expanded={showAll}
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? '收起' : `显示其余 ${found.length - COLLAPSED_ROWS} 个`}
              </Button>
            </div>
          )}
        </>
      )}
    </Frame>
  );
  return (
    <>
      {list}
      {editing && (
        <DetailPane pane={pane} pager={pager}>
          <UserEditor key={editing.id} user={editing} onClose={pane.close} />
        </DetailPane>
      )}
    </>
  );
}
