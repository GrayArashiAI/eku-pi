import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { MediaKind } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import {
  animatedWebpToGif,
  assertDecodeBudget,
  DecodeBudgetError,
  type ImageLimits,
  ImageProcessError,
  imageLimits,
  type PictureProbe,
  PixelLimitError,
  probePicture,
  visualSignature,
} from './image-ops.js';
import type { HeldPin, MediaFiles } from './media-files.js';
import { MediaItemRepository, type MediaItemRow, mediaKindSchema } from './repository.js';
import { isAnimatedWebp, isMissingFile } from './store.js';
import {
  type MediaAnalysis,
  type MediaStore,
  type PinnedMedia,
  type PreparedMedia,
  type StoredMedia,
  UnsupportedMediaError,
} from './types.js';
import { type VideoProbe, type VideoTool, VideoToolMissingError } from './video-tool.js';

type WebpConvertError = 'decode_budget' | 'webp_convert_failed';

/** Why uploaded bytes cannot become a picture item. */
export type UploadRefusal = 'unsupported' | 'pixel_limit' | WebpConvertError;

type Converted =
  | { ok: true; gif: StoredMedia; analysis: MediaAnalysis; release: () => void }
  | { ok: false; error: WebpConvertError };

const NO_ANALYSIS: MediaAnalysis = {
  width: null,
  height: null,
  frameCount: null,
  durationMs: null,
  dhashHex: null,
  avgRgb: null,
  greyStdev: null,
  videoCodec: null,
  error: null,
  unsupported: false,
  retryAtStartup: false,
};

function isPicture(kind: string): kind is 'image' | 'gif' {
  return kind === 'image' || kind === 'gif';
}

/**
 * An animated WebP by its container's animation flag, the test sending applies too: QQ refuses
 * such a file from a bot whatever its frame count, so a one-frame animation is converted as well.
 */
function isAnimatedWebpPicture(buf: Buffer, probe: PictureProbe): boolean {
  return probe.format === 'webp' && isAnimatedWebp(buf);
}

/** For pictures the frame count decides: 'gif' iff two or more frames. */
function kindFor(analysis: MediaAnalysis, fallback: MediaKind): MediaKind {
  if (analysis.frameCount === null) return fallback;
  return analysis.frameCount >= 2 ? 'gif' : 'image';
}

function unreadable(error: 'unreadable' | 'pixel_limit'): MediaAnalysis {
  return { ...NO_ANALYSIS, error, unsupported: true };
}

/** Videos wait for a start that finds ffmpeg; analyzed_at stays null until then. */
const FFMPEG_MISSING: MediaAnalysis = {
  ...NO_ANALYSIS,
  error: 'ffmpeg_missing',
  retryAtStartup: true,
};

/** The stored object of an item that has a file. */
export function storedOf(item: MediaItemRow & { filePath: string }): StoredMedia {
  if (item.hashType !== 'md5' && item.hashType !== 'sha256') {
    throw new Error(`Media ${item.contentId} has hash type ${item.hashType}`);
  }
  return {
    contentId: item.contentId,
    hashType: item.hashType,
    mediaKind: mediaKindSchema.parse(item.mediaKind),
    mimeType: item.mimeType,
    relativePath: item.filePath,
    byteSize: item.byteSize,
  };
}

function prepared(
  stored: StoredMedia,
  mediaKind: MediaKind,
  analysis: MediaAnalysis,
): PreparedMedia {
  return { stored, mediaKind, analysis, webpSourceId: null, release: () => {} };
}

/**
 * Analyses stored pictures and videos. Pictures: size, frames, the first frame's visual
 * signature and the decode budget; an animated WebP is stored as a GIF instead, because QQ
 * refuses animated WebP from a bot and a copy converted at send time would get a new MD5 each
 * time. Videos: ffprobe's size, duration and codec, and the length limit.
 */
export class MediaAnalyzer {
  private readonly items: MediaItemRepository;
  private recovery: Promise<number> | null = null;
  private stopped = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      store: MediaStore;
      files: MediaFiles;
      video: VideoTool;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
  }

  /**
   * Analysis of a freshly stored object, for the download job to commit. Never throws for bad
   * media; an I/O error reading the store does throw.
   */
  async prepare(stored: StoredMedia): Promise<PreparedMedia> {
    if (stored.mediaKind === 'video') {
      const analysis = await this.analyzeVideo(
        stored.contentId,
        this.opts.store.resolvePath(stored.relativePath),
      );
      return prepared(stored, 'video', analysis);
    }
    if (!isPicture(stored.mediaKind)) return prepared(stored, stored.mediaKind, NO_ANALYSIS);
    const limits = this.limits();
    const buf = await this.opts.store.readObject(stored.relativePath);
    const probed = await probeOrError(buf, limits);
    if ('error' in probed) return prepared(stored, stored.mediaKind, unreadable(probed.error));
    const { probe } = probed;
    if (isAnimatedWebpPicture(buf, probe)) {
      const converted = await this.convert(stored.contentId, buf, probe, limits);
      if (converted.ok) {
        return {
          stored: converted.gif,
          mediaKind: kindFor(converted.analysis, 'gif'),
          analysis: converted.analysis,
          webpSourceId: stored.contentId,
          release: converted.release,
        };
      }
      const analysis = unconverted(await this.analyzeProbed(buf, probe, limits));
      return prepared(stored, kindFor(analysis, stored.mediaKind), analysis);
    }
    const analysis = await this.analyzeProbed(buf, probe, limits);
    return prepared(stored, kindFor(analysis, stored.mediaKind), analysis);
  }

  /**
   * Picture bytes uploaded rather than downloaded (a sticker), prepared as a download is. An
   * animated WebP becomes its GIF in the same single flight as downloads of that WebP and is
   * never stored itself; webpSourceId is the id a download of it would get. Bytes that are
   * not a readable picture are refused. The caller commits and then releases.
   */
  async prepareUpload(
    bytes: Buffer,
  ): Promise<{ ok: true; prepared: PreparedMedia } | { ok: false; error: UploadRefusal }> {
    const limits = this.limits();
    const probed = await probeOrError(bytes, limits);
    if ('error' in probed) {
      return { ok: false, error: probed.error === 'pixel_limit' ? 'pixel_limit' : 'unsupported' };
    }
    const { probe } = probed;
    if (isAnimatedWebpPicture(bytes, probe)) {
      // The store names pictures by their MD5, so this is the WebP's id when it is downloaded.
      const webpId = crypto.createHash('md5').update(bytes).digest('hex');
      const converted = await this.convert(webpId, bytes, probe, limits);
      if (!converted.ok) return { ok: false, error: converted.error };
      return {
        ok: true,
        prepared: {
          stored: converted.gif,
          mediaKind: kindFor(converted.analysis, 'gif'),
          analysis: converted.analysis,
          webpSourceId: webpId,
          release: converted.release,
        },
      };
    }
    let pinned: PinnedMedia;
    try {
      pinned = await this.opts.store.putBuffer(bytes, { kindHint: 'image' });
    } catch (err) {
      if (err instanceof UnsupportedMediaError) return { ok: false, error: 'unsupported' };
      throw err;
    }
    try {
      const analysis = await this.analyzeProbed(bytes, probe, limits);
      return {
        ok: true,
        prepared: {
          stored: pinned.stored,
          mediaKind: kindFor(analysis, pinned.stored.mediaKind),
          analysis,
          webpSourceId: null,
          release: pinned.release,
        },
      };
    } catch (err) {
      pinned.release();
      throw err;
    }
  }

  /**
   * Why prepareUpload would refuse picture bytes for their header alone: a first frame over
   * stillMaxPixels, or a header it cannot read. null when it reads. prepare keeps such a picture
   * with an unsupported analysis, so a sticker can hold one.
   */
  async uploadProbeError(bytes: Buffer): Promise<'pixel_limit' | 'unreadable' | null> {
    const probed = await probeOrError(bytes, this.limits());
    return 'error' in probed ? probed.error : null;
  }

  /**
   * Analyses received videos stored while ffmpeg was missing, oldest first, one at a time.
   * Concurrent calls share one run.
   */
  recoverVideos(): Promise<number> {
    this.recovery ??= this.runRecovery().finally(() => {
      this.recovery = null;
    });
    return this.recovery;
  }

  /** Ends a running recovery after its current item. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.recovery?.catch(() => {});
  }

  private limits(): ImageLimits {
    return imageLimits(this.opts.settings.get().media);
  }

  private async runRecovery(): Promise<number> {
    let analysed = 0;
    for (const contentId of this.items.listUnanalyzedVideos()) {
      if (this.stopped) break;
      try {
        if (await this.analyzeStoredVideo(contentId)) analysed += 1;
      } catch (err) {
        this.opts.logger.error({ err, contentId }, 'Failed to analyse a stored video');
      }
    }
    return analysed;
  }

  /**
   * ffprobe's facts about the video, refused when it cannot be read or runs longer than
   * videoMaxDurationSec. Without ffmpeg the analysis waits for a later start.
   */
  private async analyzeVideo(contentId: string, absPath: string): Promise<MediaAnalysis> {
    const { video, logger } = this.opts;
    if (!(await video.available())) return FFMPEG_MISSING;
    const media = this.opts.settings.get().media;
    let probe: VideoProbe;
    try {
      probe = await video.probe(absPath, media.videoProbeTimeoutSec);
    } catch (err) {
      if (err instanceof VideoToolMissingError) return FFMPEG_MISSING;
      logger.warn({ err, contentId }, 'Cannot probe a video');
      return unreadable('unreadable');
    }
    const analysis: MediaAnalysis = {
      ...NO_ANALYSIS,
      width: probe.width,
      height: probe.height,
      durationMs: probe.durationMs,
      videoCodec: probe.videoCodec,
    };
    if (probe.durationMs > media.videoMaxDurationSec * 1000) {
      return { ...analysis, error: 'too_long', unsupported: true };
    }
    return analysis;
  }

  /**
   * Analyses a stored item, pinned while ffprobe reads it; false when it was analysed meanwhile
   * or its file is gone.
   */
  private async analyzeStoredVideo(contentId: string): Promise<boolean> {
    const release = this.opts.files.pin(contentId);
    try {
      const item = this.items.get(contentId);
      if (!item || item.analyzedAt !== null || item.filePath === null) return false;
      const absPath = this.opts.store.resolvePath(item.filePath);
      try {
        await fsp.access(absPath);
      } catch (err) {
        if (!isMissingFile(err)) throw err;
        this.opts.logger.warn({ contentId }, 'Stored media file is missing');
        return false;
      }
      const analysis = await this.analyzeVideo(contentId, absPath);
      this.items.recordAnalysis(contentId, analysis, this.opts.clock.now());
      return true;
    } finally {
      release();
    }
  }

  /**
   * The first frame's signature, then whether one frame of an animation fits the decode budget;
   * its frames are never all needed at once. An animation over the budget keeps its signature,
   * so it is still recognised by MD5 and by its first frame.
   */
  private async analyzeProbed(
    buf: Buffer,
    probe: PictureProbe,
    limits: ImageLimits,
  ): Promise<MediaAnalysis> {
    const base: MediaAnalysis = {
      ...NO_ANALYSIS,
      width: probe.width,
      height: probe.frameHeight,
      frameCount: probe.frames,
      durationMs:
        probe.frames >= 2 && probe.delaysMs !== null
          ? probe.delaysMs.reduce((sum, d) => sum + d, 0)
          : null,
    };
    let signature: Awaited<ReturnType<typeof visualSignature>>;
    try {
      signature = await visualSignature(buf, limits);
    } catch (err) {
      if (err instanceof PixelLimitError)
        return { ...base, error: 'pixel_limit', unsupported: true };
      if (err instanceof ImageProcessError)
        return { ...base, error: 'unreadable', unsupported: true };
      throw err;
    }
    const analysed: MediaAnalysis = { ...base, ...signature };
    if (probe.frames >= 2) {
      try {
        assertDecodeBudget(probe, 1, limits.decodeBudgetBytes);
      } catch (err) {
        if (!(err instanceof DecodeBudgetError)) throw err;
        return { ...analysed, error: 'decode_budget', unsupported: true };
      }
    }
    return analysed;
  }

  private async analyzeBytes(buf: Buffer, limits: ImageLimits): Promise<MediaAnalysis> {
    const probed = await probeOrError(buf, limits);
    if ('error' in probed) return unreadable(probed.error);
    return this.analyzeProbed(buf, probed.probe, limits);
  }

  /**
   * The GIF of an animated WebP, converted once however many downloads or uploads of the same
   * WebP run at once; a GIF already linked from this WebP is reused. The caller gets the GIF
   * pinned, since its row is not committed yet.
   */
  private async convert(
    webpId: string,
    buf: Buffer,
    probe: PictureProbe,
    limits: ImageLimits,
  ): Promise<Converted> {
    const { value, release } = await this.opts.files.singleFlightPinned<
      | { ok: true; gif: StoredMedia; analysis: MediaAnalysis }
      | { ok: false; error: WebpConvertError }
    >(`${webpId}:gif_of_webp`, async () => {
      const existing = this.items.getLink(webpId, 'gif_of_webp')?.item;
      if (existing !== undefined && existing.filePath !== null) {
        const gif = storedOf({ ...existing, filePath: existing.filePath });
        // Pinned in the same synchronous step as the read, so no eviction slips in between.
        const held: HeldPin = {
          contentId: gif.contentId,
          release: this.opts.files.pin(gif.contentId),
        };
        try {
          const analysis = await this.analyzeBytes(
            await this.opts.store.readObject(gif.relativePath),
            limits,
          );
          return { value: { ok: true, gif, analysis }, held };
        } catch (err) {
          held.release();
          throw err;
        }
      }
      let gifBytes: Buffer;
      try {
        const { clock, settings } = this.opts;
        const timeoutMs = settings.get().media.webpConvertTimeoutSec * 1000;
        gifBytes = await animatedWebpToGif(buf, probe, limits, clock.now() + timeoutMs, clock);
      } catch (err) {
        if (err instanceof DecodeBudgetError) {
          return { value: { ok: false, error: 'decode_budget' }, held: null };
        }
        if (err instanceof ImageProcessError || err instanceof PixelLimitError) {
          this.opts.logger.warn({ err, contentId: webpId }, 'Animated WebP conversion failed');
          return { value: { ok: false, error: 'webp_convert_failed' }, held: null };
        }
        throw err;
      }
      const pinned = await this.opts.store.putBuffer(gifBytes, { kindHint: 'gif' });
      try {
        const analysis = await this.analyzeBytes(gifBytes, limits);
        return {
          value: { ok: true, gif: pinned.stored, analysis },
          held: { contentId: pinned.stored.contentId, release: pinned.release },
        };
      } catch (err) {
        pinned.release();
        throw err;
      }
    });
    if (!value.ok) {
      release();
      return value;
    }
    return { ...value, release };
  }
}

/** A WebP kept because it could not be converted: described as it is, but QQ takes no copy of it. */
function unconverted(analysis: MediaAnalysis): MediaAnalysis {
  return { ...analysis, error: analysis.error ?? 'webp_convert_failed' };
}

async function probeOrError(
  buf: Buffer,
  limits: ImageLimits,
): Promise<{ probe: PictureProbe } | { error: 'unreadable' | 'pixel_limit' }> {
  try {
    return { probe: await probePicture(buf, limits) };
  } catch (err) {
    if (err instanceof PixelLimitError) return { error: 'pixel_limit' };
    if (err instanceof ImageProcessError) return { error: 'unreadable' };
    throw err;
  }
}

/** Why picture bytes cannot become a sticker, as the owner reads it. */
export const UPLOAD_REFUSAL_ERRORS: Record<UploadRefusal, string> = {
  unsupported: '表情只支持 PNG、JPEG、GIF 或 WebP 图片',
  pixel_limit: '图片太大，超过像素上限',
  decode_budget: '动图太大，解码会超过内存上限',
  webp_convert_failed: '动态 WebP 转 GIF 失败',
};
