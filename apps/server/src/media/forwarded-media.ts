import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import type { OpenableForwardedFile } from '../messages/forwarded-record.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import type { ToolTimeSlot } from '../util/tool-budget.js';
import type { OpenedMedia, OpenMediaResult } from './opened-media.js';
import { MediaItemRepository } from './repository.js';

/** Addresses whose content is remembered; the oldest goes first. */
const MAX_ADDRESSES = 1000;

/**
 * Files of one record that are downloaded unasked, and those that may wait in all. A typed text
 * can pass for a forwarded record, so its writer must not decide how much is downloaded; the
 * files past these are downloaded when an entity opens them.
 */
const MAX_KEPT_PER_RECORD = 50;
const MAX_WAITING = 200;

/**
 * The pictures and videos of forwarded records. The platform signs their addresses for about an
 * hour, so they are downloaded when the record arrives, and described only when an entity opens
 * them: most records are never opened.
 */
export class ForwardedMedia {
  private readonly items: MediaItemRepository;
  /** The content an address led to, for files whose name does not give it away. */
  private readonly contentIds = new Map<string, string>();
  private readonly controller = new AbortController();
  /** One download at a time, behind those of ordinary messages. */
  private queue: Promise<void> = Promise.resolve();
  private waiting = 0;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      opened: Pick<OpenedMedia, 'download' | 'show'>;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
  }

  /** Downloads the files in the background. One it fails on is tried again when it is opened. */
  keep(files: readonly OpenableForwardedFile[]): void {
    const room = Math.max(0, Math.min(MAX_KEPT_PER_RECORD, MAX_WAITING - this.waiting));
    for (const file of files.slice(0, room)) {
      this.waiting += 1;
      this.queue = this.queue
        .then(() => this.keepOne(file))
        .finally(() => {
          this.waiting -= 1;
        });
    }
    if (files.length > room) {
      this.opts.logger.info(
        { files: files.length, kept: room },
        'Not every file of a forwarded record is downloaded in advance',
      );
    }
  }

  /** Resolves once everything given to keep() so far was tried. */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Like OpenedMedia.open, from the library when the file is there already. */
  async open(
    file: OpenableForwardedFile,
    entityId: string,
    time: ToolTimeSlot,
  ): Promise<OpenMediaResult> {
    let contentId = this.stored(file);
    if (contentId === null) {
      const res = await this.download(file, time);
      if (!res.ok) return res;
      contentId = res.contentId;
    } else {
      this.items.touch(contentId, this.opts.clock.now());
    }
    return this.opts.opened.show(contentId, entityId, time);
  }

  async stop(): Promise<void> {
    this.controller.abort(new Error('Forwarded media stopped'));
    await this.queue;
  }

  private async keepOne(file: OpenableForwardedFile): Promise<void> {
    const { signal } = this.controller;
    const kinds: readonly string[] = this.opts.settings.get().media.downloadKinds;
    if (signal.aborted || !kinds.includes(file.openAs) || this.stored(file) !== null) return;
    try {
      const res = await this.download(file, { signal, deadline: Number.POSITIVE_INFINITY });
      if (!res.ok) {
        const { reason, detail } = res;
        this.opts.logger.info(
          { name: file.name, reason, detail },
          'A file of a forwarded record was not downloaded',
        );
      }
    } catch (err) {
      if (signal.aborted) return;
      this.opts.logger.error({ err, name: file.name }, 'Failed to keep a forwarded file');
    }
  }

  private async download(file: OpenableForwardedFile, time: ToolTimeSlot) {
    const { downloadUrl, openAs } = file;
    const res = await this.opts.opened.download(downloadUrl, openAs, time);
    if (res.ok) {
      this.contentIds.delete(downloadUrl);
      this.contentIds.set(downloadUrl, res.contentId);
      const [oldest] = this.contentIds.keys();
      if (this.contentIds.size > MAX_ADDRESSES && oldest) this.contentIds.delete(oldest);
    }
    return res;
  }

  /** The content id of the file when the library has it: its own bytes or a transcoded copy. */
  private stored(file: OpenableForwardedFile): string | null {
    for (const id of [file.contentId, this.contentIds.get(file.downloadUrl)]) {
      if (id && this.items.listWithFiles([id]).get(id)?.hasFile) return id;
    }
    return null;
  }
}
