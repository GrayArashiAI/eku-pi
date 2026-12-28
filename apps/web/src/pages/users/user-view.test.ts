import { describe, expect, it } from 'vitest';
import type { GroupRow, UserRow } from '../../api/responses.js';
import {
  filterUsers,
  groupNames,
  groupsOf,
  inGroup,
  isBot,
  metByAccount,
  nicknameIn,
  otherNames,
} from './user-view.js';

function user(over: Partial<UserRow>): UserRow {
  return {
    id: 'usr_1',
    displayName: '',
    resolvedName: '小明',
    platformUsername: '小明',
    isOperator: false,
    salutation: null,
    isBotManual: false,
    botAllowAtReply: false,
    botCountInPace: false,
    decisionOddsMultiplier: 1,
    groupProfiles: [],
    mappings: [],
    ...over,
  };
}

const profile = (groupId: string, groupName: string, nickname: string | null) => ({
  groupId,
  groupName,
  nickname,
});

const mapping = (platformUserId: string, isBotPlatform = false) => ({
  id: `map_${platformUserId}`,
  accountId: 'acc_1',
  platformUserId,
  unionOpenid: null,
  isBotPlatform,
});

const ming = user({
  salutation: '明哥',
  groupProfiles: [
    profile('g1', '读书群', 'Ming 在读书'),
    profile('g2', '测试群', '小明'),
    profile('g3', '测试群', 'Ming 在读书'),
    profile('g4', '摄影群', ' '),
  ],
  mappings: [mapping('ABCDEF')],
});
const hong = user({
  id: 'usr_2',
  displayName: '小红',
  resolvedName: '小红',
  platformUsername: 'hong',
  mappings: [mapping('123456', true)],
});

describe('user names', () => {
  it('lists each other name once and leaves out the resolved one', () => {
    expect(otherNames(ming)).toEqual(['Ming 在读书']);
    expect(otherNames(hong)).toEqual(['hong']);
  });

  it('gives the nickname of one group, if there is one', () => {
    expect(['g1', 'g2', 'g4', 'g9'].map((id) => nicknameIn(ming, id))).toEqual([
      'Ming 在读书',
      '小明',
      null,
      null,
    ]);
  });

  it('lists groups of the same name once', () => {
    expect(groupNames(ming)).toEqual(['读书群', '测试群', '摄影群']);
  });

  it('counts both a marked and a reported bot', () => {
    expect(isBot(ming)).toBe(false);
    expect(isBot(hong)).toBe(true);
    expect(isBot(user({ isBotManual: true }))).toBe(true);
  });
});

describe('filterUsers', () => {
  const ids = (query: string) => filterUsers([ming, hong], query).map((u) => u.id);

  it('keeps everyone for an empty query', () => {
    expect(ids('  ')).toEqual(['usr_1', 'usr_2']);
  });

  it('finds users by any name, the salutation, a group or an id', () => {
    expect(ids('ming')).toEqual(['usr_1']);
    expect(ids('明哥')).toEqual(['usr_1']);
    expect(ids('摄影')).toEqual(['usr_1']);
    expect(ids('HONG')).toEqual(['usr_2']);
    expect(ids('usr_2')).toEqual(['usr_2']);
    expect(ids('abcd')).toEqual(['usr_1']);
  });

  it('needs every word to match', () => {
    expect(ids('小明 读书')).toEqual(['usr_1']);
    expect(ids('小红 读书')).toEqual([]);
  });
});

describe('users of one group', () => {
  const lan = user({ id: 'usr_3', groupProfiles: [profile('g3', '测试群', null)] });

  it('offers each group once, apart from others of the same name', () => {
    expect(groupsOf([ming, hong, lan])).toEqual([
      { id: 'g2', name: '测试群' },
      { id: 'g3', name: '测试群' },
      { id: 'g1', name: '读书群' },
      { id: 'g4', name: '摄影群' },
    ]);
    expect(groupsOf([hong])).toEqual([]);
  });

  it('keeps the members of the chosen group', () => {
    const ids = (groupId: string) => inGroup([ming, hong, lan], groupId).map((u) => u.id);
    expect(ids('g3')).toEqual(['usr_1', 'usr_3']);
    expect(ids('g4')).toEqual(['usr_1']);
  });
});

describe('metByAccount', () => {
  const at = (accountId: string, id: string) => ({ ...mapping(id), accountId });
  const group = (id: string, accountIds: string[]): GroupRow => ({
    id,
    name: '',
    resolvedName: id,
    platformGroupName: null,
    notes: null,
    lastMessageSeq: 0,
    mappings: accountIds.map((accountId) => ({
      id: `${id}_${accountId}`,
      accountId,
      platformGroupId: id,
    })),
  });
  const groups = [group('g1', ['a']), group('g2', ['b']), group('g3', []), group('g4', ['a', 'b'])];
  const both = user({
    id: 'both',
    mappings: [at('a', 'X'), at('b', 'Y')],
    groupProfiles: ['g1', 'g2', 'g4'].map((id) => profile(id, id, null)),
  });
  const onlyA = user({ id: 'only_a', mappings: [at('a', 'Z')] });
  const nobody = user({ id: 'nobody' });
  const seen = (accountId: string | null) => {
    const met = metByAccount([both, onlyA, nobody], groups, accountId);
    return [met.users.map((u) => u.id), met.groups.map((g) => g.id)];
  };

  it('gives each account the people and groups it has met', () => {
    expect(seen('a')).toEqual([
      ['both', 'only_a'],
      ['g1', 'g4'],
    ]);
    expect(seen('b')).toEqual([['both'], ['g2', 'g4']]);
  });

  it("leaves another account's groups out of a user's row", () => {
    const [row] = metByAccount([both], groups, 'a').users;
    expect(row && groupNames(row)).toEqual(['g1', 'g4']);
  });

  it('finds what no account knows any more', () => {
    expect(seen(null)).toEqual([['nobody'], ['g3']]);
  });
});
