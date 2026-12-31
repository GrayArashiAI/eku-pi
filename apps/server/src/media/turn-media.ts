import { renderAttachmentText, type SerializableAttachment } from '@eku-pi/shared';
import { and, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { MessageRepository } from '../db/messages.js';
import { mediaPendingUpdates } from '../db/schema.js';
import type { DescriptionWaiter } from '../judgment/media.js';
import {
  formatMessageId,
  type MessageViewBuilder,
  type MessageViewContext,
} from '../messages/message-view.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import type { MediaDescriptionService } from './describe/service.js';
import type { MediaIngestService } from './types.js';

/**
 * An attachment a delivered batch showed while its description was still pending. demand:
 * 'reply' for attachments of the rows that had the turn's reply wait, else 'background';
 * recovery describes it again with that demand.
 */
export interface PendingMediaRef {
  messageId: string;
  contentId: string;
  demand: 'reply' | 'background';
}

/**
 * A picture of a batch's <chat> rows whose image a model that sees images gets with the batch,
 * in the order the images follow it.
 */
export interface VisibleMediaRef {
  messageId: string;
  seq: number;
  /** The picture's number among the pictures its message shows, from 1 (第 index 张图片). */
  index: number;
  contentId: string;
  kind: 'image' | 'gif';
  /**
   * The message shows it without a description (pending or failed), so a request that does not
   * carry its image points to inspect_media for it.
   */
  undescribed: boolean;
}

type PendingUpdateKey = Pick<PendingMediaRef, 'messageId' | 'contentId'>;

export interface MediaUpdate {
  /** The <media_update> element; it opens the turn's user message. */
  xml: string;
  /** The pending rows it carries; the turn claims them once its cursor write succeeded. */
  keys: readonly PendingUpdateKey[];
}

type PendingRow = typeof mediaPendingUpdates.$inferSelect;

interface ReadyUpdate {
  row: PendingRow;
  seq: number;
  /** Position of the attachment in its message, for a stable order inside one message. */
  index: number;
  attachment: SerializableAttachment;
}

/** The entity's next turn gets the descriptions of these once they exist. */
export function recordPendingMedia(
  { db }: DatabaseHandle,
  entityId: string,
  refs: readonly PendingMediaRef[],
  now: number,
): void {
  if (refs.length === 0) return;
  db.transaction(() => {
    for (const ref of refs) {
      db.insert(mediaPendingUpdates)
        .values({
          entityId,
          messageId: ref.messageId,
          contentId: ref.contentId,
          demand: ref.demand,
          turnId: null,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [
            mediaPendingUpdates.entityId,
            mediaPendingUpdates.messageId,
            mediaPendingUpdates.contentId,
          ],
          set: { demand: ref.demand, createdAt: now },
        })
        .run();
    }
  });
}

/**
 * Media around a turn: the wait for downloads and descriptions before a reply, and the
 * descriptions that arrived after a batch was delivered without them. Those are recorded per
 * entity when the batch is delivered and carried by the entity's next turn as <media_update>,
 * at most once: a turn claims the rows it carries, and they are deleted once it started.
 */
export class TurnMediaGate {
  private readonly messages: MessageRepository;
  private readonly replyWaiter: DescriptionWaiter;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      describer: Pick<MediaDescriptionService, 'waiter'>;
      downloads: Pick<MediaIngestService, 'waitForMessages'>;
      settings: AppSettingsService;
      clock: Clock;
      viewBuilder: MessageViewBuilder;
    },
  ) {
    this.messages = new MessageRepository(opts.handle);
    this.replyWaiter = opts.describer.waiter('reply');
  }

  /**
   * Waits for the downloads of all rows (ingestWaitMs at most), then for the descriptions of the
   * chat rows, at reply priority, all within replyDescribeWaitMs. Never rejects for a slow
   * download or describer; the caller renders whatever is there.
   */
  async waitForReply(input: {
    allRowIds: readonly string[];
    chatRowIds: readonly string[];
  }): Promise<void> {
    const { clock } = this.opts;
    const media = this.opts.settings.get().media;
    const deadline = clock.now() + media.replyDescribeWaitMs;
    await this.opts.downloads.waitForMessages(
      input.allRowIds,
      Math.min(media.ingestWaitMs, media.replyDescribeWaitMs),
    );
    // A wait of 0 still raises the chat rows' jobs to reply priority.
    await this.replyWaiter.waitForDescriptions(
      input.chatRowIds,
      Math.max(0, deadline - clock.now()),
    );
  }

  /**
   * The entity's unclaimed pending attachments that now have a description, as one
   * <media_update>. Rows older than pendingUpdateMaxAgeSec, rows of the batch's own messages
   * (the batch renders them fresh), rows of received messages above the cursor (a batch or steer
   * that recorded them was never delivered, and the session does not hold them; her own messages
   * are there by the result of their send, and never move the cursor), and rows whose attachment
   * can no longer be read or is gone are deleted; rows still without a description stay for a
   * later turn. A first delivery opens a session that holds none of the earlier
   * messages, so it deletes every row and carries none.
   */
  collectUpdates(
    entityId: string,
    ctx: MessageViewContext,
    batch: {
      rowIds: ReadonlySet<string>;
      firstDelivery: boolean;
      /** The entity's delivered seq before this turn's cursor write. */
      cursor: number | null;
    },
  ): MediaUpdate | null {
    const { handle, clock } = this.opts;
    const media = this.opts.settings.get().media;
    const minCreatedAt = clock.now() - media.pendingUpdateMaxAgeSec * 1000;
    return handle.db.transaction(() => {
      const rows = handle.db
        .select()
        .from(mediaPendingUpdates)
        .where(and(eq(mediaPendingUpdates.entityId, entityId), isNull(mediaPendingUpdates.turnId)))
        .orderBy(mediaPendingUpdates.createdAt)
        .all();
      const drop: PendingRow[] = [];
      const live: PendingRow[] = [];
      for (const row of rows) {
        if (
          batch.firstDelivery ||
          row.createdAt < minCreatedAt ||
          batch.rowIds.has(row.messageId)
        ) {
          drop.push(row);
        } else {
          live.push(row);
        }
      }
      const messageRows = this.messages.listInViewByIds(ctx.view, [
        ...new Set(live.map((r) => r.messageId)),
      ]);
      // Seqs are unique within the view.
      const views = this.opts.viewBuilder.build(ctx, messageRows);
      const shown = new Map(views.map((view) => [view.seq, view.attachments]));
      const seqById = new Map(messageRows.map((r) => [r.id, r.seq]));
      const own = new Set(messageRows.flatMap((r) => (r.direction === 'out' ? [r.id] : [])));
      const ready: ReadyUpdate[] = [];
      for (const row of live) {
        const seq = seqById.get(row.messageId);
        const attachments = (seq === undefined ? undefined : shown.get(seq)) ?? [];
        const index = attachments.findIndex((a) => a.contentId === row.contentId);
        const attachment = attachments[index];
        if (attachment === undefined || seq === undefined) {
          // The message left the view: the description has no attachment to name.
          drop.push(row);
        } else if (!own.has(row.messageId) && (batch.cursor === null || seq > batch.cursor)) {
          drop.push(row);
        } else if (attachment.describedBy !== undefined) {
          ready.push({ row, seq, index, attachment });
        } else if (attachment.describeState === 'unavailable') {
          drop.push(row);
        }
      }
      for (const row of drop) this.deleteRow(row);
      if (ready.length === 0) return null;
      ready.sort((a, b) => a.seq - b.seq || a.index - b.index);
      const lines = ready.map(
        (u) =>
          `<media msg="${formatMessageId(u.seq)}">${renderAttachmentText(u.attachment, {
            maxOcrChars: media.maxOcrChars,
            includeId: true,
          })}</media>`,
      );
      return {
        xml: `<media_update>\n${lines.join('\n')}\n</media_update>`,
        keys: ready.map((u) => ({ messageId: u.row.messageId, contentId: u.row.contentId })),
      };
    });
  }

  /** The turn carries these rows; called right after its cursor write succeeded. */
  claim(entityId: string, keys: readonly PendingUpdateKey[], turnId: string): void {
    if (keys.length === 0) return;
    const { db } = this.opts.handle;
    db.transaction(() => {
      for (const key of keys) {
        const res = db
          .update(mediaPendingUpdates)
          .set({ turnId })
          .where(and(this.keyWhere(entityId, key), isNull(mediaPendingUpdates.turnId)))
          .run();
        if (res.changes !== 1) {
          throw new Error(
            `Pending media update ${key.messageId}/${key.contentId} of entity ${entityId} is not unclaimed`,
          );
        }
      }
    });
  }

  /**
   * A steer shows these messages again as they are now, so what earlier batches recorded for
   * them goes; the steer records what it still shows without a description. Claimed rows stay:
   * their turn carries them already.
   */
  dropUnclaimed(entityId: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) return;
    this.opts.handle.db
      .delete(mediaPendingUpdates)
      .where(
        and(
          eq(mediaPendingUpdates.entityId, entityId),
          inArray(mediaPendingUpdates.messageId, [...messageIds]),
          isNull(mediaPendingUpdates.turnId),
        ),
      )
      .run();
  }

  /** Attachments a delivered batch or steer showed without a description yet. */
  recordPending(entityId: string, refs: readonly PendingMediaRef[]): void {
    recordPendingMedia(this.opts.handle, entityId, refs, this.opts.clock.now());
  }

  /**
   * The turn has ended: a started turn delivered what it claimed, so the rows go; a turn that
   * did not start never showed them, so the next turn carries them again.
   */
  settle(entityId: string, turnId: string, started: boolean): void {
    const { db } = this.opts.handle;
    const where = and(
      eq(mediaPendingUpdates.entityId, entityId),
      eq(mediaPendingUpdates.turnId, turnId),
    );
    if (started) {
      db.delete(mediaPendingUpdates).where(where).run();
    } else {
      db.update(mediaPendingUpdates).set({ turnId: null }).where(where).run();
    }
  }

  /**
   * The entity's session was reset: the next session holds none of the messages the rows name,
   * so every row of the entity goes.
   */
  clearEntity(entityId: string): void {
    this.opts.handle.db
      .delete(mediaPendingUpdates)
      .where(eq(mediaPendingUpdates.entityId, entityId))
      .run();
  }

  /**
   * Startup: claimed rows belong to a turn whose cursor write had succeeded, so their update
   * counts as delivered even if the process died before the turn ended; rows older than
   * pendingUpdateMaxAgeSec are dropped too.
   */
  recover(): { claimed: number; stale: number } {
    const { db } = this.opts.handle;
    const minCreatedAt =
      this.opts.clock.now() - this.opts.settings.get().media.pendingUpdateMaxAgeSec * 1000;
    const claimed = db
      .delete(mediaPendingUpdates)
      .where(isNotNull(mediaPendingUpdates.turnId))
      .run().changes;
    const stale = db
      .delete(mediaPendingUpdates)
      .where(lt(mediaPendingUpdates.createdAt, minCreatedAt))
      .run().changes;
    return { claimed, stale };
  }

  private deleteRow(row: PendingRow): void {
    this.opts.handle.db.delete(mediaPendingUpdates).where(this.keyWhere(row.entityId, row)).run();
  }

  private keyWhere(entityId: string, key: { messageId: string; contentId: string }) {
    return and(
      eq(mediaPendingUpdates.entityId, entityId),
      eq(mediaPendingUpdates.messageId, key.messageId),
      eq(mediaPendingUpdates.contentId, key.contentId),
    );
  }
}
