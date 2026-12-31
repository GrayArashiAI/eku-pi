import { buffer as readAll } from 'node:stream/consumers';
import { filePlace, type OwnerMessage, ownerTextParts } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { ownerFiles } from '../db/schema.js';
import type { PlaceFilesFactory } from '../pi/sandbox-types.js';
import type { MediaDescriptionService } from './describe/service.js';
import type { OpenedMedia } from './opened-media.js';

/** Nothing larger goes to a chat either. */
const KEPT_MAX_BYTES = 20_000_000;

/** The files that a text of the owner's names, as the character names them. */
export function filesNamedIn(text: string): string[] {
  return ownerTextParts(text).flatMap((part) => (part.type === 'files' ? part.paths : []));
}

/**
 * Puts what the owner sends along with a message into the media library, where the transcript finds
 * it as it was, also after the file itself was changed, moved or deleted.
 */
export class OwnerFiles {
  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      openPlace: PlaceFilesFactory;
      library: Pick<OpenedMedia, 'addFile'>;
      describer: Pick<MediaDescriptionService, 'noteKept'>;
      logger: Logger;
    },
  ) {}

  /** Never rejects: without a kept file the transcript shows the one that is there. */
  async keep(entityId: string, { text, at }: Pick<OwnerMessage, 'text' | 'at'>): Promise<void> {
    const { handle, library, describer, logger } = this.opts;
    for (const path of new Set(filesNamedIn(text))) {
      try {
        const bytes = await this.read(entityId, path);
        if (bytes === null) continue;
        const contentId = await library.addFile(bytes);
        handle.db
          .insert(ownerFiles)
          .values({ entityId, path, sentAt: at, contentId })
          .onConflictDoNothing()
          .run();
        describer.noteKept({ contentId, entityId });
      } catch (err) {
        logger.warn({ err, entityId }, 'Failed to keep a file the owner sent along');
      }
    }
  }

  /** null for a file that is too large to be kept, or empty. */
  private async read(entityId: string, named: string): Promise<Buffer | null> {
    const { place, path } = filePlace(entityId, named);
    const { size, body } = await this.opts.openPlace(place).open(path);
    if (size > KEPT_MAX_BYTES || size === 0) {
      await body.cancel();
      return null;
    }
    return readAll(body);
  }
}
