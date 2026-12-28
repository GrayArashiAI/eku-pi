import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from './database.js';
import { IdentityRepository } from './identity.js';
import { newId } from './ids.js';
import { accounts, entities, modelGroups, personas, wakeups } from './schema.js';
import { WakeupRepository, type WakeupRow } from './wakeups.js';

const NOW = 1_797_000_000_000;
const MIN = 60_000;

let handle: DatabaseHandle;
let repo: WakeupRepository;

beforeEach(() => {
  handle = openDatabase(':memory:');
  repo = new WakeupRepository(handle);
});

afterEach(() => {
  handle.close();
});

function addEntity(platformGroupId: string): string {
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
  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({ id: personaId, name: '艾可', createdAt: NOW, updatedAt: NOW })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', createdAt: NOW, updatedAt: NOW })
    .run();
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId,
    platformGroupId,
    now: NOW,
  });
  const id = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      activePiSessionPath: `/sessions/${id}.jsonl`,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

function create(
  entityId: string,
  fireAt: number,
  patch: Partial<Parameters<WakeupRepository['create']>[0]> = {},
): WakeupRow {
  return repo.create({
    entityId,
    fireAt,
    prompt: '提醒大家开黑',
    createdBy: 'agent',
    originNonOperator: false,
    now: NOW,
    ...patch,
  });
}

const statusOf = (id: string) => repo.get(id)?.status;

describe('WakeupRepository', () => {
  it('numbers wakeups per entity and never reuses a number', () => {
    const a = addEntity('g1');
    const b = addEntity('g2');
    const a1 = create(a, NOW + 10 * MIN);
    const a2 = create(a, NOW + 20 * MIN);
    const b1 = create(b, NOW + 5 * MIN, { createdBy: 'owner' });
    expect([a1.no, a2.no, b1.no]).toEqual([1, 2, 1]);
    expect(a1).toMatchObject({
      entityId: a,
      status: 'scheduled',
      statusReason: null,
      createdBy: 'agent',
      originNonOperator: false,
      turnId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(a1.id).toMatch(/^wku_/);
    // A cancelled wakeup keeps its number, so the next one gets a new one.
    expect(repo.cancel(a2.id, 'cancelled_by_agent', NOW + MIN)).toMatchObject({
      status: 'cancelled',
      statusReason: 'cancelled_by_agent',
      updatedAt: NOW + MIN,
    });
    expect(create(a, NOW + 30 * MIN).no).toBe(3);
    expect(repo.getByNo(a, 2)?.id).toBe(a2.id);
    expect(repo.getByNo(b, 2)).toBeUndefined();
    expect(repo.listActive(a).map((w) => w.no)).toEqual([1, 3]);
    expect(repo.listActive(b)).toHaveLength(1);
  });

  it('changes and cancels only scheduled rows', () => {
    const a = addEntity('g1');
    const w = create(a, NOW + 10 * MIN);
    expect(repo.update(w.id, { prompt: '改了' }, NOW + MIN)).toMatchObject({
      prompt: '改了',
      fireAt: NOW + 10 * MIN,
      updatedAt: NOW + MIN,
    });
    repo.fireDue(NOW + 10 * MIN);
    expect(repo.update(w.id, { prompt: '再改' }, NOW + 11 * MIN)).toBeNull();
    expect(repo.cancel(w.id, 'cancelled_by_owner', NOW + 11 * MIN)).toBeNull();
    expect(repo.get(w.id)).toMatchObject({ status: 'fired', prompt: '改了' });
    expect(repo.update('wku_missing', { prompt: 'x' }, NOW)).toBeNull();
  });

  it('keeps the stranger taint once an update set it', () => {
    const a = addEntity('g1');
    const w = create(a, NOW + 10 * MIN, { originNonOperator: false });
    // The service ORs the stored flag with the turn's; the repository stores what it is given.
    const tainted = repo.update(
      w.id,
      { prompt: '路人让我改的', originNonOperator: true },
      NOW + MIN,
    );
    expect(tainted).toMatchObject({ originNonOperator: true });
    // An owner update does not pass the flag, so it stays as it was.
    expect(repo.update(w.id, { fireAt: NOW + 20 * MIN }, NOW + 2 * MIN)).toMatchObject({
      fireAt: NOW + 20 * MIN,
      originNonOperator: true,
    });
    const stored = handle.db.select().from(wakeups).all();
    expect(stored).toMatchObject([{ id: w.id, originNonOperator: true }]);
  });

  it('fires due rows of every entity at once and keeps later ones scheduled', () => {
    const a = addEntity('g1');
    const b = addEntity('g2');
    const c = addEntity('g3');
    const a1 = create(a, NOW + MIN);
    const a2 = create(a, NOW + 2 * MIN);
    const b1 = create(b, NOW + 2 * MIN);
    const c1 = create(c, NOW + 3 * MIN);
    expect(repo.nextFireAt()).toBe(NOW + MIN);
    expect(repo.fireDue(NOW + MIN - 1)).toEqual([]);

    const fired = repo.fireDue(NOW + 2 * MIN);
    expect(fired.sort()).toEqual([a, b].sort());
    expect(repo.get(a1.id)).toMatchObject({ status: 'fired', updatedAt: NOW + 2 * MIN });
    expect(repo.listFired(a).map((w) => w.id)).toEqual([a1.id, a2.id]);
    expect(repo.listFired(b).map((w) => w.id)).toEqual([b1.id]);
    expect(statusOf(c1.id)).toBe('scheduled');
    expect(repo.entitiesWithFired().sort()).toEqual([a, b].sort());
    expect(repo.nextFireAt()).toBe(NOW + 3 * MIN);
    // Firing again finds nothing new.
    expect(repo.fireDue(NOW + 2 * MIN)).toEqual([]);

    repo.cancel(c1.id, 'cancelled_by_owner', NOW);
    expect(repo.nextFireAt()).toBeNull();
  });

  it('delivers fired rows to a turn and puts them back when the turn never started', () => {
    const a = addEntity('g1');
    const w1 = create(a, NOW + MIN);
    const w2 = create(a, NOW + MIN);
    const w3 = create(a, NOW + MIN);
    const later = create(a, NOW + 60 * MIN);
    repo.fireDue(NOW + MIN);
    // Another path ended w3 before the turn's transaction ran.
    expect(repo.markMissed([w3.id], 'missed_entity_disabled', NOW + 2 * MIN)).toBe(1);

    expect(repo.markDelivered([w1.id, w2.id, w3.id, later.id], 'trn_1', NOW + 3 * MIN)).toBe(2);
    expect(repo.get(w1.id)).toMatchObject({
      status: 'delivered',
      turnId: 'trn_1',
      updatedAt: NOW + 3 * MIN,
    });
    expect(repo.get(w3.id)).toMatchObject({ status: 'missed', turnId: null });
    expect(statusOf(later.id)).toBe('scheduled');
    expect(repo.listFired(a)).toEqual([]);
    expect(repo.markDelivered([], 'trn_1', NOW)).toBe(0);

    expect(repo.revertDelivered('trn_other', NOW + 4 * MIN)).toBe(0);
    expect(repo.revertDelivered('trn_1', NOW + 4 * MIN)).toBe(2);
    expect(repo.get(w1.id)).toMatchObject({
      status: 'fired',
      turnId: null,
      updatedAt: NOW + 4 * MIN,
    });
    expect(repo.listFired(a).map((w) => w.id)).toEqual([w1.id, w2.id]);
    expect(statusOf(w3.id)).toBe('missed');

    // A second delivery takes them for good; reverting the first turn again changes nothing.
    expect(repo.markDelivered([w1.id, w2.id], 'trn_2', NOW + 5 * MIN)).toBe(2);
    expect(repo.revertDelivered('trn_1', NOW + 6 * MIN)).toBe(0);
    expect(repo.get(w2.id)).toMatchObject({ status: 'delivered', turnId: 'trn_2' });
  });

  it('marks only fired rows missed, with the reason', () => {
    const a = addEntity('g1');
    const fired = create(a, NOW);
    const scheduled = create(a, NOW + 60 * MIN);
    repo.fireDue(NOW);
    expect(repo.markMissed([fired.id, scheduled.id], 'missed_turn_failed', NOW + MIN)).toBe(1);
    expect(repo.get(fired.id)).toMatchObject({
      status: 'missed',
      statusReason: 'missed_turn_failed',
      updatedAt: NOW + MIN,
    });
    expect(statusOf(scheduled.id)).toBe('scheduled');
    expect(repo.markMissed([], 'missed_turn_failed', NOW)).toBe(0);
  });

  it('pages by (fire_at, id) descending with a composite cursor', () => {
    const a = addEntity('g1');
    const b = addEntity('g2');
    // Three rows share one fire_at, so a cursor on fire_at alone would skip or repeat rows.
    const same = [create(a, NOW + 5 * MIN), create(a, NOW + 5 * MIN), create(b, NOW + 5 * MIN)];
    const earlier = create(a, NOW + MIN);
    const later = create(b, NOW + 9 * MIN);
    const sameDesc = same
      .map((w) => w.id)
      .sort()
      .reverse();

    const page1 = repo.page({ limit: 2 });
    expect(page1.map((w) => w.id)).toEqual([later.id, sameDesc[0]]);
    const last1 = page1[1] as WakeupRow;
    const page2 = repo.page({ before: { fireAt: last1.fireAt, id: last1.id }, limit: 2 });
    expect(page2.map((w) => w.id)).toEqual([sameDesc[1], sameDesc[2]]);
    const last2 = page2[1] as WakeupRow;
    const page3 = repo.page({ before: { fireAt: last2.fireAt, id: last2.id }, limit: 2 });
    expect(page3.map((w) => w.id)).toEqual([earlier.id]);

    expect(repo.page({ entityId: b, limit: 10 }).map((w) => w.id)).toEqual([
      later.id,
      (same[2] as WakeupRow).id,
    ]);
    repo.cancel(earlier.id, 'cancelled_by_owner', NOW);
    expect(repo.page({ status: 'cancelled', limit: 10 }).map((w) => w.id)).toEqual([earlier.id]);
    expect(repo.page({ entityId: a, status: 'scheduled', limit: 10 })).toHaveLength(2);
  });

  it('lists rows that ended recently, latest fire time first', () => {
    const a = addEntity('g1');
    const cancelled = create(a, NOW + 10 * MIN);
    const fired = create(a, NOW);
    const oldCancel = create(a, NOW + 20 * MIN);
    create(a, NOW + 30 * MIN);
    repo.cancel(oldCancel.id, 'cancelled_by_agent', NOW - 60 * MIN);
    repo.cancel(cancelled.id, 'cancelled_by_agent', NOW);
    repo.fireDue(NOW);
    expect(repo.listEndedSince(a, NOW - MIN).map((w) => w.id)).toEqual([cancelled.id, fired.id]);
    expect(repo.listEndedSince(a, NOW - 60 * MIN).map((w) => w.id)).toEqual([
      oldCancel.id,
      cancelled.id,
      fired.id,
    ]);
  });

  it('reads stored statuses strictly', () => {
    const a = addEntity('g1');
    const w = create(a, NOW);
    handle.sqlite.prepare("UPDATE wakeups SET status = 'failed' WHERE id = ?").run(w.id);
    expect(() => repo.get(w.id)).toThrow();
  });

  it('goes away with its entity', () => {
    const a = addEntity('g1');
    const w = create(a, NOW);
    handle.sqlite.prepare('DELETE FROM entities WHERE id = ?').run(a);
    expect(repo.get(w.id)).toBeUndefined();
  });
});
