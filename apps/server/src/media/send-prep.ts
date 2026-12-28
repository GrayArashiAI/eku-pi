import path from 'node:path';
import type { MediaKind } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { compressGif, imageLimits, isImageError, probePicture } from './image-ops.js';
import type { LocatedFile, MediaFiles } from './media-files.js';
import { mediaKindSchema } from './repository.js';
import { isAnimatedWebp, isMissingFile, readFileHead, WEBP_ANIMATION_HEAD_BYTES } from './store.js';
import type { MediaStore } from './types.js';

export type SendRefusal = 'unavailable' | 'too_large' | 'webp_unconvertible';

/** The file a send uploads for an item: its own, its video_cache, or a compressed variant. */
export interface SendFile extends LocatedFile {
  /** Kind of the item asked for, whichever file is sent for it. */
  mediaKind: MediaKind;
  /** QQ file_type: 1 picture, 2 video, 3 voice, 4 file. */
  fileType: 1 | 2 | 3 | 4;
  /** `${contentId}${ext}` of the file sent. */
  fileName: string;
  /** A send_variant is sent instead of the item's own file. */
  compressed: boolean;
}

/** `release` ends the pins that keep the file until the upload has read it. */
export type SendPreparation =
  { ok: true; file: SendFile; release: () => void } | { ok: false; reason: SendRefusal };

type VariantResult = { ok: true; file: LocatedFile } | { ok: false; reason: SendRefusal };

function fileTypeOf(kind: MediaKind): SendFile['fileType'] {
  switch (kind) {
    case 'image':
    case 'gif':
      return 1;
    case 'video':
      return 2;
    case 'audio':
      return 3;
    case 'file':
      return 4;
  }
}

/**
 * The largest file a send uploads: QQ takes videos and files in parts, and pictures and voice
 * messages in one request.
 */
export function sendLimitBytes(
  fileType: SendFile['fileType'],
  media: Pick<RuntimeSettings['media'], 'inlineUploadMaxBytes' | 'uploadMaxBytes'>,
): number {
  return fileType === 2 || fileType === 4 ? media.uploadMaxBytes : media.inlineUploadMaxBytes;
}

/**
 * Picks the file a send uploads for a stored item. A file over sendLimitBytes is refused, but
 * an animated GIF over it is sent as a compressed send_variant, built once. An animated WebP is
 * refused too: QQ does not accept it as a picture.
 */
export class SendPreparer {
  constructor(
    private readonly opts: {
      files: MediaFiles;
      store: MediaStore;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  /**
   * The file to upload for `contentId`, pinned until `release`: the upload reads it after the
   * caller's other checks, and a cache sweep must not delete it meanwhile. `asFile` sends a
   * picture or video as a file, which goes out as it is stored.
   */
  async prepare(contentId: string, o: { asFile?: boolean } = {}): Promise<SendPreparation> {
    const { files } = this.opts;
    // Pinned before the row is read, so the file found cannot be evicted while it is used.
    const releaseItem = files.pin(contentId);
    let handedOver = false;
    try {
      const item = files.item(contentId);
      const own = files.locate(contentId, 'original');
      if (item === undefined || own === null) return { ok: false, reason: 'unavailable' };
      const mediaKind = mediaKindSchema.parse(item.mediaKind);
      const fileType = o.asFile ? 4 : fileTypeOf(mediaKind);
      if (fileType !== 4 && own.mimeType === 'image/webp') {
        let head: Buffer;
        try {
          head = await readFileHead(own.absPath, WEBP_ANIMATION_HEAD_BYTES);
        } catch (err) {
          if (isMissingFile(err)) return { ok: false, reason: 'unavailable' };
          throw err;
        }
        if (isAnimatedWebp(head)) return { ok: false, reason: 'webp_unconvertible' };
      }
      const limit = sendLimitBytes(fileType, this.opts.settings.get().media);
      let sent = own;
      let compressed = false;
      if (own.byteSize > limit) {
        if (fileType === 4 || own.mimeType !== 'image/gif')
          return { ok: false, reason: 'too_large' };
        const variant = await files.singleFlight(`${contentId}:send_variant`, () =>
          this.sendVariant(own),
        );
        if (!variant.ok) return variant;
        sent = variant.file;
        compressed = true;
      }
      files.touch(contentId);
      handedOver = true;
      return {
        ok: true,
        file: {
          ...sent,
          mediaKind,
          fileType,
          fileName: `${sent.contentId}${path.posix.extname(sent.relativePath)}`,
          compressed,
        },
        // A variant counts as pinned while its item is.
        release: releaseItem,
      };
    } finally {
      if (!handedOver) releaseItem();
    }
  }

  /** Whether a send compression found no variant small enough; a send then refuses the item. */
  compressionFailed(contentId: string): boolean {
    return this.opts.files.item(contentId)?.sendCompressFailed ?? false;
  }

  /**
   * The GIF's send_variant: the stored one, else a new one from the compression ladder. A still
   * GIF is not recompressed. That a ladder found nothing is recorded, and it is not run again.
   */
  private async sendVariant(own: LocatedFile): Promise<VariantResult> {
    const { files } = this.opts;
    const existing = files.linked(own.contentId, 'send_variant');
    if (existing !== null) return { ok: true, file: existing };
    if (this.compressionFailed(own.contentId)) return { ok: false, reason: 'too_large' };
    let buf: Buffer;
    try {
      buf = await this.opts.store.readObject(own.relativePath);
    } catch (err) {
      if (isMissingFile(err)) return { ok: false, reason: 'unavailable' };
      throw err;
    }
    const media = this.opts.settings.get().media;
    const limits = imageLimits(media);
    let gif: Buffer | null;
    try {
      const probe = await probePicture(buf, limits);
      if (probe.format !== 'gif' || probe.frames < 2) return { ok: false, reason: 'too_large' };
      gif = await compressGif(
        buf,
        probe,
        {
          maxBytes: media.inlineUploadMaxBytes,
          maxFps: media.gifCompressMaxFps,
          startLongSide: Math.min(
            Math.max(probe.width, probe.frameHeight),
            media.gifCompressMaxLongSide,
          ),
          minLongSide: media.gifCompressMinLongSide,
          stepRatio: media.gifCompressStepRatio,
          deadline: this.opts.clock.now() + media.gifCompressTimeoutSec * 1000,
        },
        limits,
        this.opts.clock,
      );
    } catch (err) {
      if (!isImageError(err)) throw err;
      this.opts.logger.warn({ err, contentId: own.contentId }, 'Cannot compress a GIF for sending');
      files.markSendCompressFailed(own.contentId);
      return { ok: false, reason: 'too_large' };
    }
    if (gif === null) {
      files.markSendCompressFailed(own.contentId);
      return { ok: false, reason: 'too_large' };
    }
    return {
      ok: true,
      file: await files.storeRendition(own.contentId, 'send_variant', gif, 'gif'),
    };
  }
}
