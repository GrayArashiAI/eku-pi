import type { ChatType } from '@eku-pi/shared';
import { and, eq, type SQL } from 'drizzle-orm';
import type { DatabaseHandle } from '../../db/database.js';
import { qqFileInfoCache } from '../../db/schema.js';

export interface FileInfoKey {
  accountId: string;
  chatType: ChatType;
  targetId: string;
  contentId: string;
}

export class FileInfoCacheRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /** An expired entry is deleted and reads as null. */
  get(key: FileInfoKey, now: number): string | null {
    const row = this.handle.db.select().from(qqFileInfoCache).where(this.keyWhere(key)).get();
    if (!row) return null;
    if (row.expiresAt !== null && row.expiresAt <= now) {
      this.delete(key);
      return null;
    }
    return row.fileInfo;
  }

  put(key: FileInfoKey, value: { fileInfo: string; expiresAt: number | null; now: number }): void {
    const fields = {
      fileInfo: value.fileInfo,
      expiresAt: value.expiresAt,
      createdAt: value.now,
    };
    this.handle.db
      .insert(qqFileInfoCache)
      .values({ ...key, ...fields })
      .onConflictDoUpdate({
        target: [
          qqFileInfoCache.accountId,
          qqFileInfoCache.chatType,
          qqFileInfoCache.targetId,
          qqFileInfoCache.contentId,
        ],
        set: fields,
      })
      .run();
  }

  delete(key: FileInfoKey): void {
    this.handle.db.delete(qqFileInfoCache).where(this.keyWhere(key)).run();
  }

  private keyWhere(key: FileInfoKey): SQL | undefined {
    return and(
      eq(qqFileInfoCache.accountId, key.accountId),
      eq(qqFileInfoCache.chatType, key.chatType),
      eq(qqFileInfoCache.targetId, key.targetId),
      eq(qqFileInfoCache.contentId, key.contentId),
    );
  }
}
