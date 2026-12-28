import type { GroupRow, UserRow } from '../../api/responses.js';

/** The names a user goes by besides the resolved one: the QQ name and group nicknames. */
export function otherNames(user: UserRow): string[] {
  const names = [user.platformUsername, ...user.groupProfiles.map((p) => p.nickname)]
    .map((name) => name?.trim() ?? '')
    .filter((name) => name !== '' && name !== user.resolvedName);
  return [...new Set(names)];
}

export function nicknameIn(user: UserRow, groupId: string): string | null {
  return user.groupProfiles.find((p) => p.groupId === groupId)?.nickname?.trim() || null;
}

/** Two groups can carry the same name. */
export function groupNames(user: UserRow): string[] {
  return [...new Set(user.groupProfiles.map((p) => p.groupName))];
}

export function isBot(user: UserRow): boolean {
  return user.isBotManual || user.mappings.some((m) => m.isBotPlatform);
}

/** The groups these users are in, by name, each once. */
export function groupsOf(users: readonly UserRow[]): Array<{ id: string; name: string }> {
  const names = new Map<string, string>();
  for (const { groupProfiles } of users) {
    for (const { groupId, groupName } of groupProfiles) names.set(groupId, groupName);
  }
  return [...names]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function inGroup(users: readonly UserRow[], groupId: string): UserRow[] {
  return users.filter((u) => u.groupProfiles.some((p) => p.groupId === groupId));
}

/** Matches names, the salutation, group names and ids; every word of the query has to match. */
export function filterUsers(users: readonly UserRow[], query: string): UserRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...users];
  return users.filter((user) => {
    const texts = [
      user.resolvedName,
      user.salutation,
      user.id,
      ...otherNames(user),
      ...groupNames(user),
      ...user.mappings.flatMap((m) => [m.platformUserId, m.unionOpenid]),
    ]
      .filter((text) => text !== null)
      .map((text) => text.toLowerCase());
    return words.every((word) => texts.some((text) => text.includes(word)));
  });
}

/** The users and groups one bot account has met; null for those no account knows any more. */
export function metByAccount(
  users: readonly UserRow[],
  groups: readonly GroupRow[],
  accountId: string | null,
): { users: UserRow[]; groups: GroupRow[] } {
  const met = ({ mappings }: Pick<UserRow | GroupRow, 'mappings'>) =>
    accountId === null
      ? mappings.length === 0
      : mappings.some((m: { accountId: string }) => m.accountId === accountId);
  const elsewhere = new Set(groups.filter((g) => !met(g)).map((g) => g.id));
  return {
    users: users.filter(met).map((u) => ({
      ...u,
      groupProfiles: u.groupProfiles.filter((p) => !elsewhere.has(p.groupId)),
    })),
    groups: groups.filter(met),
  };
}
