import {
  DEFAULT_PERSONA_MEMORY_CONFIG,
  type MemoryCategory,
  type PersonaMemoryConfig,
} from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { presentPeople, rankCandidates, topicTerms } from './candidates.js';
import { MS_PER_DAY } from './forgetting.js';
import type { MemoryEntryRow } from './types.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const CFG: PersonaMemoryConfig = DEFAULT_PERSONA_MEMORY_CONFIG;

let counter = 0;

/**
 * An active entry about `about` ('group' or users.id list), reviewed `ageDays` before NOW, its
 * newest source `sourceAgeDays` before NOW (default: when it was reviewed).
 */
function entry(
  content: string,
  about: 'group' | readonly string[],
  o: {
    ageDays?: number;
    sourceAgeDays?: number;
    isKept?: boolean;
    category?: MemoryCategory;
    id?: string;
  } = {},
): MemoryEntryRow {
  counter += 1;
  const at = NOW - (o.ageDays ?? 1) * MS_PER_DAY;
  const sourceAt = NOW - (o.sourceAgeDays ?? o.ageDays ?? 1) * MS_PER_DAY;
  const category = o.category ?? 'personal';
  const ids = about === 'group' ? [] : [...about];
  return {
    id: o.id ?? `mem_${String(counter).padStart(4, '0')}`,
    groupId: 'grp_1',
    personaId: 'per_1',
    category,
    content,
    aboutGroup: about === 'group',
    aboutUserIdsJson: JSON.stringify(ids),
    aboutNamesJson: JSON.stringify(Object.fromEntries(ids.map((id) => [id, id]))),
    sourceMessageIdsJson: '[]',
    sourceLastMsgAt: sourceAt,
    lastReviewedAt: at,
    halfLifeFactor: 1,
    reviewCount: 0,
    origin: o.isKept ? 'owner' : 'extracted',
    isKept: o.isKept ?? false,
    status: 'active',
    mergedIntoId: null,
    endedAt: null,
    endReason: null,
    createdAt: at,
    updatedAt: at,
  };
}

function rank(
  entries: readonly MemoryEntryRow[],
  o: {
    senders?: readonly string[];
    present?: readonly string[];
    topic?: string;
    excluded?: readonly string[];
    cfg?: Partial<PersonaMemoryConfig>;
  } = {},
): string[] {
  return rankCandidates(entries, {
    triggerSenders: new Set(o.senders ?? []),
    present: new Set([...(o.senders ?? []), ...(o.present ?? [])]),
    topicTerms: topicTerms(o.topic ?? ''),
    excluded: new Set(o.excluded ?? []),
    now: NOW,
    cfg: { ...CFG, ...o.cfg },
  }).map((e) => e.content);
}

describe('topicTerms', () => {
  it('takes CJK bigrams and ASCII words of two or more characters, lowercased', () => {
    expect(topicTerms('小明搬到大阪')).toEqual(new Set(['小明', '明搬', '搬到', '到大', '大阪']));
    expect(topicTerms('RTX 4090 跑 Elden Ring a')).toEqual(
      new Set(['rtx', '4090', 'elden', 'ring']),
    );
    expect(topicTerms('一起玩ゲーム')).toEqual(new Set(['一起', '起玩', '玩ゲ', 'ゲー', 'ーム']));
    expect(topicTerms('大阪、东京')).toEqual(new Set(['大阪', '东京']));
  });

  it('leaves mention tokens out', () => {
    expect(topicTerms('\uE000usr_abc123\uE001 大阪')).toEqual(new Set(['大阪']));
  });
});

describe('rankCandidates', () => {
  it('ranks entries about a trigger sender, then about others present, then by topic', () => {
    const entries = [
      entry('群里周五晚上打本', 'group'),
      entry('小红喜欢猫', ['usr_red']),
      entry('小蓝住在大阪', ['usr_blue']),
      entry('小绿去大阪读书', ['usr_green']),
      entry('小紫养了一只狗', ['usr_purple']),
      entry('大家说周五晚上不加班', 'group'),
    ];
    expect(
      rank(entries, {
        senders: ['usr_blue'],
        present: ['usr_red'],
        topic: '周五晚上去大阪吗',
      }),
    ).toEqual([
      '小蓝住在大阪',
      '小红喜欢猫',
      // Tier 2 by shared terms: 周五、五晚、晚上 for both chat-wide entries, 去大、大阪 for
      // 小绿's; 小紫's shares none.
      '群里周五晚上打本',
      '大家说周五晚上不加班',
      '小绿去大阪读书',
    ]);
  });

  it('needs proactiveRecallTopicMinShared shared terms for an entry outside the present people', () => {
    const entries = [entry('大阪的拉面很好吃', 'group'), entry('阿杰住在大阪', ['usr_jie'])];
    expect(rank(entries, { topic: '去大阪' })).toEqual([]);
    expect(rank(entries, { topic: '去大阪', cfg: { proactiveRecallTopicMinShared: 1 } })).toEqual([
      '大阪的拉面很好吃',
      '阿杰住在大阪',
    ]);
    expect(rank(entries, { topic: '大阪拉面' })).toEqual(['大阪的拉面很好吃']);
  });

  it('orders a tier by shared terms, then clarity with kept entries clear, then the newest source', () => {
    const entries = [
      entry('小红上周去了京都', ['usr_red'], { ageDays: 30 }),
      entry('小红不吃香菜', ['usr_red'], { ageDays: 300, isKept: true }),
      entry('小红养猫', ['usr_red'], { ageDays: 2, sourceAgeDays: 5 }),
      entry('小红的猫叫团子', ['usr_red'], { ageDays: 2, sourceAgeDays: 3 }),
      entry('小红在京都工作', ['usr_red'], { ageDays: 10 }),
    ];
    // Equal shared terms and clarity (reviewed at the same time) go to the newer source.
    expect(rank(entries, { senders: ['usr_red'], topic: '京都好玩吗' })).toEqual([
      '小红在京都工作',
      '小红上周去了京都',
      '小红不吃香菜',
      '小红的猫叫团子',
      '小红养猫',
    ]);
  });

  it('leaves out faded and excluded entries and keeps the first proactiveRecallCandidates', () => {
    const faded = entry('小红那天迟到了', ['usr_red'], {
      category: 'ephemeral_event',
      ageDays: 20,
    });
    const excluded = entry('小红喜欢猫', ['usr_red'], { id: 'mem_excluded' });
    const many = Array.from({ length: 70 }, (_, i) =>
      entry(`小红的第${i}件事`, ['usr_red'], { ageDays: 1 + i / 100 }),
    );
    const ranked = rank([faded, excluded, ...many], {
      senders: ['usr_red'],
      excluded: ['mem_excluded'],
    });
    expect(ranked).toHaveLength(CFG.proactiveRecallCandidates);
    expect(CFG.proactiveRecallCandidates).toBe(60);
    expect(ranked).not.toContain('小红那天迟到了');
    expect(ranked).not.toContain('小红喜欢猫');
    expect(ranked[0]).toBe('小红的第0件事');
    expect(
      rank([faded, ...many], { senders: ['usr_red'], cfg: { proactiveRecallCandidates: 2 } }),
    ).toEqual(['小红的第0件事', '小红的第1件事']);
  });

  it('refuses an entry that is not active', () => {
    expect(() => rank([{ ...entry('x', 'group'), status: 'forgotten' }])).toThrow(/not active/);
  });
});

describe('presentPeople', () => {
  const row = (seq: number, userId: string | null, mentions: string[] = []) => ({
    seq,
    userId,
    mentionedUserIdsJson: JSON.stringify(mentions),
  });

  it('lists trigger senders first, newest trigger first, then the window by newest appearance', () => {
    const window = [
      row(1, 'usr_a'),
      row(2, 'usr_b', ['usr_c']),
      row(3, null, ['usr_d']),
      row(4, 'usr_e'),
      row(5, 'usr_a'),
    ];
    const triggers = [row(2, 'usr_b'), row(4, 'usr_e')];
    expect(presentPeople(window, triggers)).toEqual({
      triggerSenders: ['usr_e', 'usr_b'],
      present: ['usr_e', 'usr_b', 'usr_a', 'usr_d', 'usr_c'],
    });
  });

  it('counts a trigger sender outside the window', () => {
    expect(presentPeople([row(9, 'usr_a')], [row(1, 'usr_z')])).toEqual({
      triggerSenders: ['usr_z'],
      present: ['usr_z', 'usr_a'],
    });
  });
});
