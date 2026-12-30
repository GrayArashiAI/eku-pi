import { describe, expect, it } from 'vitest';
import { OwnerInbox } from './owner-inbox.js';

describe('OwnerInbox.find', () => {
  it('follows a message from its queue to its turn', () => {
    const inbox = new OwnerInbox();
    const { id } = inbox.add('ent_1', '在吗', 0);
    expect(inbox.find(id)).toEqual({ entityId: 'ent_1', status: 'queued', error: null });
    const taken = inbox.take('ent_1');
    expect(inbox.find(id)).toMatchObject({ status: 'running' });
    inbox.settle('ent_1', taken, 'trn_1');
    expect(inbox.find(id)).toEqual({ status: 'done', turnId: 'trn_1' });
    expect(inbox.list('ent_1')).toEqual([]);
  });

  it('says why no turn began, and forgets a message that was taken back', () => {
    const inbox = new OwnerInbox();
    const { id } = inbox.add('ent_1', '在吗', 0);
    inbox.fail('ent_1', inbox.take('ent_1'), '没有可用的模型');
    expect(inbox.find(id)).toEqual({
      entityId: 'ent_1',
      status: 'failed',
      error: '没有可用的模型',
    });
    expect(inbox.remove('ent_1', id)).toBe(true);
    expect(inbox.find(id)).toBeUndefined();
  });

  it('remembers the 200 newest messages that were answered', () => {
    const inbox = new OwnerInbox();
    const ids = Array.from({ length: 201 }, (_, n) => {
      const { id } = inbox.add('ent_1', `第${n}条`, n);
      inbox.settle('ent_1', inbox.take('ent_1'), `trn_${n}`);
      return id;
    });
    expect(inbox.find(ids[0] ?? '')).toBeUndefined();
    expect(inbox.find(ids[1] ?? '')).toMatchObject({ turnId: 'trn_1' });
    expect(inbox.find(ids[200] ?? '')).toMatchObject({ turnId: 'trn_200' });
  });
});
