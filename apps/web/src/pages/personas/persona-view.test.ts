import { describe, expect, it } from 'vitest';
import { chatsText, parseTarget, promptExcerpt, soleAccount, targetOf } from './persona-view.js';

describe('the address of a character', () => {
  it('names the tab, the first one without a word', () => {
    expect(parseTarget('per_1')).toEqual({ id: 'per_1', tab: 'profile', goal: null });
    expect(parseTarget('per_1/judgment')).toEqual({ id: 'per_1', tab: 'judgment', goal: null });
    expect(parseTarget('per_1/nothing')).toEqual({ id: 'per_1', tab: 'profile', goal: null });
    expect(parseTarget(undefined)).toEqual({ id: undefined, tab: 'profile', goal: null });
    for (const tab of ['profile', 'memory'] as const) {
      expect(parseTarget(targetOf('per_1', tab))).toEqual({ id: 'per_1', tab, goal: null });
    }
    expect(targetOf('per_1', 'profile')).toBe('per_1');
  });

  it('names a setting, with a message', () => {
    const { goal } = parseTarget('per_1/judgment/chimeThreshold/msg_1');
    expect(goal).toEqual({ setting: 'chimeThreshold', messageId: 'msg_1' });
    expect(parseTarget('per_1/judgment/paceCrowd').goal).toEqual({ setting: 'paceCrowd' });
  });
});

describe('a card', () => {
  it('reads the prompt as text, without its headings', () => {
    expect(promptExcerpt('# 小圆\n你是小圆。\n\n## 性格\n- 开朗\n2. 爱笑\n#小圆 是话题')).toBe(
      '你是小圆。 开朗 爱笑 #小圆 是话题',
    );
    expect(promptExcerpt('## 性格\n')).toBe('');
  });

  it('names the chats, and the account they share', () => {
    const group = { accountId: 'acc_1', targetLabel: '测试群' };
    const dm = { accountId: 'acc_1', targetLabel: '小明' };
    expect(chatsText([])).toBe('还没有对话在用');
    expect(chatsText([group, dm])).toBe('2 个对话：测试群、小明');
    expect(soleAccount([group, dm])).toBe('acc_1');
    expect(soleAccount([group, { ...dm, accountId: 'acc_2' }])).toBeNull();
    expect(soleAccount([])).toBeNull();
  });
});
