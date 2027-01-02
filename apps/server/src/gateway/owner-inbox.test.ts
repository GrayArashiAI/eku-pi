import { beforeEach, describe, expect, it } from 'vitest';
import {
  addAccount,
  addEntity,
  addGroup,
  addModelGroup,
  addPersona,
  handle,
} from '../test-harness/db-fixture.js';
import { OwnerInbox } from './owner-inbox.js';

describe('OwnerInbox.find', () => {
  let entityId: string;

  beforeEach(() => {
    const accountId = addAccount();
    entityId = addEntity(accountId, addGroup(accountId, 'G1'), addPersona(), addModelGroup());
  });

  it('follows a message from its queue to its turn', () => {
    const inbox = new OwnerInbox(handle);
    const { id } = inbox.add(entityId, '在吗', 0);
    expect(inbox.find(id)).toEqual({ entityId, status: 'queued', error: null });
    const taken = inbox.take(entityId);
    expect(inbox.find(id)).toMatchObject({ status: 'running' });
    inbox.settle(taken, 'trn_1');
    expect(inbox.find(id)).toEqual({ status: 'done', turnId: 'trn_1' });
    expect(inbox.list(entityId)).toEqual([]);
  });

  it('says why no turn began, and forgets a message that was taken back', () => {
    const inbox = new OwnerInbox(handle);
    const { id } = inbox.add(entityId, '在吗', 0);
    inbox.fail(inbox.take(entityId), '没有可用的模型');
    expect(inbox.find(id)).toEqual({
      entityId,
      status: 'failed',
      error: '没有可用的模型',
    });
    expect(inbox.remove(entityId, id)).toBe(true);
    expect(inbox.find(id)).toBeUndefined();
  });

  it('remembers the 200 newest messages that were answered', () => {
    const inbox = new OwnerInbox(handle);
    const ids = Array.from({ length: 201 }, (_, n) => {
      const { id } = inbox.add(entityId, `第${n}条`, n);
      inbox.settle(inbox.take(entityId), `trn_${n}`);
      return id;
    });
    expect(inbox.find(ids[0] ?? '')).toBeUndefined();
    expect(inbox.find(ids[1] ?? '')).toMatchObject({ turnId: 'trn_1' });
    expect(inbox.find(ids[200] ?? '')).toMatchObject({ turnId: 'trn_200' });
  });
});
