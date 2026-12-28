import type { AttachmentStatus, MediaKind } from '@eku-pi/shared';
import { and, asc, eq, getTableColumns } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { MessageMediaRow } from '../db/messages.js';
import { messageMedia, messages } from '../db/schema.js';

/** The attachments of messages, and how far their downloads are. */
export class MessageMediaRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * Records a download result. A terminal status clears download_url, because QQ URLs expire
   * and must not be retried later. contentId, kind and error change only when provided.
   */
  setMessageMediaResult(
    messageId: string,
    ordinal: number,
    patch: {
      status: AttachmentStatus;
      contentId?: string | null;
      /** The kind the stored bytes turned out to be. */
      kind?: MediaKind;
      error?: string | null;
      now: number;
    },
  ): void {
    this.handle.db
      .update(messageMedia)
      .set({
        status: patch.status,
        ...(patch.contentId !== undefined ? { contentId: patch.contentId } : {}),
        ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.status !== 'pending' ? { downloadUrl: null } : {}),
        updatedAt: patch.now,
      })
      .where(and(eq(messageMedia.messageId, messageId), eq(messageMedia.ordinal, ordinal)))
      .run();
  }

  /** Pending downloads with their message's creation time, oldest first. */
  listPending(): Array<MessageMediaRow & { messageCreatedAt: number }> {
    return this.handle.db
      .select({ ...getTableColumns(messageMedia), messageCreatedAt: messages.createdAt })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(eq(messageMedia.status, 'pending'))
      .orderBy(asc(messages.createdAt), asc(messageMedia.ordinal))
      .all();
  }
}
