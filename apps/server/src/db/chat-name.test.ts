import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chatNameOf, keepNamesOfAccount } from './chat-name.js';
import { type DatabaseHandle, openDatabase } from './database.js';
import { IdentityRepository } from './identity.js';
import { accounts, groupMemberProfiles, groups, users } from './schema.js';

const NOW = 1_797_000_000_000;

describe('deleting an account', () => {
  let handle: DatabaseHandle;
  let identity: IdentityRepository;

  beforeEach(() => {
    handle = openDatabase(':memory:');
    identity = new IdentityRepository(handle);
    for (const id of ['acc_old', 'acc_new']) {
      handle.db
        .insert(accounts)
        .values({
          id,
          platform: 'mock',
          name: id,
          credentialsEnc: 'x',
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run();
    }
  });

  afterEach(() => handle.close());

  const chat = (platformGroupId: string, names: { platform?: string; manual?: string } = {}) =>
    identity.resolveOrCreateGroup({
      accountId: 'acc_old',
      platformGroupId,
      platformGroupName: names.platform,
      manualName: names.manual,
      now: NOW,
    }).groupId;
  const person = (platformUserId: string, platformUsername?: string, accountId = 'acc_old') =>
    identity.resolveOrCreateUser({
      accountId,
      platformUserId,
      platformUsername,
      unionOpenid: `union_${platformUserId}`,
      now: NOW,
    }).userId;
  const remove = () =>
    handle.db.transaction((tx) => {
      keepNamesOfAccount(tx, 'acc_old', NOW + 1);
      tx.delete(accounts).where(eq(accounts.id, 'acc_old')).run();
    });
  const displayName = (id: string) =>
    handle.db.select().from(users).where(eq(users.id, id)).get()?.displayName;

  it('leaves every chat with the name and the type it had', () => {
    person('U1', '小红');
    const renamed = person('U2', '小明');
    handle.db.update(users).set({ displayName: '明明' }).where(eq(users.id, renamed)).run();
    const ids = [
      chat('G_1', { platform: '读书会' }),
      chat('G_2', { platform: '读书会二群', manual: '二群' }),
      chat('G_3'),
      chat('dm:U1'),
      chat('dm:U2'),
      chat('dm:UNKNOWN'),
    ];
    const names = () => ids.map((id) => chatNameOf(handle, id));
    const before = names();
    expect(before).toEqual([
      { name: '读书会', chatType: 'group' },
      { name: '二群', chatType: 'group' },
      { name: '群 G_3', chatType: 'group' },
      { name: '与小红的私聊', chatType: 'dm' },
      { name: '与明明的私聊', chatType: 'dm' },
      { name: '与用户 UNKNOW的私聊', chatType: 'dm' },
    ]);
    remove();
    expect(names()).toEqual(before);
  });

  it('keeps the names of people only that account knew', () => {
    const known = person('U1', '小红');
    const nameless = person('U2');
    const shared = person('U3', '小刚');
    expect(person('U3', '刚刚', 'acc_new')).toBe(shared);
    remove();
    expect(displayName(known)).toBe('小红');
    expect(displayName(nameless)).toBe('');
    expect(displayName(shared)).toBe('');
  });

  it('leaves the nickname of a group in front of the username', () => {
    const userId = person('U1', 'xiaohong123');
    const named = chat('G_1');
    const plain = chat('G_2');
    identity.ensureMemberProfile({ groupId: named, userId, nickname: '小红', now: NOW });
    identity.ensureMemberProfile({ groupId: plain, userId, now: NOW });
    remove();
    expect(displayName(userId)).toBe('');
    const nicknames = handle.db.select().from(groupMemberProfiles).all();
    expect(Object.fromEntries(nicknames.map((p) => [p.groupId, p.nickname]))).toEqual({
      [named]: '小红',
      [plain]: 'xiaohong123',
    });
  });

  it('leaves a chat another account is in to follow its name there', () => {
    const own = chat('G_1', { platform: '旧名' });
    const other = identity.resolveOrCreateGroup({
      accountId: 'acc_new',
      platformGroupId: 'G_9',
      platformGroupName: '新名',
      now: NOW,
    }).groupId;
    identity.mergeGroups(own, other, NOW);
    remove();
    expect(handle.db.select().from(groups).where(eq(groups.id, other)).get()?.name).toBe('');
    expect(chatNameOf(handle, other).name).toBe('新名');
  });

  it('says so when nothing names a chat whose account was deleted before', () => {
    handle.db.insert(groups).values({ id: 'grp_left', createdAt: NOW, updatedAt: NOW }).run();
    expect(chatNameOf(handle, 'grp_left')).toEqual({
      name: '已删除账号的聊天',
      chatType: 'group',
    });
  });
});
