import { encodeMentionToken } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { MessageContent } from '../adapters/platform.js';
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
import type { NewMessage, NewMessageMedia } from './messages.js';
import {
  accounts,
  entities,
  groupMemberProfiles,
  memories,
  messageMedia,
  messages,
  personas,
  turnSnapshots,
} from './schema.js';
import { TurnSnapshotRepository } from './turn-snapshots.js';

function count(table: typeof messages | typeof memories): number {
  return handle.db.select().from(table).all().length;
}

describe('data ownership', () => {
  it('keeps messages and memories when an entity is deleted', () => {
    const acc = addAccount();
    const groupId = addGroup(acc, 'g1');
    const personaId = addPersona();
    const entityId = addEntity(acc, groupId, personaId, addModelGroup());
    const view = { groupId, accountId: acc };
    insert(view);
    insert(view);
    addMemory(groupId, personaId);
    const snapshots = new TurnSnapshotRepository(handle);
    const hash = snapshots.ensureSystemPrompt('prompt', NOW);
    snapshots.insert({
      id: 'snap_1',
      entityId,
      groupId,
      triggerType: 'addressed',
      outcome: 'completed',
      providerId: 'p',
      modelId: 'm',
      systemPromptHash: hash,
      turnEntriesJson: '[]',
      createdAt: NOW,
    });

    handle.db.delete(entities).where(eq(entities.id, entityId)).run();

    expect(count(messages)).toBe(2);
    expect(count(memories)).toBe(1);
    const snap = handle.db.select().from(turnSnapshots).get();
    expect(snap?.entityId).toBeNull();
    expect(snap?.groupId).toBe(groupId);
  });

  it('keeps messages with a null account and memories when an account is deleted', () => {
    const acc = addAccount();
    const groupId = addGroup(acc, 'g1');
    const personaId = addPersona();
    const entityId = addEntity(acc, groupId, personaId, addModelGroup());
    const view = { groupId, accountId: acc };
    insert(view, {}, [{ ordinal: 0, kind: 'image', status: 'skipped', updatedAt: NOW }]);
    addMemory(groupId, personaId);

    handle.db.delete(accounts).where(eq(accounts.id, acc)).run();

    const rows = handle.db.select().from(messages).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.accountId).toBeNull();
    expect(handle.db.select().from(messageMedia).get()?.accountId).toBeNull();
    expect(count(memories)).toBe(1);
    expect(entityRepo.get(entityId)).toBeUndefined();
  });

  it('refuses to delete a persona that still has memories', () => {
    const acc = addAccount();
    const groupId = addGroup(acc, 'g1');
    const personaId = addPersona();
    addMemory(groupId, personaId);
    expect(() => handle.db.delete(personas).where(eq(personas.id, personaId)).run()).toThrow(
      /FOREIGN KEY/,
    );
  });

  it('keeps every memory about the whole chat or about members, never both or neither', () => {
    const acc = addAccount();
    const groupId = addGroup(acc, 'g1');
    const personaId = addPersona();
    const user = addUser(acc, 'u1');
    const id = addMemory(groupId, personaId, [user]);
    const set = (aboutGroup: boolean, ids: string[]) =>
      handle.db
        .update(memories)
        .set({ aboutGroup, aboutUserIdsJson: JSON.stringify(ids) })
        .where(eq(memories.id, id))
        .run();
    expect(() => set(false, [])).toThrow(/CHECK constraint failed: memories_about_present/);
    expect(() => set(true, [user])).toThrow(/CHECK constraint failed: memories_about_exclusive/);
    set(true, []);
    expect(handle.db.select().from(memories).get()).toMatchObject({
      aboutGroup: true,
      aboutUserIdsJson: '[]',
    });
  });
});

describe('message seq', () => {
  it('counts per group, skips duplicates and never reuses a deleted seq', () => {
    const acc = addAccount();
    const g1 = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const g2 = { groupId: addGroup(acc, 'g2'), accountId: acc };

    expect(insert(g1).seq).toBe(1);
    expect(insert(g1).seq).toBe(2);
    expect(insert(g2).seq).toBe(1);

    const first = insert(g1, { platformMsgId: 'dup' });
    const dup = insert(g1, { platformMsgId: 'dup', normalizedContent: 'other copy' });
    expect(first).toEqual({ inserted: true, id: first.id, seq: 3 });
    expect(dup.inserted).toBe(false);
    expect(dup.seq).toBe(3);
    expect(dup.id).toBe(first.id);
    if (!dup.inserted) expect(dup.existing.normalizedContent).not.toBe('other copy');
    expect(groupCounter(g1.groupId).lastMessageSeq).toBe(3);

    handle.db.delete(messages).where(eq(messages.id, first.id)).run();
    expect(insert(g1).seq).toBe(4);
  });

  it('rolls back the seq bump and the profile with a failing outer transaction', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const userId = addUser(acc, 'open-a');
    expect(() =>
      handle.db.transaction(
        () => {
          insert(view, { userId });
          identity.ensureMemberProfile({ groupId: view.groupId, userId, now: NOW });
          throw new Error('boom');
        },
        { behavior: 'immediate' },
      ),
    ).toThrow('boom');
    expect(count(messages)).toBe(0);
    expect(handle.db.select().from(groupMemberProfiles).all()).toHaveLength(0);
    expect(groupCounter(view.groupId)).toMatchObject({ lastMessageSeq: 0, lastUserShortId: 0 });
  });

  it('updates trigger state and ignores outbound rows for maxInboundSeqInView', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const a = insert(view);
    insert(view, { direction: 'out', platformMsgId: null });
    repo.updateTriggerState(a.id, { isAtBot: true, triggerKind: 'at' });
    expect(repo.getById(a.id)).toMatchObject({ isAtBot: true, triggerKind: 'at' });
    expect(repo.maxSeqInView(view)).toBe(2);
    expect(repo.maxInboundSeqInView(view)).toBe(1);
    expect(repo.maxSeqInView({ groupId: view.groupId, accountId: 'acc_other' })).toBe(0);
    expect(() =>
      repo.updateTriggerState('msg_missing', { isAtBot: true, triggerKind: null }),
    ).toThrow();
  });
});

describe('views', () => {
  it('lists the newest rows with an omitted count and can drop outbound rows', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    for (let i = 0; i < 5; i++) insert(view);
    insert(view, { direction: 'out', platformMsgId: null });
    insert(view);

    const all = repo.listInView(view, {
      afterSeq: null,
      toSeq: 7,
      limit: 3,
      excludeOutbound: false,
    });
    expect(all.rows.map((r) => r.seq)).toEqual([5, 6, 7]);
    expect(all.omitted).toBe(4);

    const inbound = repo.listInView(view, {
      afterSeq: 2,
      toSeq: 7,
      limit: 10,
      excludeOutbound: true,
    });
    expect(inbound.rows.map((r) => r.seq)).toEqual([3, 4, 5, 7]);
    expect(inbound.omitted).toBe(0);

    const capped = repo.listInView(view, {
      afterSeq: 2,
      toSeq: 6,
      limit: 2,
      excludeOutbound: true,
    });
    expect(capped.rows.map((r) => r.seq)).toEqual([4, 5]);
    expect(capped.omitted).toBe(1);

    const none = repo.listInView(view, {
      afterSeq: null,
      toSeq: 7,
      limit: 0,
      excludeOutbound: false,
    });
    expect(none).toEqual({ rows: [], omitted: 7 });
  });

  it('lists the text of her newest outbound rows up to a seq, oldest first', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const view = { groupId, accountId: acc1 };
    const out = (text: string, v = view) =>
      insert(v, { direction: 'out', platformMsgId: null, normalizedContent: text });
    out('一');
    insert(view, { normalizedContent: '群友' });
    out('二');
    out('');
    out('别的号', { groupId, accountId: acc2 });
    out('三');
    out('四');
    // Seqs count per group: the other account's row takes 5, so 三 is 6 and 四 is 7.
    const texts = (toSeq: number, limit: number) =>
      repo.recentOutboundTexts(view, { toSeq, limit });
    expect(texts(6, 3)).toEqual(['一', '二', '三']);
    expect(texts(7, 2)).toEqual(['三', '四']);
    expect(texts(7, 10)).toEqual(['一', '二', '三', '四']);
    expect(texts(7, 0)).toEqual([]);
  });

  it('lists the oldest rows above a cursor and counts them across seq gaps', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    // v1 holds seqs 1, 3, 5, 7, 8; v2's rows make the gaps.
    for (const view of [v1, v2, v1, v2, v1, v2, v1, v1]) insert(view);
    const seqs = (rows: { seq: number }[]) => rows.map((r) => r.seq);

    expect(seqs(repo.listAfterInView(v1, { afterSeq: 1, toSeq: 8, limit: 2 }))).toEqual([3, 5]);
    expect(seqs(repo.listAfterInView(v1, { afterSeq: 1, toSeq: 7, limit: 10 }))).toEqual([3, 5, 7]);
    expect(seqs(repo.listAfterInView(v1, { afterSeq: 2, toSeq: 2, limit: 10 }))).toEqual([]);
    expect(seqs(repo.listAfterInView(v2, { afterSeq: 0, toSeq: 8, limit: 10 }))).toEqual([2, 4, 6]);
    expect(repo.listAfterInView(v1, { afterSeq: 0, toSeq: 8, limit: 0 })).toEqual([]);
    expect(repo.countInView(v1, { afterSeq: 1, toSeq: 7 })).toBe(3);
    expect(repo.countInView(v1, { afterSeq: 0, toSeq: 8 })).toBe(5);
    expect(repo.countInView(v2, { afterSeq: 6, toSeq: 8 })).toBe(0);
  });

  it('ignores ids from another view and finds rows by seq and msg_idx within the view', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    const a = insert(v1, { msgIdx: 'IDX_A' });
    const b = insert(v2, { msgIdx: 'IDX_B' });
    const c = insert(v1);
    expect(repo.listInViewByIds(v1, [c.id, b.id, a.id]).map((r) => r.id)).toEqual([a.id, c.id]);
    expect(repo.findInViewBySeq(v1, b.seq)).toBeUndefined();
    expect(repo.findInViewBySeq(v2, b.seq)?.id).toBe(b.id);
    expect(repo.findInViewByMsgIdx(v1, 'IDX_A')?.id).toBe(a.id);
    expect(repo.findInViewByMsgIdx(v1, 'IDX_B')).toBeUndefined();
  });

  it('finds rows by their words and attachments, newest first', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const view = { groupId, accountId: acc1 };
    const said = (text: string, media: Partial<NewMessageMedia>[] = [], v = view) =>
      insert(
        v,
        { normalizedContent: text },
        media.map((m, ordinal) => ({
          ordinal,
          kind: 'image',
          status: 'skipped',
          updatedAt: NOW,
          ...m,
        })),
      ).id;
    const find = (text: string, ...files: Array<[label: string, contentId: string | null]>) =>
      repo
        .listInViewByContent(view, {
          text,
          attachments: files.map(([label, contentId]) => ({ label, contentId })),
        })
        .map((r) => r.id);

    const first = said(`${encodeMentionToken('self')} 早 安`);
    const second = said('早\n安');
    const withA = said('早安', [{ label: 'A.jpg' }]);
    const withB = said('早安', [{ label: 'B.jpg' }]);
    said('早安', [], { groupId, accountId: acc2 });
    said('早安呀');
    const both = said('', [{ label: 'A.jpg' }, { label: 'B.jpg' }]);
    const onlyA = said('', [{ label: 'A.jpg' }]);
    const sent = said('', [{ kind: 'sticker', label: '开心', contentId: 'c1' }]);

    expect(find(' 早安 ')).toEqual([second, first]);
    expect(find('早安', ['A.jpg', null])).toEqual([withA]);
    expect(find('早安', ['B.jpg', 'c2'])).toEqual([withB]);
    expect(find('早安', ['C.jpg', null])).toEqual([]);
    expect(find('', ['B.jpg', null], ['A.jpg', null])).toEqual([both]);
    expect(find('', ['A.jpg', null])).toEqual([onlyA]);
    expect(find('', ['C1.jpg', 'c1'])).toEqual([sent]);
    expect(find('晚安')).toEqual([]);
  });

  it('tells replies with the same words apart by what they reply to', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const said = (text: string, over: Partial<NewMessage> = {}) =>
      insert(view, { normalizedContent: text, ...over }).id;
    const reply = (refMessageId: string | null) => said('好', { refMsgIdx: 'IDX', refMessageId });
    const find = (quotes?: MessageContent | null) =>
      repo
        .listInViewByContent(view, {
          text: '好',
          attachments: [],
          ...(quotes === undefined ? {} : { quotes }),
        })
        .map((r) => r.id);

    const plain = said('好');
    const toMorning = reply(said('早'));
    const toNight = reply(said('晚安'));
    const toUnknown = reply(null);

    expect(find()).toEqual([toUnknown, toNight, toMorning, plain]);
    expect(find({ text: '早', attachments: [] })).toEqual([toUnknown, toMorning]);
    expect(find(null)).toEqual([toUnknown, toNight, toMorning]);
  });

  it('finds an author by a stretch of the message index', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const view = { groupId, accountId: acc1 };
    const alice = addUser(acc1, 'alice');
    insert(view, { userId: alice, msgIdx: 'IDX_1_A' });
    insert(view, { direction: 'out', msgIdx: 'IDX_2_B' });
    insert({ groupId, accountId: acc2 }, { msgIdx: 'IDX_3_C' });
    insert(view);

    const authorOf = (text: string) => repo.findAuthorInView(view, { at: 6, text });
    expect(authorOf('A')).toEqual({ direction: 'in', userId: alice });
    expect(authorOf('B')).toEqual({ direction: 'out', userId: null });
    expect(authorOf('C')).toBeUndefined();
    expect(authorOf('1')).toBeUndefined();
  });

  it('lists recent inbound rows above the cursor', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const old = insert(view, { triggerKind: 'at', createdAt: NOW - 10_000 });
    const plain = insert(view);
    insert(view, { direction: 'out' });
    const t2 = insert(view, { triggerKind: 'reply' });
    expect(
      repo.listInboundSince(view, { afterSeq: null, sinceCreatedAt: NOW }).map((r) => r.id),
    ).toEqual([plain.id, t2.id]);
    expect(
      repo
        .listInboundSince(view, { afterSeq: plain.seq, sinceCreatedAt: NOW - 20_000 })
        .map((r) => r.id),
    ).toEqual([t2.id]);
    expect(old.seq).toBe(1);
  });
});

describe('passive reply tokens', () => {
  function setup() {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const alice = addUser(acc, 'alice');
    const bob = addUser(acc, 'bob');
    const passive = { passiveReplyExpiresAt: NOW + 3_600_000, passiveReplyRemaining: 2 };
    const trigger = insert(view, { userId: alice, ...passive });
    const newerFromBob = insert(view, { userId: bob, ...passive });
    return { view, alice, bob, trigger, newerFromBob };
  }

  it('prefers the trigger message, then the sender, then anyone', () => {
    const { view, alice, trigger, newerFromBob } = setup();
    const input = {
      view,
      triggerMessageId: trigger.id,
      triggerUserId: alice,
      allowAnySender: true,
      now: NOW + 1000,
    };
    const t1 = repo.acquirePassiveReplyToken(input);
    expect(t1).toEqual({
      messageId: trigger.id,
      platformMsgId: repo.getById(trigger.id)?.platformMsgId,
      msgSeq: 1,
    });
    const t2 = repo.acquirePassiveReplyToken(input);
    expect(t2?.messageId).toBe(trigger.id);
    expect(t2?.msgSeq).toBe(2);
    // The trigger is used up and alice has no other message: anyone's newest is next.
    const t3 = repo.acquirePassiveReplyToken(input);
    expect(t3?.messageId).toBe(newerFromBob.id);
    expect(t3?.msgSeq).toBe(1);
  });

  it('falls back to the sender’s newest message, and to null when other senders are not allowed', () => {
    const { view, alice, trigger } = setup();
    const aliceNewer = insert(view, {
      userId: alice,
      passiveReplyExpiresAt: NOW + 3_600_000,
      passiveReplyRemaining: 1,
    });
    repo.markPassiveRejected(trigger.id);
    const input = {
      view,
      triggerMessageId: trigger.id,
      triggerUserId: alice,
      allowAnySender: false,
      now: NOW + 1000,
    };
    expect(repo.acquirePassiveReplyToken(input)?.messageId).toBe(aliceNewer.id);
    expect(repo.acquirePassiveReplyToken(input)).toBeNull();
  });

  it('allocates fresh sequence numbers and ignores expired or rejected tokens', () => {
    const { view, alice, trigger } = setup();
    const token = repo.acquirePassiveReplyToken({
      view,
      triggerMessageId: trigger.id,
      triggerUserId: alice,
      allowAnySender: true,
      now: NOW + 1000,
    });
    expect(token?.msgSeq).toBe(1);
    expect(repo.allocatePassiveSeq(trigger.id)).toBe(2);
    expect(
      repo.acquirePassiveReplyToken({
        view,
        triggerMessageId: trigger.id,
        triggerUserId: null,
        allowAnySender: false,
        now: NOW + 1000,
      })?.msgSeq,
    ).toBe(3);
    expect(
      repo.acquirePassiveReplyToken({
        view,
        triggerMessageId: null,
        triggerUserId: null,
        allowAnySender: true,
        now: NOW + 7_200_000,
      }),
    ).toBeNull();
  });
});

describe('chat search', () => {
  it('uses FTS for 3+ characters and LIKE for 2, scoped to the view', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    const texts = ['大家早上好', '中午去吃拉面吗', '我今天想吃闪电泡芙', '下午还要开会', '晚上见'];
    const ids = texts.map((t) => insert(v1, { normalizedContent: t }).id);
    insert(v2, { normalizedContent: '另一个机器人也看到闪电泡芙和拉面' });

    const fts = repo.searchInView({ view: v1, query: '闪电泡芙', limit: 10 });
    expect(fts.map((h) => h.id)).toEqual([ids[1], ids[2], ids[3]]);

    const like = repo.searchInView({ view: v1, query: '拉面', limit: 10 });
    expect(like.map((h) => h.id)).toEqual([ids[0], ids[1], ids[2]]);

    const latest = repo.searchInView({ view: v1, limit: 2 });
    expect(latest.map((h) => h.id)).toEqual([ids[3], ids[4]]);
    expect(repo.searchInView({ view: v1, query: '%', limit: 5 })).toEqual([]);
  });

  it('finds what a voice message says, within the view', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    const voice = (asrText: string | null): NewMessageMedia => ({
      ordinal: 0,
      kind: 'audio',
      status: 'skipped',
      asrText,
      updatedAt: NOW,
    });
    const hit = insert(v1, { normalizedContent: '' }, [voice('明天下午三点去看电影')]);
    const next = insert(v1, { normalizedContent: '' }, [voice(null)]);
    insert(v1);
    insert(v2, { normalizedContent: '' }, [voice('我也要去看电影')]);
    const found = (query: string) =>
      repo.searchInView({ view: v1, query, limit: 10 }).map((r) => r.id);

    // A hit brings its neighbours, so a second hit would show the row after `next`.
    expect(found('下午三点')).toEqual([hit.id, next.id]);
    expect(found('电影')).toEqual([hit.id, next.id]);
    expect(found('%')).toEqual([]);
  });

  it('searches several views at once, each from one of its messages on', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    const v3 = { groupId: addGroup(acc1, 'g2'), accountId: acc1 };
    insert(v1, { normalizedContent: '第一次去看电影' });
    const first = insert(v1, { normalizedContent: '第二次去看电影' });
    insert(v2, { normalizedContent: '别的账号也去看电影' });
    const spoken = insert(v3, { normalizedContent: '' }, [
      { ordinal: 0, kind: 'audio', status: 'skipped', asrText: '一起去看电影', updatedAt: NOW },
    ]);
    insert(v3, { normalizedContent: '那就去吃饭' });
    const chats = [
      { ...v1, entityId: 'ent_1', fromSeq: first.seq },
      { ...v3, entityId: 'ent_3', fromSeq: 1 },
    ];
    const hits = (query: string, rest: { beforePk?: number; limit?: number } = {}) =>
      repo.searchInChats({ chats, query, limit: 10, ...rest });

    expect(hits('去看电影').map((r) => r.id)).toEqual([spoken.id, first.id]);
    expect(hits('电影').map((r) => r.id)).toEqual([spoken.id, first.id]);
    expect(hits('电影', { limit: 1 }).map((r) => r.id)).toEqual([spoken.id]);
    const beforePk = hits('电影')[0]?.pk;
    expect(hits('电影', { beforePk }).map((r) => r.id)).toEqual([first.id]);
    expect(repo.searchInChats({ chats: [], query: '电影', limit: 10 })).toEqual([]);
  });

  it('does not search the user ids in mentions', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const named = insert(view, { normalizedContent: 'SELF 是什么' });
    for (let i = 0; i < 3; i++) insert(view, { normalizedContent: '\uE000self\uE001 早上好' });
    const both = insert(view, { normalizedContent: '\uE000self\uE001 self 是什么' });
    const chats = [{ ...view, entityId: 'ent_1', fromSeq: 1 }];
    const hits = (query: string) => repo.searchInChats({ chats, query, limit: 2 }).map((r) => r.id);
    expect(hits('self')).toEqual([both.id, named.id]);
    expect(hits('el')).toEqual([both.id, named.id]);
  });

  it('does not search the user ids in mentions of a view', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const named = insert(view, { normalizedContent: 'SELF 是什么' });
    // More than one page of rows that only mention.
    for (let i = 0; i < 60; i++) insert(view, { normalizedContent: '\uE000self\uE001 早上好' });
    const spoken = insert(view, { normalizedContent: '\uE000self\uE001' }, [
      { ordinal: 0, kind: 'audio', status: 'skipped', asrText: '去看电影', updatedAt: NOW },
    ]);
    const found = (query: string, rest: { beforeSeq?: number; limit?: number } = {}) =>
      repo.searchInView({ view, query, limit: 10, ...rest }).map((r) => r.seq);

    expect(found('self')).toEqual([named.seq, named.seq + 1]);
    expect(found('el')).toEqual([named.seq, named.seq + 1]);
    // Nothing before the hit says it.
    expect(found('self', { beforeSeq: named.seq, limit: 1 })).toEqual([]);
    expect(found('电影')).toEqual([spoken.seq - 1, spoken.seq]);
  });

  it('takes neighbours from the view, not seq ± 1', () => {
    const acc1 = addAccount();
    const acc2 = addAccount();
    const groupId = addGroup(acc1, 'g1');
    const v1 = { groupId, accountId: acc1 };
    const v2 = { groupId, accountId: acc2 };
    const before = insert(v1, { normalizedContent: '前一条' });
    insert(v2, { normalizedContent: '别的账号插进来' });
    const hit = insert(v1, { normalizedContent: '关键字在这里' });
    insert(v2, { normalizedContent: '别的账号又插进来' });
    const after = insert(v1, { normalizedContent: '后一条' });

    const rows = repo.searchInView({ view: v1, query: '关键字', limit: 10 });
    expect(rows.map((r) => r.seq)).toEqual([before.seq, hit.seq, after.seq]);
  });

  it('filters by sender and time', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const alice = addUser(acc, 'alice');
    const hers = insert(view, {
      userId: alice,
      normalizedContent: '一起吃火锅吧',
      createdAt: NOW + 10,
    });
    const between = insert(view, { createdAt: NOW + 12 });
    const later = insert(view, { normalizedContent: '火锅太辣了', createdAt: NOW + 20 });
    const last = insert(view, { createdAt: NOW + 21 });
    const found = (filter: { userId?: string; fromTime?: number }) =>
      repo.searchInView({ view, query: '火锅', limit: 5, ...filter }).map((r) => r.seq);
    // A hit brings its neighbours, whatever the filter.
    expect(found({ userId: alice })).toEqual([hers.seq, between.seq]);
    expect(found({ fromTime: NOW + 15 })).toEqual([between.seq, later.seq, last.seq]);
  });
});
