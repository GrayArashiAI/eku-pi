import type { MemberRole } from '@eku-pi/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import type { EntityRow } from './entities.js';
import { newId } from './ids.js';
import { viewWhere } from './messages.js';
import {
  entities,
  groupMappings,
  groupMemberProfiles,
  groups,
  mediaPendingUpdates,
  memories,
  memoryLogs,
  memorySpans,
  messageMedia,
  messages,
  turnSnapshots,
  usageLedger,
  userMappings,
  users,
} from './schema.js';

/**
 * Why two groups cannot be merged:
 * - same_account: one account has a chat or an entity in both groups, so the merged view of that
 *   account would mix two platform chats and replies would go to either of them;
 * - dm_with_group: the merged group would hold both DM and group chats, whose sends differ.
 */
export type GroupMergeConflict = 'same_account' | 'dm_with_group';

/** The groups cannot be merged; nothing was moved. */
export class MergeConflictError extends Error {
  override name = 'MergeConflictError';

  constructor(
    readonly reason: GroupMergeConflict,
    message: string,
  ) {
    super(message);
  }
}

/** DMs live in a synthetic group whose mapping is keyed `dm:<peer>`. */
function isDmPlatformGroupId(platformGroupId: string): boolean {
  return platformGroupId.startsWith('dm:');
}

export class IdentityRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * Resolves a platform user under an account to a stable internal user_id.
   * Automatically links across accounts via union_openid when available.
   */
  resolveOrCreateUser(input: {
    accountId: string;
    platformUserId: string;
    unionOpenid?: string | null;
    platformUsername?: string | null;
    avatarUrl?: string | null;
    isBotPlatform?: boolean;
    now: number;
  }): { userId: string } {
    const now = input.now;
    return this.handle.db.transaction(
      (tx) => {
        const existingMapping = tx
          .select()
          .from(userMappings)
          .where(
            and(
              eq(userMappings.accountId, input.accountId),
              eq(userMappings.platformUserId, input.platformUserId),
            ),
          )
          .get();

        if (existingMapping) {
          const updates: Partial<typeof userMappings.$inferInsert> = { lastSeenAt: now };
          // An event without a username keeps the last known one.
          const cleanUsername = input.platformUsername?.trim();
          if (cleanUsername) updates.platformUsername = cleanUsername;
          if (input.avatarUrl) updates.avatarUrl = input.avatarUrl;
          if (input.unionOpenid) updates.unionOpenid = input.unionOpenid;
          if (input.isBotPlatform !== undefined) updates.isBotPlatform = input.isBotPlatform;
          tx.update(userMappings).set(updates).where(eq(userMappings.id, existingMapping.id)).run();
          return { userId: existingMapping.userId };
        }

        // Cross-account auto-link via union_openid
        let linkedUserId: string | null = null;
        if (input.unionOpenid) {
          const viaUnion = tx
            .select({ userId: userMappings.userId })
            .from(userMappings)
            .where(eq(userMappings.unionOpenid, input.unionOpenid))
            .get();
          linkedUserId = viaUnion?.userId ?? null;
        }

        if (!linkedUserId) {
          linkedUserId = newId('usr');
          // displayName is an explicit manual override and defaults to empty so
          // platform usernames & per-group nicknames stay live unless manually pinned.
          tx.insert(users)
            .values({ id: linkedUserId, displayName: '', createdAt: now, updatedAt: now })
            .run();
        }

        tx.insert(userMappings)
          .values({
            id: newId('umap'),
            userId: linkedUserId,
            accountId: input.accountId,
            platformUserId: input.platformUserId,
            unionOpenid: input.unionOpenid ?? null,
            platformUsername: input.platformUsername?.trim() || null,
            avatarUrl: input.avatarUrl ?? null,
            isBotPlatform: input.isBotPlatform ?? false,
            lastSeenAt: now,
          })
          .run();

        return { userId: linkedUserId };
      },
      { behavior: 'immediate' },
    );
  }

  resolveOrCreateGroup(input: {
    accountId: string;
    platformGroupId: string;
    platformGroupName?: string | null;
    manualName?: string | null;
    now: number;
  }): { groupId: string } {
    const now = input.now;
    // Both arrive validated: the routes refuse a padded manual name, and the QQ client trims the
    // group name it fetches. An empty platform name is an unknown one.
    const platformName = input.platformGroupName || null;
    const manualName = input.manualName ?? '';
    return this.handle.db.transaction(
      (tx) => {
        const existing = tx
          .select()
          .from(groupMappings)
          .where(
            and(
              eq(groupMappings.accountId, input.accountId),
              eq(groupMappings.platformGroupId, input.platformGroupId),
            ),
          )
          .get();

        if (existing) {
          tx.update(groupMappings)
            .set({
              lastSeenAt: now,
              ...(platformName ? { platformGroupName: platformName } : {}),
            })
            .where(eq(groupMappings.id, existing.id))
            .run();
          if (manualName) {
            tx.update(groups)
              .set({ name: manualName, updatedAt: now })
              .where(eq(groups.id, existing.groupId))
              .run();
          }
          return { groupId: existing.groupId };
        }

        const groupId = newId('grp');
        // groups.name is an optional manual override; defaults to empty so
        // API-fetched platform_group_name displays automatically.
        tx.insert(groups)
          .values({ id: groupId, name: manualName, createdAt: now, updatedAt: now })
          .run();
        tx.insert(groupMappings)
          .values({
            id: newId('gmap'),
            groupId,
            accountId: input.accountId,
            platformGroupId: input.platformGroupId,
            platformGroupName: platformName,
            lastSeenAt: now,
          })
          .run();

        return { groupId };
      },
      { behavior: 'immediate' },
    );
  }

  /**
   * Creates the profile with the group's next short id on first sight. Afterwards nickname
   * changes only when provided (null clears it) and memberRole only when provided. Returns the
   * short id.
   */
  ensureMemberProfile(input: {
    groupId: string;
    userId: string;
    nickname?: string | null;
    memberRole?: MemberRole;
    now: number;
  }): number {
    return this.handle.db.transaction(
      (tx) => {
        const existing = tx
          .select()
          .from(groupMemberProfiles)
          .where(
            and(
              eq(groupMemberProfiles.groupId, input.groupId),
              eq(groupMemberProfiles.userId, input.userId),
            ),
          )
          .get();
        if (existing) {
          const patch: Partial<typeof groupMemberProfiles.$inferInsert> = {};
          if (input.nickname !== undefined) patch.nickname = input.nickname;
          if (input.memberRole !== undefined) patch.memberRole = input.memberRole;
          if (Object.keys(patch).length > 0) {
            tx.update(groupMemberProfiles)
              .set({ ...patch, updatedAt: input.now })
              .where(
                and(
                  eq(groupMemberProfiles.groupId, input.groupId),
                  eq(groupMemberProfiles.userId, input.userId),
                ),
              )
              .run();
          }
          return existing.shortId;
        }

        const shortId = this.bumpUserShortId(tx, input.groupId);
        tx.insert(groupMemberProfiles)
          .values({
            groupId: input.groupId,
            userId: input.userId,
            shortId,
            nickname: input.nickname ?? null,
            memberRole: input.memberRole ?? 'member',
            updatedAt: input.now,
          })
          .run();
        return shortId;
      },
      { behavior: 'immediate' },
    );
  }

  /**
   * is_bot_manual, or any mapping the platform flagged as a bot: the same rule MessageViewBuilder
   * renders as bot="yes".
   */
  isBotUser(userId: string): boolean {
    const user = this.handle.db
      .select({ isBotManual: users.isBotManual })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) throw new Error(`Unknown user ${userId}`);
    if (user.isBotManual) return true;
    const platformBot = this.handle.db
      .select({ id: userMappings.id })
      .from(userMappings)
      .where(and(eq(userMappings.userId, userId), eq(userMappings.isBotPlatform, true)))
      .limit(1)
      .get();
    return platformBot !== undefined;
  }

  /**
   * Throws what mergeGroups would throw before moving anything, without writing. Callers that
   * stop turns before a merge check first, so a refused merge leaves the turns alone.
   */
  assertGroupsMergeable(sourceId: string, targetId: string): void {
    this.checkGroupMerge(this.handle.db, sourceId, targetId);
  }

  /**
   * Moves everything of the source group into the target and deletes the source. Source
   * message seqs are shifted past the target's counter and source-only members get new short
   * ids from the target counter, since both numberings start at 1. Memory spans shift with their
   * rows, so each still covers exactly the rows it covered. Every entity of the merged group
   * gets a fresh session and its cursor at the view's max seq, so moved history is never
   * delivered as new. The caller stops the entities' turns first.
   * Throws MergeConflictError, before moving anything, on a conflict listed in
   * GroupMergeConflict.
   */
  mergeGroups(sourceId: string, targetId: string, now: number): { affectedEntityIds: string[] } {
    return this.handle.db.transaction(
      (tx) => {
        const { source, target, sourceEntities, targetEntities } = this.checkGroupMerge(
          tx,
          sourceId,
          targetId,
        );

        tx.update(groupMappings)
          .set({ groupId: targetId })
          .where(eq(groupMappings.groupId, sourceId))
          .run();

        // seq + target.last > every target seq, and the shift keeps source seqs distinct, so
        // uq_messages_group_seq holds after every single-row update.
        tx.update(messages)
          .set({ groupId: targetId, seq: sql`${messages.seq} + ${target.lastMessageSeq}` })
          .where(eq(messages.groupId, sourceId))
          .run();
        tx.update(messageMedia)
          .set({ groupId: targetId })
          .where(eq(messageMedia.groupId, sourceId))
          .run();
        tx.update(memories)
          .set({ groupId: targetId, updatedAt: now })
          .where(eq(memories.groupId, sourceId))
          .run();
        // Spans are per account and no account is in both groups, so a moved open span never
        // meets another open span of its view. NULL + n stays NULL for open spans.
        const shift = target.lastMessageSeq;
        tx.update(memorySpans)
          .set({
            groupId: targetId,
            startAfterSeq: sql`${memorySpans.startAfterSeq} + ${shift}`,
            endSeq: sql`${memorySpans.endSeq} + ${shift}`,
            extractedToSeq: sql`${memorySpans.extractedToSeq} + ${shift}`,
            releaseToSeq: sql`${memorySpans.releaseToSeq} + ${shift}`,
            updatedAt: now,
          })
          .where(eq(memorySpans.groupId, sourceId))
          .run();

        const sourceProfiles = tx
          .select()
          .from(groupMemberProfiles)
          .where(eq(groupMemberProfiles.groupId, sourceId))
          .orderBy(asc(groupMemberProfiles.shortId))
          .all();
        for (const sp of sourceProfiles) {
          const where = and(
            eq(groupMemberProfiles.groupId, sourceId),
            eq(groupMemberProfiles.userId, sp.userId),
          );
          const tp = tx
            .select({ shortId: groupMemberProfiles.shortId })
            .from(groupMemberProfiles)
            .where(
              and(
                eq(groupMemberProfiles.groupId, targetId),
                eq(groupMemberProfiles.userId, sp.userId),
              ),
            )
            .get();
          if (tp) {
            tx.delete(groupMemberProfiles).where(where).run();
          } else {
            const shortId = this.bumpUserShortId(tx, targetId);
            tx.update(groupMemberProfiles).set({ groupId: targetId, shortId }).where(where).run();
          }
        }

        tx.update(entities)
          .set({ groupId: targetId, updatedAt: now })
          .where(eq(entities.groupId, sourceId))
          .run();
        // A snapshot's delivered range names the seqs of its group's messages, so it moves with them.
        tx.update(turnSnapshots)
          .set({
            groupId: targetId,
            deliveredFromSeq: sql`${turnSnapshots.deliveredFromSeq} + ${target.lastMessageSeq}`,
            deliveredToSeq: sql`${turnSnapshots.deliveredToSeq} + ${target.lastMessageSeq}`,
          })
          .where(eq(turnSnapshots.groupId, sourceId))
          .run();
        tx.update(memoryLogs)
          .set({ groupId: targetId })
          .where(eq(memoryLogs.groupId, sourceId))
          .run();
        tx.update(usageLedger)
          .set({ groupId: targetId })
          .where(eq(usageLedger.groupId, sourceId))
          .run();

        tx.update(groups)
          .set({
            lastMessageSeq: sql`${groups.lastMessageSeq} + ${source.lastMessageSeq}`,
            ...(!target.name.trim() && source.name.trim() ? { name: source.name } : {}),
            ...(!target.notes?.trim() && source.notes?.trim() ? { notes: source.notes } : {}),
            updatedAt: now,
          })
          .where(eq(groups.id, targetId))
          .run();

        const merged = [...sourceEntities, ...targetEntities];
        for (const e of merged) {
          const maxSeq =
            tx
              .select({ max: sql<number | null>`max(${messages.seq})` })
              .from(messages)
              .where(viewWhere({ groupId: targetId, accountId: e.accountId }))
              .get()?.max ?? 0;
          tx.update(entities)
            .set({ activePiSessionPath: null, lastDeliveredSeq: maxSeq, updatedAt: now })
            .where(eq(entities.id, e.id))
            .run();
        }
        // The fresh sessions hold none of the messages the late descriptions would name.
        if (merged.length > 0) {
          tx.delete(mediaPendingUpdates)
            .where(
              inArray(
                mediaPendingUpdates.entityId,
                merged.map((e) => e.id),
              ),
            )
            .run();
        }

        tx.delete(groups).where(eq(groups.id, sourceId)).run();
        return { affectedEntityIds: merged.map((e) => e.id) };
      },
      { behavior: 'immediate' },
    );
  }

  private checkGroupMerge(
    db: Pick<DatabaseHandle['db'], 'select'>,
    sourceId: string,
    targetId: string,
  ): {
    source: typeof groups.$inferSelect;
    target: typeof groups.$inferSelect;
    sourceEntities: EntityRow[];
    targetEntities: EntityRow[];
  } {
    if (sourceId === targetId) {
      throw new Error('Cannot merge group into itself');
    }
    const source = db.select().from(groups).where(eq(groups.id, sourceId)).get();
    const target = db.select().from(groups).where(eq(groups.id, targetId)).get();
    if (!source || !target) {
      throw new Error('Source or target group does not exist');
    }

    const mappingsOf = (groupId: string) =>
      db
        .select({
          accountId: groupMappings.accountId,
          platformGroupId: groupMappings.platformGroupId,
        })
        .from(groupMappings)
        .where(eq(groupMappings.groupId, groupId))
        .all();
    const sourceMappings = mappingsOf(sourceId);
    const targetMappings = mappingsOf(targetId);
    const sourceEntities = db.select().from(entities).where(eq(entities.groupId, sourceId)).all();
    const targetEntities = db.select().from(entities).where(eq(entities.groupId, targetId)).all();

    const merged = [...sourceMappings, ...targetMappings];
    const hasDm = merged.some((m) => isDmPlatformGroupId(m.platformGroupId));
    if (hasDm && merged.some((m) => !isDmPlatformGroupId(m.platformGroupId))) {
      throw new MergeConflictError('dm_with_group', 'A DM chat cannot be merged with a group chat');
    }
    // An entity sees (group, account) and sends to that account's mapping of the group, so one
    // account may have at most one chat and one entity in the merged group.
    const targetAccounts = new Set([
      ...targetMappings.map((m) => m.accountId),
      ...targetEntities.map((e) => e.accountId),
    ]);
    const clash = [
      ...sourceMappings.map((m) => m.accountId),
      ...sourceEntities.map((e) => e.accountId),
    ].find((accountId) => targetAccounts.has(accountId));
    if (clash !== undefined) {
      throw new MergeConflictError(
        'same_account',
        `Account ${clash} has a chat or an entity in both groups`,
      );
    }
    return { source, target, sourceEntities, targetEntities };
  }

  private bumpUserShortId(tx: Pick<DatabaseHandle['db'], 'update'>, groupId: string): number {
    const bumped = tx
      .update(groups)
      .set({ lastUserShortId: sql`${groups.lastUserShortId} + 1` })
      .where(eq(groups.id, groupId))
      .returning({ shortId: groups.lastUserShortId })
      .get();
    if (!bumped) throw new Error(`Unknown group ${groupId}`);
    return bumped.shortId;
  }
}
