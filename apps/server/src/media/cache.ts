import path from 'node:path';
import type { Logger } from 'pino';
import type { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import type { MediaFiles } from './media-files.js';
import { type EvictionCandidate, MediaItemRepository } from './repository.js';
import type { MediaStore } from './types.js';

export interface CacheUsage {
  /** Bytes of every stored file. */
  totalBytes: number;
  /** Bytes the cache cannot free now: sticker families, and families something is using. */
  pinnedBytes: number;
  maxBytes: number;
}

/**
 * Keeps the stored files under media.cacheMaxBytes by deleting whole families (a received item
 * and the files derived from it), least recently seen first. Only files go: media_items rows,
 * their descriptions and message_media rows stay, so history still renders and the same bytes
 * arriving again bring the file back.
 */
export class MediaCache {
  private readonly items: MediaItemRepository;
  private running: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private overCapAlerted = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      store: MediaStore;
      files: MediaFiles;
      settings: AppSettingsService;
      alerts: AlertRepository;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
    opts.files.onRenditionStored(() => this.requestSweep());
    this.unsubscribe = opts.settings.onChange((next, prev) => {
      if (next.media.cacheMaxBytes !== prev.media.cacheMaxBytes) this.requestSweep();
    });
  }

  /**
   * Starts a sweep, or marks the running one to be followed by one more: requests during a
   * sweep may concern files it has already passed.
   */
  requestSweep(): void {
    if (this.stopped) return;
    if (this.running !== null) {
      this.dirty = true;
      return;
    }
    // Deferred, so the requester's own synchronous work (a commit, a settings change) finishes
    // before the sweep reads the rows.
    this.running = Promise.resolve()
      .then(() => this.sweepUntilClean())
      .finally(() => {
        this.running = null;
      });
  }

  /** Resolves once no sweep is running or requested. */
  async idle(): Promise<void> {
    while (this.running !== null) await this.running;
  }

  /**
   * Deletes the objects whose content the database knows but no media_items row names as its
   * file: files of rows the cache cleared before a crash let it delete them, and converted WebPs
   * whose delete never ran. Content the database does not know is kept: with an empty or an
   * older database beside this directory that is every file of the newer one, which the owner
   * may still put back. Runs at startup, before anything writes to the store.
   */
  async sweepOrphans(): Promise<number> {
    const { store } = this.opts;
    const named = this.items.listFilePaths();
    let deleted = 0;
    let unknown = 0;
    for await (const relativePath of store.listObjects()) {
      if (named.has(relativePath)) continue;
      const contentId = path.posix.basename(relativePath, path.posix.extname(relativePath));
      if (!this.items.isKnown(contentId)) {
        unknown += 1;
        continue;
      }
      const result = await store.deleteObject(
        contentId,
        relativePath,
        () => !this.items.hasFilePath(relativePath),
      );
      if (result === 'deleted') deleted += 1;
    }
    if (deleted > 0) this.opts.logger.info({ deleted }, 'Deleted media files no item names');
    if (unknown > 0) {
      this.opts.logger.warn(
        { unknown },
        'Kept media files this database does not know, from an interrupted download or another copy of the database',
      );
    }
    return deleted;
  }

  /** A fixed number of queries however many files are stored: the library asks on every page. */
  usage(): CacheUsage {
    const familyFiles = this.items.familyBytes();
    const stickerContents = this.items.listStickerContents();
    const pinned = this.opts.files.pinnedContents();
    // The families listEvictionCandidates leaves out: a sticker's, and a sticker's rendition.
    const held = new Set<string>();
    const members = new Map<string, string[]>();
    for (const file of familyFiles) {
      if (stickerContents.has(file.familyId)) held.add(file.familyId).add(file.contentId);
      members.set(file.familyId, [...(members.get(file.familyId) ?? []), file.contentId]);
    }
    for (const [familyId, ids] of members) {
      if (pinned.has(familyId) || ids.some((id) => pinned.has(id))) held.add(familyId);
    }
    const counted = new Set<string>();
    let pinnedBytes = 0;
    for (const file of familyFiles) {
      if (!held.has(file.familyId) || counted.has(file.contentId)) continue;
      counted.add(file.contentId);
      pinnedBytes += file.byteSize;
    }
    return {
      totalBytes: this.items.totalFileBytes(),
      pinnedBytes,
      maxBytes: this.opts.settings.get().media.cacheMaxBytes,
    };
  }

  /** Starts no more sweeps and waits for the running one to stop after its current family. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    await this.idle();
  }

  private async sweepUntilClean(): Promise<void> {
    do {
      this.dirty = false;
      try {
        await this.sweep();
      } catch (err) {
        this.opts.logger.error({ err }, 'Media cache sweep failed');
      }
    } while (this.dirty && !this.stopped);
  }

  private async sweep(): Promise<void> {
    const maxBytes = this.opts.settings.get().media.cacheMaxBytes;
    if (this.items.totalFileBytes() <= maxBytes) {
      this.overCapAlerted = false;
      return;
    }
    let seenAgain = false;
    for (const candidate of this.items.listEvictionCandidates()) {
      if (this.stopped) return;
      if (this.items.totalFileBytes() <= maxBytes) break;
      if ((await this.evictFamily(candidate)) === 'seen_again') seenAgain = true;
    }
    if (this.stopped) return;
    const totalBytes = this.items.totalFileBytes();
    if (totalBytes <= maxBytes) {
      this.overCapAlerted = false;
      return;
    }
    // A family passed over as seen again may still have to go: list the candidates afresh, in
    // their new order, before deciding that nothing more can be freed.
    if (seenAgain) {
      this.dirty = true;
      return;
    }
    if (this.overCapAlerted) return;
    this.overCapAlerted = true;
    const { pinnedBytes } = this.usage();
    this.opts.alerts.record({
      code: 'MEDIA_CACHE_OVER_CAP',
      severity: 'warn',
      source: 'media:cache',
      title: '媒体缓存超过上限，剩下的文件暂时不能清理',
      detail: { totalBytes, maxBytes, pinnedBytes },
      now: this.opts.clock.now(),
    });
  }

  /**
   * Renditions first, then the source. A family that something pins is skipped, and so is the
   * rest of one that gets pinned while it is being evicted. A rendition a message or a sticker
   * also uses keeps its file; one other families share goes with the last of them in eviction
   * order, so it is neither taken from a family seen more recently nor kept for good.
   *
   * A family seen again (received, sent, inspected, attached to a turn) after the candidates
   * were listed is now among the most recently seen, so it keeps the files it still has. The
   * check runs inside each file's own checks, in the step that clears the row.
   */
  private async evictFamily(candidate: EvictionCandidate): Promise<'done' | 'seen_again'> {
    const { files } = this.opts;
    const sourceId = candidate.contentId;
    const unseen = () => {
      const row = this.items.get(sourceId);
      return row === undefined || row.lastSeenAt <= candidate.lastSeenAt;
    };
    const renditions = this.items.renditionFiles(sourceId);
    if (files.isPinned(sourceId) || renditions.some((r) => files.isPinned(r.contentId))) {
      return 'done';
    }
    for (const r of renditions) {
      if (files.isPinned(sourceId)) return 'done';
      await files.evict(
        r.contentId,
        () => unseen() && this.items.mayEvictRendition(sourceId, r.contentId),
      );
      if (!unseen()) return 'seen_again';
    }
    await files.evict(sourceId, () => unseen() && !this.items.isStickerContent(sourceId));
    return unseen() ? 'done' : 'seen_again';
  }
}
