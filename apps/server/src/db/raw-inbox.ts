import { and, eq, lt } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { rawInboxEvents } from './schema.js';

const KEEP_MS = 365 * 86_400_000;

/**
 * Deletes the events processed more than a year ago; returns how many. Nothing reads a processed
 * event again, it only shows what the platform sent. Failed ones stay.
 */
export function sweepRawInbox(handle: DatabaseHandle, now: number): number {
  return handle.db
    .delete(rawInboxEvents)
    .where(
      and(eq(rawInboxEvents.status, 'processed'), lt(rawInboxEvents.receivedAt, now - KEEP_MS)),
    )
    .run().changes;
}
