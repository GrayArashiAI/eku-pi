import type { AttachmentStatus, MediaKind } from '@eku-pi/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { messageMedia, messages } from '../db/schema.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { type Clock, RealClock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { FetchLike } from '../util/fetch.js';
import { MediaCommitter } from './commit.js';
import { MessageMediaRepository } from './message-media.js';
import { MessageJobTracker } from './message-tracker.js';
import { MediaTooLargeError } from './store.js';
import {
  type IngestPipeline,
  type MediaIngestService,
  type MediaStore,
  type PinnedMedia,
  type PreparedMedia,
  type StoredMedia,
  UnsupportedMediaError,
} from './types.js';

// QQ answers an expired URL with this text instead of the file.
const EXPIRED_URL_TEXT = 'download url has expired';

// Error bodies are read only far enough to look for the expiry text.
const ERROR_BODY_MAX_BYTES = 65_536;

const DOWNLOADABLE_KINDS: ReadonlySet<string> = new Set<MediaKind>([
  'image',
  'gif',
  'video',
  'audio',
  'file',
]);

interface DownloadJob {
  messageId: string;
  ordinal: number;
  kind: MediaKind;
  url: string;
  declaredSize: number | null;
  label: string | null;
  width: number | null;
  height: number | null;
  messageCreatedAt: number;
}

type DownloadOutcome =
  | { kind: 'ok'; pinned: PinnedMedia }
  | { kind: 'final'; status: Exclude<AttachmentStatus, 'ok' | 'pending'>; error: string }
  | { kind: 'retry'; error: string }
  | { kind: 'stopped' };

class DownloadTimeoutError extends Error {
  override name = 'DownloadTimeoutError';
}

class IngestStoppedError extends Error {
  override name = 'IngestStoppedError';
}

export interface QueuedMediaIngestServiceOptions {
  handle: DatabaseHandle;
  store: MediaStore;
  /** Analyses each download before its row is marked ok, and starts derived work after. */
  pipeline: IngestPipeline;
  settings: AppSettingsService;
  logger: Logger;
  clock?: Clock;
  fetchImpl?: FetchLike;
}

/**
 * Downloads inbound attachments after their message is stored: QQ URLs expire within about an
 * hour, so the bytes are kept locally. Jobs run with bounded concurrency; nothing waits for them
 * except a turn about to deliver the message (waitForMessages).
 */
export class QueuedMediaIngestService implements MediaIngestService {
  private readonly media: MessageMediaRepository;
  private readonly committer: MediaCommitter;
  private readonly clock: Clock;
  private readonly fetchImpl: FetchLike;
  private readonly queue: DownloadJob[] = [];
  private readonly jobKeys = new Set<string>();
  private readonly tracker: MessageJobTracker;
  private readonly running = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private active = 0;
  private stopped = false;

  constructor(private readonly opts: QueuedMediaIngestServiceOptions) {
    this.media = new MessageMediaRepository(opts.handle);
    this.clock = opts.clock ?? new RealClock();
    this.tracker = new MessageJobTracker(this.clock);
    this.committer = new MediaCommitter({
      handle: opts.handle,
      pipeline: opts.pipeline,
      clock: this.clock,
    });
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  enqueueMessage(messageId: string): void {
    if (this.stopped) return;
    const rows = this.opts.handle.db
      .select({
        messageId: messageMedia.messageId,
        ordinal: messageMedia.ordinal,
        kind: messageMedia.kind,
        downloadUrl: messageMedia.downloadUrl,
        declaredSize: messageMedia.declaredSize,
        label: messageMedia.label,
        width: messageMedia.width,
        height: messageMedia.height,
        messageCreatedAt: messages.createdAt,
      })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(and(eq(messageMedia.messageId, messageId), eq(messageMedia.status, 'pending')))
      .orderBy(asc(messageMedia.ordinal))
      .all();
    for (const row of rows) this.enqueueRow(row);
    this.pump();
  }

  waitForMessages(messageIds: readonly string[], timeoutMs: number): Promise<void> {
    return this.tracker.waitFor(messageIds, timeoutMs);
  }

  async recoverPending(now: number): Promise<{ requeued: number; expired: number }> {
    // Called at startup, so the partial files of a crashed run go before new downloads start.
    await this.opts.store.clearTempFiles();
    const maxAgeMs = this.opts.settings.get().media.pendingRequeueMaxAgeSec * 1000;
    let requeued = 0;
    let expired = 0;
    for (const row of this.media.listPending()) {
      if (row.downloadUrl === null) {
        // Rows are stored pending only with a URL; one without cannot be downloaded.
        this.media.setMessageMediaResult(row.messageId, row.ordinal, {
          status: 'failed',
          error: 'Pending without a download URL',
          now,
        });
        this.opts.logger.warn(
          { messageId: row.messageId, ordinal: row.ordinal },
          'Pending media row has no download URL',
        );
        continue;
      }
      if (now - row.messageCreatedAt < maxAgeMs) {
        if (this.enqueueRow(row)) requeued += 1;
      } else {
        this.media.setMessageMediaResult(row.messageId, row.ordinal, {
          status: 'expired',
          error: 'Download URL expired before the download ran',
          now,
        });
        expired += 1;
      }
    }
    this.pump();
    return { requeued, expired };
  }

  /** Aborts running downloads and leaves unfinished rows pending for the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const job of this.queue.splice(0)) this.finishJob(job);
    for (const controller of this.controllers) {
      controller.abort(new IngestStoppedError('Media ingest stopped'));
    }
    await Promise.allSettled([...this.running]);
  }

  private enqueueRow(row: {
    messageId: string;
    ordinal: number;
    kind: string;
    downloadUrl: string | null;
    declaredSize: number | null;
    label: string | null;
    width: number | null;
    height: number | null;
    messageCreatedAt: number;
  }): boolean {
    if (this.stopped) return false;
    const key = `${row.messageId}:${row.ordinal}`;
    if (this.jobKeys.has(key)) return false;
    if (!DOWNLOADABLE_KINDS.has(row.kind) || row.downloadUrl === null) {
      this.media.setMessageMediaResult(row.messageId, row.ordinal, {
        status: 'failed',
        error: `Not downloadable: kind ${row.kind}${row.downloadUrl === null ? ', no URL' : ''}`,
        now: this.clock.now(),
      });
      return false;
    }
    this.jobKeys.add(key);
    this.tracker.add(row.messageId);
    this.queue.push({
      messageId: row.messageId,
      ordinal: row.ordinal,
      kind: row.kind as MediaKind,
      url: row.downloadUrl,
      declaredSize: row.declaredSize,
      label: row.label,
      width: row.width,
      height: row.height,
      messageCreatedAt: row.messageCreatedAt,
    });
    return true;
  }

  private pump(): void {
    const limit = this.opts.settings.get().media.downloadConcurrency;
    while (!this.stopped && this.active < limit) {
      const job = this.queue.shift();
      if (!job) break;
      this.active += 1;
      const run: Promise<void> = this.runJob(job)
        .catch((err: unknown) => {
          this.opts.logger.error(
            { err, messageId: job.messageId, ordinal: job.ordinal },
            'Media download job failed',
          );
        })
        .finally(() => {
          this.active -= 1;
          this.running.delete(run);
          this.finishJob(job);
          this.pump();
        });
      this.running.add(run);
    }
  }

  private finishJob(job: DownloadJob): void {
    this.jobKeys.delete(`${job.messageId}:${job.ordinal}`);
    this.tracker.done(job.messageId);
  }

  private async runJob(job: DownloadJob): Promise<void> {
    const outcome = await this.download(job);
    if (outcome.kind === 'stopped') return;
    if (outcome.kind === 'ok') {
      // The download pin is held until the row is committed and the derived work has started,
      // so no delete of the same content can run in between.
      try {
        await this.commitDownload(job, outcome.pinned.stored);
      } finally {
        outcome.pinned.release();
      }
      return;
    }
    const now = this.clock.now();
    const status = outcome.kind === 'retry' ? 'failed' : outcome.status;
    this.media.setMessageMediaResult(job.messageId, job.ordinal, {
      status,
      error: outcome.error,
      now,
    });
    this.opts.logger.info(
      { messageId: job.messageId, ordinal: job.ordinal, status, error: outcome.error },
      'Media download did not complete',
    );
  }

  /**
   * Analyses the stored file, commits the item, its analysis and the attachment in one
   * transaction, then starts the derived work, all before the job's waiters resolve.
   */
  private async commitDownload(job: DownloadJob, stored: StoredMedia): Promise<void> {
    let prepared: PreparedMedia;
    try {
      prepared = await this.opts.pipeline.prepare(stored);
    } catch (err) {
      // Bad media never throws here; the store failed to read back its own file.
      const error = errorText(err);
      this.media.setMessageMediaResult(job.messageId, job.ordinal, {
        status: 'failed',
        error,
        now: this.clock.now(),
      });
      this.opts.logger.error(
        { err, messageId: job.messageId, ordinal: job.ordinal },
        'Stored media could not be analysed',
      );
      return;
    }
    try {
      this.committer.commit(prepared, {
        messageId: job.messageId,
        width: job.width,
        height: job.height,
        alongside: ({ contentId, mediaKind, now }) =>
          this.media.setMessageMediaResult(job.messageId, job.ordinal, {
            status: 'ok',
            contentId,
            kind: mediaKind,
            error: null,
            now,
          }),
      });
    } finally {
      prepared.release();
    }
  }

  private async download(job: DownloadJob): Promise<DownloadOutcome> {
    const settings = this.opts.settings.get().media;
    if (job.declaredSize !== null && job.declaredSize > settings.maxDownloadBytes) {
      return {
        kind: 'final',
        status: 'too_large',
        error: `Declared size ${job.declaredSize} exceeds ${settings.maxDownloadBytes} bytes`,
      };
    }
    const first = await this.attempt(job, settings);
    if (first.kind !== 'retry') return first;
    if (this.stopped) return { kind: 'stopped' };
    // QQ download URLs expire about an hour after the message; a later retry only meets that.
    const retryMaxAgeMs = settings.downloadRetryMaxAgeSec * 1000;
    if (this.clock.now() - job.messageCreatedAt >= retryMaxAgeMs) return first;
    this.opts.logger.info(
      { messageId: job.messageId, ordinal: job.ordinal, error: first.error },
      'Retrying media download once',
    );
    return this.attempt(job, settings);
  }

  private async attempt(
    job: DownloadJob,
    settings: { downloadTimeoutSec: number; maxDownloadBytes: number },
  ): Promise<DownloadOutcome> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = this.clock.setTimeout(() => {
      controller.abort(new DownloadTimeoutError(`Timed out after ${settings.downloadTimeoutSec}s`));
    }, settings.downloadTimeoutSec * 1000);
    try {
      // No headers at all: the CDN needs no auth, and the bot token must never leave for it.
      const res = await this.fetchImpl(job.url, { method: 'GET', signal: controller.signal });
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
      const textual = contentType.startsWith('text/') || contentType.includes('json');
      if (!res.ok || (textual && job.kind !== 'file')) {
        const text = await readCapped(res, ERROR_BODY_MAX_BYTES);
        if (text.includes(EXPIRED_URL_TEXT)) {
          return { kind: 'final', status: 'expired', error: EXPIRED_URL_TEXT };
        }
        if (res.status >= 500) return { kind: 'retry', error: `HTTP ${res.status}` };
        return {
          kind: 'final',
          status: 'failed',
          error: res.ok ? `Unexpected ${contentType} body` : `HTTP ${res.status}`,
        };
      }
      const declaredLength = Number(res.headers.get('content-length') ?? Number.NaN);
      if (Number.isFinite(declaredLength) && declaredLength > settings.maxDownloadBytes) {
        await res.body?.cancel().catch(() => {});
        return {
          kind: 'final',
          status: 'too_large',
          error: `Content-Length ${declaredLength} exceeds ${settings.maxDownloadBytes} bytes`,
        };
      }
      if (!res.body) return { kind: 'final', status: 'failed', error: 'Empty response body' };
      const pinned = await this.opts.store.putStream(res.body, {
        kindHint: job.kind,
        maxBytes: settings.maxDownloadBytes,
        signal: controller.signal,
      });
      this.checkFilenameHash(job, pinned.stored.contentId, pinned.stored.hashType);
      return { kind: 'ok', pinned };
    } catch (err) {
      const reason: unknown = controller.signal.aborted ? controller.signal.reason : err;
      if (reason instanceof IngestStoppedError) return { kind: 'stopped' };
      if (reason instanceof DownloadTimeoutError) {
        return { kind: 'final', status: 'failed', error: reason.message };
      }
      if (err instanceof MediaTooLargeError) {
        return { kind: 'final', status: 'too_large', error: err.message };
      }
      if (err instanceof UnsupportedMediaError) {
        return { kind: 'final', status: 'failed', error: err.message };
      }
      // A connection failure before or during the body.
      return { kind: 'retry', error: errorText(err) };
    } finally {
      timer.cancel();
      this.controllers.delete(controller);
    }
  }

  /** QQ names pictures by their MD5; a mismatch means the name cannot be used to match them. */
  private checkFilenameHash(job: DownloadJob, contentId: string, hashType: 'md5' | 'sha256'): void {
    if (hashType !== 'md5' || job.label === null) return;
    const match = /^([0-9a-f]{32})(\.[^.]*)?$/i.exec(job.label);
    if (match?.[1] && match[1].toLowerCase() !== contentId) {
      this.opts.logger.warn(
        { messageId: job.messageId, ordinal: job.ordinal, filename: job.label, contentId },
        'Attachment file name looks like an MD5 but differs from the content hash',
      );
    }
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}
