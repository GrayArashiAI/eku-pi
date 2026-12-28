import fsp from 'node:fs/promises';
import type { ChatType } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../../db/database.js';
import { sendLimitBytes } from '../../media/send-prep.js';
import type { MediaStore } from '../../media/types.js';
import type { AppSettingsService } from '../../settings/app-settings.js';
import type { Clock } from '../../util/clock.js';
import { errorText } from '../../util/error-text.js';
import type { OutboundMediaPayload, OutboundSendResult } from '../platform.js';
import { type QqRestClient, QqUploadError, type QqUploadResult } from './client.js';
import { classifyQqSendError } from './errors.js';
import { FileInfoCacheRepository, type FileInfoKey } from './file-info-cache.js';

export interface QqMediaUploaderOptions {
  accountId: string;
  client: Pick<QqRestClient, 'uploadRichMedia' | 'uploadInParts'>;
  handle: DatabaseHandle;
  mediaStore: MediaStore;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
}

export type FileInfoResolution =
  | { ok: true; fileInfo: string; key: FileInfoKey; fromCache: boolean }
  | { ok: false; result: OutboundSendResult };

/**
 * Turns stored media into a QQ file_info. A file_info can be reused until its TTL ends, so it is
 * cached per account, chat type, target and content; QQ scopes uploads to the chat they were
 * made for, so a file_info is never shared across targets. A file is uploaded every time: its
 * file_info carries the name it was uploaded with, and the same bytes can go out under another.
 */
export class QqMediaUploader {
  private readonly cache: FileInfoCacheRepository;

  constructor(private readonly opts: QqMediaUploaderOptions) {
    this.cache = new FileInfoCacheRepository(opts.handle);
  }

  async resolve(
    chatType: ChatType,
    targetId: string,
    media: OutboundMediaPayload,
  ): Promise<FileInfoResolution> {
    const key: FileInfoKey = {
      accountId: this.opts.accountId,
      chatType,
      targetId,
      contentId: media.contentId,
    };
    const reusable = media.fileType !== 4;
    const cached = reusable ? this.cache.get(key, this.opts.clock.now()) : null;
    if (cached !== null) return { ok: true, fileInfo: cached, key, fromCache: true };

    const settings = this.opts.settings.get().media;
    const limit = sendLimitBytes(media.fileType, settings);
    if (media.byteSize > limit) {
      return this.failure(
        'media_too_large',
        `Media is ${media.byteSize} bytes; the limit is ${limit}`,
      );
    }

    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(this.opts.mediaStore.resolvePath(media.relativePath));
    } catch (err) {
      this.opts.logger.error(
        { err, contentId: media.contentId },
        'Stored media file could not be read for upload',
      );
      return this.failure('permanent_reject', `Stored media file is unreadable: ${errorText(err)}`);
    }
    if (bytes.byteLength > limit) {
      return this.failure(
        'media_too_large',
        `Media is ${bytes.byteLength} bytes; the limit is ${limit}`,
      );
    }

    const { client } = this.opts;
    const input = { fileType: media.fileType, bytes, fileName: media.fileName };
    let uploaded: QqUploadResult;
    try {
      uploaded =
        bytes.byteLength > settings.inlineUploadMaxBytes
          ? await client.uploadInParts(chatType, targetId, input)
          : await client.uploadRichMedia(chatType, targetId, input);
    } catch (err) {
      if (err instanceof QqUploadError) {
        const category =
          err.httpStatus === null
            ? 'retryable'
            : classifyQqSendError(err.httpStatus, err.qqCode, err.message);
        return this.failure(category, err.message, err.qqCode);
      }
      throw err;
    }

    const now = this.opts.clock.now();
    const expiresAt =
      uploaded.ttlSec === 0
        ? null
        : now + (uploaded.ttlSec - settings.fileInfoSafetyMarginSec) * 1000;
    // A TTL shorter than the safety margin is used for this send only.
    if (reusable && (expiresAt === null || expiresAt > now)) {
      this.cache.put(key, { fileInfo: uploaded.fileInfo, expiresAt, now });
    }
    return { ok: true, fileInfo: uploaded.fileInfo, key, fromCache: false };
  }

  invalidate(key: FileInfoKey): void {
    this.cache.delete(key);
  }

  private failure(
    category: NonNullable<OutboundSendResult['errorCategory']>,
    message: string,
    code?: number,
  ): FileInfoResolution {
    return {
      ok: false,
      result: {
        ok: false,
        sentAt: this.opts.clock.now(),
        usedMarkdown: false,
        errorCategory: category,
        ...(code !== undefined ? { errorCode: code } : {}),
        errorMessage: message,
      },
    };
  }
}
