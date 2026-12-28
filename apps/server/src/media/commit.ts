import type { MediaKind } from '@eku-pi/shared';
import type { DatabaseHandle } from '../db/database.js';
import type { Clock } from '../util/clock.js';
import { MediaItemRepository } from './repository.js';
import type { IngestPipeline, PreparedMedia } from './types.js';

/**
 * Writes a prepared file's item, the gif_of_webp link of a converted WebP and the analysis in one
 * transaction. `declared` is the size used where the analysis found none.
 */
export function writePreparedMedia(
  handle: DatabaseHandle,
  prepared: PreparedMedia,
  now: number,
  declared: { width?: number | null; height?: number | null } = {},
): { created: boolean } {
  const { stored, mediaKind, analysis, webpSourceId } = prepared;
  const media = new MediaItemRepository(handle);
  return handle.db.transaction(() => {
    const upserted = media.upsertMediaItem({
      ...stored,
      mediaKind,
      width: analysis.width ?? declared.width ?? null,
      height: analysis.height ?? declared.height ?? null,
      now,
    });
    // After the GIF's row: the link's target must exist.
    if (webpSourceId !== null) {
      media.upsertLink(webpSourceId, 'gif_of_webp', stored.contentId, now);
    }
    media.recordAnalysis(stored.contentId, analysis, now);
    return upserted;
  });
}

/** Puts an analysed file into the library and starts the work that follows from it. */
export class MediaCommitter {
  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      pipeline: Pick<IngestPipeline, 'afterStored'>;
      clock: Clock;
    },
  ) {}

  /**
   * Commits the item and its analysis in one transaction with `alongside`, then starts the
   * derived work. The caller keeps the pins of `prepared` until this returns.
   */
  commit(
    prepared: PreparedMedia,
    from: {
      /** null when the file came with no message. */
      messageId: string | null;
      /** Used where the analysis found no size. */
      width?: number | null;
      height?: number | null;
      alongside?: (item: { contentId: string; mediaKind: MediaKind; now: number }) => void;
    },
  ): string {
    const now = this.opts.clock.now();
    const { mediaKind, webpSourceId } = prepared;
    const { contentId } = prepared.stored;
    const { created } = this.opts.handle.db.transaction(() => {
      const written = writePreparedMedia(this.opts.handle, prepared, now, from);
      from.alongside?.({ contentId, mediaKind, now });
      return written;
    });
    this.opts.pipeline.afterStored({
      messageId: from.messageId,
      contentId,
      created,
      webpSourceId,
    });
    return contentId;
  }
}
