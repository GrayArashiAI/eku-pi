import { describe, expect, it } from 'vitest';
import {
  addAccount,
  addEntity,
  addGroup,
  addModelGroup,
  addPersona,
  entityRepo,
  handle,
  NOW,
} from '../test-harness/db-fixture.js';
import { AccountRepository } from './entities.js';

describe('entities and accounts', () => {
  it('compares and sets the delivery cursor null-safely', () => {
    const acc = addAccount();
    const entityId = addEntity(acc, addGroup(acc, 'g1'), addPersona(), addModelGroup());
    expect(entityRepo.compareAndSetDeliveredSeq(entityId, 3, 5, NOW)).toBe(false);
    expect(entityRepo.compareAndSetDeliveredSeq(entityId, null, 5, NOW)).toBe(true);
    expect(entityRepo.compareAndSetDeliveredSeq(entityId, null, 6, NOW)).toBe(false);
    expect(entityRepo.compareAndSetDeliveredSeq(entityId, 5, null, NOW)).toBe(true);
    expect(entityRepo.get(entityId)?.lastDeliveredSeq).toBeNull();
    entityRepo.setActiveSessionPath(entityId, null, NOW);
    entityRepo.setAtOnlyGroup(entityId, true, NOW);
    expect(entityRepo.get(entityId)).toMatchObject({
      activePiSessionPath: null,
      isAtOnlyGroup: true,
    });
    expect(entityRepo.listEnabled().map((e) => e.id)).toEqual([entityId]);
  });

  it('records since when she can read her turns', () => {
    const acc = addAccount();
    const entityId = addEntity(acc, addGroup(acc, 'g1'), addPersona(), addModelGroup());
    expect(entityRepo.get(entityId)?.contextStartedAt).toBe(0);
    entityRepo.setContextStarted(entityId, NOW + 4, NOW + 9);
    expect(entityRepo.get(entityId)).toMatchObject({
      contextStartedAt: NOW + 4,
      updatedAt: NOW + 9,
    });
    expect(() => entityRepo.setContextStarted('ent_missing', NOW, NOW)).toThrow(/Unknown entity/);
  });

  it('stores self mention ids as a set', () => {
    const acc = addAccount();
    const accountsRepo = new AccountRepository(handle);
    expect(accountsRepo.getSelfMentionIds(acc)).toEqual([]);
    accountsRepo.addSelfMentionIds(acc, ['B9', 'B9', 'C1'], NOW);
    accountsRepo.addSelfMentionIds(acc, ['C1'], NOW + 1);
    expect(accountsRepo.getSelfMentionIds(acc)).toEqual(['B9', 'C1']);
  });
});
