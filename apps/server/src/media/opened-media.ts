import { renderAttachmentText } from '@eku-pi/shared';
import type { DatabaseHandle } from '../db/database.js';
import type { MediaPrefixResolution } from '../db/messages.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import { SafeFetchError, type SafeFetcher, type SafeFetchFailure } from '../net/safe-fetch.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import { MediaCommitter } from './commit.js';
import type { MediaDescriptionService } from './describe/service.js';
import { detectMimeFromMagic } from './store.js';
import {
  type IngestPipeline,
  type MediaStore,
  type PinnedMedia,
  UnsupportedMediaError,
} from './types.js';

/** Pictures and videos kept addressable per entity; the oldest goes first. */
const MAX_OPENED_PER_ENTITY = 200;

export type OpenableKind = 'image' | 'video';

export type OpenMediaResult =
  | {
      ok: true;
      contentId: string;
      /** The media as the chat history shows it: its #id and its description, when it has one. */
      line: string;
    }
  | {
      ok: false;
      /** 'not_media': the bytes are not what the address said they are. */
      reason: SafeFetchFailure | 'not_media';
      detail?: { status?: number; contentType?: string };
    };

/**
 * Files an entity brings into the library itself, instead of receiving them in a message:
 * pictures and videos opened from the web or a forwarded record, and files of its workspace that
 * it sends. An opened one is addressed by its #id like an attachment, in the entity that opened it
 * only, until the process restarts; one that was sent is an attachment of its message.
 */
export class OpenedMedia {
  private readonly committer: MediaCommitter;
  /** Per entity, in the order they were opened last. */
  private readonly opened = new Map<string, Set<string>>();

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      fetcher: Pick<SafeFetcher, 'fetch'>;
      store: MediaStore;
      pipeline: IngestPipeline;
      describer: Pick<MediaDescriptionService, 'describeOpened'>;
      viewBuilder: Pick<MessageViewBuilder, 'storedVisual'>;
      settings: AppSettingsService;
      clock: Clock;
    },
  ) {
    this.committer = new MediaCommitter(opts);
  }

  /**
   * Downloads a picture or an MP4 and waits for its description, within the slot. A halted turn
   * rejects with the signal's reason.
   */
  async open(
    url: string,
    kind: OpenableKind,
    entityId: string,
    time: ToolTimeSlot,
  ): Promise<OpenMediaResult> {
    const res = await this.download(url, kind, time);
    return res.ok ? this.show(res.contentId, entityId, time) : res;
  }

  /** Opens a picture or video of the library for the entity, and waits for its description. */
  async show(contentId: string, entityId: string, time: ToolTimeSlot): Promise<OpenMediaResult> {
    const { settings, clock, describer } = this.opts;
    this.remember(entityId, contentId);
    try {
      await describer.describeOpened(
        contentId,
        entityId,
        stageTimeoutMs(settings.get().media.inspectTimeoutMs, time.deadline, clock.now()),
        time.signal,
      );
    } catch (err) {
      // Out of time: the media is there, only without its description.
      if (!abortedByDeadline(time.signal)) throw err;
    }
    return { ok: true, contentId, line: this.lineOf(contentId).line };
  }

  /** A picture or video as the chat history shows it, and whether its description is yet to come. */
  lineOf(contentId: string): { line: string; pending: boolean } {
    const shown = this.opts.viewBuilder.storedVisual(contentId);
    return {
      line: renderAttachmentText(shown, {
        maxOcrChars: this.opts.settings.get().media.maxOcrChars,
        includeId: true,
      }),
      pending: shown.describeState === 'pending',
    };
  }

  /** Puts a picture or an MP4 into the library, neither described nor opened for anyone. */
  async download(
    url: string,
    kind: OpenableKind,
    time: ToolTimeSlot,
  ): Promise<{ ok: true; contentId: string } | Extract<OpenMediaResult, { ok: false }>> {
    const { settings, clock, store } = this.opts;
    const { fetchUrl: s, media } = settings.get();
    const limitSec = kind === 'video' ? media.downloadTimeoutSec : s.timeoutSec;
    const timeoutMs = stageTimeoutMs(limitSec * 1000, time.deadline, clock.now());
    if (timeoutMs <= 0) return { ok: false, reason: 'timeout' };
    let bytes: Buffer;
    try {
      const res = await this.opts.fetcher.fetch({
        url,
        accept: kind,
        limits: {
          timeoutMs,
          maxBytes: kind === 'video' ? s.videoMaxBytes : s.pictureMaxBytes,
          maxRedirects: s.maxRedirects,
          allowedPorts: s.allowedPorts,
        },
        userAgent: s.userAgent,
        signal: time.signal,
      });
      if (res.kind !== 'body') {
        throw new Error('The media fetch followed every redirect yet got one back');
      }
      bytes = res.body;
    } catch (err) {
      if (err instanceof SafeFetchError) {
        return { ok: false, reason: err.reason, ...(err.detail ? { detail: err.detail } : {}) };
      }
      if (abortedByDeadline(time.signal)) return { ok: false, reason: 'timeout' };
      throw err;
    }

    let pinned: PinnedMedia;
    try {
      pinned = await store.putBuffer(bytes, { kindHint: kind });
    } catch (err) {
      if (err instanceof UnsupportedMediaError) return { ok: false, reason: 'not_media' };
      throw err;
    }
    return { ok: true, contentId: await this.commit(pinned) };
  }

  /** Stores a file to be sent: a picture or an MP4 as what it is, anything else as a file. */
  async addFile(bytes: Buffer): Promise<string> {
    const mime = detectMimeFromMagic(bytes);
    const kindHint = mime?.startsWith('image/') ? 'image' : mime === 'video/mp4' ? 'video' : 'file';
    return this.commit(await this.opts.store.putBuffer(bytes, { kindHint }));
  }

  /** Whether some entity opened it, and may still send it. */
  isOpened(contentId: string): boolean {
    return [...this.opened.values()].some((ids) => ids.has(contentId));
  }

  /** The opened media whose id starts with `prefix`, among those of this entity. */
  resolve(entityId: string, prefix: string): MediaPrefixResolution {
    const ids = [...(this.opened.get(entityId) ?? [])].filter((id) => id.startsWith(prefix));
    const [contentId] = ids;
    if (contentId === undefined) return { kind: 'not_found' };
    return ids.length > 1 ? { kind: 'ambiguous', count: ids.length } : { kind: 'found', contentId };
  }

  private async commit(pinned: PinnedMedia): Promise<string> {
    try {
      const prepared = await this.opts.pipeline.prepare(pinned.stored);
      try {
        return this.committer.commit(prepared, { messageId: null });
      } finally {
        prepared.release();
      }
    } finally {
      pinned.release();
    }
  }

  private remember(entityId: string, contentId: string): void {
    const ids = this.opened.get(entityId) ?? new Set<string>();
    this.opened.set(entityId, ids);
    ids.delete(contentId);
    ids.add(contentId);
    for (const id of ids) {
      if (ids.size <= MAX_OPENED_PER_ENTITY) break;
      ids.delete(id);
    }
  }
}
