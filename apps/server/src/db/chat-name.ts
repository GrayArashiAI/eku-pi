import { type ChatType, resolveGroupDisplayName, resolveMemberDisplayName } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { groupMappings, groups, userMappings, users } from './schema.js';

type GroupMappingRow = typeof groupMappings.$inferSelect;

/** Whether a group stands for a private chat: a synthetic one, whose every mapping is `dm:<peer>`. */
export function isDmGroup(mappings: readonly GroupMappingRow[]): boolean {
  return mappings.length > 0 && mappings.every((m) => m.platformGroupId.startsWith('dm:'));
}

/**
 * The name the platform gave a group last, and the one the owner sees. The mappings are ordered
 * from the one seen last; a group without any name shows the id of `own`.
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
  if (newest && isDmGroup(mappings)) {
    const peerId = newest.platformGroupId.slice('dm:'.length);
    const peer = db
      .select({ displayName: users.displayName, platformUsername: userMappings.platformUsername })
      .from(userMappings)
      .innerJoin(users, eq(users.id, userMappings.userId))
      .where(
        and(eq(userMappings.accountId, newest.accountId), eq(userMappings.platformUserId, peerId)),
      )
      .get();
    const name = resolveMemberDisplayName({
      manualName: peer?.displayName,
      platformUsername: peer?.platformUsername,
      fallbackId: peerId,
    });
    return { name: `与${name}的私聊`, chatType: 'dm' };
  }
  return { name: groupNamesOf(group, mappings).resolvedName, chatType: 'group' };
}
