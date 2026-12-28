import type { DatabaseHandle } from '../db/database.js';
import type { MediaAnalyzer } from './analyzer.js';
import type { MediaCache } from './cache.js';
import type { MediaDescriptionService } from './describe/service.js';
import type { MediaFiles } from './media-files.js';
import { MediaItemRepository } from './repository.js';
import { objectRelativePath } from './store.js';
import type { VideoTranscoder } from './transcoder.js';
import type { IngestPipeline, PreparedMedia, StoredMedia } from './types.js';

/** What a download job runs around its commit: analysis before, derived work after. */
export class MediaPipeline implements IngestPipeline {
  private readonly items: MediaItemRepository;

  constructor(
    private readonly opts: {
      analyzer: MediaAnalyzer;
      transcoder: VideoTranscoder;
      describer: MediaDescriptionService;
      files: MediaFiles;
      cache: MediaCache;
      handle: DatabaseHandle;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
  }

  prepare(stored: StoredMedia): Promise<PreparedMedia> {
    return this.opts.analyzer.prepare(stored);
  }

  /**
   * Starts the work that may follow a commit without holding up the job: deleting a converted
   * WebP (it waits for the job to release its download pin), building the renditions of an
   * animation, transcoding a video, describing the item of a message, and a cache sweep for the
   * bytes that just arrived.
   */
  afterStored(input: {
    messageId: string | null;
    contentId: string;
    created: boolean;
    webpSourceId: string | null;
  }): void {
    const { files, transcoder, describer, cache } = this.opts;
    const webpId = input.webpSourceId;
    if (webpId !== null) {
      files.background('Failed to delete a converted WebP', () =>
        files.deleteIfUnreferenced(webpId, objectRelativePath(webpId, 'image/webp')),
      );
    }
    const item = this.items.get(input.contentId);
    if (item !== undefined && files.isAnimation(item)) {
      files.background('Failed to build animation renditions', () =>
        files.animationRenditions(input.contentId, { create: true }),
      );
    }
    if (item !== undefined && transcoder.transcodeDue(item)) {
      void transcoder.ensure(input.contentId);
    }
    if (input.messageId !== null) {
      describer.noteStored({
        contentId: input.contentId,
        messageId: input.messageId,
        created: input.created,
      });
    }
    cache.requestSweep();
  }
}
