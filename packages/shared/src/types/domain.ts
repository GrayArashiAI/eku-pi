import type { MemoryCategory } from './memory.js';

export type ProviderKind =
  'google' | 'openai_compat' | 'typesafe' | 'tavily' | 'exa' | 'firecrawl' | 'searxng';
export type SecretSource = 'inline' | 'env' | 'none';
export type ModelCategory = 'llm' | 'decision' | 'transcribe' | 'search' | 'other';
export type VisionMode = 'disabled' | 'on_demand' | 'auto_current_turn';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type ModelRole =
  | 'main'
  | 'media_describe'
  | 'decision'
  | 'web_search'
  | 'memory_extract'
  | 'memory_recall'
  | 'transcribe'
  | 'compaction_summary';

export interface ModelFallbackStep {
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  visionMode?: VisionMode;
  /** Of the chat requests of 'main'; left out, the service's default holds. */
  temperature?: number;
}

/**
 * Which step a role's next call starts on after a failure. fallback: the first one again, once
 * its cooldown is over. rotate: the one that took over, until that one fails too.
 */
export type ModelFallbackMode = 'fallback' | 'rotate';

/** Her folder in the sandbox: files adds reading, writing and sending, commands a shell as well. */
export type WorkspaceAccess = 'off' | 'files' | 'commands';
export type JudgmentImageMode = 'text_description' | 'raw_image';

/** What a model group sets besides the models of each role. */
export interface ModelGroupOptions {
  /** Levels the pre_reply judgment may pick for a turn; fewer than two turn the choice off. */
  thinkingChoiceLevels: ThinkingLevel[];
  /** Lowest thinking level of a turn the lookup question marked; null sets no floor. */
  lookupThinkingFloor: ThinkingLevel | null;
  /** How the pictures of judged messages reach the decision model. */
  judgmentImageMode: JudgmentImageMode;
}

/** A member came into a group, or left it. */
export type MemberEvent = 'join' | 'leave';

export interface PersonaCapabilities {
  workspace: WorkspaceAccess;
  webSearchEnabled: boolean;
  fetchUrlEnabled: boolean;
  bilibiliEnabled: boolean;
  /** x_post: reads a post on X. */
  xPostEnabled: boolean;
  /** douyin_post: reads a video or picture post on Douyin. */
  douyinEnabled: boolean;
  /** group_info: the group's profile, its announcements and its members' avatars. */
  groupInfoEnabled: boolean;
  wakeupEnabled: boolean;
  memoryEnabled: boolean;
  mediaInspectEnabled: boolean;
  preSendInjectionCheck: boolean;
  allowReplyQuote: boolean;
  /** send_message may @ members; only groups, and only accounts with Markdown on, can. */
  allowMention: boolean;
  /** send_message may share a Bilibili video or a web page as a card with its title and cover. */
  allowLinkCard: boolean;
  /** unsend_message: she may take back a message she just sent. */
  allowUnsend: boolean;
  /** Members coming into her groups are put into the chat record. */
  joinNotices: boolean;
  /** The same for members leaving. */
  leaveNotices: boolean;
  /** A placeholder stands in the system prompt where pi would name the model. */
  hideModelName: boolean;
  splitMessages: boolean;
  /**
   * The turn note names an opening or ending used this many times in her last HABIT_WINDOW
   * messages; 0 names none.
   */
  habitRepeats: number;
  /** A median length of those messages past this many characters is noted; 0 turns it off. */
  habitLongChars: number;
}

/** Every number of the judgment; judgment records keep them all. */
export interface PersonaJudgmentConfig {
  wakeThreshold: number;
  addresseeCandidates: number;
  addresseeMarkThreshold: number;
  addresseeOthersThreshold: number;
  doneThreshold: number;
  waitMinSec: number;
  waitMaxSec: number;
  notDoneWaitCadences: number;
  followSplitterWaitCadences: number;
  cadenceFloorSec: number;
  cadenceDefaultSec: number;
  cadenceMinSamples: number;
  followThreshold: number;
  chimeThreshold: number;
  chimeStillThreshold: number;
  chimeWithinMessages: number;
  chimeMaxWaitSec: number;
  chimePauseCadences: number;
  chimePauseSpread: number;
  lookupThreshold: number;
  recallThreshold: number;
  /** At or above it her own messages already answered a message, and she does not reply to it. */
  coveredThreshold: number;
  /** Her messages sent up to this long before a message count as possibly answering it. */
  coveredWindowSec: number;
  preSendRetractedThreshold: number;
  preSendAnsweredThreshold: number;
  preSendReviseThreshold: number;
  preSendInjectionThreshold: number;
  preSendMaxRevisions: number;
  paceMemorySteps: number;
  paceSilenceStepSec: number;
  pacePauseMaxSec: number;
  normalPauseWindowGaps: number;
  normalPauseMinGaps: number;
  normalPauseDefaultSec: number;
  normalPauseQuantileZ: number;
  paceAlone: number;
  paceCrowd: number;
  paceGrowth: number;
  paceStepLogit: number;
  paceCap: number;
  inConversationWindowMessages: number;
  inConversationWindowSec: number;
  inputContextMessages: number;
  inputTruncateChars: number;
}

/** The numbers of the judgment an owner sets; the others are constants. */
export type PersonaJudgmentSettings = Pick<
  PersonaJudgmentConfig,
  | 'wakeThreshold'
  | 'followThreshold'
  | 'chimeThreshold'
  | 'paceCrowd'
  | 'waitMinSec'
  | 'waitMaxSec'
  | 'chimeMaxWaitSec'
  | 'coveredThreshold'
  | 'lookupThreshold'
  | 'recallThreshold'
>;

/** What an owner sets of the long-term memory; the other numbers are constants. */
export interface PersonaMemorySettings {
  maxEntriesPerNotebook: number;
  extractDecisionGate: number;
  /** Days until an entry nobody brings up again is forgotten. */
  forgetAfterDays: Record<MemoryCategory, number>;
}

/** Every number of the memory, the settings among them. */
export interface PersonaMemoryConfig {
  /** The newest rows of a view stay unextracted while they can still be in her context. */
  keepRecentUnextracted: number;
  /** Undelivered rows above the cursor that release a span without a context exit. */
  backlogMessages: number;
  extractBatchSize: number;
  extractContextBefore: number;
  extractContextAfter: number;
  /** Every message shown to the extraction model and the gate is cut at this length. */
  extractMaxCharsPerMessage: number;
  extractDecisionGate: number;
  maxEntriesPerNotebook: number;
  /** A book over the cap is merged and trimmed down to cap × this ratio. */
  compactTargetRatio: number;
  forgetClarityThreshold: number;
  reviewFactorMention: number;
  reviewFactorRecall: number;
  /** Of a new entry; each review lengthens an entry's own. Derived from forgetAfterDays. */
  halfLifeDays: Record<MemoryCategory, number>;
  /** Senders and mentioned users of this many newest rows count as present. */
  presentWindowMessages: number;
  proactiveRecallCandidates: number;
  /** Shared topic terms a group-wide or absent-person entry needs to become a candidate. */
  proactiveRecallTopicMinShared: number;
  proactiveRecallMaxItems: number;
  /** Most people the turn note lists as known. */
  noteKnownPeopleMax: number;
  recallToolMaxItems: number;
  /** Newest rows the recall model reads with the query. */
  recallToolContextMessages: number;
}

export type ChatType = 'group' | 'dm';
export type MemberRole = 'owner' | 'admin' | 'member';
/** Why a turn started; 'owner': the owner wrote to her outside the chat. */
export type TriggerType = 'addressed' | 'follow' | 'chime' | 'wakeup' | 'owner';
export type AlertSeverity = 'info' | 'warn' | 'error';

/**
 * scheduled → fired when its time comes → delivered once a turn shows it to her. cancelled and
 * missed end a row that was never delivered.
 */
export type WakeupStatus = 'scheduled' | 'fired' | 'delivered' | 'cancelled' | 'missed';
export type WakeupCreator = 'agent' | 'owner';
export type WakeupStatusReason =
  | 'cancelled_by_agent'
  | 'cancelled_by_owner'
  | 'missed_entity_disabled'
  | 'missed_turn_failed'
  | 'missed_capability_off';

/** Resolution of a mini-program card to the video it shares; pending until the resolver ran. */
export type CardStatus = 'pending' | 'resolved' | 'unresolved' | 'failed' | 'skipped';

/** Upper bound of the derived per-model output limit; the owner can set any value per model. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

export interface CompactionPolicy {
  reserveTokens: number;
  keepRecentTokens: number;
}

// The caps mirror pi's DEFAULT_COMPACTION_SETTINGS (pi-coding-agent dist/core/compaction).
export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
};

/**
 * Where a derived policy compacts at the latest. Every request sends the whole context, so the
 * end of a very large window would be far too expensive to wait for.
 */
export const MAX_DERIVED_CONTEXT_TOKENS = 200_000;

/**
 * Policy used when none is stored: pi's defaults, bounded to a quarter of the window each, with
 * the reserve raised where the window goes far beyond MAX_DERIVED_CONTEXT_TOKENS.
 */
export function deriveCompactionPolicy(contextWindow: number): CompactionPolicy {
  const quarter = Math.floor(contextWindow / 4);
  return {
    reserveTokens: Math.max(
      Math.min(DEFAULT_COMPACTION_POLICY.reserveTokens, quarter),
      contextWindow - MAX_DERIVED_CONTEXT_TOKENS,
    ),
    keepRecentTokens: Math.min(DEFAULT_COMPACTION_POLICY.keepRecentTokens, quarter),
  };
}

/** Stored policy when set, otherwise deriveCompactionPolicy(contextWindow). */
export function effectiveCompactionPolicy(
  contextWindow: number,
  stored: CompactionPolicy | null,
): CompactionPolicy {
  return stored ?? deriveCompactionPolicy(contextWindow);
}

/** Half the window at most, so a small-window model never starts with an invalid limit. */
export function defaultMaxOutputTokens(contextWindow: number): number {
  return Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(contextWindow / 2));
}

export interface ModelPricing {
  inputPerMillionUsd?: number;
  cachedInputPerMillionUsd?: number;
  outputPerMillionUsd?: number;
}

export const DEFAULT_PERSONA_CAPABILITIES: PersonaCapabilities = {
  workspace: 'files',
  webSearchEnabled: true,
  fetchUrlEnabled: true,
  bilibiliEnabled: true,
  xPostEnabled: true,
  douyinEnabled: true,
  groupInfoEnabled: true,
  wakeupEnabled: true,
  memoryEnabled: true,
  mediaInspectEnabled: true,
  preSendInjectionCheck: true,
  allowReplyQuote: false,
  allowMention: true,
  allowLinkCard: true,
  allowUnsend: true,
  joinNotices: true,
  leaveNotices: false,
  hideModelName: true,
  splitMessages: true,
  habitRepeats: 4,
  habitLongChars: 40,
};

export const DEFAULT_MODEL_GROUP_OPTIONS: ModelGroupOptions = {
  thinkingChoiceLevels: [],
  lookupThinkingFloor: 'high',
  judgmentImageMode: 'text_description',
};

/** Talking with one other person she may say this share of what she may in a crowd (paceCrowd). */
export const PACE_ALONE_RATIO = 5 / 12;

export const DEFAULT_PERSONA_JUDGMENT_CONFIG: PersonaJudgmentConfig = {
  wakeThreshold: 0.8,
  addresseeCandidates: 4,
  addresseeMarkThreshold: 0.5,
  addresseeOthersThreshold: 0.7,
  doneThreshold: 0.5,
  waitMinSec: 2,
  waitMaxSec: 20,
  notDoneWaitCadences: 1.5,
  followSplitterWaitCadences: 2,
  cadenceFloorSec: 3,
  cadenceDefaultSec: 10,
  cadenceMinSamples: 3,
  followThreshold: 0.5,
  chimeThreshold: 0.65,
  chimeStillThreshold: 0.4,
  chimeWithinMessages: 6,
  chimeMaxWaitSec: 120,
  chimePauseCadences: 2,
  chimePauseSpread: 0.9,
  lookupThreshold: 0.7,
  recallThreshold: 0.8,
  coveredThreshold: 0.8,
  coveredWindowSec: 60,
  preSendRetractedThreshold: 0.8,
  preSendAnsweredThreshold: 0.8,
  preSendReviseThreshold: 0.75,
  preSendInjectionThreshold: 0.85,
  preSendMaxRevisions: 1,
  paceMemorySteps: 50,
  paceSilenceStepSec: 60,
  pacePauseMaxSec: 1800,
  normalPauseWindowGaps: 20,
  normalPauseMinGaps: 10,
  normalPauseDefaultSec: 600,
  normalPauseQuantileZ: 1.645,
  paceAlone: 0.5,
  paceCrowd: 1.2,
  paceGrowth: 8,
  paceStepLogit: 1.6,
  paceCap: 0.9,
  inConversationWindowMessages: 10,
  inConversationWindowSec: 1800,
  inputContextMessages: 10,
  inputTruncateChars: 150,
};

export const DEFAULT_PERSONA_JUDGMENT_SETTINGS: PersonaJudgmentSettings = {
  wakeThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.wakeThreshold,
  followThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.followThreshold,
  chimeThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.chimeThreshold,
  paceCrowd: DEFAULT_PERSONA_JUDGMENT_CONFIG.paceCrowd,
  waitMinSec: DEFAULT_PERSONA_JUDGMENT_CONFIG.waitMinSec,
  waitMaxSec: DEFAULT_PERSONA_JUDGMENT_CONFIG.waitMaxSec,
  chimeMaxWaitSec: DEFAULT_PERSONA_JUDGMENT_CONFIG.chimeMaxWaitSec,
  coveredThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.coveredThreshold,
  lookupThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.lookupThreshold,
  recallThreshold: DEFAULT_PERSONA_JUDGMENT_CONFIG.recallThreshold,
};

export const DEFAULT_PERSONA_MEMORY_SETTINGS: PersonaMemorySettings = {
  maxEntriesPerNotebook: 300,
  extractDecisionGate: 0.4,
  forgetAfterDays: {
    personal: 210,
    group_meme: 140,
    bot_directive: 140,
    ephemeral_event: 16,
    news: 5,
  },
};

/** An entry below this clarity is forgotten. */
const FORGET_CLARITY = 0.2;

function halfLivesOf(forgetAfterDays: PersonaMemorySettings['forgetAfterDays']) {
  const halfLives = Math.log2(1 / FORGET_CLARITY);
  return {
    personal: forgetAfterDays.personal / halfLives,
    group_meme: forgetAfterDays.group_meme / halfLives,
    bot_directive: forgetAfterDays.bot_directive / halfLives,
    ephemeral_event: forgetAfterDays.ephemeral_event / halfLives,
    news: forgetAfterDays.news / halfLives,
  };
}

/** The whole memory config of a character with these settings. */
export function memoryConfigOf(settings: PersonaMemorySettings): PersonaMemoryConfig {
  return {
    ...MEMORY_CONSTANTS,
    maxEntriesPerNotebook: settings.maxEntriesPerNotebook,
    extractDecisionGate: settings.extractDecisionGate,
    halfLifeDays: halfLivesOf(settings.forgetAfterDays),
  };
}

const MEMORY_CONSTANTS: Omit<
  PersonaMemoryConfig,
  'maxEntriesPerNotebook' | 'extractDecisionGate' | 'halfLifeDays'
> = {
  keepRecentUnextracted: 50,
  backlogMessages: 200,
  extractBatchSize: 100,
  extractContextBefore: 30,
  extractContextAfter: 50,
  extractMaxCharsPerMessage: 1000,
  compactTargetRatio: 5 / 6,
  forgetClarityThreshold: FORGET_CLARITY,
  reviewFactorMention: 3,
  reviewFactorRecall: 1,
  presentWindowMessages: 20,
  proactiveRecallCandidates: 60,
  proactiveRecallTopicMinShared: 2,
  proactiveRecallMaxItems: 3,
  noteKnownPeopleMax: 8,
  recallToolMaxItems: 5,
  recallToolContextMessages: 8,
};

export const DEFAULT_PERSONA_MEMORY_CONFIG: PersonaMemoryConfig = memoryConfigOf(
  DEFAULT_PERSONA_MEMORY_SETTINGS,
);

export type MediaKind = 'image' | 'gif' | 'video' | 'audio' | 'file';
export type AttachmentKind = MediaKind | 'mall_face' | 'card' | 'sticker';
export type AttachmentStatus = 'pending' | 'ok' | 'failed' | 'too_large' | 'expired' | 'skipped';
export type TriggerKind = 'dm' | 'at' | 'reply' | 'alias';

/** The describer's classification of a picture. */
export type VisualKind = 'screenshot' | 'photo' | 'sticker' | 'meme' | 'other';
export const VISUAL_KIND_LABELS: Record<VisualKind, string> = {
  screenshot: '截图',
  photo: '照片',
  sticker: '表情包',
  meme: '梗图',
  other: '其他',
};
export type DescribeStatus = 'none' | 'ok' | 'failed' | 'unsupported';
export type DescribeDemand = 'reply' | 'judgment' | 'background' | 'inspect';
export type MediaClass = 'picture' | 'video';
/** What a describe request carries. A sheet is a still picture that holds frames of the media. */
export type DescribeInputForm = 'image' | 'animation' | 'video' | 'animation_sheet' | 'video_sheet';
/** Files derived from a stored item, linked from it in media_links. */
export type RenditionRelation = 'anim_video' | 'frame_sheet' | 'video_cache' | 'send_variant';

export interface SerializableAttachment {
  /** Present only when the bytes are stored (status 'ok'). */
  contentId?: string;
  kind: AttachmentKind;
  /**
   * The stored file has been cleaned up. The attachment renders without its #id, since it can be
   * neither resent nor inspected.
   */
  fileGone?: true;
  description?: string;
  /** Only with describedBy 'auto'. */
  ocrText?: string;
  asrText?: string;
  label?: string;
  /** Who wrote `description`. */
  describedBy?: 'manual' | 'sticker' | 'auto';
  /** The describer's classification; only with describedBy 'auto' on image/gif. */
  visualKind?: VisualKind;
  /**
   * image/gif/video without a description. 'pending': a description may still come.
   * 'failed': the describer failed but the file is there (rendered like 'pending').
   * 'unavailable': no readable content (download failed, unsupported, or no file).
   */
  describeState?: 'pending' | 'failed' | 'unavailable';
  /**
   * A Bilibili mini-program card. Uploader and url are known once the card resolved to one
   * video; until then, and when it never does, only the card's title is.
   */
  bilibili?: { title: string; uploader: string | null; url: string | null };
}

export interface MediaListItemDto {
  contentId: string;
  mediaKind: 'image' | 'gif' | 'video';
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  frameCount: number | null;
  durationMs: number | null;
  /** Its own file or a video_cache is present. */
  cached: boolean;
  /**
   * fromContentId: the near-identical item whose manual or auto description is reused; null for
   * its own text or a sticker.
   */
  description: {
    source: 'manual' | 'sticker' | 'auto';
    text: string;
    fromContentId: string | null;
  } | null;
  visualKind: VisualKind | null;
  describeStatus: DescribeStatus;
  /** `providerId/modelId` of the auto description. */
  describedBy: string | null;
  sticker: { packName: string; shortCode: string; via: 'md5' | 'visual' } | null;
  lastSeenAt: number;
}

export interface MediaSummaryDto {
  cacheBytes: number;
  cacheMaxBytes: number;
  pinnedBytes: number;
  /** Automatic descriptions since the start of the day in settings.timeZone. */
  today: { pictures: number; videos: number };
  entities: number;
  describeConfiguredEntities: number;
  ffmpegAvailable: boolean;
}

export interface MediaListResponse {
  items: MediaListItemDto[];
  nextCursor: string | null;
  summary: MediaSummaryDto;
}

export interface MediaDescribeLogDto {
  id: string;
  demand: DescribeDemand;
  inputForm: DescribeInputForm;
  outcome: 'running' | 'ok' | 'failed' | 'timeout' | 'interrupted';
  providerId: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  mediaTokens: number | null;
  attempts: Array<{
    step: string;
    category: string | null;
    error: string | null;
    durationMs: number;
  }>;
  question: string | null;
  answer: string | null;
  error: string | null;
  createdAt: number;
}

export interface MediaDetailDto extends MediaListItemDto {
  manualDescription: string | null;
  autoDescription: string | null;
  autoOcrText: string | null;
  describedAt: number | null;
  describeError: string | null;
  analysisError: string | null;
  renditions: Array<{
    relation: RenditionRelation;
    contentId: string;
    byteSize: number;
    cached: boolean;
  }>;
  /** Newest 20. */
  appearances: Array<{
    messageId: string;
    groupName: string;
    seq: number;
    direction: 'in' | 'out';
    createdAt: number;
  }>;
  /** Newest 20. */
  logs: MediaDescribeLogDto[];
}

export interface StickerUploadResponse {
  id: string;
  contentId: string;
  convertedFromWebp: boolean;
  /**
   * A new sticker is never an animated WebP (it is converted or refused), so only size can refuse
   * it. A refusal gives the stored picture's bytes, and `animated` when it is an animated GIF,
   * which was compressed and fitted at no step; any other picture is sent as it is.
   */
  send:
    | { ok: true; bytes: number; compressed: boolean }
    | { ok: false; reason: 'too_large'; bytes: number; animated: boolean };
}

/** GET /api/bilibili/status and the SESSDATA and probe endpoints. */
export interface BilibiliStatusDto {
  ytDlp: {
    /** The last probe's result; a run that fails to start later does not change it. */
    available: boolean;
    version: string | null;
    error: string | null;
    checkedAt: number | null;
    /** Why a run failed to start after a good probe; the next probe clears it. */
    lastSpawnError: string | null;
  };
  ffmpeg: { available: boolean };
  /** The stored value is never returned, only its mask. */
  sessdata: {
    configured: boolean;
    mask: string | null;
    updatedAt: number | null;
    expiredAt: number | null;
  };
  /** Bilibili refused a request; the Bilibili tools pause until then. */
  blockedUntil: number | null;
  /** Only searches are paused, until then. */
  searchBlockedUntil: number | null;
}

/** /api/wakeups rows. */
export interface WakeupDto {
  id: string;
  entityId: string;
  /** w{no}, the name the agent uses. */
  label: string;
  fireAt: number;
  prompt: string;
  status: WakeupStatus;
  statusReason: WakeupStatusReason | null;
  createdBy: WakeupCreator;
  /** A member who is not an operator spoke in a turn that created or changed it. */
  originNonOperator: boolean;
  /** Turn that delivered it. */
  turnId: string | null;
  createdAt: number;
}

/** Why a single sign-on login ended back on the login page, as its `login` query parameter. */
export type OidcLoginFailure = 'refused' | 'expired' | 'cancelled' | 'failed';
