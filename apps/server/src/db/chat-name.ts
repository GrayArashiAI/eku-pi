import { type ChatType, resolveGroupDisplayName, resolveMemberDisplayName } from '@eku-pi/shared';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { groupMappings, groupMemberProfiles, groups, userMappings, users } from './schema.js';

type Db = Pick<DatabaseHandle['db'], 'select' | 'update'>;
type GroupMappingRow = typeof groupMappings.$inferSelect;

/**
 * The name the platform gave a group last, and the one the owner sees. The mappings are ordered
 * from the one seen last; a group without any name shows the id of `own`. A group has no mapping
 * once its account was deleted.
 */
export function groupNamesOf(
  group: { name: string } | undefined,
  mappings: readonly GroupMappingRow[],
  own: GroupMappingRow | undefined = mappings[0],
): { platformGroupName: string | null; resolvedName: string } {
  const platformGroupName =
    mappings.find((m) => m.platformGroupName?.trim())?.platformGroupName ?? null;
  return {
    platformGroupName,
    resolvedName: resolveGroupDisplayName({
      manualName: group?.name,
      platformGroupName,
      platformGroupId: own?.platformGroupId,
    }),
  };
}

/** A chat as the owner knows it; a private chat is named after the peer. */
export function chatNameOf(
  { db }: DatabaseHandle,
  groupId: string,
): { name: string; chatType: ChatType } {
  const group = db.select().from(groups).where(eq(groups.id, groupId)).get();
  if (!group) throw new Error(`Group ${groupId} not found`);
  const mappings = db
    .select()
    .from(groupMappings)
    .where(eq(groupMappings.groupId, groupId))
    .all()
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  const newest = mappings[0];
  if (group.chatType === 'dm') {
    const name = newest ? peerNameOf(db, newest) : group.name;
    return { name: `与${name}的私聊`, chatType: 'dm' };
  }
  return { name: groupNamesOf(group, mappings).resolvedName, chatType: 'group' };
}

function peerNameOf(db: Db, mapping: GroupMappingRow): string {
  const peerId = mapping.platformGroupId.slice('dm:'.length);
  const peer = db
    .select({ displayName: users.displayName, platformUsername: userMappings.platformUsername })
    .from(userMappings)
    .innerJoin(users, eq(users.id, userMappings.userId))
    .where(
      and(eq(userMappings.accountId, mapping.accountId), eq(userMappings.platformUserId, peerId)),
    )
    .get();
  return resolveMemberDisplayName({
    manualName: peer?.displayName,
    platformUsername: peer?.platformUsername,
    fallbackId: peerId,
  });
}

/**
 * Writes the names that only the mappings of the account tell into the groups and users that no
 * other account has met, so they can still be told apart once it is deleted. Names the owner gave
 * stay.
 */
export function keepNamesOfAccount(db: Db, accountId: string, now: number): void {
  const ownGroups = db
    .select()
    .from(groupMappings)
    .where(eq(groupMappings.accountId, accountId))
    .orderBy(desc(groupMappings.lastSeenAt))
    .all();
  for (const mapping of ownGroups) {
    const elsewhere = db
      .select({ id: groupMappings.id })
      .from(groupMappings)
      .where(
        and(eq(groupMappings.groupId, mapping.groupId), ne(groupMappings.accountId, accountId)),
      )
      .limit(1)
      .get();
    const group = db.select().from(groups).where(eq(groups.id, mapping.groupId)).get();
    if (elsewhere || !group || group.name.trim()) continue;
    const name =
      group.chatType === 'dm'
        ? peerNameOf(db, mapping)
        : groupNamesOf(
            group,
            ownGroups.filter((m) => m.groupId === group.id),
          ).resolvedName;
    db.update(groups).set({ name, updatedAt: now }).where(eq(groups.id, group.id)).run();
  }

  // Read at once: no index finds the profiles of one user, so a query for each would read the
  // whole table every time.
  const profilesOf = Map.groupBy(
    db
      .select()
      .from(groupMemberProfiles)
      .where(
        inArray(
          groupMemberProfiles.userId,
          db
            .select({ userId: userMappings.userId })
            .from(userMappings)
            .where(eq(userMappings.accountId, accountId)),
        ),
      )
      .all(),
    (p) => p.userId,
  );
  const ownUsers = db
    .select()
    .from(userMappings)
    .where(eq(userMappings.accountId, accountId))
    .orderBy(desc(userMappings.lastSeenAt))
    .all();
  for (const mapping of ownUsers) {
    const name = mapping.platformUsername?.trim();
    if (!name) continue;
    const elsewhere = db
      .select({ id: userMappings.id })
      .from(userMappings)
      .where(and(eq(userMappings.userId, mapping.userId), ne(userMappings.accountId, accountId)))
      .limit(1)
      .get();
    if (elsewhere) continue;
    // A nickname in a group goes before the username, which goes before nothing.
    const profiles = profilesOf.get(mapping.userId) ?? [];
    if (profiles.some((p) => p.nickname?.trim())) {
      for (const { groupId } of profiles.filter((p) => !p.nickname?.trim())) {
        db.update(groupMemberProfiles)
          .set({ nickname: name })
          .where(
            and(
              eq(groupMemberProfiles.groupId, groupId),
              eq(groupMemberProfiles.userId, mapping.userId),
            ),
          )
          .run();
      }
      continue;
    }
    db.update(users)
      .set({ displayName: name, updatedAt: now })
      .where(and(eq(users.id, mapping.userId), eq(sql`trim(${users.displayName})`, '')))
      .run();
  }
}
