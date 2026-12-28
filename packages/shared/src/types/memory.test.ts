import { describe, expect, it } from 'vitest';
import {
  createMemoryEntrySchema,
  memoryAboutInputSchema,
  memoryCategorySchema,
  memoryLogDetailSchema,
  updateMemoryEntrySchema,
} from '../schemas/api.js';
import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_TOKENS,
  type MemoryLogDetail,
  memoryIdsOf,
  type OneShotAttemptRecord,
} from './memory.js';

const ATTEMPT: OneShotAttemptRecord = {
  providerId: 'prv_a',
  modelId: 'm1',
  durationMs: 1200,
  status: 'bad_answer',
  category: null,
  error: null,
  answer: '随便说说',
};

describe('memory categories', () => {
  it('lists every category once with a token', () => {
    expect(MEMORY_CATEGORIES).toEqual(memoryCategorySchema.options);
    expect(MEMORY_CATEGORIES.map((c) => MEMORY_CATEGORY_TOKENS[c])).toEqual([
      '个人',
      '群梗',
      '对我',
      '一时',
      '新闻',
    ]);
  });
});

describe('memory log details', () => {
  const details: MemoryLogDetail[] = [
    {
      action: 'position',
      spanId: 'msp_1',
      accountId: 'acc_1',
      reason: 'compaction',
      leftToSeq: 10,
      releaseToSeq: 10,
    },
    {
      action: 'gate',
      spanId: 'msp_1',
      fromSeq: 1,
      toSeq: 100,
      probability: null,
      threshold: 0.4,
      passed: true,
    },
    {
      action: 'extract',
      spanId: 'msp_1',
      fromSeq: 1,
      toSeq: 100,
      beforeRows: 0,
      afterRows: 50,
      gate: 0.7,
      answer: '新增｜个人｜u3｜m5｜小明住在大阪',
      applied: [
        { op: 'add', memoryId: 'mem_a', content: '小明住在大阪', ownerWordReplaced: false },
        {
          op: 'rewrite',
          memoryId: 'mem_b',
          before: '旧',
          after: '新',
          halfLifeBefore: 90,
          halfLifeAfter: 120,
          ownerWordReplaced: true,
        },
        {
          op: 'merge',
          memoryId: 'mem_c',
          fromIds: ['mem_d', 'mem_b'],
          content: '合并',
          halfLifeAfter: 60,
          ownerWordReplaced: false,
        },
        { op: 'delete', memoryId: 'mem_e', content: '删掉' },
      ],
      rejected: [{ line: '新增｜八卦｜u3｜m5｜x', reason: 'bad_category' }],
      attempts: [ATTEMPT],
    },
    {
      action: 'extract_failed',
      spanId: 'msp_1',
      fromSeq: 1,
      toSeq: 100,
      gate: null,
      kind: 'service',
      failures: 1,
      attempts: [
        { ...ATTEMPT, status: 'error', category: 'rate_limit', error: '429', answer: null },
      ],
    },
    { action: 'batch_skipped', spanId: 'msp_1', fromSeq: 1, toSeq: 100, failures: 3 },
    { action: 'age_skipped', spanId: 'msp_1', fromSeq: 1, toSeq: 40, rows: 40, maxAgeDays: 30 },
    {
      action: 'compact',
      before: 310,
      target: 250,
      answer: '合并｜1,2｜x',
      merged: [{ into: 'mem_f', from: ['mem_g', 'mem_h'] }],
      rejected: [],
      attempts: [],
    },
    { action: 'trim', removed: ['mem_i', 'mem_j'], reason: 'over_target' },
    {
      action: 'forget',
      memoryId: 'mem_k',
      category: 'news',
      halfLifeDays: 2,
      lastReviewedAt: 1000,
      forgetAt: 2000,
    },
    { action: 'recall_tool', query: '小明住在哪', picked: ['mem_a'], answer: '1', attempts: [] },
    { action: 'remember', memoryId: 'mem_l', sourceMessageId: 'msg_1' },
    { action: 'owner_edit', memoryId: 'mem_m', before: '旧', after: '新' },
  ];

  it('round-trips every action through the strict schema', () => {
    for (const detail of details) {
      expect(memoryLogDetailSchema.parse(JSON.parse(JSON.stringify(detail)))).toEqual(detail);
    }
  });

  it('names every memory id a detail mentions, once each', () => {
    const ids = Object.fromEntries(details.map((d) => [d.action, memoryIdsOf(d)]));
    expect(ids).toEqual({
      position: [],
      gate: [],
      extract: ['mem_a', 'mem_b', 'mem_c', 'mem_d', 'mem_e'],
      extract_failed: [],
      batch_skipped: [],
      age_skipped: [],
      compact: ['mem_f', 'mem_g', 'mem_h'],
      trim: ['mem_i', 'mem_j'],
      forget: ['mem_k'],
      recall_tool: ['mem_a'],
      remember: ['mem_l'],
      owner_edit: ['mem_m'],
    });
  });

  it('refuses unknown actions, extra keys and out-of-range values', () => {
    const position = details[0];
    for (const bad of [
      { ...position, action: 'moved' },
      { ...position, extra: 1 },
      { ...position, reason: 'restart' },
      { ...position, leftToSeq: -1 },
      { ...position, leftToSeq: 1.5 },
      { action: 'trim', removed: ['mem_i'], reason: 'over_cap' },
      {
        action: 'gate',
        spanId: 's',
        fromSeq: 1,
        toSeq: 2,
        probability: 1.2,
        threshold: 0.4,
        passed: true,
      },
      { action: 'owner_pin', memoryId: 'mem_m', before: null },
      {
        action: 'compact',
        before: 1,
        target: 1,
        answer: null,
        merged: [{ into: 'mem_f', from: ['mem_g'] }],
        rejected: [],
        attempts: [],
      },
    ]) {
      expect(memoryLogDetailSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('memory entry input', () => {
  it('takes the whole chat or distinct members as about, never both or neither', () => {
    expect(memoryAboutInputSchema.parse({ group: true })).toEqual({ group: true });
    expect(memoryAboutInputSchema.parse({ userIds: ['usr_1', 'usr_2'] })).toEqual({
      userIds: ['usr_1', 'usr_2'],
    });
    for (const bad of [
      { group: false },
      { userIds: [] },
      { userIds: ['usr_1', 'usr_1'] },
      { group: true, userIds: ['usr_1'] },
      {},
    ]) {
      expect(memoryAboutInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('creates with every field and edits text, category and about only', () => {
    const entry = {
      groupId: 'grp_1',
      personaId: 'per_1',
      category: 'personal',
      content: '小明住在大阪',
      about: { userIds: ['usr_1'] },
    };
    expect(createMemoryEntrySchema.parse(entry)).toEqual(entry);
    expect(createMemoryEntrySchema.safeParse({ ...entry, category: '个人' }).success).toBe(false);
    expect(createMemoryEntrySchema.safeParse({ ...entry, content: '' }).success).toBe(false);
    expect(createMemoryEntrySchema.safeParse({ ...entry, isKept: false }).success).toBe(false);
    expect(updateMemoryEntrySchema.parse({ category: 'news' })).toEqual({ category: 'news' });
    expect(updateMemoryEntrySchema.safeParse({ halfLifeDays: 30 }).success).toBe(false);
    expect(updateMemoryEntrySchema.safeParse({ lastReviewedAt: 1 }).success).toBe(false);
  });
});
