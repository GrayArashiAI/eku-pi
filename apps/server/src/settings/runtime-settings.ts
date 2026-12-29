import {
  type AppSettings,
  DEFAULT_APP_SETTINGS,
  HABIT_WINDOW,
  INLINE_UPLOAD_MAX_BYTES,
  isValidTimeZone,
  MEMORY_ENTRY_MAX_CHARS,
} from '@eku-pi/shared';

/**
 * The numbers nobody tunes, in the sections of the settings they are read beside. The owner's
 * settings page shows none of them.
 */
export const FIXED_SETTINGS = {
  gateway: {
    /** Retry delay after a turn that could not start; below the lowest triggerMaxAgeSec. */
    notStartedRetrySec: 30,
    /**
     * Limit of one attempt at a turn, external tool time not counted. It ends the turn without
     * blaming a step; one model request has the step's own timeout.
     */
    turnTimeoutSec: 600,
    /** Messages arriving within this time of the first one share one on_message request. */
    judgmentMergeWindowMs: 2000,
    /** A larger window is sent as consecutive requests of the oldest messages. */
    judgmentMaxMessagesPerRequest: 20,
    /** How long a judgment waits for the images of the judged messages. */
    judgmentMediaWaitMs: 10_000,
    /** Limit of each attempt of a decision request. */
    decisionTimeoutMs: 10_000,
    /**
     * A group whose @ message gets no plain copy within this time is flagged at-only; 0 turns
     * the detection off.
     */
    atOnlyDetectSec: 60,
    /** The logged judgment input is blanked after this many days. */
    judgmentInputRetentionDays: 90,
    /** How many of her last messages the turn note's habit lines are read from. */
    habitWindow: HABIT_WINDOW,
  },
  media: {
    downloadConcurrency: 3,
    downloadTimeoutSec: 60,
    /** Larger attachments are not downloaded. */
    maxDownloadBytes: 50_000_000,
    /** How long a turn waits for pending downloads of the rows it delivers. */
    ingestWaitMs: 5000,
    /**
     * A failed download is retried once only for messages younger than this. QQ's download
     * addresses stop working after about an hour.
     */
    downloadRetryMaxAgeSec: 3000,
    /** Pending downloads younger than this are requeued at startup; older ones expire. */
    pendingRequeueMaxAgeSec: 3600,
    inlineUploadMaxBytes: INLINE_UPLOAD_MAX_BYTES,
    /** Larger videos and files cannot be sent. Those over inlineUploadMaxBytes go in parts. */
    uploadMaxBytes: 50_000_000,
    /** Subtracted from the file_info TTL QQ returns, so an entry is not used at the last second. */
    fileInfoSafetyMarginSec: 60,
    /** Memory a multi-frame decode may take (width × frame height × 4 × frames). */
    decodeBudgetBytes: 83_886_080,
    /** Size limit of a still picture, or of an animation's first frame, in megapixels. */
    stillMaxMegapixels: 100,
    imageProcessTimeoutSec: 10,
    /** A received animated WebP that takes longer to convert to a GIF is kept as it is. */
    webpConvertTimeoutSec: 30,
    /** Long side of the still pictures the main and judgment models see. */
    viewImageLongSide: 1536,
    /** Picture text past this length is cut wherever chat is rendered for a model. */
    maxOcrChars: 1000,
    /** Frames sampled from an animation for its video and contact sheet. */
    animFrames: 12,
    /** An animation with fewer frames is treated as a still picture. */
    animMinFrames: 3,
    animFrameLongSide: 1024,
    /** JPEG quality of every generated picture: animation frames, contact sheets, view images. */
    jpegQuality: 85,
    animSheetCellLongSide: 384,
    /** Longer videos are not described. */
    videoMaxDurationSec: 180,
    videoProbeTimeoutSec: 15,
    videoCacheShortSide: 360,
    videoCrf: 30,
    videoAudioKbps: 48,
    videoTranscodeTimeoutSec: 300,
    videoTranscodeConcurrency: 1,
    /** Videos up to this length are sampled at videoShortFps, longer ones at videoFps. */
    videoShortMaxSec: 20,
    videoShortFps: 2,
    videoFps: 1,
    /** The contact sheet of a video, for models that take still pictures only. */
    videoSheetAcross: 4,
    videoSheetDown: 3,
    videoSheetCellLongSide: 512,
    videoSheetTimeoutSec: 60,
    describeConcurrency: 2,
    /** Larger originals go to the describer as a smaller rendition. */
    describeInlineMaxBytes: 14_000_000,
    /** Long side of a still picture sent to the describer when the original cannot go. */
    describeImageLongSide: 2048,
    describeImageTimeoutMs: 30_000,
    describeVideoTimeoutMs: 90_000,
    /** A failed description is retried when the item is seen again after this long. */
    describeFailedRetrySec: 21_600,
    /** Undescribed items younger than this are queued again at startup. */
    describeRecoverMaxAgeSec: 3600,
    /** How long a reply waits for the descriptions of the messages it answers. */
    replyDescribeWaitMs: 20_000,
    /** One deadline for everything an inspect_media call asks of the describer. */
    inspectTimeoutMs: 60_000,
    /** Most pictures attached to a turn's own message in auto vision mode. */
    autoVisionMaxImages: 4,
    /** A description arriving later than this after its turn is not delivered to the session. */
    pendingUpdateMaxAgeSec: 3600,
    /** Thresholds of sticker recognition and description reuse alike. */
    visualMatchMaxBits: 4,
    visualMatchMaxRgbDelta: 16,
    /** Pictures whose first frame is flatter than this never match by appearance. */
    visualMatchMinStdev: 4,
    gifCompressMaxFps: 15,
    gifCompressMaxLongSide: 480,
    gifCompressMinLongSide: 200,
    /** Long side factor from one rung of the compression ladder to the next. */
    gifCompressStepRatio: 0.8,
    gifCompressTimeoutSec: 30,
  },
  qq: {
    /** QQ's own limits: how long, and how many times, one message can be replied to. */
    passiveReplyTtlSec: 3600,
    passiveReplyMaxGroup: 5,
    passiveReplyMaxDm: 4,
    groupInfoCacheSec: 1800,
    groupInfoRetrySec: 300,
    /** Cache time for a group-info request refused because the bot is not whitelisted. */
    groupInfoDeniedCacheSec: 86_400,
    /** Group announcements one group_info call shows, newest first. */
    announcementCount: 5,
    /** Longest text of one announcement, in characters. */
    announcementMaxChars: 1000,
    /** Pictures and videos of a forwarded record one open_forward call opens. */
    forwardFileCount: 9,
    /** Length of the part of a record one call shows, in characters, before its files. */
    forwardPageChars: 4000,
    /** Limit on one QQ REST request, body included, so an unanswered request cannot hang. */
    requestTimeoutSec: 30,
  },
  sandbox: {
    bashDefaultTimeoutSec: 30,
    bashMaxTimeoutSec: 120,
    bashMaxOutputBytes: 65_536,
  },
  memory: {
    /** Limit of each attempt of an extraction request. */
    extractRequestTimeoutSec: 600,
    /** The same for cap merges and chat summaries, which are as large as an extraction. */
    compactRequestTimeoutSec: 600,
    /** One deadline for a whole recall_memory call. */
    recallTimeoutSec: 30,
    /** Wait after a failed extraction request before the span is tried again. */
    retryDelaySec: 600,
    /** Failed requests on one batch, each repeatable for that input, before it is skipped. */
    maxFailuresPerBatch: 3,
    /** Batches one run processes before its book goes to the back of the queue. */
    maxBatchesPerRun: 3,
    /** Books extracted at the same time. */
    runConcurrency: 1,
    forgetSweepIntervalMin: 60,
    /**
     * Rows older than this when a chat is connected are skipped instead of extracted; 0 extracts
     * every row.
     */
    extractMaxAgeDays: 30,
    entryMaxChars: MEMORY_ENTRY_MAX_CHARS,
  },
  webSearch: {
    resultCount: 5,
    snippetMaxChars: 300,
    /** Limit of each attempt. */
    timeoutSec: 20,
  },
  fetchUrl: {
    /** One limit for every hop and the body. */
    timeoutSec: 15,
    /** Decoded bytes of a page, which is cut there. */
    maxBytes: 2_000_000,
    /** Bytes of an opened picture; a larger one fails. */
    pictureMaxBytes: 20_000_000,
    /** The same for an opened video, which has media.downloadTimeoutSec to arrive. */
    videoMaxBytes: 50_000_000,
    maxRedirects: 5,
    /** Characters of page text one fetch_url result shows. */
    pageChars: 8000,
    /** Pictures of the page listed after its first slice of text; 0 lists none. */
    pagePictures: 5,
    allowedPorts: [80, 443],
    cacheSec: 600,
    /** Pages kept in memory. */
    cacheEntries: 20,
    userAgent: 'Mozilla/5.0 (compatible; eku-pi fetch_url)',
    /** Readability's text is used only when it has at least this many characters. */
    readabilityMinChars: 200,
    /**
     * Readability runs only on a page within both limits, since its time grows far faster than
     * the page; a larger or deeper page gives its whole text.
     */
    readabilityMaxElements: 20_000,
    readabilityMaxDepth: 40,
  },
  bilibili: {
    runTimeoutSec: 60,
    /** Separately for the audio download and for its compression. */
    audioTimeoutSec: 120,
    maxConcurrentRuns: 1,
    /** yt-dlp's --sleep-requests. */
    sleepRequestsSec: 0.5,
    searchResults: 5,
    subtitleMaxChars: 15_000,
    descriptionMaxChars: 500,
    metaCacheSec: 600,
    /** Subtitles and transcripts alike. */
    subtitleCacheHours: 24,
    shortLinkCacheDays: 30,
    /** Pause after Bilibili refused a request: of searches after a search, else of every run. */
    blockedCooldownSec: 600,
    transcribeMaxDurationSec: 900,
    /** Limit of each attempt. */
    transcribeTimeoutSec: 120,
    transcribeMaxOutputTokens: 16_384,
    /** Raw bytes of the compressed audio sent to the transcriber. */
    transcribeAudioMaxBytes: 14_000_000,
    /** A transcript line containing any of these is dropped (credits Whisper writes over silence). */
    transcribeDropLines: [
      '字幕by索兰娅',
      '字幕由Amara.org社区提供',
      '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目',
    ],
    audioMaxBytes: 100_000_000,
    audioBitrateKbps: 24,
    outputMaxBytes: 33_554_432,
    stderrMaxBytes: 1_048_576,
    /** dHash bits between a card's preview and a candidate's cover. */
    cardCoverMaxDistance: 10,
    cardCacheHours: 24,
    /** How long a turn waits for the cards among its rows to resolve. */
    cardWaitMs: 10_000,
    cardPreviewMaxBytes: 5_000_000,
    /** Pending cards younger than this are resolved after a restart; older ones fail. */
    cardRecoverMaxAgeSec: 3600,
  },
  externalTools: {
    /**
     * Time a turn may spend in web search, fetch_url and the Bilibili tools together; it does
     * not count against the reply timeout.
     */
    turnBudgetSec: 600,
  },
  wakeup: {
    maxHorizonDays: 365,
    minLeadSec: 60,
    promptMaxChars: 300,
    /**
     * Wakeups whose turn cannot start are retried after gateway.notStartedRetrySec, then after
     * twice as long each time, up to this. They are never given up for being late.
     */
    retryMaxSec: 1800,
    /** A wakeup delivered this late says how late in its element. */
    lateNoteSec: 120,
    /** Wakeups that ended this recently appear in her list. */
    listRecentHours: 24,
  },
  importExport: {
    maxJsonBytes: 1_000_000,
    maxZipBytes: 300_000_000,
    maxZipEntries: 1000,
    maxStickerBytes: 20_000_000,
    /** What the sandbox reads unless it is told otherwise; a larger file could not be sent. */
    maxWorkspaceFileBytes: 20_000_000,
    /** Declared uncompressed size of a whole sticker-pack archive. */
    maxUnpackedBytes: 300_000_000,
  },
};

type FixedSettings = typeof FIXED_SETTINGS;

/** What the server reads: the owner's settings with the fixed numbers beside them. */
export type RuntimeSettings = Omit<FixedSettings, 'gateway' | 'media'> & {
  /** The owner's time zone, or the system's when the owner set none. */
  timeZone: string;
  gateway: AppSettings['gateway'] & FixedSettings['gateway'];
  media: AppSettings['media'] & FixedSettings['media'];
  transcript: AppSettings['transcript'];
};

/** The zone of TZ or of the machine; UTC when neither names one. */
export function systemTimeZone(): string {
  // On Linux this is undefined when TZ names no zone, whatever its type says.
  const zone: string | undefined = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone !== undefined && isValidTimeZone(zone) ? zone : 'UTC';
}

export function runtimeSettings(app: AppSettings): RuntimeSettings {
  return {
    ...FIXED_SETTINGS,
    timeZone: app.timeZone ?? systemTimeZone(),
    gateway: { ...FIXED_SETTINGS.gateway, ...app.gateway },
    media: { ...FIXED_SETTINGS.media, ...app.media },
    transcript: app.transcript,
  };
}

export const DEFAULT_SETTINGS: RuntimeSettings = runtimeSettings(DEFAULT_APP_SETTINGS);
