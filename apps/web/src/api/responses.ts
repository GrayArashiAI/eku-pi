import type {
  AlertCode,
  AlertSeverity,
  ChatType,
  CompactionPolicy,
  ModelCategory,
  ModelFallbackMode,
  ModelFallbackStep,
  ModelGroupOptions,
  ModelPricing,
  PersonaCapabilities,
  PersonaJudgmentSettings,
  PersonaMemorySettings,
  ProviderKind,
  SecretSource,
  VisionMode,
  WakeupDto,
} from '@eku-pi/shared';

export interface AuthMeResponse {
  authenticated: boolean;
  authMode: 'oidc' | 'local' | 'dev_bypass';
  /** Empty when the provider has no name to show. */
  oidcProviderName: string;
  principal: { displayName: string; avatarUrl: string | null } | null;
  /** The running version; null before the login. */
  version: string | null;
}

export interface OverviewResponse {
  counts: {
    providers: number;
    personas: number;
    accounts: number;
    unacknowledgedAlerts: number;
  };
  recentAlerts: AlertRow[];
  /** Names of the accounts whose characters know no owner. */
  accountsWithoutOwner: string[];
}

export interface AlertRow {
  id: string;
  code: AlertCode;
  severity: AlertSeverity;
  source: string;
  title: string;
  detailJson: string;
  /** Above 1 for one that counts its repetitions, the last at `lastAt`. */
  count: number;
  lastAt: number | null;
  createdAt: number;
}

export interface AlertsResponse {
  unread: AlertRow[];
  read: AlertRow[];
}

export interface RecentTurn {
  id: string;
  entityId: string | null;
  triggerType: string;
  /** 'completed' | 'error' | 'aborted' | 'timeout' */
  outcome: string;
  uncalledSendAnomaly: boolean;
  /** What reached the chat, a short line per message. */
  sent: string[];
  durationMs: number;
  createdAt: number;
}

/** One turn as it was recorded; the page shows it whole, as JSON. */
export type TurnSnapshotRow = Record<string, string | number | boolean | null>;

export interface TurnDetailResponse {
  turn: TurnSnapshotRow;
  systemPromptText: string;
}

export interface ProviderModelRow {
  id: string;
  modelId: string;
  displayName: string;
  category: ModelCategory;
  visionMode: VisionMode;
  supportsThinking: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  cacheTtlSec: number;
  toolTerminationClosure: boolean;
  /** null: derived from the context window. */
  compactionPolicy: CompactionPolicy | null;
  effectiveCompactionPolicy: CompactionPolicy;
  /** What the owner entered; a missing price falls back to the listed one. */
  pricing: ModelPricing;
  /** The public price, read when models are synced and at startup. */
  listedPricing: ModelPricing;
  /** Share of the compaction threshold above which a session is compacted once its cache expired; 0: never. */
  idleCompactRatio: number;
  deprecatedAt: number | null;
}

export interface ProviderRow {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string | null;
  modelsUrl: string | null;
  extraHeaders: Record<string, string>;
  sessionHeader: string | null;
  secretSource: SecretSource;
  envVarName: string | null;
  envConfigured: boolean;
  secretMask: string;
  enabled: boolean;
  models: ProviderModelRow[];
}

export interface ModelGroupRow {
  id: string;
  name: string;
  description: string;
  roles: Partial<Record<string, ModelFallbackStep[]>>;
  /** A role that is not listed falls back to its first step. */
  roleModes: Partial<Record<string, ModelFallbackMode>>;
  /** For each rotating role, the index of the step it is on. */
  currentSteps: Partial<Record<string, number>>;
  options: ModelGroupOptions;
}

export interface PersonaRow {
  id: string;
  name: string;
  aliases: string[];
  systemPrompt: string;
  /** Origin, looks and likes; the last section of the chat system prompt. */
  background: string;
  /** First-person rules shown in every judgment input. */
  judgmentRules: string;
  capabilities: PersonaCapabilities;
  /** Stored overrides merged over the defaults. */
  judgmentConfig: PersonaJudgmentSettings;
  /** Only the fields the owner set. */
  judgmentConfigOverrides: Partial<PersonaJudgmentSettings>;
  /** Stored overrides merged over the defaults. */
  memoryConfig: PersonaMemorySettings;
  /** Only the fields the owner set, the days per category. */
  memoryConfigOverrides: PersonaMemoryOverrides;
  stickerPackIds: string[];
}

export type PersonaMemoryOverrides = Partial<Omit<PersonaMemorySettings, 'forgetAfterDays'>> & {
  forgetAfterDays?: Partial<PersonaMemorySettings['forgetAfterDays']>;
};

/** GET /api/personas */
export interface PersonasResponse {
  defaultJudgmentConfig: PersonaJudgmentSettings;
  defaultMemoryConfig: PersonaMemorySettings;
  personas: PersonaRow[];
}

/** GET /api/wakeups: newest fire time first. */
export interface WakeupListResponse {
  wakeups: WakeupDto[];
  nextCursor: string | null;
}

export interface StickerRow {
  id: string;
  packId: string;
  contentId: string;
  shortCode: string;
  description: string;
  createdAt: number;
  byteSize: number;
  mimeType: string | null;
  /** Bytes a send uploads: the sticker's own file or its compressed variant; null when neither fits. */
  sendBytes: number | null;
  /**
   * Whether a send can upload it within the upload limit; null for an animated GIF over it
   * that the next send compresses, before which the result is not known.
   */
  sendable: boolean | null;
  /** How often she has sent it, and when last. */
  sentCount: number;
  lastSentAt: number | null;
}

export interface StickerPackRow {
  id: string;
  name: string;
  description: string;
  stickers: StickerRow[];
}

export interface AccountRow {
  id: string;
  name: string;
  /** null when the stored credentials cannot be read; credentialsError says why. */
  appId: string | null;
  credentialsError: string | null;
  markdownEnabled: boolean;
  status: string;
  lastError: string | null;
}

export interface EntityRow {
  id: string;
  accountId: string;
  groupId: string;
  personaId: string;
  modelGroupId: string;
  chatType: ChatType;
  isAtOnlyGroup: boolean;
  enabled: boolean;
  targetLabel: string;
  /** The person of a private chat. */
  targetUserId: string | null;
}

export interface UserRow {
  id: string;
  displayName: string;
  resolvedName: string;
  platformUsername: string | null;
  isOperator: boolean;
  salutation: string | null;
  isBotManual: boolean;
  botAllowAtReply: boolean;
  botCountInPace: boolean;
  decisionOddsMultiplier: number;
  groupProfiles: Array<{
    groupId: string;
    groupName: string;
    nickname: string | null;
  }>;
  mappings: Array<{
    id: string;
    accountId: string;
    platformUserId: string;
    unionOpenid: string | null;
    isBotPlatform: boolean;
  }>;
}

export interface GroupRow {
  id: string;
  name: string;
  resolvedName: string;
  platformGroupName: string | null;
  notes: string | null;
  /** The number of the newest message, of any account. */
  lastMessageSeq: number;
  mappings: Array<{
    id: string;
    accountId: string;
    platformGroupId: string;
  }>;
}
