import type { MediaKind, RenditionRelation } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { buildMjpegAvi } from './avi.js';
import {
  contactSheet,
  imageLimits,
  isImageError,
  probePicture,
  sampleFrames,
  viewImage,
} from './image-ops.js';
import { type LinkRelation, MediaItemRepository, type MediaItemRow } from './repository.js';
import { isMissingFile } from './store.js';
import { directEligible } from './transcoder.js';
import type { MediaStore, PinnedMedia, StoredMedia } from './types.js';

export interface LocatedFile {
  contentId: string;
  relativePath: string;
  absPath: string;
  mimeType: string;
  byteSize: number;
}

/** What a model is shown of a picture. frames: how many frames a GIF's contact sheet holds. */
export interface ModelImage {
  mimeType: 'image/jpeg';
  data: Buffer;
  frames: number | null;
}

/** A pin a run holds on the object it wrote or found. */
export interface HeldPin {
  contentId: string;
  release(): void;
}

/**
 * Gemini samples a video at one frame per second, so an animation's sampled frames are shown
 * one per second and none is skipped.
 */
export const ANIMATION_FPS = 1;

const frameSheetParamsSchema = z.strictObject({ frames: z.number().int().min(1) });

interface KeptDelete {
  relativePath: string;
  /** Whether the file should still go, read from the database. */
  wanted: () => boolean;
}

interface PinnedFlight<T> {
  callers: number;
  promise: Promise<{ value: T; pins: Array<() => void> }>;
}

/**
 * Stored files of media items, and the files derived from them: where a content's file is, which
 * renditions link to it, building animation renditions once, what models see, and deletes that
 * wait for every pin. Background work started here is awaited by stop().
 */
export class MediaFiles {
  private readonly repo: MediaItemRepository;
  private readonly flights = new Map<string, Promise<unknown>>();
  private readonly pinnedFlights = new Map<string, PinnedFlight<unknown>>();
  private readonly kept = new Map<string, KeptDelete>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly renditionListeners: Array<() => void> = [];
  private stopped = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      store: MediaStore;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.repo = new MediaItemRepository(opts.handle);
    opts.store.onUnpinned(() => this.retryKeptDeletes());
  }

  /** Store pin on the content. A rendition counts as pinned while its source is pinned. */
  pin(contentId: string): () => void {
    return this.opts.store.pin(contentId);
  }

  isPinned(contentId: string): boolean {
    return this.opts.store.isPinned(contentId) || this.sourcePinned(contentId);
  }

  /**
   * Every content isPinned holds for now: the pinned ones and the targets of their links. One
   * query, and none while nothing is pinned, for callers that ask about many contents.
   */
  pinnedContents(): Set<string> {
    const pinned = this.opts.store.pinnedIds();
    return new Set([...pinned, ...this.repo.linkTargets(pinned)]);
  }

  /**
   * One run per key at a time; later callers join it. Keys: `${id}:animation`,
   * `${id}:send_variant`.
   */
  singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) return existing as Promise<T>;
    // Deferred, so the entry is in the map before the run starts.
    const flight: Promise<T> = Promise.resolve()
      .then(run)
      .finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      });
    this.flights.set(key, flight);
    return flight;
  }

  /**
   * singleFlight for a run that writes or finds an object and holds a pin on it (the
   * `${webpId}:gif_of_webp` conversion, whose GIF has no row yet): every caller gets its own pin
   * on that content, taken before the flight settles, and the run's pin is released after them.
   * Each caller owns one release. A caller arriving after the settle starts a new run.
   */
  singleFlightPinned<T>(
    key: string,
    run: () => Promise<{ value: T; held: HeldPin | null }>,
  ): Promise<{ value: T; release: () => void }> {
    let flight = this.pinnedFlights.get(key) as PinnedFlight<T> | undefined;
    if (!flight) {
      const entry: PinnedFlight<T> = {
        callers: 0,
        promise: Promise.resolve()
          .then(run)
          .then(
            (result) => {
              this.pinnedFlights.delete(key);
              const { held } = result;
              const pins =
                held === null
                  ? []
                  : Array.from({ length: entry.callers }, () => this.pin(held.contentId));
              held?.release();
              return { value: result.value, pins };
            },
            (err: unknown) => {
              this.pinnedFlights.delete(key);
              throw err;
            },
          ),
      };
      this.pinnedFlights.set(key, entry);
      flight = entry;
    }
    flight.callers += 1;
    return flight.promise.then((r) => ({ value: r.value, release: r.pins.pop() ?? (() => {}) }));
  }

  /** The content's media_items row. */
  item(contentId: string): MediaItemRow | undefined {
    return this.repo.get(contentId);
  }

  /**
   * 'original': the item's own file, else its video_cache. 'describe': the file the describer
   * is given: a video's own file only when it can go as it is (directEligible), else its
   * video_cache; any other item's own file.
   */
  locate(contentId: string, use: 'original' | 'describe'): LocatedFile | null {
    const item = this.repo.get(contentId);
    if (!item) return null;
    if (use === 'describe' && item.mediaKind === 'video') {
      if (item.filePath !== null && directEligible(item, this.opts.settings.get().media)) {
        return this.located(item, item.filePath);
      }
      return this.linked(contentId, 'video_cache');
    }
    if (item.filePath !== null) return this.located(item, item.filePath);
    return use === 'original' ? this.linked(contentId, 'video_cache') : null;
  }

  /** The link's target when it has a file. */
  linked(from: string, relation: LinkRelation): LocatedFile | null {
    const link = this.repo.getLink(from, relation);
    if (!link || link.item.filePath === null) return null;
    return this.located(link.item, link.item.filePath);
  }

  /**
   * Whether the item is an animation that gets an anim_video and a frame_sheet: a GIF with at
   * least animMinFrames frames whose analysis found it within the limits. A shorter one is
   * treated as a still picture.
   */
  isAnimation(item: MediaItemRow): boolean {
    return (
      item.mediaKind === 'gif' &&
      item.frameCount !== null &&
      item.frameCount >= this.opts.settings.get().media.animMinFrames &&
      item.describeStatus !== 'unsupported'
    );
  }

  /**
   * anim_video + frame_sheet of an animated picture; builds missing ones from the source when
   * `create` (one build per content at a time). null when the item is not an animation, has no
   * file to build from, or its frames cannot be decoded.
   */
  async animationRenditions(
    contentId: string,
    opts: { create: boolean },
  ): Promise<{ video: LocatedFile; sheet: LocatedFile; frames: number } | null> {
    const item = this.repo.get(contentId);
    if (!item || !this.isAnimation(item)) return null;
    const existing = this.existingAnimation(contentId);
    if (existing !== null || !opts.create) return existing;
    return this.singleFlight(`${contentId}:animation`, () => this.buildAnimation(contentId));
  }

  /**
   * What a model sees: a JPEG view of a still picture (built in memory), the frame_sheet of an
   * animated one; null when the file is gone or cannot be read. Pins the content only while it
   * reads, so callers keep bytes, not pins.
   */
  async readForModel(contentId: string, opts: { create: boolean }): Promise<ModelImage | null> {
    const item = this.repo.get(contentId);
    if (!item) return null;
    if (item.mediaKind !== 'image' && item.mediaKind !== 'gif') {
      throw new Error(`Media ${contentId} is ${item.mediaKind}, not a picture`);
    }
    if (this.isAnimation(item)) {
      const animation = await this.animationRenditions(contentId, opts);
      if (animation === null) return null;
      const data = await this.read(animation.sheet);
      return data === null ? null : { mimeType: 'image/jpeg', data, frames: animation.frames };
    }
    const source = this.locate(contentId, 'original');
    if (source === null) return null;
    const buf = await this.read(source);
    if (buf === null) return null;
    const media = this.opts.settings.get().media;
    try {
      const data = await viewImage(
        buf,
        { longSide: media.viewImageLongSide, jpegQuality: media.jpegQuality },
        imageLimits(media),
      );
      return { mimeType: 'image/jpeg', data, frames: null };
    } catch (err) {
      if (!isImageError(err)) throw err;
      this.opts.logger.warn({ err, contentId }, 'Cannot make a view image');
      return null;
    }
  }

  /**
   * Stores a rendition or variant as a media_items row with origin 'rendition' (an existing row
   * keeps its origin), links it in the same transaction, then releases the write pin. The file
   * of a rendition the link replaces is dropped when nothing else refers to it; its row stays.
   */
  async storeRendition(
    from: string,
    relation: RenditionRelation,
    buf: Buffer,
    kindHint: MediaKind,
    params?: Record<string, unknown>,
  ): Promise<LocatedFile> {
    const pinned = await this.opts.store.putBuffer(buf, { kindHint });
    return this.commitRendition(from, relation, pinned, params);
  }

  /** storeRendition for a finished file under the store's tmp/ (an ffmpeg output); it is moved. */
  async adoptRendition(
    from: string,
    relation: RenditionRelation,
    tempPath: string,
    kindHint: MediaKind,
    params?: Record<string, unknown>,
  ): Promise<LocatedFile> {
    const pinned = await this.opts.store.adoptFile(tempPath, { kindHint });
    return this.commitRendition(from, relation, pinned, params);
  }

  /** Called after each rendition or variant is committed. */
  onRenditionStored(listener: () => void): void {
    this.renditionListeners.push(listener);
  }

  /**
   * Removes the item's file: the row gets file_path null and evicted_at now at once, and the
   * file is deleted once nothing pins it.
   */
  async dropFile(contentId: string): Promise<void> {
    const item = this.repo.get(contentId);
    if (!item || item.filePath === null) return;
    this.repo.markEvicted(contentId, this.opts.clock.now());
    await this.deleteEvicted(contentId, item.filePath);
  }

  /**
   * dropFile for the cache: kept when the content is pinned (directly or through a link source)
   * or `may()` is false. The checks and the row update run in one synchronous step, so nothing
   * pinned after the checks finds its row without a file; the file goes once nothing pins it.
   */
  async evict(contentId: string, may: () => boolean): Promise<'evicted' | 'kept'> {
    const item = this.repo.get(contentId);
    if (!item || item.filePath === null || this.isPinned(contentId) || !may()) return 'kept';
    this.repo.markEvicted(contentId, this.opts.clock.now());
    await this.deleteEvicted(contentId, item.filePath);
    return 'evicted';
  }

  /** Whether something reads the content's file now, or makes a file from it. */
  isInUse(contentId: string): boolean {
    return (
      this.isPinned(contentId) ||
      [...this.flights.keys()].some((key) => key.startsWith(`${contentId}:`))
    );
  }

  /** MediaItemRepository.deleteItem with the files; for content that is not in use. */
  async remove(contentId: string): Promise<void> {
    await Promise.all(
      this.repo
        .deleteItem(contentId)
        .map((file) => this.deleteIfUnreferenced(file.contentId, file.relativePath)),
    );
  }

  /**
   * Deletes an object no media_items row has as its content (a converted WebP), once nothing
   * pins it.
   */
  async deleteIfUnreferenced(contentId: string, relativePath: string): Promise<void> {
    await this.guardedDelete(contentId, relativePath, () => this.repo.get(contentId) === undefined);
  }

  /** last_seen_at = now. */
  touch(contentId: string): void {
    this.repo.touch(contentId, this.opts.clock.now());
  }

  /** Records that no send_variant fits the item. */
  markSendCompressFailed(contentId: string): void {
    this.repo.markSendCompressFailed(contentId);
  }

  /** Runs work nobody awaits; a failure is logged with `failure`. stop() waits for it. */
  background(failure: string, work: () => Promise<unknown>): void {
    if (this.stopped) return;
    const task: Promise<void> = Promise.resolve()
      .then(work)
      .then(
        () => {},
        (err: unknown) => {
          this.opts.logger.error({ err }, failure);
        },
      )
      .finally(() => {
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  }

  /** Resolves once no background work is running, including work that work started. */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks]);
  }

  /** Starts no more background work and waits for what is running. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.idle();
  }

  /**
   * Commits a written rendition: its row (origin 'rendition' unless it exists) and the link in
   * one transaction, then releases the write pin. The file of a rendition the link replaces is
   * dropped when nothing else refers to it; its row stays.
   */
  private async commitRendition(
    from: string,
    relation: RenditionRelation,
    pinned: PinnedMedia,
    params?: Record<string, unknown>,
  ): Promise<LocatedFile> {
    let replaced: string | null = null;
    try {
      const now = this.opts.clock.now();
      replaced = this.opts.handle.db.transaction(() => {
        const previous = this.repo.getLink(from, relation)?.item.contentId ?? null;
        this.repo.upsertRendition(pinned.stored, now);
        this.repo.upsertLink(from, relation, pinned.stored.contentId, now, params);
        return previous === pinned.stored.contentId ? null : previous;
      });
    } finally {
      pinned.release();
    }
    if (replaced !== null && this.repo.isUnusedRendition(replaced)) await this.dropFile(replaced);
    for (const listener of this.renditionListeners) listener();
    return this.locatedStored(pinned.stored);
  }

  /** Deletes the file of a row already marked evicted, unless the file came back meanwhile. */
  private deleteEvicted(contentId: string, relativePath: string): Promise<void> {
    return this.guardedDelete(
      contentId,
      relativePath,
      () => (this.repo.get(contentId)?.filePath ?? null) === null,
    );
  }

  private sourcePinned(contentId: string): boolean {
    return this.repo.linkSources(contentId).some((from) => this.opts.store.isPinned(from));
  }

  private located(item: MediaItemRow, filePath: string): LocatedFile {
    return {
      contentId: item.contentId,
      relativePath: filePath,
      absPath: this.opts.store.resolvePath(filePath),
      mimeType: item.mimeType,
      byteSize: item.byteSize,
    };
  }

  private locatedStored(stored: StoredMedia): LocatedFile {
    return {
      contentId: stored.contentId,
      relativePath: stored.relativePath,
      absPath: this.opts.store.resolvePath(stored.relativePath),
      mimeType: stored.mimeType,
      byteSize: stored.byteSize,
    };
  }

  /** The file's bytes, pinned while they are read; null when the file is gone. */
  read(file: LocatedFile): Promise<Buffer | null> {
    return this.readWith(file, () => this.opts.store.readObject(file.relativePath));
  }

  /** `length` bytes of the file from `start`, as `read` reads the whole file. */
  readRange(file: LocatedFile, start: number, length: number): Promise<Buffer | null> {
    return this.readWith(file, () =>
      this.opts.store.readObjectRange(file.relativePath, start, length),
    );
  }

  private async readWith(file: LocatedFile, read: () => Promise<Buffer>): Promise<Buffer | null> {
    const release = this.pin(file.contentId);
    try {
      return await read();
    } catch (err) {
      if (isMissingFile(err)) return null;
      throw err;
    } finally {
      release();
    }
  }

  private existingAnimation(
    contentId: string,
  ): { video: LocatedFile; sheet: LocatedFile; frames: number } | null {
    const video = this.repo.getLink(contentId, 'anim_video');
    const sheet = this.repo.getLink(contentId, 'frame_sheet');
    if (!video || !sheet || video.item.filePath === null || sheet.item.filePath === null) {
      return null;
    }
    const { frames } = frameSheetParamsSchema.parse(JSON.parse(sheet.paramsJson));
    return {
      video: this.located(video.item, video.item.filePath),
      sheet: this.located(sheet.item, sheet.item.filePath),
      frames,
    };
  }

  private async buildAnimation(
    contentId: string,
  ): Promise<{ video: LocatedFile; sheet: LocatedFile; frames: number } | null> {
    // A flight that finished just before this one started may have built them.
    const existing = this.existingAnimation(contentId);
    if (existing !== null) return existing;
    const source = this.locate(contentId, 'original');
    if (source === null) return null;
    const buf = await this.read(source);
    if (buf === null) return null;
    const media = this.opts.settings.get().media;
    const limits = imageLimits(media);
    let rendered: { avi: Buffer; sheet: Buffer; frames: number };
    try {
      const probe = await probePicture(buf, limits);
      const sampled = await sampleFrames(
        buf,
        probe,
        {
          count: media.animFrames,
          longSide: media.animFrameLongSide,
          jpegQuality: media.jpegQuality,
        },
        limits,
      );
      rendered = {
        avi: buildMjpegAvi(sampled.frames, {
          width: sampled.width,
          height: sampled.height,
          fps: ANIMATION_FPS,
        }),
        sheet: await contactSheet(
          sampled.frames,
          { cellLongSide: media.animSheetCellLongSide, jpegQuality: media.jpegQuality },
          limits,
        ),
        frames: sampled.frames.length,
      };
    } catch (err) {
      if (!isImageError(err)) throw err;
      this.opts.logger.warn({ err, contentId }, 'Cannot build animation renditions');
      return null;
    }
    const { frames } = rendered;
    const video = await this.storeRendition(contentId, 'anim_video', rendered.avi, 'video');
    const sheet = await this.storeRendition(contentId, 'frame_sheet', rendered.sheet, 'image', {
      frames,
    });
    return { video, sheet, frames };
  }

  /**
   * Deletes under the object's lock unless it is pinned (directly or through a link source) or
   * no longer wanted. A delete kept for a pin is run again after a release.
   */
  private async guardedDelete(
    contentId: string,
    relativePath: string,
    wanted: () => boolean,
  ): Promise<void> {
    this.kept.delete(contentId);
    for (;;) {
      const result = await this.opts.store.deleteObject(
        contentId,
        relativePath,
        () => wanted() && !this.sourcePinned(contentId),
      );
      if (result === 'deleted' || !wanted()) return;
      if (this.isPinned(contentId)) {
        this.kept.set(contentId, { relativePath, wanted });
        return;
      }
      // Released between the delete and this check: try again now.
    }
  }

  private retryKeptDeletes(): void {
    for (const [contentId, entry] of this.kept) {
      if (this.isPinned(contentId)) continue;
      this.kept.delete(contentId);
      this.background('Failed to delete a media file', () =>
        this.guardedDelete(contentId, entry.relativePath, entry.wanted),
      );
    }
  }
}
