import { resolveMemberDisplayName, sanitizeDisplayName } from '@eku-pi/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { accounts, entities, groupMemberProfiles, userMappings, users } from './schema.js';

/**
 * The people a character takes for her owner in one chat, by the names she sees there. One the
 * platform has no name for is left out.
 */
export function ownerNamesOf(
  { db }: DatabaseHandle,
  chat: { accountId: string; groupId: string },
): string[] {
  const owners = db
    .select({
      manualName: users.displayName,
      groupNickname: groupMemberProfiles.nickname,
      platformUsername: userMappings.platformUsername,
    })
    .from(users)
    .innerJoin(
      userMappings,
      and(eq(userMappings.userId, users.id), eq(userMappings.accountId, chat.accountId)),
    )
    .leftJoin(
      groupMemberProfiles,
      and(eq(groupMemberProfiles.userId, users.id), eq(groupMemberProfiles.groupId, chat.groupId)),
    )
    .where(eq(users.isOperator, true))
    .orderBy(asc(users.createdAt), asc(users.id))
    .all();
  const named = owners.filter((o) => Object.values(o).some((name) => name?.trim()));
  return [...new Set(named.map((o) => sanitizeDisplayName(resolveMemberDisplayName(o))))];
}

/** The names of the accounts that serve a chat while none of the people they met is an owner. */
export function accountsWithoutOwner({ db }: DatabaseHandle): string[] {
  const owned = new Set(
    db
      .select({ accountId: userMappings.accountId })
      .from(userMappings)
      .innerJoin(users, eq(users.id, userMappings.userId))
      .where(eq(users.isOperator, true))
      .all()
      .map((row) => row.accountId),
  );
  return db
    .selectDistinct({ id: accounts.id, name: accounts.name })
    .from(accounts)
    .innerJoin(entities, eq(entities.accountId, accounts.id))
    .where(eq(entities.enabled, true))
    .orderBy(asc(accounts.name))
    .all()
    .filter((account) => !owned.has(account.id))
    .map((account) => account.name);
}
