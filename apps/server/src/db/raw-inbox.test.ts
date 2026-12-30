import { expect, it } from 'vitest';
import { openDatabase } from './database.js';
import { sweepRawInbox } from './raw-inbox.js';
import { accounts, rawInboxEvents } from './schema.js';

const NOW = 1_797_000_000_000;
const YEAR_MS = 365 * 86_400_000;

it('deletes events processed more than a year ago and keeps failed and pending ones', () => {
  const handle = openDatabase(':memory:');
  handle.db
    .insert(accounts)
    .values({
      id: 'acc_1',
      name: '艾可',
      platform: 'qq_official',
      credentialsEnc: '',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  const old = NOW - YEAR_MS - 1;
  const event = (id: string, status: string, receivedAt: number) => ({
    id,
    accountId: 'acc_1',
    eventType: 'GROUP_MESSAGE_CREATE',
    payloadJson: '{}',
    status,
    receivedAt,
  });
  handle.db
    .insert(rawInboxEvents)
    .values([
      event('old', 'processed', old),
      event('edge', 'processed', NOW - YEAR_MS),
      event('new', 'processed', NOW),
      event('failed', 'failed', old),
      event('pending', 'pending', old),
    ])
    .run();

  expect(sweepRawInbox(handle, NOW)).toBe(1);
  const left = handle.db.select({ id: rawInboxEvents.id }).from(rawInboxEvents).all();
  expect(left.map((r) => r.id).sort()).toEqual(['edge', 'failed', 'new', 'pending']);
  handle.close();
});
