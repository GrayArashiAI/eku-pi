import { DEFAULT_PERSONA_JUDGMENT_CONFIG } from '@eku-pi/shared';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository, type NewMessage } from '../db/messages.js';
import {
  accounts,
  entities,
  messages as messagesTable,
  modelGroups,
  personas,
  users,
} from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import { loadPaceInput } from './pace-data.js';
import { computePace } from './pacing.js';

const T0 = Date.parse('2026-12-19T12:00:00Z');
const SEC = 1000;

let handle: DatabaseHandle;
let identity: IdentityRepository;
let repo: MessageRepository;
let snapshots: TurnSnapshotRepository;
let view: EntityViewKey;
let entityId: string;
let promptHash: string;

beforeEach(() => {
  handle = openDatabase(':memory:');
  identity = new IdentityRepository(handle);
  repo = new MessageRepository(handle);
  snapshots = new TurnSnapshotRepository(handle);
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
  const { groupId } = identity.resolveOrCreateGroup({ accountId, platformGroupId: 'g1', now: T0 });
  view = { groupId, accountId };
  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({ id: personaId, name: '艾可', createdAt: T0, updatedAt: T0 })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', createdAt: T0, updatedAt: T0 })
    .run();
  entityId = addEntity(accountId, groupId, personaId, modelGroupId);
  promptHash = snapshots.ensureSystemPrompt('prompt', T0);
});

afterEach(() => {
  handle.close();
});

function addEntity(accountId: string, groupId: string, personaId: string, modelGroupId: string) {
  const id = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
  return id;
}

function user(
  platformUserId: string,
  flags: { isBotPlatform?: boolean; isBotManual?: boolean; botCountInPace?: boolean } = {},
): string {
  const { userId } = identity.resolveOrCreateUser({
    accountId: view.accountId,
    platformUserId,
    isBotPlatform: flags.isBotPlatform ?? false,
    now: T0,
  });
  identity.ensureMemberProfile({ groupId: view.groupId, userId, now: T0 });
  handle.db
    .update(users)
    .set({
      isBotManual: flags.isBotManual ?? false,
      botCountInPace: flags.botCountInPace ?? false,
    })
    .where(eq(users.id, userId))
    .run();
  return userId;
}

function insert(at: number, overrides: Partial<NewMessage>): number {
  return repo.insertMessage(
    {
      id: newId('msg'),
      groupId: view.groupId,
      accountId: view.accountId,
      direction: 'in',
      createdAt: T0 + at * SEC,
      ...overrides,
    },
    [],
  ).seq;
}

function snapshot(entity: string, endedAt: number, durationMs: number): void {
  snapshots.insert({
    id: newId('trn'),
    entityId: entity,
    groupId: view.groupId,
    triggerType: 'addressed',
    outcome: 'completed',
    providerId: 'p',
    modelId: 'm',
    systemPromptHash: promptHash,
    turnEntriesJson: '[]',
    durationMs,
    createdAt: endedAt,
  });
}

describe('loadPaceInput', () => {
  it('marks members, counted bots and her proactive rows', () => {
    const alice = user('alice');
    const countedBot = user('helper', { isBotManual: true, botCountInPace: true });
    const quietBot = user('quiet', { isBotManual: true });
    const platformBot = user('official', { isBotPlatform: true });
    const countedPlatformBot = user('official2', { isBotPlatform: true, botCountInPace: true });
    insert(1, { userId: alice });
    insert(2, { userId: countedBot });
    insert(3, { userId: quietBot });
    insert(4, { userId: platformBot });
    insert(5, { userId: countedPlatformBot });
    insert(6, { direction: 'out', replyMode: 'follow' });
    insert(7, { direction: 'out', replyMode: 'chime' });
    insert(8, { direction: 'out', replyMode: 'addressed' });
    insert(9, { direction: 'out' });
    insert(10, { userId: alice, memberEvent: 'join' });
    const last = insert(11, { userId: alice });

    const input = loadPaceInput(handle, {
      view,
      entityId,
      upToSeq: last,
      limit: 400,
      now: T0 + 12 * SEC,
      runningTurnStartedAt: null,
    });
    expect(input.now).toBe(T0 + 12 * SEC);
    expect(input.turnStarts).toEqual([]);
    expect(input.rows).toEqual([
      { createdAt: T0 + 1 * SEC, userId: alice, member: true, herProactive: false },
      { createdAt: T0 + 2 * SEC, userId: countedBot, member: true, herProactive: false },
      { createdAt: T0 + 3 * SEC, userId: quietBot, member: false, herProactive: false },
      { createdAt: T0 + 4 * SEC, userId: platformBot, member: false, herProactive: false },
      { createdAt: T0 + 5 * SEC, userId: countedPlatformBot, member: true, herProactive: false },
      { createdAt: T0 + 6 * SEC, userId: null, member: false, herProactive: true },
      { createdAt: T0 + 7 * SEC, userId: null, member: false, herProactive: true },
      { createdAt: T0 + 8 * SEC, userId: null, member: false, herProactive: false },
      { createdAt: T0 + 9 * SEC, userId: null, member: false, herProactive: false },
      { createdAt: T0 + 10 * SEC, userId: alice, member: false, herProactive: false },
      { createdAt: T0 + 11 * SEC, userId: alice, member: true, herProactive: false },
    ]);
  });

  it('counts her wakeup replies as proactive, so they raise her share', () => {
    const alice = user('alice');
    const bob = user('bob');
    const chat = [alice, bob, alice, bob].map((u, i) => insert(i * 20, { userId: u }));
    const pace = (replyMode: 'wakeup' | 'addressed') => {
      const outs = [81, 82].map((at) => insert(at, { direction: 'out', replyMode }));
      const last = insert(90, { userId: alice });
      const input = loadPaceInput(handle, {
        view,
        entityId,
        upToSeq: last,
        limit: 400,
        now: T0 + 95 * SEC,
        runningTurnStartedAt: null,
      });
      expect(input.rows.map((r) => r.herProactive)).toEqual([
        ...chat.map(() => false),
        replyMode === 'wakeup',
        replyMode === 'wakeup',
        false,
      ]);
      // The next case reads its own rows.
      handle.db
        .delete(messagesTable)
        .where(inArray(messagesTable.seq, [...outs, last]))
        .run();
      return computePace(input, DEFAULT_PERSONA_JUDGMENT_CONFIG).share;
    };
    const asked = pace('addressed');
    const woke = pace('wakeup');
    expect(asked.herAmount).toBe(0);
    expect(woke.herAmount).toBeGreaterThan(0);
    expect(woke.offset).toBeGreaterThan(asked.offset);
  });

  it('reads the newest rows up to the judged seq, ascending', () => {
    const alice = user('alice');
    const seqs = Array.from({ length: 6 }, (_, i) => insert(i, { userId: alice }));
    const input = loadPaceInput(handle, {
      view,
      entityId,
      upToSeq: seqs[4] as number,
      limit: 3,
      now: T0 + 10 * SEC,
      runningTurnStartedAt: null,
    });
    expect(input.rows.map((r) => r.createdAt)).toEqual([2, 3, 4].map((s) => T0 + s * SEC));
    expect(() =>
      loadPaceInput(handle, {
        view,
        entityId,
        upToSeq: 10,
        limit: 0,
        now: T0,
        runningTurnStartedAt: null,
      }),
    ).toThrow();
  });

  it('lists her turn starts from the oldest row read on, the running turn included', () => {
    const alice = user('alice');
    insert(100, { userId: alice });
    const last = insert(200, { userId: alice });
    const otherEntity = addEntity(
      view.accountId,
      identity.resolveOrCreateGroup({ accountId: view.accountId, platformGroupId: 'g2', now: T0 })
        .groupId,
      handle.db.select().from(personas).get()?.id ?? '',
      handle.db.select().from(modelGroups).get()?.id ?? '',
    );
    snapshot(entityId, T0 + 50 * SEC, 10 * SEC); // ended before the oldest row
    snapshot(entityId, T0 + 160 * SEC, 30 * SEC); // started at 130 s
    snapshot(entityId, T0 + 105 * SEC, 10 * SEC); // started at 95 s, ended inside the range
    snapshot(otherEntity, T0 + 150 * SEC, 10 * SEC);

    const input = loadPaceInput(handle, {
      view,
      entityId,
      upToSeq: last,
      limit: 400,
      now: T0 + 210 * SEC,
      runningTurnStartedAt: T0 + 205 * SEC,
    });
    expect(input.turnStarts).toEqual([95, 130, 205].map((s) => T0 + s * SEC));
  });

  it('refuses a reply mode outside TriggerType', () => {
    const last = insert(1, { direction: 'out', replyMode: 'loud' });
    expect(() =>
      loadPaceInput(handle, {
        view,
        entityId,
        upToSeq: last,
        limit: 10,
        now: T0,
        runningTurnStartedAt: null,
      }),
    ).toThrow();
  });
});
