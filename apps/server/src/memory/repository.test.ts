import type { MemoryLogDetail, OneShotAttemptRecord } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { newId } from '../db/ids.js';
import type { EntityViewKey } from '../db/messages.js';
import {
  accounts,
  entities,
  groups,
  memoryLogEntries,
  memoryLogs,
  memorySpans,
  modelGroups,
  personas,
  systemPromptVersions,
  turnSnapshots,
} from '../db/schema.js';
import { MemoryRepository, type NewMemoryEntry, parsePageCursor, type Tx } from './repository.js';
import { SpanCursorMovedError } from './types.js';

const NOW = 1_797_000_000_000;

let handle: DatabaseHandle;
let repo: MemoryRepository;

beforeEach(() => {
  handle = openDatabase(':memory:');
  repo = new MemoryRepository(handle);
});

afterEach(() => {
  handle.close();
});

function addAccount(): string {
  const id = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

function addGroup(): string {
  const id = newId('grp');
  handle.db.insert(groups).values({ id, createdAt: NOW, updatedAt: NOW }).run();
  return id;
}

function addPersona(): string {
  const id = newId('per');
  handle.db.insert(personas).values({ id, name: 'p', createdAt: NOW, updatedAt: NOW }).run();
  return id;
}

function addEntity(view: EntityViewKey, personaId: string): string {
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'g', createdAt: NOW, updatedAt: NOW })
    .run();
  const id = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id,
      accountId: view.accountId,
      groupId: view.groupId,
      personaId,
      modelGroupId,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

function newEntry(
  groupId: string,
  personaId: string,
  over: Partial<NewMemoryEntry> = {},
): NewMemoryEntry {
  return {
    groupId,
    personaId,
    category: 'personal',
    content: '喜欢吃甜食',
    aboutGroup: true,
    aboutUserIdsJson: '[]',
    aboutNamesJson: '{}',
    sourceMessageIdsJson: '[]',
    sourceLastMsgAt: NOW,
    lastReviewedAt: NOW,
    halfLifeFactor: 1,
    origin: 'extracted',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function spansOf(view: EntityViewKey) {
  return handle.db
    .select()
    .from(memorySpans)
    .all()
    .filter((s) => s.groupId === view.groupId && s.accountId === view.accountId)
    .sort((a, b) => a.startAfterSeq - b.startAfterSeq || a.createdAt - b.createdAt);
}

const ATTEMPT: OneShotAttemptRecord = {
  providerId: 'prv',
  modelId: 'm',
  durationMs: 10,
  status: 'ok',
  category: null,
  error: null,
  answer: '无',
};

describe('spans', () => {
  let view: EntityViewKey;
  let personaA: string;
  let personaB: string;

  beforeEach(() => {
    view = { groupId: addGroup(), accountId: addAccount() };
    personaA = addPersona();
    personaB = addPersona();
  });

  it('opens one span per view from 0 and returns it until it closes', () => {
    const span = repo.ensureOpenSpan(view, personaA, NOW);
    expect(span).toMatchObject({
      groupId: view.groupId,
      accountId: view.accountId,
      personaId: personaA,
      startAfterSeq: 0,
      endSeq: null,
      extractedToSeq: 0,
      releaseToSeq: 0,
      batchFailures: 0,
      failureStreak: 0,
    });
    expect(span.id).toMatch(/^msp_/);
    // An existing open span is used as it is, whatever persona asks.
    expect(repo.ensureOpenSpan(view, personaB, NOW + 1)).toEqual(span);
    expect(repo.getOpenSpan(view)).toEqual(span);

    const other = { groupId: view.groupId, accountId: addAccount() };
    expect(repo.ensureOpenSpan(other, personaB, NOW).id).not.toBe(span.id);
    expect(spansOf(view)).toHaveLength(1);

    // The unique index refuses a second open span of the view.
    expect(() =>
      handle.db
        .insert(memorySpans)
        .values({
          id: newId('msp'),
          groupId: view.groupId,
          accountId: view.accountId,
          personaId: personaB,
          startAfterSeq: 0,
          extractedToSeq: 0,
          releaseToSeq: 0,
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run(),
    ).toThrow(/UNIQUE/);
  });

  it('opens a new span after the end of the view’s newest span', () => {
    const closed = (start: number, end: number) =>
      handle.db
        .insert(memorySpans)
        .values({
          id: newId('msp'),
          groupId: view.groupId,
          accountId: view.accountId,
          personaId: personaA,
          startAfterSeq: start,
          endSeq: end,
          extractedToSeq: start,
          releaseToSeq: end,
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run();
    closed(4, 12);
    closed(0, 4);
    expect(repo.getOpenSpan(view)).toBeUndefined();
    expect(repo.ensureOpenSpan(view, personaB, NOW)).toMatchObject({
      personaId: personaB,
      startAfterSeq: 12,
      extractedToSeq: 12,
      releaseToSeq: 12,
      endSeq: null,
    });
  });

  it('closes the span of another persona at the given seq and opens the new one there', () => {
    expect(repo.switchPersona(null, view, personaA, 7, NOW)).toBeNull();
    // A view without spans gets its first span from 0, like ensureOpenSpan.
    const first = repo.getOpenSpan(view);
    expect(first).toMatchObject({ personaId: personaA, startAfterSeq: 0, releaseToSeq: 0 });
    if (!first) throw new Error('no open span');

    // The same persona changes nothing.
    expect(repo.switchPersona(null, view, personaA, 9, NOW + 1)).toBeNull();
    expect(repo.getOpenSpan(view)).toEqual(first);

    repo.raiseRelease(null, first.id, 5, NOW + 2);
    expect(() => repo.switchPersona(null, view, personaB, 4, NOW + 3)).toThrow(/released up to m5/);
    const closed = repo.switchPersona(null, view, personaB, 8, NOW + 3);
    expect(closed).toMatchObject({
      id: first.id,
      personaId: personaA,
      endSeq: 8,
      releaseToSeq: 8,
      extractedToSeq: 0,
      updatedAt: NOW + 3,
    });
    expect(repo.getOpenSpan(view)).toMatchObject({
      personaId: personaB,
      startAfterSeq: 8,
      extractedToSeq: 8,
      releaseToSeq: 8,
      endSeq: null,
    });
    expect(spansOf(view)).toHaveLength(2);
  });

  it('treats the span of a deleted persona as another persona’s', () => {
    repo.switchPersona(null, view, personaB, 0, NOW);
    handle.db.delete(personas).where(eq(personas.id, personaB)).run();
    expect(repo.getOpenSpan(view)?.personaId).toBeNull();

    const closed = repo.switchPersona(null, view, personaA, 3, NOW + 1);
    expect(closed).toMatchObject({ personaId: null, endSeq: 3, releaseToSeq: 3 });
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: personaA, startAfterSeq: 3 });
  });

  it('raises the release monotonically and caps it at the end of a closed span', () => {
    const span = repo.ensureOpenSpan(view, personaA, NOW);
    expect(repo.raiseRelease(null, span.id, 5, NOW + 1)).toMatchObject({
      releaseToSeq: 5,
      updatedAt: NOW + 1,
    });
    expect(repo.raiseRelease(null, span.id, 3, NOW + 2)).toMatchObject({
      releaseToSeq: 5,
      updatedAt: NOW + 1,
    });
    repo.switchPersona(null, view, personaB, 6, NOW + 3);
    expect(repo.raiseRelease(null, span.id, 20, NOW + 4)).toMatchObject({
      endSeq: 6,
      releaseToSeq: 6,
    });
    expect(() => repo.raiseRelease(null, 'msp_missing', 1, NOW)).toThrow(/Unknown span/);
    expect(() => repo.raiseRelease(null, span.id, -1, NOW)).toThrow(/non-negative/);
  });

  it('changes spans inside the caller’s transaction, which rolls them back', () => {
    const span = repo.ensureOpenSpan(view, personaA, NOW);
    expect(() =>
      handle.db.transaction((tx: Tx) => {
        expect(repo.raiseRelease(tx, span.id, 5, NOW + 1).releaseToSeq).toBe(5);
        expect(repo.switchPersona(tx, view, personaB, 7, NOW + 1)).toMatchObject({ endSeq: 7 });
        throw new Error('rolled back');
      }),
    ).toThrow('rolled back');
    expect(spansOf(view)).toHaveLength(1);
    expect(repo.getOpenSpan(view)).toEqual(span);
  });

  it('moves the cursor only from where the writer read it', () => {
    const span = repo.ensureOpenSpan(view, personaA, NOW);
    repo.raiseRelease(null, span.id, 10, NOW);
    handle.db.transaction((tx: Tx) => repo.advanceCursor(tx, span.id, 0, 4, NOW + 1));
    expect(repo.getSpan(span.id)).toMatchObject({ extractedToSeq: 4, updatedAt: NOW + 1 });
    expect(() =>
      handle.db.transaction((tx: Tx) => repo.advanceCursor(tx, span.id, 0, 6, NOW + 2)),
    ).toThrow(SpanCursorMovedError);
    expect(() =>
      handle.db.transaction((tx: Tx) => repo.advanceCursor(tx, span.id, 4, 4, NOW + 2)),
    ).toThrow(/only moves forward/);
    // Past the release the order check refuses it.
    expect(() =>
      handle.db.transaction((tx: Tx) => repo.advanceCursor(tx, span.id, 4, 11, NOW + 2)),
    ).toThrow(/memory_spans_order/);
    expect(repo.getSpan(span.id)?.extractedToSeq).toBe(4);

    repo.setRunState(
      null,
      span.id,
      { batchFailures: 2, nextAttemptAt: NOW + 600, lastError: 'x' },
      NOW + 3,
    );
    expect(repo.getSpan(span.id)).toMatchObject({
      batchFailures: 2,
      nextAttemptAt: NOW + 600,
      lastError: 'x',
      updatedAt: NOW + 3,
    });
    expect(() => repo.setRunState(null, 'msp_missing', {}, NOW)).toThrow(/Unknown span/);
  });

  it('lists a book’s spans of every account in start order', () => {
    const other = { groupId: view.groupId, accountId: addAccount() };
    // Spans starting at the same seq are listed by creation time, so each step gets its own.
    repo.switchPersona(null, view, personaA, 0, NOW);
    repo.switchPersona(null, view, personaB, 4, NOW + 1);
    repo.switchPersona(null, other, personaA, 0, NOW + 2);
    const open = repo.getOpenSpan(view);
    if (!open) throw new Error('no open span');
    repo.raiseRelease(null, open.id, 6, NOW + 3);
    repo.switchPersona(null, view, personaA, 6, NOW + 4);
    expect(
      repo
        .listSpans({ groupId: view.groupId, personaId: personaA })
        .map((s) => [s.accountId === view.accountId ? 'view' : 'other', s.startAfterSeq, s.endSeq]),
    ).toEqual([
      ['view', 0, 4],
      ['other', 0, null],
      ['view', 6, null],
    ]);
  });
});

describe('books', () => {
  it('lists every chat whose entity uses a persona, and every book with spans or entries', () => {
    const acc = addAccount();
    const g1 = addGroup();
    const g2 = addGroup();
    const g3 = addGroup();
    const pA = addPersona();
    const pB = addPersona();
    const pGone = addPersona();
    // g1: an entity, nothing else yet.
    addEntity({ groupId: g1, accountId: acc }, pA);
    // g2: a span of pB (the entity uses pA now) and a span of a deleted persona.
    addEntity({ groupId: g2, accountId: acc }, pA);
    const other = addAccount();
    repo.switchPersona(null, { groupId: g2, accountId: acc }, pB, 0, NOW);
    repo.switchPersona(null, { groupId: g2, accountId: other }, pGone, 0, NOW);
    handle.db.delete(personas).where(eq(personas.id, pGone)).run();
    // g3: only an entry.
    repo.insertEntry(null, newEntry(g3, pB));

    const expected = [
      { groupId: g1, personaId: pA },
      { groupId: g2, personaId: pA },
      { groupId: g2, personaId: pB },
      { groupId: g3, personaId: pB },
    ].sort((a, b) =>
      JSON.stringify([a.groupId, a.personaId]) < JSON.stringify([b.groupId, b.personaId]) ? -1 : 1,
    );
    expect(repo.listBooks()).toEqual(expected);
  });
});

describe('entries', () => {
  let groupId: string;
  let personaId: string;

  beforeEach(() => {
    groupId = addGroup();
    personaId = addPersona();
  });

  it('inserts active entries and refuses inconsistent about and source lists', () => {
    const row = repo.insertEntry(
      null,
      newEntry(groupId, personaId, {
        aboutGroup: false,
        aboutUserIdsJson: '["usr_a"]',
        aboutNamesJson: '{"usr_a":"小明"}',
      }),
    );
    expect(row).toMatchObject({ status: 'active', origin: 'extracted', reviewCount: 0 });
    expect(row.id).toMatch(/^mem_/);
    expect(repo.get(row.id)).toEqual(row);

    const bad = (over: Partial<NewMemoryEntry>) => () =>
      repo.insertEntry(null, newEntry(groupId, personaId, { aboutGroup: false, ...over }));
    expect(bad({ aboutUserIdsJson: '["usr_a","usr_a"]', aboutNamesJson: '{"usr_a":"x"}' })).toThrow(
      /Duplicate about/,
    );
    expect(bad({ aboutUserIdsJson: '["usr_a"]', aboutNamesJson: '{}' })).toThrow(
      /about_names_json/,
    );
    expect(bad({ aboutUserIdsJson: '["usr_a"]', aboutNamesJson: '{"usr_b":"x"}' })).toThrow(
      /about_names_json/,
    );
    expect(
      bad({
        aboutUserIdsJson: '["usr_a"]',
        aboutNamesJson: '{"usr_a":"x"}',
        sourceMessageIdsJson: '["msg_1","msg_1"]',
      }),
    ).toThrow(/Duplicate source/);
    expect(bad({ aboutUserIdsJson: '{}', aboutNamesJson: '{}' })).toThrow();
    // The about CHECKs hold as well.
    expect(bad({ aboutUserIdsJson: '[]', aboutNamesJson: '{}' })).toThrow(/memories_about_present/);
  });

  it('ends only active entries, all or none', () => {
    const a = repo.insertEntry(null, newEntry(groupId, personaId)).id;
    const b = repo.insertEntry(null, newEntry(groupId, personaId)).id;
    const into = repo.insertEntry(null, newEntry(groupId, personaId)).id;

    expect(() => repo.markEnded(null, [a], 'merged', 'faded', NOW)).toThrow(/does not go with/);
    expect(() => repo.markEnded(null, [a], 'merged', 'merged', NOW)).toThrow(/names the entry/);
    expect(() => repo.markEnded(null, [a], 'forgotten', 'faded', NOW, into)).toThrow(
      /names the entry/,
    );

    repo.markEnded(null, [a, b], 'merged', 'merged', NOW + 5, into);
    expect(repo.get(a)).toMatchObject({
      status: 'merged',
      endReason: 'merged',
      mergedIntoId: into,
      endedAt: NOW + 5,
      updatedAt: NOW + 5,
    });
    // b is no longer active, so nothing of this call is written.
    expect(() => repo.markEnded(null, [into, b], 'deleted', 'owner_delete', NOW + 6)).toThrow(
      /Only 1 of 2/,
    );
    expect(repo.get(into)?.status).toBe('active');
    expect(repo.listActive({ groupId, personaId }).map((e) => e.id)).toEqual([into]);
  });

  it('pages newest first and filters by status, category, about and text', () => {
    const other = addPersona();
    repo.insertEntry(null, newEntry(groupId, other, { content: '别的记忆本' }));
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        repo.insertEntry(
          null,
          newEntry(groupId, personaId, {
            content: i === 3 ? '打折_100%' : `第 ${i} 条`,
            category: i % 2 === 0 ? 'personal' : 'news',
            aboutGroup: i !== 1,
            aboutUserIdsJson: i === 1 ? '["usr_a","usr_b"]' : '[]',
            aboutNamesJson: i === 1 ? '{"usr_a":"a","usr_b":"b"}' : '{}',
            // Two entries share a creation time; the id breaks the tie.
            createdAt: NOW + Math.min(i, 3),
          }),
        ).id,
      );
    }
    const key = { groupId, personaId };
    const newestFirst = [...ids].sort((x, y) => {
      const at = (id: string) => repo.get(id)?.createdAt ?? 0;
      return at(y) - at(x) || (y < x ? -1 : 1);
    });

    const page1 = repo.listEntries({ key, limit: 2 });
    expect(page1.items.map((e) => e.id)).toEqual(newestFirst.slice(0, 2));
    if (!page1.nextBefore) throw new Error('no next page');
    const page2 = repo.listEntries({ key, limit: 2, before: parsePageCursor(page1.nextBefore) });
    expect(page2.items.map((e) => e.id)).toEqual(newestFirst.slice(2, 4));
    if (!page2.nextBefore) throw new Error('no next page');
    const page3 = repo.listEntries({ key, limit: 2, before: parsePageCursor(page2.nextBefore) });
    expect(page3.items.map((e) => e.id)).toEqual(newestFirst.slice(4));
    expect(page3.nextBefore).toBeNull();

    const one = (q: Omit<Parameters<MemoryRepository['listEntries']>[0], 'key' | 'limit'>) =>
      repo
        .listEntries({ key, limit: 10, ...q })
        .items.map((e) => e.id)
        .sort();
    expect(one({ category: 'news' })).toEqual([ids[1], ids[3]].sort());
    expect(one({ aboutUserId: 'usr_b' })).toEqual([ids[1]]);
    expect(one({ aboutGroup: false })).toEqual([ids[1]]);
    // % and _ are literal characters, not patterns.
    expect(one({ q: '_100%' })).toEqual([ids[3]]);
    expect(one({ q: '%' })).toEqual([ids[3]]);
    expect(one({ q: '第' })).toHaveLength(4);
    repo.markEnded(null, [ids[0] as string], 'forgotten', 'faded', NOW + 9);
    expect(one({ status: 'forgotten' })).toEqual([ids[0]]);
    expect(one({ status: 'active' })).toHaveLength(4);

    expect(() => repo.listEntries({ key, limit: 0 })).toThrow(/limit/);
    expect(() => parsePageCursor('12:')).toThrow(/Invalid page cursor/);
    expect(() => parsePageCursor('012:mem_1')).toThrow(/Invalid page cursor/);
    expect(parsePageCursor('0:mem_1')).toEqual({ createdAt: 0, id: 'mem_1' });
  });
});

describe('logs', () => {
  let groupId: string;
  let personaId: string;

  beforeEach(() => {
    groupId = addGroup();
    personaId = addPersona();
  });

  it('links every memory id the detail names, in the same transaction', () => {
    const key = { groupId, personaId };
    const [a, b, c, d] = [0, 1, 2, 3].map(
      () => repo.insertEntry(null, newEntry(groupId, personaId)).id,
    ) as [string, string, string, string];
    const extract: MemoryLogDetail = {
      action: 'extract',
      spanId: 'msp_1',
      fromSeq: 0,
      toSeq: 100,
      beforeRows: 0,
      afterRows: 50,
      gate: null,
      answer: '…',
      applied: [
        { op: 'add', memoryId: d, content: 'x', ownerWordReplaced: false },
        {
          op: 'merge',
          memoryId: c,
          fromIds: [a, b],
          content: 'y',
          halfLifeAfter: 90,
          ownerWordReplaced: false,
        },
        { op: 'delete', memoryId: a, content: 'z' },
      ],
      rejected: [{ line: '新增｜坏', reason: 'field_count' }],
      attempts: [ATTEMPT],
    };
    repo.insertLog(null, {
      key,
      entityId: null,
      detail: extract,
      model: { used: 'prv/m', durationMs: 10, inputTokens: 5, outputTokens: 2 },
      now: NOW,
    });
    repo.insertLog(null, {
      key,
      entityId: null,
      detail: { action: 'trim', removed: [b], reason: 'over_target' },
      now: NOW + 1,
    });
    repo.insertLog(null, {
      key,
      entityId: null,
      detail: {
        action: 'position',
        spanId: 'msp_1',
        accountId: 'acc_1',
        reason: 'reset',
        leftToSeq: 4,
        releaseToSeq: 4,
      },
      status: 'skipped',
      now: NOW + 2,
    });

    const links = handle.db.select().from(memoryLogEntries).all();
    expect(links).toHaveLength(5);
    const byMemory = (id: string) =>
      repo.listLogs({ key, memoryId: id, limit: 10 }).items.map((l) => l.action);
    expect(byMemory(a)).toEqual(['extract']);
    expect(byMemory(b)).toEqual(['trim', 'extract']);
    expect(byMemory(d)).toEqual(['extract']);

    const all = repo.listLogs({ key, limit: 2 });
    expect(all.items.map((l) => [l.action, l.status])).toEqual([
      ['position', 'skipped'],
      ['trim', 'ok'],
    ]);
    if (!all.nextBefore) throw new Error('no next page');
    const rest = repo.listLogs({ key, limit: 2, before: parsePageCursor(all.nextBefore) });
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]).toMatchObject({
      action: 'extract',
      modelUsed: 'prv/m',
      inputTokens: 5,
      detail: extract,
    });
    expect(rest.nextBefore).toBeNull();
    expect(repo.listLogs({ key, action: 'trim', limit: 10 }).items).toHaveLength(1);
  });

  it('refuses a detail the shared schema rejects and writes nothing for it', () => {
    const entry = repo.insertEntry(null, newEntry(groupId, personaId)).id;
    expect(() =>
      repo.insertLog(null, {
        key: { groupId, personaId },
        entityId: null,
        detail: { action: 'trim', removed: [entry], reason: 'later' } as unknown as MemoryLogDetail,
        now: NOW,
      }),
    ).toThrow();
    // A link to an unknown entry fails the foreign key and rolls the log back.
    expect(() =>
      repo.insertLog(null, {
        key: { groupId, personaId },
        entityId: null,
        detail: { action: 'trim', removed: ['mem_missing'], reason: 'over_target' },
        now: NOW,
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(handle.db.select().from(memoryLogs).all()).toHaveLength(0);
  });
});

describe('recalledSince', () => {
  it('collects the ids of the turns that ended from a time on, each with its newest turn', () => {
    const view = { groupId: addGroup(), accountId: addAccount() };
    const entityId = addEntity(view, addPersona());
    handle.db.insert(systemPromptVersions).values({ hash: 'h', text: 's', createdAt: NOW }).run();
    const turn = (createdAt: number, ids: string[]) =>
      handle.db
        .insert(turnSnapshots)
        .values({
          id: newId('trn'),
          entityId,
          groupId: view.groupId,
          triggerType: 'at',
          outcome: 'completed',
          providerId: 'p',
          modelId: 'm',
          systemPromptHash: 'h',
          turnEntriesJson: '[]',
          recalledMemoryIdsJson: JSON.stringify(ids),
          createdAt,
        })
        .run();
    turn(NOW, ['mem_old']);
    turn(NOW + 10, ['mem_a', 'mem_b']);
    turn(NOW + 20, []);
    turn(NOW + 30, ['mem_b', 'mem_c']);

    expect(repo.recalledSince(entityId, 0)).toEqual(
      new Map([
        ['mem_old', NOW],
        ['mem_a', NOW + 10],
        ['mem_b', NOW + 30],
        ['mem_c', NOW + 30],
      ]),
    );
    expect([...repo.recalledSince(entityId, NOW + 10).keys()].sort()).toEqual([
      'mem_a',
      'mem_b',
      'mem_c',
    ]);
    expect([...repo.recalledSince(entityId, NOW + 11).keys()].sort()).toEqual(['mem_b', 'mem_c']);
    expect(repo.recalledSince(entityId, NOW + 31)).toEqual(new Map());
  });
});
