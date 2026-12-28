import { eq, lte } from 'drizzle-orm';
import type { z } from 'zod';
import type { DatabaseHandle } from './database.js';
import { urlCache } from './schema.js';

export type UrlCacheKind = 'b23_expand' | 'bili_meta' | 'bili_subtitles' | 'bili_card';

/**
 * Part of every key. Raise it when the shape of a payload changes: rows of another version are
 * never read and expire on their own.
 */
const PAYLOAD_VERSION = 'v1';

function cacheKey(kind: UrlCacheKind, key: string): string {
  return `${kind}:${PAYLOAD_VERSION}:${key}`;
}

/** Results of Bilibili lookups, stored as JSON until they expire. */
export class UrlCacheRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * An expired row reads as null. A stored payload that fails `schema` throws: the key's version
   * fixes the shape, so a mismatch is corruption.
   */
  get<T>(kind: UrlCacheKind, key: string, schema: z.ZodType<T>, now: number): T | null {
    const row = this.handle.db
      .select({ payloadJson: urlCache.payloadJson, expiresAt: urlCache.expiresAt })
      .from(urlCache)
      .where(eq(urlCache.cacheKey, cacheKey(kind, key)))
      .get();
    if (!row || row.expiresAt <= now) return null;
    return schema.parse(JSON.parse(row.payloadJson));
  }

  put(kind: UrlCacheKind, key: string, payload: unknown, expiresAt: number, now: number): void {
    const payloadJson = JSON.stringify(payload);
    if (payloadJson === undefined) throw new Error(`Cannot cache ${kind} ${key}: not JSON`);
    const fields = { payloadJson, expiresAt, createdAt: now };
    this.handle.db
      .insert(urlCache)
      .values({ cacheKey: cacheKey(kind, key), ...fields })
      .onConflictDoUpdate({ target: urlCache.cacheKey, set: fields })
      .run();
  }

  /** Deletes every expired row; returns how many. */
  sweep(now: number): number {
    return this.handle.db.delete(urlCache).where(lte(urlCache.expiresAt, now)).run().changes;
  }
}
