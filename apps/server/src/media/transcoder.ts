import fsp from 'node:fs/promises';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { MediaCache } from './cache.js';
import type { LocatedFile, MediaFiles } from './media-files.js';
import { DESCRIBE_TOO_LARGE_ERROR, MediaItemRepository, type MediaItemRow } from './repository.js';
import type { MediaStore } from './types.js';
import { type VideoTool, VideoToolMissingError } from './video-tool.js';

/** Whether the describer can be given the video's own file: an H.264 MP4 within the inline limit. */
export function directEligible(item: MediaItemRow, media: RuntimeSettings['media']): boolean {
  return (
    item.mimeType === 'video/mp4' &&
    item.videoCodec === 'h264' &&
    item.byteSize <= media.describeInlineMaxBytes
  );
}

interface TranscodeJob {
  contentId: string;
  promise: Promise<LocatedFile | null>;
  resolve: (file: LocatedFile | null) => void;
  abort: AbortController;
}

class TranscoderStoppedError extends Error {
  override name = 'TranscoderStoppedError';
}

/**
 * Makes the MP4 with a short side of videoCacheShortSide (video_cache) a video is described from
 * when its own file cannot go to the describer, then drops the original, unless keepsOriginal:
 * the cache is what later reads and sends use. At most videoTranscodeConcurrency ffmpeg processes
 * run; later jobs queue in arrival order.
 */
export class VideoTranscoder {
  private readonly items: MediaItemRepository;
  private readonly jobs = new Map<string, TranscodeJob>();
  private readonly queue: TranscodeJob[] = [];
  private readonly running = new Set<Promise<void>>();
  private active = 0;
  private stopped = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      store: MediaStore;
      files: MediaFiles;
      video: VideoTool;
      cache: MediaCache;
      /** The original stays, so a send has it; the cache sweep still takes it in its turn. */
      keepsOriginal: (contentId: string) => boolean;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
  }

  /**
   * The video's cache, made now when it needs one; a call while a job for the content is queued
   * or running joins it. Resolves with null when the item is unsupported (also when the cache
   * turns out too large to describe), the transcode fails, or the transcoder stops; never
   * rejects.
   */
  ensure(contentId: string): Promise<LocatedFile | null> {
    const existing = this.jobs.get(contentId);
    if (existing) return existing.promise;
    if (this.stopped) return Promise.resolve(null);
    const item = this.items.get(contentId);
    if (item === undefined || item.describeStatus === 'unsupported') return Promise.resolve(null);
    const cache = this.opts.files.linked(contentId, 'video_cache');
    if (cache !== null) return Promise.resolve(cache);
    if (!this.needsTranscode(item)) return Promise.resolve(null);
    let resolve!: (file: LocatedFile | null) => void;
    const promise = new Promise<LocatedFile | null>((r) => {
      resolve = r;
    });
    const job: TranscodeJob = { contentId, promise, resolve, abort: new AbortController() };
    this.jobs.set(contentId, job);
    this.queue.push(job);
    this.pump();
    return promise;
  }

  /**
   * A source video that was analysed and is supported, has its own file, cannot go to the
   * describer as it is, and has no video_cache with a file. A video_cache or anim_video is a
   * rendition, so it is never transcoded itself.
   */
  needsTranscode(item: MediaItemRow): boolean {
    return (
      item.mediaKind === 'video' &&
      item.origin === 'source' &&
      item.analyzedAt !== null &&
      item.describeStatus !== 'unsupported' &&
      item.filePath !== null &&
      !directEligible(item, this.opts.settings.get().media) &&
      this.opts.files.linked(item.contentId, 'video_cache') === null
    );
  }

  /**
   * Frames of the video on one JPEG, for a model that takes still pictures only; null when they
   * cannot be made. Rejects only when `signal` aborts.
   */
  async frameSheet(
    file: LocatedFile,
    durationMs: number,
    signal: AbortSignal,
  ): Promise<{ data: Buffer; frames: number } | null> {
    const { files, video, logger } = this.opts;
    const media = this.opts.settings.get().media;
    const release = files.pin(file.contentId);
    try {
      const data = await video.frameSheet(
        file.absPath,
        {
          durationMs,
          across: media.videoSheetAcross,
          down: media.videoSheetDown,
          cellLongSide: media.videoSheetCellLongSide,
          timeoutSec: media.videoSheetTimeoutSec,
        },
        signal,
      );
      return { data, frames: media.videoSheetAcross * media.videoSheetDown };
    } catch (err) {
      signal.throwIfAborted();
      logger.warn({ err, contentId: file.contentId }, 'Cannot take frames of a video');
      return null;
    } finally {
      release();
    }
  }

  /**
   * needsTranscode for an item that has just arrived again: after a failure it is tried again
   * only once describeFailedRetrySec has passed, as describing is.
   */
  transcodeDue(item: MediaItemRow): boolean {
    if (!this.needsTranscode(item)) return false;
    if (item.describeStatus !== 'failed' || item.describeFailedAt === null) return true;
    const retryMs = this.opts.settings.get().media.describeFailedRetrySec * 1000;
    return this.opts.clock.now() - item.describeFailedAt >= retryMs;
  }

  /** Startup: queues every video that needs a cache and has not failed. */
  recover(): number {
    if (this.stopped) return 0;
    let queued = 0;
    for (const item of this.items.listTranscodeCandidates()) {
      if (!this.needsTranscode(item) || this.jobs.has(item.contentId)) continue;
      void this.ensure(item.contentId);
      queued += 1;
    }
    return queued;
  }

  /** Resolves once no job is queued or running, including jobs queued meanwhile. */
  async idle(): Promise<void> {
    while (this.jobs.size > 0)
      await Promise.allSettled([...this.jobs.values()].map((j) => j.promise));
  }

  /**
   * Drops the queued jobs and kills running ffmpeg processes; their items keep their state, so
   * the next start queues them again.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const job of this.queue.splice(0)) {
      this.jobs.delete(job.contentId);
      job.resolve(null);
    }
    for (const job of this.jobs.values()) {
      job.abort.abort(new TranscoderStoppedError('Video transcoder stopped'));
    }
    await Promise.allSettled([...this.running]);
  }

  private pump(): void {
    const limit = this.opts.settings.get().media.videoTranscodeConcurrency;
    while (!this.stopped && this.active < limit) {
      const job = this.queue.shift();
      if (!job) break;
      this.active += 1;
      const run: Promise<void> = this.run(job)
        .catch((err: unknown) => {
          this.opts.logger.error({ err, contentId: job.contentId }, 'Video transcode job failed');
          return null;
        })
        .then((file) => {
          job.resolve(file);
        })
        .finally(() => {
          this.active -= 1;
          this.jobs.delete(job.contentId);
          this.running.delete(run);
          this.pump();
        });
      this.running.add(run);
    }
  }

  private async run(job: TranscodeJob): Promise<LocatedFile | null> {
    const { files, store, video, logger } = this.opts;
    const { contentId } = job;
    // Pinned before the row is read, so the file found stays until the job ends.
    const releaseSource = files.pin(contentId);
    let output: string | null = null;
    try {
      const item = this.items.get(contentId);
      if (item === undefined || !this.needsTranscode(item)) {
        return item?.describeStatus === 'unsupported'
          ? null
          : files.linked(contentId, 'video_cache');
      }
      const source = files.locate(contentId, 'original');
      if (source === null) return null;
      const media = this.opts.settings.get().media;
      output = await store.createTempPath('.mp4');
      let cache: LocatedFile;
      try {
        await video.transcode(
          source.absPath,
          output,
          {
            shortSide: media.videoCacheShortSide,
            crf: media.videoCrf,
            audioKbps: media.videoAudioKbps,
            timeoutSec: media.videoTranscodeTimeoutSec,
          },
          job.abort.signal,
        );
        cache = await files.adoptRendition(contentId, 'video_cache', output, 'video');
      } catch (err) {
        if (job.abort.signal.aborted) return null;
        if (err instanceof VideoToolMissingError) {
          // Not the video's fault: the next start probes the tools again and requeues it.
          logger.error({ err, contentId }, 'Cannot transcode a video without ffmpeg');
          return null;
        }
        logger.warn({ err, contentId }, 'Video transcode failed');
        const reason = errorText(err);
        this.items.markDescribeFailed(
          contentId,
          `transcode_failed: ${reason}`,
          this.opts.clock.now(),
        );
        return null;
      }
      const tooLarge = cache.byteSize > media.describeInlineMaxBytes;
      if (tooLarge) this.items.markUnsupported(contentId, DESCRIBE_TOO_LARGE_ERROR);
      // Deleted once this job's pin is released; the row keeps file_path null from now on.
      if (!this.opts.keepsOriginal(contentId)) await files.dropFile(contentId);
      this.opts.cache.requestSweep();
      return tooLarge ? null : cache;
    } finally {
      releaseSource();
      // Gone already when the store adopted it. A file a killed ffmpeg still holds open is left
      // for the store's temp cleanup at the next start.
      if (output !== null) await fsp.rm(output, { force: true }).catch(() => {});
    }
  }
}
