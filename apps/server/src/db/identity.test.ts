import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  addAccount,
  addEntity,
  addGroup,
  addMemory,
  addModelGroup,
  addPersona,
  addUser,
  entityRepo,
  groupCounter,
  handle,
  identity,
  insert,
  NOW,
  repo,
} from '../test-harness/db-fixture.js';
import { MergeConflictError } from './identity.js';
import { newId } from './ids.js';
import type { EntityViewKey } from './messages.js';
import {
  groupMappings,
  groupMemberProfiles,
  groups,
  mediaPendingUpdates,
  memories,
  memorySpans,
  turnSnapshots,
  userMappings,
  users,
} from './schema.js';
import { TurnSnapshotRepository } from './turn-snapshots.js';
import { WakeupRepository } from './wakeups.js';

function addSpan(
  view: EntityViewKey,
  personaId: string,
  seqs: { start: number; end: number | null; extracted: number; release: number },
): string {
  const id = newId('msp');
  handle.db
    .insert(memorySpans)
    .values({
      id,
      groupId: view.groupId,
      accountId: view.accountId,
      personaId,
      startAfterSeq: seqs.start,
      endSeq: seqs.end,
      extractedToSeq: seqs.extracted,
      releaseToSeq: seqs.release,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

describe('member short ids and merges', () => {
  it('numbers profiles per group and keeps them on later updates', () => {
    const acc = addAccount();
    const g1 = addGroup(acc, 'g1');
    const g2 = addGroup(acc, 'g2');
    const a = addUser(acc, 'a');
    const b = addUser(acc, 'b');
    expect(identity.ensureMemberProfile({ groupId: g1, userId: a, now: NOW })).toBe(1);
    expect(
      identity.ensureMemberProfile({ groupId: g1, userId: b, nickname: '小明', now: NOW }),
    ).toBe(2);
    expect(identity.ensureMemberProfile({ groupId: g2, userId: b, now: NOW })).toBe(1);
    expect(
      identity.ensureMemberProfile({ groupId: g1, userId: b, memberRole: 'admin', now: NOW }),
    ).toBe(2);
    const profile = handle.db
      .select()
      .from(groupMemberProfiles)
      .all()
      .find((p) => p.groupId === g1 && p.userId === b);
    expect(profile).toMatchObject({ nickname: '小明', memberRole: 'admin' });
    identity.ensureMemberProfile({ groupId: g1, userId: b, nickname: null, now: NOW });
    expect(
      handle.db
        .select()
        .from(groupMemberProfiles)
        .all()
        .find((p) => p.groupId === g1 && p.userId === b)?.nickname,
    ).toBeNull();
  });

  it('keeps the newest avatar of a member, also when a message carries none', () => {
    const acc = addAccount();
    const seen = (avatarUrl?: string) =>
      identity.resolveOrCreateUser({
        accountId: acc,
        platformUserId: 'p1',
        ...(avatarUrl ? { avatarUrl } : {}),
        now: NOW,
      }).userId;
    const stored = () => handle.db.select().from(userMappings).get()?.avatarUrl;
    seen();
    expect(stored()).toBeNull();
    seen('https://a.example/1');
    seen('https://a.example/2');
    seen();
    expect(stored()).toBe('https://a.example/2');
  });

  it('tells bots by the manual flag or any platform-flagged mapping', () => {
    const acc1 = addAccount();
    const acc2 = addAccount('other');
    const human = addUser(acc1, 'human');
    const manual = addUser(acc1, 'manual');
    handle.db.update(users).set({ isBotManual: true }).where(eq(users.id, manual)).run();
    const official = identity.resolveOrCreateUser({
      accountId: acc1,
      platformUserId: 'official',
      isBotPlatform: true,
      now: NOW,
    }).userId;
    // Linked across accounts; only the second account's mapping says bot.
    const linked = identity.resolveOrCreateUser({
      accountId: acc1,
      platformUserId: 'linked-1',
      unionOpenid: 'union-1',
      now: NOW,
    }).userId;
    identity.resolveOrCreateUser({
      accountId: acc2,
      platformUserId: 'linked-2',
      unionOpenid: 'union-1',
      isBotPlatform: true,
      now: NOW,
    });
    expect(identity.isBotUser(human)).toBe(false);
    expect(identity.isBotUser(manual)).toBe(true);
    expect(identity.isBotUser(official)).toBe(true);
    expect(identity.isBotUser(linked)).toBe(true);
    expect(() => identity.isBotUser('usr_missing')).toThrow(/Unknown user/);
  });

  it('merges groups: shifts seqs, renumbers source-only members and resets every entity', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const personaId = addPersona();
    const mg = addModelGroup();
    const target = addGroup(acc1, 'target');
    const source = addGroup(acc2, 'source');
    const tView = { groupId: target, accountId: acc1 };
    const sView = { groupId: source, accountId: acc2 };

    const shared = addUser(acc1, 'shared');
    const tOnly = addUser(acc1, 't-only');
    const sOnly = addUser(acc2, 's-only');
    identity.ensureMemberProfile({ groupId: target, userId: tOnly, now: NOW });
    identity.ensureMemberProfile({ groupId: target, userId: shared, now: NOW });
    identity.ensureMemberProfile({ groupId: source, userId: shared, now: NOW });
    identity.ensureMemberProfile({ groupId: source, userId: sOnly, now: NOW });

    insert(tView);
    insert(tView);
    insert(tView);
    const s1 = insert(sView, { normalizedContent: '来源群第一条' });
    const s2 = insert(sView);
    addMemory(source, personaId);
    // s1 is in a closed span, s2 in the open one; the target view has its own open span.
    const closedSpan = addSpan(sView, personaId, { start: 0, end: 1, extracted: 1, release: 1 });
    const openSpan = addSpan(sView, personaId, { start: 1, end: null, extracted: 1, release: 2 });
    const targetSpan = addSpan(tView, personaId, { start: 0, end: null, extracted: 2, release: 3 });

    const tEntity = addEntity(acc1, target, personaId, mg, 2);
    const sEntity = addEntity(acc2, source, personaId, mg, null);

    const result = identity.mergeGroups(source, target, NOW + 5);
    expect(new Set(result.affectedEntityIds)).toEqual(new Set([tEntity, sEntity]));

    expect(repo.getById(s1.id)).toMatchObject({ groupId: target, seq: 4 });
    expect(repo.getById(s2.id)).toMatchObject({ groupId: target, seq: 5 });
    expect(groupCounter(target)).toMatchObject({ lastMessageSeq: 5, lastUserShortId: 3 });
    expect(insert(tView).seq).toBe(6);

    const profiles = handle.db
      .select()
      .from(groupMemberProfiles)
      .where(eq(groupMemberProfiles.groupId, target))
      .all();
    const byUser = new Map(profiles.map((p) => [p.userId, p.shortId]));
    expect(byUser.get(tOnly)).toBe(1);
    expect(byUser.get(shared)).toBe(2);
    expect(byUser.get(sOnly)).toBe(3);

    expect(entityRepo.get(tEntity)).toMatchObject({
      groupId: target,
      activePiSessionPath: null,
      lastDeliveredSeq: 3,
    });
    expect(entityRepo.get(sEntity)).toMatchObject({
      groupId: target,
      activePiSessionPath: null,
      lastDeliveredSeq: 5,
    });
    expect(handle.db.select().from(memories).get()?.groupId).toBe(target);
    const span = (id: string) =>
      handle.db.select().from(memorySpans).where(eq(memorySpans.id, id)).get();
    // Each span still covers exactly its own rows: s1 is now seq 4, s2 seq 5.
    expect(span(closedSpan)).toMatchObject({
      groupId: target,
      accountId: acc2,
      startAfterSeq: 3,
      endSeq: 4,
      extractedToSeq: 4,
      releaseToSeq: 4,
      updatedAt: NOW + 5,
    });
    expect(span(openSpan)).toMatchObject({
      groupId: target,
      startAfterSeq: 4,
      endSeq: null,
      extractedToSeq: 4,
      releaseToSeq: 5,
    });
    expect(span(targetSpan)).toMatchObject({
      groupId: target,
      startAfterSeq: 0,
      endSeq: null,
      extractedToSeq: 2,
      releaseToSeq: 3,
      updatedAt: NOW,
    });
    expect(handle.db.select().from(groups).where(eq(groups.id, source)).get()).toBeUndefined();
    expect(
      repo.searchInView({ view: { groupId: target, accountId: acc2 }, query: '来源群', limit: 5 }),
    ).toHaveLength(2);
  });

  it("keeps the owner's note on the source group unless the target has one", () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const acc3 = addAccount();
    const target = addGroup(acc1, 'target');
    const setNotes = (id: string, notes: string) =>
      handle.db.update(groups).set({ notes }).where(eq(groups.id, id)).run();
    const notesOfTarget = () =>
      handle.db.select({ notes: groups.notes }).from(groups).where(eq(groups.id, target)).get()
        ?.notes;

    const first = addGroup(acc2, 'first');
    setNotes(first, '猫咪茶会的新号');
    identity.mergeGroups(first, target, NOW + 5);
    expect(notesOfTarget()).toBe('猫咪茶会的新号');

    const second = addGroup(acc3, 'second');
    setNotes(second, '另一条备注');
    identity.mergeGroups(second, target, NOW + 6);
    expect(notesOfTarget()).toBe('猫咪茶会的新号');
  });

  it('shifts the delivered ranges of the source turn snapshots with their messages', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const personaId = addPersona();
    const mg = addModelGroup();
    const target = addGroup(acc1, 'target');
    const source = addGroup(acc2, 'source');
    const tView = { groupId: target, accountId: acc1 };
    const sView = { groupId: source, accountId: acc2 };
    insert(tView);
    insert(tView);
    insert(tView);
    const s1 = insert(sView);
    const s2 = insert(sView);
    const tEntity = addEntity(acc1, target, personaId, mg, 3);
    const sEntity = addEntity(acc2, source, personaId, mg, 2);
    const snapshots = new TurnSnapshotRepository(handle);
    const hash = snapshots.ensureSystemPrompt('prompt', NOW);
    const snapshot = (
      id: string,
      entityId: string,
      groupId: string,
      delivered: { fromSeq: number; toSeq: number } | null,
    ) =>
      snapshots.insert({
        id,
        entityId,
        groupId,
        triggerType: 'addressed',
        outcome: 'completed',
        providerId: 'p',
        modelId: 'm',
        systemPromptHash: hash,
        deliveredFromSeq: delivered?.fromSeq ?? null,
        deliveredToSeq: delivered?.toSeq ?? null,
        turnEntriesJson: '[]',
        createdAt: NOW,
      });
    snapshot('snap_target', tEntity, target, { fromSeq: 1, toSeq: 3 });
    snapshot('snap_source', sEntity, source, { fromSeq: s1.seq, toSeq: s2.seq });
    snapshot('snap_none', sEntity, source, null);

    identity.mergeGroups(source, target, NOW + 5);

    const ranges = new Map(
      handle.db
        .select()
        .from(turnSnapshots)
        .all()
        .map((s) => [s.id, [s.groupId, s.deliveredFromSeq, s.deliveredToSeq]]),
    );
    expect(repo.getById(s1.id)?.seq).toBe(4);
    expect(repo.getById(s2.id)?.seq).toBe(5);
    expect(ranges).toEqual(
      new Map([
        ['snap_target', [target, 1, 3]],
        ['snap_source', [target, 4, 5]],
        ['snap_none', [target, null, null]],
      ]),
    );
  });

  it('keeps the wakeups of both entities and their numbers through a group merge', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const personaId = addPersona();
    const mg = addModelGroup();
    const target = addGroup(acc1, 'target');
    const source = addGroup(acc2, 'source');
    const tEntity = addEntity(acc1, target, personaId, mg);
    const sEntity = addEntity(acc2, source, personaId, mg);
    const wakeups = new WakeupRepository(handle);
    const add = (entityId: string) =>
      wakeups.create({
        entityId,
        fireAt: NOW + 60_000,
        prompt: '提醒大家开黑',
        createdBy: 'agent',
        originNonOperator: false,
        now: NOW,
      });
    const before = [add(tEntity), add(tEntity), add(sEntity), add(sEntity), add(sEntity)];

    identity.mergeGroups(source, target, NOW + 5);

    // Wakeups belong to entities, which keep their ids; only the group moves.
    expect(before.map((w) => wakeups.get(w.id))).toEqual(before);
    expect(before.map((w) => [w.entityId, w.no])).toEqual([
      [tEntity, 1],
      [tEntity, 2],
      [sEntity, 1],
      [sEntity, 2],
      [sEntity, 3],
    ]);
    expect(wakeups.getByNo(sEntity, 3)?.id).toBe(before[4]?.id);
    expect(add(sEntity).no).toBe(4);
  });

  it("drops the late descriptions waiting for the merged entities' old sessions", () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const personaId = addPersona();
    const mg = addModelGroup();
    const target = addGroup(acc1, 'target');
    const source = addGroup(acc2, 'source');
    const elsewhere = addGroup(acc1, 'elsewhere');
    const t1 = insert({ groupId: target, accountId: acc1 });
    const s1 = insert({ groupId: source, accountId: acc2 });
    const e1 = insert({ groupId: elsewhere, accountId: acc1 });
    const tEntity = addEntity(acc1, target, personaId, mg, 1);
    const sEntity = addEntity(acc2, source, personaId, mg, 1);
    const eEntity = addEntity(acc1, elsewhere, personaId, mg, 1);
    const pending = (entityId: string, messageId: string, turnId: string | null) => ({
      entityId,
      messageId,
      contentId: 'ab'.repeat(16),
      demand: 'background',
      turnId,
      createdAt: NOW,
    });
    handle.db
      .insert(mediaPendingUpdates)
      .values([
        pending(tEntity, t1.id, null),
        pending(sEntity, s1.id, 'trn_1'),
        pending(eEntity, e1.id, null),
      ])
      .run();

    identity.mergeGroups(source, target, NOW + 5);

    expect(
      handle.db
        .select()
        .from(mediaPendingUpdates)
        .all()
        .map((r) => r.entityId),
    ).toEqual([eEntity]);
  });

  it('refuses a group merge when both groups have an entity for the same account', () => {
    const acc = addAccount();
    const personaId = addPersona();
    const mg = addModelGroup();
    const target = addGroup(acc, 'target');
    const source = addGroup(acc, 'source');
    addEntity(acc, target, personaId, mg);
    addEntity(acc, source, personaId, mg);
    insert({ groupId: source, accountId: acc });
    expect(() => identity.mergeGroups(source, target, NOW)).toThrow(MergeConflictError);
    expect(groupCounter(source).lastMessageSeq).toBe(1);
    expect(repo.maxSeqInView({ groupId: source, accountId: acc })).toBe(1);
  });

  function mergeConflict(sourceId: string, targetId: string): string | null {
    let checked: string | null = null;
    try {
      identity.assertGroupsMergeable(sourceId, targetId);
    } catch (err) {
      if (!(err instanceof MergeConflictError)) throw err;
      checked = err.reason;
    }
    try {
      identity.mergeGroups(sourceId, targetId, NOW);
    } catch (err) {
      if (!(err instanceof MergeConflictError)) throw err;
      expect(err.reason).toBe(checked);
      return err.reason;
    }
    expect(checked).toBeNull();
    return null;
  }

  function mappingsOf(groupId: string): string[] {
    return handle.db
      .select()
      .from(groupMappings)
      .where(eq(groupMappings.groupId, groupId))
      .all()
      .map((m) => m.platformGroupId);
  }

  it('refuses a group merge when one account has a chat in both groups', () => {
    const acc = addAccount();
    const g1 = addGroup(acc, 'G1');
    const g2 = addGroup(acc, 'G2');
    addEntity(acc, g1, addPersona(), addModelGroup(), 0);
    insert({ groupId: g2, accountId: acc });

    expect(mergeConflict(g2, g1)).toBe('same_account');
    expect(mappingsOf(g1)).toEqual(['G1']);
    expect(mappingsOf(g2)).toEqual(['G2']);
    expect(repo.maxSeqInView({ groupId: g2, accountId: acc })).toBe(1);
  });

  it('refuses a group merge when an entity of the account sits in a group it has no chat in', () => {
    const acc = addAccount();
    const source = addGroup(acc, 'G1');
    const target = identity.resolveOrCreateGroup({
      accountId: addAccount('other'),
      platformGroupId: 'G2',
      now: NOW,
    }).groupId;
    addEntity(acc, target, addPersona(), addModelGroup());
    expect(mergeConflict(source, target)).toBe('same_account');
  });

  it('refuses to merge a DM chat with a group chat in either direction', () => {
    const acc1 = addAccount();
    const acc2 = addAccount('other');
    const dm = addGroup(acc1, 'dm:USER_1');
    const group = addGroup(acc2, 'G1');
    expect(mergeConflict(dm, group)).toBe('dm_with_group');
    expect(mergeConflict(group, dm)).toBe('dm_with_group');
    expect(mappingsOf(dm)).toEqual(['dm:USER_1']);
  });

  it('merges the DM chats of one user on two accounts', () => {
    const acc1 = addAccount();
    const acc2 = addAccount('other');
    const dm1 = addGroup(acc1, 'dm:USER_1');
    const dm2 = addGroup(acc2, 'dm:USER_2');
    expect(mergeConflict(dm2, dm1)).toBeNull();
    expect(mappingsOf(dm1).sort()).toEqual(['dm:USER_1', 'dm:USER_2']);
  });
});

describe('identities', () => {
  it('auto-links users across accounts via union_openid and keeps manual names empty', () => {
    const acc1 = addAccount();
    const acc2 = addAccount('other');
    const u1 = identity.resolveOrCreateUser({
      accountId: acc1,
      platformUserId: 'open-a-1',
      unionOpenid: 'union-shared-1',
      platformUsername: '阿明',
      now: NOW,
    });
    const u1Again = identity.resolveOrCreateUser({
      accountId: acc2,
      platformUserId: 'open-b-1',
      unionOpenid: 'union-shared-1',
      platformUsername: '阿明',
      now: NOW,
    });
    expect(u1Again).toEqual(u1);

    const u2 = identity.resolveOrCreateUser({
      accountId: acc2,
      platformUserId: 'open-b-2',
      platformUsername: '小号',
      now: NOW,
    });
    expect(u2.userId).not.toBe(u1.userId);

    const { groupId } = identity.resolveOrCreateGroup({
      accountId: acc1,
      platformGroupId: 'grp-openid-1',
      platformGroupName: '测试群',
      now: NOW,
    });
    expect(
      handle.db
        .select()
        .from(groups)
        .all()
        .find((g) => g.id === groupId)?.name,
    ).toBe('');
    expect(
      handle.db
        .select()
        .from(groupMappings)
        .all()
        .find((m) => m.groupId === groupId)?.platformGroupName,
    ).toBe('测试群');

    // A new username refreshes the mapping and leaves users.display_name empty.
    identity.resolveOrCreateUser({
      accountId: acc1,
      platformUserId: 'open-a-1',
      platformUsername: '阿明改名了',
      now: NOW + 2000,
    });
    expect(
      handle.db
        .select()
        .from(userMappings)
        .all()
        .find((m) => m.platformUserId === 'open-a-1')?.platformUsername,
    ).toBe('阿明改名了');
    expect(
      handle.db
        .select()
        .from(users)
        .all()
        .find((u) => u.id === u1.userId)?.displayName,
    ).toBe('');
  });
});
