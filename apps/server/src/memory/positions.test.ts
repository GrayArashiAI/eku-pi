import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import {
  accounts,
  entities,
  groups,
  modelGroups,
  personas,
  systemPromptVersions,
  turnSnapshots,
} from '../db/schema.js';
import {
  leftToSeqForCut,
  loadTurnStarts,
  oldestKeptTurnEnd,
  seqBelowNewest,
  turnStartsOnBranch,
} from './positions.js';

const NOW = 1_797_000_000_000;

describe('leftToSeqForCut', () => {
  const branchIds = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'];
  // Turn one starts at e2 with its batch (m1..m3), turn two at e5 (m5..m6).
  const at = (id: string, from: number, to: number) => ({
    batchEntryId: id,
    deliveredFromSeq: from,
    deliveredToSeq: to,
    endedAt: NOW,
  });
  const turnStarts = new Map([
    ['e2', at('e2', 1, 3)],
    ['e5', at('e5', 5, 6)],
  ]);

  it('keeps the batch of a turn that starts at the cut: every row below it has left', () => {
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e5', turnStarts })).toBe(4);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e2', turnStarts })).toBe(0);
  });

  it('reports the whole batch of a turn the cut splits, but not the rows after it', () => {
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e7', turnStarts })).toBe(6);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e4', turnStarts })).toBe(3);
  });

  it('keeps the batch of a turn whose batch entry follows its start, for a cut up to that entry', () => {
    // Turn two starts at e5 (a compaction, or a prompt a retry edited out); e7 carries m5..m6.
    const later = new Map([
      ['e2', at('e2', 1, 3)],
      ['e5', at('e7', 5, 6)],
    ]);
    for (const cut of ['e5', 'e6', 'e7']) {
      expect(leftToSeqForCut({ branchIds, firstKeptEntryId: cut, turnStarts: later })).toBe(4);
    }
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e8', turnStarts: later })).toBe(6);
  });

  it('walks back to the previous turn when the split turn has no snapshot', () => {
    const withoutSecond = new Map([['e2', at('e2', 1, 3)]]);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e7', turnStarts: withoutSecond })).toBe(
      3,
    );
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e5', turnStarts: withoutSecond })).toBe(
      3,
    );
  });

  it('reports nothing without a turn start at or before the cut', () => {
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'e1', turnStarts })).toBeNull();
    expect(
      leftToSeqForCut({ branchIds, firstKeptEntryId: 'e8', turnStarts: new Map() }),
    ).toBeNull();
  });

  it('throws for a cut that is not on the branch, or a batch entry not after its turn start', () => {
    expect(() => leftToSeqForCut({ branchIds, firstKeptEntryId: 'x9', turnStarts })).toThrow(
      'First kept entry x9 is not on the session branch',
    );
    expect(() =>
      leftToSeqForCut({
        branchIds,
        firstKeptEntryId: 'e6',
        turnStarts: new Map([['e5', at('e3', 5, 6)]]),
      }),
    ).toThrow('Batch entry e3 is not on the branch after its turn start');
  });
});

describe('oldestKeptTurnEnd', () => {
  const branchIds = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'];
  const at = (batchEntryId: string, endedAt: number) => ({
    batchEntryId,
    deliveredFromSeq: 1,
    deliveredToSeq: 1,
    endedAt,
  });
  // The third turn starts at e5 (a compaction, or a prompt a retry edited out); e6 has its batch.
  const turnStarts = new Map([
    ['e5', at('e6', NOW + 3)],
    ['e1', at('e1', NOW + 1)],
    ['e3', at('e3', NOW + 2)],
  ]);
  const since = (firstKeptEntryId: string) =>
    oldestKeptTurnEnd({ branchIds, firstKeptEntryId, turnStarts });

  it('is the end of the first turn whose batch is at or after the cut', () => {
    expect(since('e1')).toBe(NOW + 1);
    expect(since('e3')).toBe(NOW + 2);
    for (const cut of ['e5', 'e6']) expect(since(cut)).toBe(NOW + 3);
  });

  it('leaves out a turn the cut splits, whose batch the summary replaced', () => {
    expect(since('e2')).toBe(NOW + 2);
    expect(since('e4')).toBe(NOW + 3);
    expect(since('e7')).toBeNull();
  });

  it('throws for a cut that is not on the branch', () => {
    expect(() => since('x9')).toThrow('First kept entry x9 is not on the session branch');
  });
});

describe('turnStartsOnBranch', () => {
  const base = (id: string) => ({ id, parentId: null, timestamp: '2026-12-20T00:00:00.000Z' });
  const message = (id: string, role: 'user' | 'assistant'): SessionEntry =>
    ({ ...base(id), type: 'message', message: { role, content: id } }) as SessionEntry;
  const user = (id: string) => message(id, 'user');
  const reply = (id: string) => message(id, 'assistant');
  const compaction = (id: string): SessionEntry => ({
    ...base(id),
    type: 'compaction',
    summary: '摘要',
    firstKeptEntryId: 'u1',
    tokensBefore: 7000,
  });
  const editOut = (id: string, targetId: string): SessionEntry => ({
    ...base(id),
    type: 'context_edit',
    targetId,
    replacement: null,
  });
  const turn = (toEntryId: string, from: number, to: number) => ({
    toEntryId,
    deliveredFromSeq: from,
    deliveredToSeq: to,
    endedAt: NOW,
  });
  // Turn one delivered m1..m2 and she answered with m3; turn two delivered m4..m6.
  const ids = (branch: readonly SessionEntry[]) => branch.map((e) => e.id);

  it('finds the prompt of a turn that pi compacted before it, so a cut there keeps its batch', () => {
    const branch = [user('u1'), reply('a1'), compaction('c2'), user('u2'), reply('a2')];
    const starts = turnStartsOnBranch(
      branch,
      new Map([
        ['u1', turn('a1', 1, 2)],
        ['c2', turn('a2', 4, 6)],
      ]),
    );
    expect(starts).toEqual(
      new Map([
        ['u1', { batchEntryId: 'u1', deliveredFromSeq: 1, deliveredToSeq: 2, endedAt: NOW }],
        ['c2', { batchEntryId: 'u2', deliveredFromSeq: 4, deliveredToSeq: 6, endedAt: NOW }],
      ]),
    );
    const branchIds = ids(branch);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'u2', turnStarts: starts })).toBe(3);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'a2', turnStarts: starts })).toBe(6);
  });

  it('finds the prompt that a retry after a timeout sent the batch again in', () => {
    // The first prompt u2 and its steer s2 were edited out; pi compacted before the retried
    // prompt r2, which carries the batch and the steer.
    const branch = [
      user('u1'),
      reply('a1'),
      user('u2'),
      user('s2'),
      editOut('x1', 'u2'),
      editOut('x2', 's2'),
      compaction('c2'),
      user('r2'),
      reply('a2'),
    ];
    const starts = turnStartsOnBranch(
      branch,
      new Map([
        ['u1', turn('a1', 1, 2)],
        ['u2', turn('a2', 4, 6)],
      ]),
    );
    expect(starts.get('u2')).toEqual({
      batchEntryId: 'r2',
      deliveredFromSeq: 4,
      deliveredToSeq: 6,
      endedAt: NOW,
    });
    const branchIds = ids(branch);
    // pi moves a cut back over entries that are not in the context, to the first prompt; the
    // compaction before r2 stops that, so the cut can also be r2 itself.
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'u2', turnStarts: starts })).toBe(3);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'r2', turnStarts: starts })).toBe(3);
    expect(leftToSeqForCut({ branchIds, firstKeptEntryId: 'a2', turnStarts: starts })).toBe(6);
  });

  it('leaves out a turn without a user message of its own or whose last entry is off the branch', () => {
    const branch = [user('u1'), reply('a1'), reply('a2'), user('u3')];
    expect(
      turnStartsOnBranch(
        branch,
        new Map([
          ['a2', turn('a2', 4, 6)],
          ['u1', turn('zz', 1, 3)],
          ['u3', turn('a1', 7, 7)],
        ]),
      ),
    ).toEqual(new Map());
  });
});

describe('positions in the DB', () => {
  let handle: DatabaseHandle;
  let view: EntityViewKey;
  let entityId: string;

  beforeEach(() => {
    handle = openDatabase(':memory:');
    const accountId = newId('acc');
    handle.db
      .insert(accounts)
      .values({
        id: accountId,
        platform: 'mock',
        name: 'bot',
        credentialsEnc: 'x',
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    const groupId = newId('grp');
    handle.db.insert(groups).values({ id: groupId, createdAt: NOW, updatedAt: NOW }).run();
    view = { groupId, accountId };
    const personaId = newId('per');
    handle.db
      .insert(personas)
      .values({ id: personaId, name: 'p', createdAt: NOW, updatedAt: NOW })
      .run();
    const modelGroupId = newId('mg');
    handle.db
      .insert(modelGroups)
      .values({ id: modelGroupId, name: 'g', createdAt: NOW, updatedAt: NOW })
      .run();
    entityId = newId('ent');
    handle.db
      .insert(entities)
      .values({
        id: entityId,
        accountId,
        groupId,
        personaId,
        modelGroupId,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    handle.db.insert(systemPromptVersions).values({ hash: 'h', text: 's', createdAt: NOW }).run();
  });

  afterEach(() => {
    handle.close();
  });

  function snapshot(o: {
    fromEntryId: string | null;
    toEntryId?: string | null;
    delivered: [number, number] | null;
    createdAt?: number;
  }): void {
    handle.db
      .insert(turnSnapshots)
      .values({
        id: newId('trn'),
        entityId,
        groupId: view.groupId,
        triggerType: 'addressed',
        outcome: 'completed',
        providerId: 'p',
        modelId: 'm',
        systemPromptHash: 'h',
        fromEntryId: o.fromEntryId,
        toEntryId: o.toEntryId === undefined ? o.fromEntryId : o.toEntryId,
        deliveredFromSeq: o.delivered?.[0] ?? null,
        deliveredToSeq: o.delivered?.[1] ?? null,
        turnEntriesJson: '[]',
        createdAt: o.createdAt ?? NOW,
      })
      .run();
  }

  it('loads the ranges, last entries and ends of the turns that start at the given entries', () => {
    snapshot({ fromEntryId: 'e2', toEntryId: 'e4', delivered: [1, 3] });
    snapshot({ fromEntryId: 'e5', delivered: null });
    snapshot({ fromEntryId: 'e9', delivered: [8, 9] });
    expect(loadTurnStarts(handle, entityId, ['e1', 'e2', 'e5', 'e6'])).toEqual(
      new Map([['e2', { toEntryId: 'e4', deliveredFromSeq: 1, deliveredToSeq: 3, endedAt: NOW }]]),
    );
  });

  it('reads past one query of entry ids and prefers the newer of two snapshots on one entry', () => {
    const ids = Array.from({ length: 1201 }, (_, i) => `e${i}`);
    snapshot({ fromEntryId: 'e3', delivered: [1, 2] });
    snapshot({ fromEntryId: 'e1200', delivered: [10, 12], createdAt: NOW });
    snapshot({ fromEntryId: 'e1200', delivered: [20, 22], createdAt: NOW + 5 });
    expect(loadTurnStarts(handle, entityId, ids)).toEqual(
      new Map([
        ['e3', { toEntryId: 'e3', deliveredFromSeq: 1, deliveredToSeq: 2, endedAt: NOW }],
        [
          'e1200',
          { toEntryId: 'e1200', deliveredFromSeq: 20, deliveredToSeq: 22, endedAt: NOW + 5 },
        ],
      ]),
    );
    expect(loadTurnStarts(handle, entityId, [])).toEqual(new Map());
  });

  it('gives the seq below the newest n rows of the view', () => {
    const messages = new MessageRepository(handle);
    expect(seqBelowNewest(messages, view, 2)).toBe(0);
    expect(seqBelowNewest(messages, view, 0)).toBe(0);
    for (let i = 0; i < 5; i++) {
      messages.insertMessage(
        {
          id: newId('msg'),
          groupId: view.groupId,
          accountId: view.accountId,
          userId: null,
          platformMsgId: `p${i}`,
          msgIdx: `idx${i}`,
          direction: 'in',
          rawContent: `第 ${i} 句`,
          normalizedContent: `第 ${i} 句`,
          createdAt: NOW + i,
        },
        [],
      );
    }
    expect(seqBelowNewest(messages, view, 0)).toBe(5);
    expect(seqBelowNewest(messages, view, 2)).toBe(3);
    expect(seqBelowNewest(messages, view, 5)).toBe(0);
    expect(seqBelowNewest(messages, view, 30)).toBe(0);
    expect(() => seqBelowNewest(messages, view, -1)).toThrow('n must be a non-negative integer');
  });
});
