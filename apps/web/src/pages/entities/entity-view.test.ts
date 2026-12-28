import { describe, expect, it } from 'vitest';
import type { GroupRow } from '../../api/responses.js';
import { accountMove } from './entity-view.js';

const group = (id: string, resolvedName: string, ...accountIds: string[]): GroupRow => ({
  id,
  name: '',
  resolvedName,
  platformGroupName: resolvedName,
  notes: null,
  lastMessageSeq: 0,
  mappings: accountIds.map((accountId) => ({
    id: `${id}-${accountId}`,
    accountId,
    platformGroupId: `${id}-openid`,
  })),
});
const entity = { groupId: 'g_test', targetLabel: '测试群' };

describe('accountMove', () => {
  it("offers the account's unconnected chats and suggests the one of the same name", () => {
    const groups = [
      group('g_test', '测试群', 'acc_test'),
      group('g_main', '测试群', 'acc_main'),
      group('g_free', '闲聊', 'acc_main'),
      group('g_busy', '画画', 'acc_main'),
      group('g_other', '测试群', 'acc_other'),
    ];
    const move = accountMove(entity, 'acc_main', groups, [
      { accountId: 'acc_main', groupId: 'g_busy' },
      { accountId: 'acc_other', groupId: 'g_free' },
    ]);
    expect(move.isShared).toBe(false);
    expect(move.candidates.map((g) => g.id)).toEqual(['g_main', 'g_free']);
    expect(move.suggestedId).toBe('g_main');
  });

  it('suggests nothing when two chats have the name, or none', () => {
    const twins = [group('g_a', '测试群', 'acc_main'), group('g_b', '测试群', 'acc_main')];
    expect(accountMove(entity, 'acc_main', twins, []).suggestedId).toBeNull();
    const none = accountMove(entity, 'acc_main', [group('g_test', '测试群', 'acc_test')], []);
    expect(none).toEqual({ isShared: false, candidates: [], suggestedId: null });
  });

  it('has nothing to pick when both accounts share the record', () => {
    const groups = [group('g_test', '测试群', 'acc_test', 'acc_main')];
    expect(accountMove(entity, 'acc_main', groups, [])).toEqual({
      isShared: true,
      candidates: [],
      suggestedId: null,
    });
  });
});
