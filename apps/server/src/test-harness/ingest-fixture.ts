import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository, type NewMessageMedia } from '../db/messages.js';
import { accounts, messageMedia } from '../db/schema.js';
import { MediaAnalyzer } from '../media/analyzer.js';
import { MediaCache } from '../media/cache.js';
import { MediaDescriptionService } from '../media/describe/service.js';
import type { DescribeTransport } from '../media/describe/types.js';
import { QueuedMediaIngestService } from '../media/ingest.js';
import { MediaFiles } from '../media/media-files.js';
import { MediaPipeline } from '../media/pipeline.js';
import { FileMediaStore } from '../media/store.js';
import { VideoTranscoder } from '../media/transcoder.js';
import type { IngestPipeline } from '../media/types.js';
import type { VideoTool } from '../media/video-tool.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import type { FetchLike } from '../util/fetch.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { FakeVideoTool } from './fake-video-tool.js';

export interface IngestFixture {
  handle: DatabaseHandle;
  clock: VirtualClock;
  settings: AppSettingsService;
  store: FileMediaStore;
  files: MediaFiles;
  alerts: AlertRepository;
  cache: MediaCache;
  analyzer: MediaAnalyzer;
  transcoder: VideoTranscoder;
  describer: MediaDescriptionService;
  pipeline: MediaPipeline;
  service: QueuedMediaIngestService;
  accountId: string;
  groupId: string;
  requests: Array<{ url: string; init: RequestInit | undefined }>;
  /** Answers every download; replace it per test. */
  respond: { next: (url: string, init: RequestInit | undefined) => Promise<Response> };
  /** Inserts an inbound message whose attachments default to a pending image with a URL. */
  addMessage: (media: Array<Partial<NewMessageMedia>>, createdAt?: number) => string;
  mediaRows: (messageId: string) => Array<typeof messageMedia.$inferSelect>;
  /**
   * Stops describing, transcodes, the ingest, the analyzer, background file work and cache
   * sweeps, then closes the database.
   */
  close: () => Promise<void>;
}

/**
 * The download queue with the production pipeline over a real store in `mediaDir`, an in-memory
 * database with foreign keys on, and a fake fetch. `wrapPipeline` can put a spy around the
 * pipeline the queue calls; `video` defaults to a FakeVideoTool. The group has no entity, so
 * nothing is described unless a test adds one; `describeTransports` default to none.
 */
export function createIngestFixture(opts: {
  mediaDir: string;
  wrapPipeline?: (pipeline: MediaPipeline) => IngestPipeline;
  video?: VideoTool;
  describeTransports?: readonly DescribeTransport[];
}): IngestFixture {
  const handle = openDatabase(':memory:');
  const clock = new VirtualClock();
  const settings = new AppSettingsService(handle, clock);
  const logger = pino({ level: 'silent' });
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'qq_official',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: clock.now(),
      updatedAt: clock.now(),
    })
    .run();
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId,
    platformGroupId: 'grp_1',
    now: clock.now(),
  });
  const repo = new MessageRepository(handle);
  const requests: IngestFixture['requests'] = [];
  const respond: IngestFixture['respond'] = {
    next: async () => new Response(null, { status: 404 }),
  };
  const fetchImpl: FetchLike = (url, init) => {
    requests.push({ url, init });
    return respond.next(url, init);
  };
  const store = new FileMediaStore(opts.mediaDir);
  const files = new MediaFiles({ handle, store, settings, clock, logger });
  const alerts = new AlertRepository(handle);
  const cache = new MediaCache({ handle, store, files, settings, alerts, clock, logger });
  const video = opts.video ?? new FakeVideoTool();
  const analyzer = new MediaAnalyzer({ handle, store, files, video, settings, clock, logger });
  const transcoder = new VideoTranscoder({
    handle,
    store,
    files,
    video,
    cache,
    keepsOriginal: () => false,
    settings,
    clock,
    logger,
  });
  // Looked up when a description waits for downloads: the ingest is built after the describer.
  let ingest: QueuedMediaIngestService | null = null;
  const describer = new MediaDescriptionService({
    handle,
    keyPool: new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock, {}, alerts),
    files,
    transcoder,
    transports: opts.describeTransports ?? [],
    downloads: {
      waitForMessages: (ids, ms) => {
        if (ingest === null) throw new Error('The ingest service is not constructed yet');
        return ingest.waitForMessages(ids, ms);
      },
    },
    settings,
    alerts,
    clock,
    logger,
  });
  const pipeline = new MediaPipeline({ analyzer, transcoder, describer, files, cache, handle });
  const service = new QueuedMediaIngestService({
    handle,
    store,
    pipeline: opts.wrapPipeline ? opts.wrapPipeline(pipeline) : pipeline,
    settings,
    logger,
    clock,
    fetchImpl,
  });
  ingest = service;
  let n = 0;
  const addMessage: IngestFixture['addMessage'] = (media, createdAt = clock.now()) => {
    n += 1;
    const id = newId('msg');
    repo.insertMessage(
      {
        id,
        groupId,
        accountId,
        platformMsgId: `pm_${n}`,
        direction: 'in',
        createdAt,
      },
      media.map((m, ordinal) => ({
        ordinal,
        kind: 'image',
        status: 'pending',
        downloadUrl: `https://cdn.example/${n}/${ordinal}`,
        updatedAt: createdAt,
        ...m,
      })),
    );
    return id;
  };
  const mediaRows = (messageId: string) =>
    handle.db.select().from(messageMedia).where(eq(messageMedia.messageId, messageId)).all();
  let closed = false;
  return {
    handle,
    clock,
    settings,
    store,
    files,
    alerts,
    cache,
    analyzer,
    transcoder,
    describer,
    pipeline,
    service,
    accountId,
    groupId,
    requests,
    respond,
    addMessage,
    mediaRows,
    async close() {
      if (closed) return;
      closed = true;
      await describer.stop();
      await transcoder.stop();
      await service.stop();
      await analyzer.stop();
      await files.stop();
      await cache.stop();
      handle.close();
    },
  };
}

/** A 200 response with these bytes. */
export function bytesResponse(bytes: Buffer, contentType = 'image/png'): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-type': contentType },
  });
}
