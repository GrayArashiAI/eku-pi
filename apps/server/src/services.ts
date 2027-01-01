import os from 'node:os';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import sharp from 'sharp';
import type WebSocket from 'ws';
import type { PlatformAdapter } from './adapters/platform.js';
import { QqOfficialAdapter } from './adapters/qq/adapter.js';
import { readAccountCredentials } from './adapters/qq/credentials.js';
import { AudioTranscriber } from './bilibili/audio.js';
import { BiliCardResolver } from './bilibili/cards.js';
import { BilibiliService } from './bilibili/service.js';
import { SessdataStore } from './bilibili/sessdata.js';
import { YtDlpRunner } from './bilibili/yt-dlp.js';
import type { SecretCipher } from './config/crypto.js';
import type { AppConfig } from './config/env.js';
import { AlertRepository } from './db/alerts.js';
import { AppSecretRepository } from './db/app-secrets.js';
import type { DatabaseHandle } from './db/database.js';
import { sweepRawInbox } from './db/raw-inbox.js';
import { accounts } from './db/schema.js';
import { UrlCacheRepository } from './db/url-cache.js';
import { DouyinChapterReader } from './douyin/chapters.js';
import { DouyinPostReader } from './douyin/posts.js';
import { Gateway } from './gateway/gateway.js';
import { JudgmentEngine } from './judgment/engine.js';
import { JudgmentInputBuilder } from './judgment/input.js';
import { JudgmentLogRepository } from './judgment/log-repository.js';
import { StoredMediaSource } from './judgment/media.js';
import { PreSendJudge } from './judgment/pre-send.js';
import { MediaAnalyzer } from './media/analyzer.js';
import { MediaCache } from './media/cache.js';
import { ChatDescribeTransport } from './media/describe/chat-transport.js';
import { GeminiDescribeTransport } from './media/describe/gemini-transport.js';
import { MediaDescribeLogRepository } from './media/describe/log-repository.js';
import { MediaDescriptionService } from './media/describe/service.js';
import type { DescribeTransport } from './media/describe/types.js';
import { ForwardedMedia } from './media/forwarded-media.js';
import { QueuedMediaIngestService } from './media/ingest.js';
import { MediaFiles } from './media/media-files.js';
import { OpenedMedia } from './media/opened-media.js';
import { OwnerFiles } from './media/owner-files.js';
import { MediaPipeline } from './media/pipeline.js';
import { SendPreparer } from './media/send-prep.js';
import { FileMediaStore } from './media/store.js';
import { VideoTranscoder } from './media/transcoder.js';
import { TurnMediaGate } from './media/turn-media.js';
import { FfmpegVideoTool, type VideoTool } from './media/video-tool.js';
import { visualMatchConfig } from './media/visual-match.js';
import { MemoryService } from './memory/service.js';
import { MessageViewBuilder } from './messages/message-view.js';
import { SandboxBrowser } from './net/browser.js';
import { NodeHopClient } from './net/node-hop.js';
import { PageReader } from './net/page-reader.js';
import {
  DnsHostResolver,
  type HopClient,
  type HostResolver,
  SafeFetcher,
} from './net/safe-fetch.js';
import { SandboxMemoryNotice } from './ops/sandbox-memory.js';
import { ChatCompactionHandler } from './pi/compaction.js';
import { invalidateProvider } from './pi/invalidate-provider.js';
import { OneShotLlm } from './pi/one-shot.js';
import {
  createPlaceFilesFactory,
  createSandboxClientFactory,
  SandboxHealthMonitor,
} from './pi/sandbox-ops.js';
import type { PlaceFilesFactory } from './pi/sandbox-types.js';
import { EntitySessionManager, type EntitySessionManagerOptions } from './pi/session-manager.js';
import { ProviderCatalog } from './providers/catalog.js';
import { ModelGroupDecisionClient } from './providers/decision/client.js';
import { decisionTransports } from './providers/decision/transports.js';
import type { DecisionClient } from './providers/decision/types.js';
import type { discoverProviderModels } from './providers/discovery.js';
import { KeyPool } from './providers/key-pool.js';
import { PriceList } from './providers/price-list.js';
import { RoleStepRunner } from './providers/role-steps.js';
import { ModelGroupSearchClient } from './providers/search/client.js';
import { DeepseekSearchTransport, deepseekSearchSteps } from './providers/search/deepseek.js';
import { ExaSearchTransport } from './providers/search/exa.js';
import { FirecrawlSearchTransport } from './providers/search/firecrawl.js';
import { SearxngSearchTransport } from './providers/search/searxng.js';
import { TavilySearchTransport } from './providers/search/tavily.js';
import type { SearchTransport } from './providers/search/types.js';
import { ModelGroupTranscribeClient } from './providers/transcribe/client.js';
import { GoogleTranscribeTransport } from './providers/transcribe/google.js';
import { OpenaiTranscribeTransport } from './providers/transcribe/openai.js';
import type { TranscribeTransport } from './providers/transcribe/types.js';
import { AppSettingsService } from './settings/app-settings.js';
import { SkillLibrary } from './skills/library.js';
import { SandboxVersionCheck } from './updates/sandbox-version.js';
import { UpdateChecker } from './updates/update-checker.js';
import { UpdateInstaller } from './updates/update-installer.js';
import { UploadStore } from './uploads/upload-store.js';
import { createProcessRunner, type ProcessRunner } from './util/child-process.js';
import { type Clock, RealClock, type TimerHandle } from './util/clock.js';
import { errorText } from './util/error-text.js';
import type { FetchLike } from './util/fetch.js';
import { VERSION } from './version.js';
import { WakeupService } from './wakeup/service.js';
import { XPostReader } from './x/posts.js';

const DAY_MS = 86_400_000;

export interface CoreServicesOptions {
  config: AppConfig;
  logger: Logger;
  handle: DatabaseHandle;
  cipher: SecretCipher;
  clock?: Clock;
  /** QQ REST calls and media downloads. */
  fetchImpl?: FetchLike;
  /** Sandbox RPC and health checks. */
  sandboxFetch?: FetchLike;
  webSocketFactory?: (url: string) => WebSocket;
  /** Environment that provider rows with secretSource 'env' read from. */
  env?: NodeJS.ProcessEnv;
  extraProviderRegistrations?: EntitySessionManagerOptions['extraProviderRegistrations'];
  /** Replaces the model group decision client. */
  decisionClient?: DecisionClient;
  /** Gemini Decisions API calls of the production decision client. */
  decisionFetch?: FetchLike;
  /** Replaces ffmpeg and ffprobe. */
  videoTool?: VideoTool;
  /** Replace the media describer's transports. */
  describeTransports?: readonly DescribeTransport[];
  /** generateContent calls of the production describe transport. */
  describeFetch?: typeof fetch;
  /** Name lookups of fetch_url. */
  hostResolver?: HostResolver;
  /** fetch_url's HTTP requests, one hop each. */
  hopClient?: HopClient;
  /** Requests of the web_search transports. */
  searchFetch?: FetchLike;
  /** Requests to GitHub, for skills and for new releases. */
  githubFetch?: FetchLike;
  /** Requests to the updater container. */
  updaterFetch?: FetchLike;
  /** Reads a service's model list. */
  discoverModels?: typeof discoverProviderModels;
  /** Requests for the public price list. */
  priceFetch?: FetchLike;
  /** Requests of the transcribe transports. */
  transcribeFetch?: FetchLike;
  /** Starts yt-dlp, and ffmpeg and ffprobe unless `videoTool` replaces them. */
  processRunner?: ProcessRunner;
  /** Where yt-dlp's per-run directories go; os.tmpdir() by default. */
  tmpRoot?: string;
}

export interface CoreServices {
  /** When the start began, before any of its steps could raise an alert. */
  startedAt: number;
  settings: AppSettingsService;
  /** Pictures in its views are matched against stickers and the owner's descriptions. */
  messageViews: MessageViewBuilder;
  mediaStore: FileMediaStore;
  mediaFiles: MediaFiles;
  mediaAnalyzer: MediaAnalyzer;
  mediaCache: MediaCache;
  videoTool: VideoTool;
  transcoder: VideoTranscoder;
  describer: MediaDescriptionService;
  media: QueuedMediaIngestService;
  sendPrep: SendPreparer;
  /** Uploaded files, until a request makes something of them. */
  uploads: UploadStore;
  keyPool: KeyPool;
  /** Requests to addresses on the open internet. */
  fetcher: SafeFetcher;
  sessdata: SessdataStore;
  ytDlp: YtDlpRunner;
  wakeups: WakeupService;
  skills: SkillLibrary;
  /** Its checks begin with start(). */
  updates: UpdateChecker;
  /** Null without an updater container. */
  updateInstaller: UpdateInstaller | null;
  decisionClient: DecisionClient;
  judgment: JudgmentEngine;
  sandboxHealth: SandboxHealthMonitor;
  sandboxMemory: SandboxMemoryNotice;
  sandboxVersion: SandboxVersionCheck;
  /** The owner's way to the files of a place. */
  openPlace: PlaceFilesFactory;
  ownerFiles: OwnerFiles;
  memory: MemoryService;
  sessionManager: EntitySessionManager;
  catalog: ProviderCatalog;
  gateway: Gateway;
  /** Builds, registers and starts the account's adapter, replacing one that is running. */
  startAccount(accountId: string): Promise<void>;
  /** Stops the account's adapter and unregisters it, so no turn sends through it. */
  stopAccount(accountId: string): Promise<void>;
  /**
   * Registers the adapters of accounts that were connected, recovers undelivered triggers, then
   * starts the adapters (each replays its pending inbox rows first). Recovery runs before the
   * replay so the order is fixed; trigger dedupe makes either order deliver a message once.
   * Registration and recovery are done when this returns, and a failure there throws. The
   * returned promise settles once every adapter has connected or failed; it never rejects,
   * since each failure is logged and recorded on the account, so the caller need not wait for
   * the network.
   */
  startAutoAccounts(): Promise<void>;
  /**
   * Stops the daily sweep and the wakeup timer, then turns before adapters, adapters
   * before sessions, then work on uploaded files, the card resolver, describing, transcodes,
   * downloads, and last the media analysis, file work and cache sweeps they started.
   */
  stop(): Promise<void>;
}

/** Wires the long-lived services in startup order; the caller owns the database handle. */
export async function createCoreServices(opts: CoreServicesOptions): Promise<CoreServices> {
  const { config, logger, handle, cipher } = opts;
  const clock = opts.clock ?? new RealClock();
  const startedAt = clock.now();

  const settings = new AppSettingsService(handle, clock);
  // Fails startup on a stored row that does not validate, instead of running on defaults.
  settings.get();
  const messageViews = new MessageViewBuilder(handle, {
    visualMatch: () => visualMatchConfig(settings.get().media),
  });

  const alerts = new AlertRepository(handle);
  // libvips would otherwise keep decoded images between calls; every picture is processed once.
  sharp.cache(false);
  const mediaStore = new FileMediaStore(config.mediaDir);
  // Partial files of a run that died mid-write go before anything reads or writes the store.
  await mediaStore.clearTempFiles();
  const processRunner = opts.processRunner ?? createProcessRunner(clock);
  const videoTool =
    opts.videoTool ??
    new FfmpegVideoTool({
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      run: processRunner,
      logger,
    });
  if (!(await videoTool.available())) {
    alerts.record({
      code: 'MEDIA_FFMPEG_UNAVAILABLE',
      severity: 'error',
      source: 'media:video',
      title: '找不到 ffmpeg 或 ffprobe，收到的视频要等装好后重启才会处理',
      detail: { ffmpegPath: config.ffmpegPath, ffprobePath: config.ffprobePath },
      now: clock.now(),
    });
  }
  const mediaFiles = new MediaFiles({ handle, store: mediaStore, settings, clock, logger });
  const mediaCache = new MediaCache({
    handle,
    store: mediaStore,
    files: mediaFiles,
    settings,
    alerts,
    clock,
    logger,
  });
  // Before any write: an object whose row names no file now is left over from a crash.
  await mediaCache.sweepOrphans();
  // Calls a crashed or stopped process left running.
  const interrupted = new MediaDescribeLogRepository(handle).markInterrupted();
  if (interrupted > 0) logger.info({ interrupted }, 'Marked interrupted media descriptions');
  const mediaAnalyzer = new MediaAnalyzer({
    handle,
    store: mediaStore,
    files: mediaFiles,
    video: videoTool,
    settings,
    clock,
    logger,
  });
  // Opening needs the transcoder and the describer, so what was opened is looked up later.
  let openedMedia: OpenedMedia | null = null;
  const transcoder = new VideoTranscoder({
    handle,
    store: mediaStore,
    files: mediaFiles,
    video: videoTool,
    cache: mediaCache,
    keepsOriginal: (contentId) => openedMedia?.isOpened(contentId) ?? false,
    settings,
    clock,
    logger,
  });
  const keyPool = new KeyPool(handle, cipher, clock, opts.env ?? process.env);
  // The describer waits for downloads, and each finished download reports to the describer, so
  // the describer looks the ingest service up when it waits.
  let ingest: QueuedMediaIngestService | null = null;
  const describer = new MediaDescriptionService({
    handle,
    keyPool,
    files: mediaFiles,
    transcoder,
    transports: opts.describeTransports ?? [
      new GeminiDescribeTransport({ fetch: opts.describeFetch ?? globalThis.fetch }),
      new ChatDescribeTransport({
        handle,
        clock,
        ...(opts.extraProviderRegistrations
          ? { extraProviderRegistrations: opts.extraProviderRegistrations }
          : {}),
      }),
    ],
    downloads: {
      waitForMessages: (messageIds, timeoutMs) => {
        if (ingest === null) throw new Error('Media ingest is not constructed yet');
        return ingest.waitForMessages(messageIds, timeoutMs);
      },
    },
    settings,
    alerts,
    clock,
    logger,
  });
  const mediaPipeline = new MediaPipeline({
    analyzer: mediaAnalyzer,
    transcoder,
    describer,
    files: mediaFiles,
    cache: mediaCache,
    handle,
  });
  const media = new QueuedMediaIngestService({
    handle,
    store: mediaStore,
    pipeline: mediaPipeline,
    settings,
    logger,
    clock,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  ingest = media;
  const sendPrep = new SendPreparer({
    files: mediaFiles,
    store: mediaStore,
    settings,
    clock,
    logger,
  });
  const recovered = await media.recoverPending(clock.now());
  if (recovered.requeued > 0 || recovered.expired > 0) {
    logger.info(recovered, 'Recovered pending media downloads');
  }

  const decisionClient =
    opts.decisionClient ??
    new ModelGroupDecisionClient({
      handle,
      keyPool,
      settings,
      clock,
      logger,
      alerts,
      transports: decisionTransports({ fetch: opts.decisionFetch ?? fetch }),
    });
  const oneShot = new OneShotLlm({
    handle,
    keyPool,
    alerts,
    clock,
    logger,
    ...(opts.extraProviderRegistrations
      ? { extraProviderRegistrations: opts.extraProviderRegistrations }
      : {}),
  });
  const memory = new MemoryService({
    handle,
    settings,
    clock,
    logger,
    alerts,
    oneShot,
    decision: decisionClient,
    inputBuilder: new JudgmentInputBuilder(messageViews),
    viewBuilder: messageViews,
  });

  const judgment = new JudgmentEngine({
    handle,
    client: decisionClient,
    settings,
    clock,
    logger,
    media: new StoredMediaSource(mediaFiles, { createRenditions: true }),
    descriptions: describer.waiter('judgment'),
    downloads: media,
    recall: memory.recall,
  });

  const sessdata = new SessdataStore({
    secrets: new AppSecretRepository(handle, cipher),
    alerts,
    clock,
    logger,
  });
  const ytDlp = new YtDlpRunner({
    binary: config.ytDlpPath,
    run: processRunner,
    sessdata,
    settings,
    clock,
    logger,
    alerts,
    tmpRoot: opts.tmpRoot ?? os.tmpdir(),
  });
  // Directories of runs a crash cut short; one of them could still hold a cookie file.
  const swept = await ytDlp.sweepStaleDirs();
  if (swept > 0) logger.info({ swept }, 'Removed leftover yt-dlp run directories');
  await ytDlp.probe();
  const transcribeFetch = opts.transcribeFetch ?? fetch;
  const audio = new AudioTranscriber({
    runner: ytDlp,
    video: videoTool,
    transcribe: new ModelGroupTranscribeClient({
      runner: new RoleStepRunner<TranscribeTransport>({
        handle,
        keyPool,
        alerts,
        clock,
        role: 'transcribe',
        transports: [
          new GoogleTranscribeTransport({ fetch: transcribeFetch, settings }),
          new OpenaiTranscribeTransport({ fetch: transcribeFetch }),
        ],
      }),
      settings,
    }),
    settings,
    clock,
    logger,
  });
  await audio.init();

  // Logged judgment inputs are blanked after the retention period; the rest of each log stays.
  const judgmentLogs = new JudgmentLogRepository(handle);
  const pruneJudgmentInputs = (): void => {
    const days = settings.get().gateway.judgmentInputRetentionDays;
    const now = clock.now();
    const pruned = judgmentLogs.pruneInputs(now - days * DAY_MS, now);
    if (pruned > 0) logger.info({ pruned }, 'Blanked logged judgment inputs past retention');
  };
  // Expired lookups are never read again; the sweep only keeps the table small.
  const urlCache = new UrlCacheRepository(handle);
  const sweepUrlCache = (): void => {
    try {
      const swept = urlCache.sweep(clock.now());
      if (swept > 0) logger.info({ swept }, 'Deleted expired URL cache rows');
    } catch (err) {
      logger.error({ err }, 'Failed to sweep the URL cache');
    }
  };
  const sweepInbox = (): void => {
    try {
      const swept = sweepRawInbox(handle, clock.now());
      if (swept > 0) logger.info({ swept }, 'Deleted old inbox events');
    } catch (err) {
      logger.error({ err }, 'Failed to sweep the inbox');
    }
  };
  let sweepTimer: TimerHandle | null = null;
  const scheduleDailySweep = (): void => {
    sweepTimer = clock.setTimeout(() => {
      try {
        pruneJudgmentInputs();
      } catch (err) {
        logger.error({ err }, 'Failed to blank logged judgment inputs');
      }
      sweepUrlCache();
      sweepInbox();
      scheduleDailySweep();
    }, DAY_MS);
  };
  const sandboxHealth = new SandboxHealthMonitor({
    baseUrl: config.sandboxUrl,
    clock,
    ...(opts.sandboxFetch ? { fetchImpl: opts.sandboxFetch } : {}),
  });
  const sandboxLimits = settings.get().sandbox;
  const sandboxAddress = {
    baseUrl: config.sandboxUrl,
    authToken: config.sandboxToken,
    ...(opts.sandboxFetch ? { fetchImpl: opts.sandboxFetch } : {}),
  };
  const sandboxClientFactory = createSandboxClientFactory({
    ...sandboxAddress,
    bashLimits: {
      defaultTimeoutMs: sandboxLimits.bashDefaultTimeoutSec * 1000,
      maxTimeoutMs: sandboxLimits.bashMaxTimeoutSec * 1000,
      maxOutputBytes: sandboxLimits.bashMaxOutputBytes,
    },
  });

  const searchFetch = opts.searchFetch ?? fetch;
  const search = new ModelGroupSearchClient({
    runner: new RoleStepRunner<SearchTransport>({
      handle,
      keyPool,
      alerts,
      clock,
      role: 'web_search',
      transports: [
        new TavilySearchTransport({ fetch: searchFetch }),
        new ExaSearchTransport({ fetch: searchFetch }),
        new FirecrawlSearchTransport({ fetch: searchFetch }),
        new SearxngSearchTransport({ fetch: searchFetch }),
        new DeepseekSearchTransport({ fetch: searchFetch }),
      ],
      defaultSteps: (modelGroupId) => deepseekSearchSteps(handle, modelGroupId),
    }),
    settings,
  });
  const fetcher = new SafeFetcher({
    resolver: opts.hostResolver ?? new DnsHostResolver(),
    hop: opts.hopClient ?? new NodeHopClient(),
    clock,
  });
  const browser = new SandboxBrowser({
    baseUrl: config.sandboxUrl,
    authToken: config.sandboxToken,
    health: sandboxHealth,
    ...(opts.sandboxFetch ? { fetchImpl: opts.sandboxFetch } : {}),
  });
  const pages = new PageReader({ fetcher, browser, settings, clock, logger });
  openedMedia = new OpenedMedia({
    handle,
    fetcher,
    store: mediaStore,
    pipeline: mediaPipeline,
    describer,
    viewBuilder: messageViews,
    settings,
    clock,
  });
  const openPlace = createPlaceFilesFactory(sandboxAddress);
  const ownerFiles = new OwnerFiles({
    handle,
    openPlace,
    library: openedMedia,
    describer,
    logger,
  });
  const forwardedMedia = new ForwardedMedia({
    handle,
    opened: openedMedia,
    settings,
    clock,
    logger,
  });
  const bilibili = new BilibiliService({
    runner: ytDlp,
    fetcher,
    cache: urlCache,
    audio,
    sessdata,
    settings,
    clock,
    logger,
  });
  const cards = new BiliCardResolver({
    handle,
    runner: ytDlp,
    fetcher,
    cache: urlCache,
    settings,
    clock,
    logger,
  });
  const recoveredCards = cards.recoverPending(clock.now());
  if (recoveredCards.requeued > 0 || recoveredCards.expired > 0) {
    logger.info(recoveredCards, 'Recovered pending Bilibili cards');
  }
  // Its timer starts with the adapters, after the gateway has taken up what fired before.
  const wakeups = new WakeupService({ handle, settings, clock, logger });

  const uploads = new UploadStore({ dir: config.uploadsDir, clock, logger });
  const skills = new SkillLibrary({
    handle,
    dir: config.skillsDir,
    fetch: opts.githubFetch ?? fetch,
    clock,
    logger,
  });
  skills.removeStrays();
  const updates = new UpdateChecker({
    version: VERSION,
    alerts,
    fetch: opts.githubFetch ?? fetch,
    clock,
    logger,
  });
  const sandboxMemory = new SandboxMemoryNotice({ health: sandboxHealth, alerts, clock, logger });
  const updateInstaller = config.updaterToken
    ? new UpdateInstaller({
        token: config.updaterToken,
        fetch: opts.updaterFetch ?? fetch,
        clock,
      })
    : null;
  const sandboxVersion = new SandboxVersionCheck({
    health: sandboxHealth,
    updates,
    installer: updateInstaller,
    alerts,
    clock,
    logger,
  });

  // The session manager sends through the gateway's adapters, and the gateway runs turns through
  // the session manager, so one of them has to look the other up lazily.
  let gateway: Gateway | null = null;
  const sessionManager = new EntitySessionManager({
    handle,
    keyPool,
    settings,
    logger,
    sessionsDir: config.sessionsDir,
    skills,
    sandbox: { clientFactory: sandboxClientFactory, health: sandboxHealth },
    getAdapter: (accountId) => gateway?.getAdapter(accountId),
    sendPrep,
    files: mediaFiles,
    describer,
    openedMedia,
    forwardedMedia,
    compactionHandler: new ChatCompactionHandler(),
    oneShot,
    memoryHook: memory,
    memoryTools: memory.recall,
    preSend: new PreSendJudge(judgment),
    external: {
      search,
      pages,
      xPosts: new XPostReader({ fetcher, settings, clock }),
      douyin: {
        posts: new DouyinPostReader({ fetcher, settings, clock }),
        chapters: new DouyinChapterReader({ browser, clock, logger }),
      },
      bilibili,
      audio,
      wakeups: { service: wakeups, repo: wakeups.repo },
    },
    clock,
    ...(opts.extraProviderRegistrations
      ? { extraProviderRegistrations: opts.extraProviderRegistrations }
      : {}),
  });
  const turnMedia = new TurnMediaGate({
    handle,
    describer,
    downloads: media,
    settings,
    clock,
    viewBuilder: messageViews,
  });
  // Before the describer's recovery reads the rows: an update a crashed turn had claimed counts
  // as delivered.
  const recoveredUpdates = turnMedia.recover();
  if (recoveredUpdates.claimed > 0 || recoveredUpdates.stale > 0) {
    logger.info(recoveredUpdates, 'Dropped delivered and stale pending media updates');
  }
  const gw = new Gateway({
    handle,
    runner: sessionManager,
    media,
    turnMedia,
    cards,
    wakeups: wakeups.repo,
    settings,
    logger,
    clock,
    judgment,
    memory,
    forwarded: forwardedMedia,
  });
  gateway = gw;
  wakeups.attach(gw);

  const buildAdapter = (accountId: string): PlatformAdapter => {
    const row = handle.db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    if (!row) throw new Error(`Account ${accountId} not found`);
    if (row.platform !== 'qq_official') {
      throw new Error(`Account ${accountId} uses platform ${row.platform}, which has no adapter`);
    }
    const credentials = readAccountCredentials(cipher, row.credentialsEnc);
    return new QqOfficialAdapter({
      accountId: row.id,
      credentials,
      handle,
      settings,
      mediaStore,
      logger,
      // Synchronous: the adapter marks its inbox row processed or failed from the result.
      onInboundMessage: (event) => {
        gw.receive(event);
      },
      onReceiveScope: (notice) => gw.noteReceiveScope(row.id, notice),
      clock,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.webSocketFactory ? { webSocketFactory: opts.webSocketFactory } : {}),
    });
  };

  const startRegistered = async (adapter: PlatformAdapter): Promise<void> => {
    try {
      await adapter.start();
    } catch (err) {
      // A stopped adapter must not stay reachable for sends.
      if (gw.getAdapter(adapter.accountId) === adapter) gw.unregisterAdapter(adapter.accountId);
      throw err;
    }
  };

  const stopAccount = async (accountId: string): Promise<void> => {
    const existing = gw.getAdapter(accountId);
    gw.unregisterAdapter(accountId);
    if (existing) {
      await existing.stop();
    } else {
      handle.db
        .update(accounts)
        .set({ status: 'stopped', lastError: null, updatedAt: clock.now() })
        .where(eq(accounts.id, accountId))
        .run();
    }
  };

  const startAccount = async (accountId: string): Promise<void> => {
    const adapter = buildAdapter(accountId);
    const existing = gw.getAdapter(accountId);
    if (existing) await existing.stop({ preserveStatus: true });
    gw.registerAdapter(adapter);
    await startRegistered(adapter);
  };

  // Not async: a failure before the adapters start must reach the caller synchronously, while
  // the returned promise only tracks the network part.
  const startAutoAccounts = (): Promise<void> => {
    const adapters: PlatformAdapter[] = [];
    for (const row of handle.db.select().from(accounts).all()) {
      if (row.platform !== 'qq_official') continue;
      // 'stopped' is an account never connected, or one the owner stopped. 'error' is what a lost
      // connection leaves, and that account is meant to come back.
      if (row.status === 'stopped') continue;
      try {
        const adapter = buildAdapter(row.id);
        gw.registerAdapter(adapter);
        adapters.push(adapter);
      } catch (err) {
        logger.error({ err, accountId: row.id }, 'Failed to set up a QQ account');
        // The stored status would otherwise still claim a connection that never started.
        handle.db
          .update(accounts)
          .set({
            status: 'error',
            lastError: errorText(err),
            updatedAt: clock.now(),
          })
          .where(eq(accounts.id, row.id))
          .run();
      }
    }
    // Wakeups first: the overdue rows are fired before the gateway takes up the fired ones.
    wakeups.recoverOnStart();
    gw.recoverOnStart();
    memory.start();
    wakeups.start();
    return Promise.allSettled(adapters.map((a) => startRegistered(a))).then((results) => {
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          logger.error(
            { err: result.reason, accountId: adapters[i]?.accountId },
            'Failed to auto-start a QQ account',
          );
        }
      });
    });
  };

  const stop = async (): Promise<void> => {
    sweepTimer?.cancel();
    sweepTimer = null;
    updates.stop();
    sandboxMemory.stop();
    sandboxVersion.stop();
    wakeups.stop();
    await memory.stop();
    await gw.stop();
    const running = handle.db
      .select({ id: accounts.id })
      .from(accounts)
      .all()
      .map((r) => gw.getAdapter(r.id))
      .filter((a): a is PlatformAdapter => a !== undefined);
    // Keep the stored status, so the next start reconnects the same accounts.
    await Promise.allSettled(running.map((a) => a.stop({ preserveStatus: true })));
    for (const a of running) gw.unregisterAdapter(a.accountId);
    await sessionManager.disposeAll();
    await uploads.stop();
    await cards.stop();
    await forwardedMedia.stop();
    await describer.stop();
    await transcoder.stop();
    await media.stop();
    await mediaAnalyzer.stop();
    await mediaFiles.stop();
    await mediaCache.stop();
  };

  // Last, so a startup failure above leaves no timer or background work behind.
  pruneJudgmentInputs();
  sweepUrlCache();
  sweepInbox();
  scheduleDailySweep();
  const requeueTranscodes = (): void => {
    try {
      const queued = transcoder.recover();
      if (queued > 0) logger.info({ queued }, 'Queued video transcodes');
    } catch (err) {
      logger.error({ err }, 'Failed to queue video transcodes');
    }
  };
  const requeueDescriptions = (): void => {
    try {
      const described = describer.recover(clock.now());
      if (described.requeued > 0) logger.info(described, 'Queued media descriptions');
    } catch (err) {
      logger.error({ err }, 'Failed to queue media descriptions');
    }
  };
  // Videos that arrived while ffmpeg was missing are analysed one at a time in the background;
  // stop() waits for the current one. The describer skips a video until it is analysed, so the
  // videos analysed here get their transcodes and descriptions queued afterwards.
  void mediaAnalyzer.recoverVideos().then(
    (analysed) => {
      if (analysed > 0) logger.info({ analysed }, 'Analysed stored videos');
      requeueTranscodes();
      if (analysed > 0) requeueDescriptions();
    },
    (err: unknown) => {
      logger.error({ err }, 'Failed to analyse stored videos');
    },
  );
  requeueTranscodes();
  requeueDescriptions();
  mediaCache.requestSweep();

  const catalog = new ProviderCatalog({
    handle,
    cipher,
    prices: new PriceList({ clock, ...(opts.priceFetch ? { fetchImpl: opts.priceFetch } : {}) }),
    alerts,
    onChanged: (providerId) => invalidateProvider(handle, sessionManager, providerId),
    clock,
    logger,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.discoverModels ? { discover: opts.discoverModels } : {}),
  });

  return {
    startedAt,
    settings,
    messageViews,
    mediaStore,
    mediaFiles,
    mediaAnalyzer,
    mediaCache,
    videoTool,
    transcoder,
    describer,
    media,
    sendPrep,
    uploads,
    keyPool,
    fetcher,
    sessdata,
    ytDlp,
    wakeups,
    skills,
    updates,
    updateInstaller,
    decisionClient,
    judgment,
    sandboxHealth,
    sandboxMemory,
    sandboxVersion,
    openPlace,
    ownerFiles,
    memory,
    sessionManager,
    catalog,
    gateway: gw,
    startAccount,
    stopAccount,
    startAutoAccounts,
    stop,
  };
}
