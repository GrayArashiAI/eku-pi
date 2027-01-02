import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// drizzle-kit loads this file with its own loader, so it imports nothing but drizzle-orm.

// === Auth, Settings & Alerts ===

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const authSessions = sqliteTable('auth_sessions', {
  id: text('id').primaryKey(),
  subject: text('subject').notNull(),
  displayName: text('display_name').notNull(),
  /** Where the login provider has the account's picture. */
  pictureUrl: text('picture_url'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const alerts = sqliteTable(
  'alerts',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    severity: text('severity').notNull(), // 'info' | 'warn' | 'error'
    source: text('source').notNull(),
    title: text('title').notNull(),
    detailJson: text('detail_json').notNull().default('{}'),
    // Above 1 for an alert that counts its repetitions; the detail is then the last one's.
    count: integer('count').notNull().default(1),
    lastAt: integer('last_at'),
    acknowledgedAt: integer('acknowledged_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_alerts_created').on(t.createdAt),
    index('idx_alerts_ack').on(t.acknowledgedAt),
  ],
);

// === Services, Models, Personas & Accounts ===

export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(), // ProviderKind
  baseUrl: text('base_url'),
  modelsUrl: text('models_url'),
  extraHeadersJson: text('extra_headers_json').notNull().default('{}'),
  // A header that carries pi's session ID, for services that route and cache by session.
  sessionHeader: text('session_header'),
  secretSource: text('secret_source').notNull().default('none'), // 'inline' | 'env' | 'none'
  envVarName: text('env_var_name'),
  secretEnc: text('secret_enc').notNull().default(''),
  secretMask: text('secret_mask').notNull().default(''),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * Environment variables of well-known services that startup has already dealt with, so a service
 * the owner deleted is not added again while its variable stays set.
 */
export const handledEnvKeys = sqliteTable('handled_env_keys', {
  envVarName: text('env_var_name').primaryKey(),
  handledAt: integer('handled_at').notNull(),
});

export const providerModels = sqliteTable(
  'provider_models',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    displayName: text('display_name').notNull(),
    category: text('category').notNull().default('llm'), // 'llm' | 'decision' | 'transcribe' | 'search' | 'other'
    visionMode: text('vision_mode').notNull().default('disabled'), // 'disabled' | 'on_demand' | 'auto_current_turn'
    supportsThinking: integer('supports_thinking', { mode: 'boolean' }).notNull().default(false),
    contextWindow: integer('context_window').notNull().default(128_000),
    maxOutputTokens: integer('max_output_tokens').notNull().default(8192),
    toolTerminationClosure: integer('tool_termination_closure', { mode: 'boolean' })
      .notNull()
      .default(false),
    cacheTtlSec: integer('cache_ttl_sec').notNull().default(300),
    // '{}' means the policy is derived from the context window; see parseCompactionPolicy.
    compactionPolicyJson: text('compaction_policy_json').notNull().default('{}'),
    // What the owner entered; a field left out falls back to the public price, see effectivePricing.
    pricingJson: text('pricing_json').notNull().default('{}'),
    listedPricingJson: text('listed_pricing_json').notNull().default('{}'),
    // Above this share of the compaction threshold, a session whose cache expired before the
    // next turn is compacted then; 0 turns it off.
    idleCompactRatio: real('idle_compact_ratio').notNull().default(0.5),
    deprecatedAt: integer('deprecated_at'),
  },
  (t) => [uniqueIndex('uq_provider_model').on(t.providerId, t.modelId)],
);

export const modelGroups = sqliteTable('model_groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  rolesJson: text('roles_json').notNull().default('{}'),
  roleModesJson: text('role_modes_json').notNull().default('{}'), // ModelFallbackMode per role
  optionsJson: text('options_json').notNull().default('{}'), // the set ModelGroupOptions
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// The step a role in rotate mode is on; without a row it is on the first one.
export const modelRolePositions = sqliteTable(
  'model_role_positions',
  {
    modelGroupId: text('model_group_id')
      .notNull()
      .references(() => modelGroups.id, { onDelete: 'cascade' }),
    role: text('role').notNull(), // ModelRole
    stepJson: text('step_json').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.modelGroupId, t.role] })],
);

export const personas = sqliteTable('personas', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  aliasesJson: text('aliases_json').notNull().default('[]'),
  systemPrompt: text('system_prompt').notNull().default(''),
  // Origin, looks and likes; the last section of the chat system prompt.
  background: text('background').notNull().default(''),
  // First-person rules shown in every judgment input after the name line.
  judgmentRules: text('judgment_rules').notNull().default(''),
  capabilitiesJson: text('capabilities_json').notNull().default('{}'),
  judgmentConfigJson: text('judgment_config_json').notNull().default('{}'),
  memoryConfigJson: text('memory_config_json').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const accounts = sqliteTable('accounts', {
  id: text('id').primaryKey(),
  platform: text('platform').notNull(), // 'qq_official'; tests also use 'mock'
  name: text('name').notNull(),
  credentialsEnc: text('credentials_enc').notNull(),
  botPlatformUserId: text('bot_platform_user_id'),
  markdownEnabled: integer('markdown_enabled', { mode: 'boolean' }).notNull().default(true),
  wsSessionId: text('ws_session_id'),
  wsLastSeq: integer('ws_last_seq'),
  // The intents asked for when the session began, whether or not QQ granted them all.
  wsIntents: integer('ws_intents'),
  status: text('status').notNull().default('stopped'), // 'stopped' | 'connecting' | 'connected' | 'error'
  lastError: text('last_error'),
  // Ids QQ used for this bot in @-mentions (is_you); they differ from the READY user id.
  selfMentionIdsJson: text('self_mention_ids_json').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// === Users & Groups ===

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull().default(''),
  isOperator: integer('is_operator', { mode: 'boolean' }).notNull().default(false),
  salutation: text('salutation'),
  isBotManual: integer('is_bot_manual', { mode: 'boolean' }).notNull().default(false),
  botAllowAtReply: integer('bot_allow_at_reply', { mode: 'boolean' }).notNull().default(false),
  botCountInPace: integer('bot_count_in_pace', { mode: 'boolean' }).notNull().default(false),
  decisionOddsMultiplier: real('decision_odds_multiplier').notNull().default(1.0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const userMappings = sqliteTable(
  'user_mappings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    platformUserId: text('platform_user_id').notNull(),
    unionOpenid: text('union_openid'),
    platformUsername: text('platform_username'),
    // The avatar picture's https URL as the platform last sent it.
    avatarUrl: text('avatar_url'),
    isBotPlatform: integer('is_bot_platform', { mode: 'boolean' }).notNull().default(false),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_user_mapping_acc_plat').on(t.accountId, t.platformUserId),
    index('idx_user_mappings_union').on(t.unionOpenid),
    index('idx_user_mappings_user').on(t.userId),
  ],
);

export const groups = sqliteTable('groups', {
  id: text('id').primaryKey(),
  // What the owner calls it, or the last known name once its account was deleted; for a private
  // chat that is the name of the peer.
  name: text('name').notNull().default(''),
  // Kept here because the mappings, which also tell, go with their account.
  chatType: text('chat_type').$type<'group' | 'dm'>().notNull().default('group'),
  notes: text('notes'),
  // Counters instead of MAX()+1, so a number is never handed out twice after a delete.
  lastMessageSeq: integer('last_message_seq').notNull().default(0),
  lastUserShortId: integer('last_user_short_id').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const groupMappings = sqliteTable(
  'group_mappings',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    platformGroupId: text('platform_group_id').notNull(),
    platformGroupName: text('platform_group_name'),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_group_mapping_acc_plat').on(t.accountId, t.platformGroupId),
    index('idx_group_mappings_group').on(t.groupId),
  ],
);

export const groupMemberProfiles = sqliteTable(
  'group_member_profiles',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Rendered as u{n}; assigned once per group and never reused.
    shortId: integer('short_id').notNull(),
    nickname: text('nickname'),
    memberRole: text('member_role').notNull().default('member'), // 'owner' | 'admin' | 'member'
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.userId] }),
    uniqueIndex('uq_member_short_id').on(t.groupId, t.shortId),
  ],
);

export const entities = sqliteTable(
  'entities',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    personaId: text('persona_id')
      .notNull()
      .references(() => personas.id, { onDelete: 'restrict' }),
    modelGroupId: text('model_group_id')
      .notNull()
      .references(() => modelGroups.id, { onDelete: 'restrict' }),
    chatType: text('chat_type').notNull().default('group'), // 'group' | 'dm'
    isAtOnlyGroup: integer('is_at_only_group', { mode: 'boolean' }).notNull().default(false),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    activePiSessionPath: text('active_pi_session_path'),
    // Highest message seq already in the pi session; null until the first turn, which then
    // delivers the initial context instead.
    lastDeliveredSeq: integer('last_delivered_seq'),
    // She can still read her turns whose snapshots are from this time on: a new session, a reset,
    // or the end of the oldest turn that the last compaction kept; 0 before her first session.
    contextStartedAt: integer('context_started_at').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('uq_entity_account_group').on(t.accountId, t.groupId)],
);

// === Inbox, Messages, Turn Snapshots & Usage ===

export const rawInboxEvents = sqliteTable(
  'raw_inbox_events',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    payloadJson: text('payload_json').notNull(),
    status: text('status').notNull().default('pending'), // 'pending' | 'processed' | 'failed'
    error: text('error'),
    receivedAt: integer('received_at').notNull(),
  },
  (t) => [index('idx_inbox_status').on(t.status, t.receivedAt)],
);

// Messages belong to a group and the account that observed them, never to an entity, so the
// history survives deleting an entity or account. An entity sees the rows of its group and
// account (the entity view).
export const messages = sqliteTable(
  'messages',
  {
    // Integer rowid alias: the external-content FTS index keys on it (see the end of
    // drizzle/0000_init.sql).
    pk: integer('pk').primaryKey(),
    id: text('id').notNull(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    accountId: text('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    // Per-group, from groups.last_message_seq; rendered as m{seq}.
    seq: integer('seq').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    platformMsgId: text('platform_msg_id'),
    msgIdx: text('msg_idx'),
    refMsgIdx: text('ref_msg_idx'),
    refMessageId: text('ref_message_id'),
    refFallbackText: text('ref_fallback_text'),
    direction: text('direction').notNull(), // 'in' | 'out'
    triggerKind: text('trigger_kind'), // 'dm' | 'at' | 'reply' | 'alias' | null
    isAtBot: integer('is_at_bot', { mode: 'boolean' }).notNull().default(false),
    // 'join' | 'leave': the row is the platform's notice about its user, who wrote nothing.
    memberEvent: text('member_event'),
    rawContent: text('raw_content').notNull().default(''),
    // Mentions are stored as U+E000 <internal user id | all | self> U+E001 tokens.
    normalizedContent: text('normalized_content').notNull().default(''),
    mentionedUserIdsJson: text('mentioned_user_ids_json').notNull().default('[]'),
    recalledAt: integer('recalled_at'), // outbound only: when the bot took the message back
    passiveReplyExpiresAt: integer('passive_reply_expires_at'),
    passiveReplyRemaining: integer('passive_reply_remaining').notNull().default(0),
    passiveReplySeqUsed: integer('passive_reply_seq_used').notNull().default(0),
    // Outbound: the TriggerType of the turn that sent the row, and that turn's id.
    replyMode: text('reply_mode'),
    turnId: text('turn_id'),
    // Inbound: JSON array of 'self' | users.id that on_message judgment marked as addressed;
    // null when the message was never judged.
    inferredToJson: text('inferred_to_json'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_messages_id').on(t.id),
    uniqueIndex('uq_messages_group_seq').on(t.groupId, t.seq),
    uniqueIndex('uq_messages_account_plat').on(t.accountId, t.platformMsgId),
    index('idx_messages_view_seq').on(t.groupId, t.accountId, t.seq),
    index('idx_messages_view_msg_idx').on(t.groupId, t.accountId, t.msgIdx),
    index('idx_messages_group_created').on(t.groupId, t.createdAt),
  ],
);

export const messageMedia = sqliteTable(
  'message_media',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    accountId: text('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(), // SerializableAttachment['kind']
    // No FK: the identity of the media must survive cache eviction of media_items.
    contentId: text('content_id'),
    status: text('status').notNull(), // 'pending' | 'ok' | 'failed' | 'too_large' | 'expired' | 'skipped'
    label: text('label'), // filename, card title, mall face name, or sticker description
    asrText: text('asr_text'),
    downloadUrl: text('download_url'), // cleared once the status is terminal
    declaredSize: integer('declared_size'),
    width: integer('width'),
    height: integer('height'),
    // Also the card error text of a card row.
    error: text('error'),
    updatedAt: integer('updated_at').notNull(),
    // Mini-program cards: which app the card shares ('bilibili'), how far its resolution got
    // (CardStatus) and the CardResolution JSON. The preview URL is cleared once the status is
    // terminal, like download_url.
    cardApp: text('card_app'),
    cardStatus: text('card_status'),
    cardPreviewUrl: text('card_preview_url'),
    cardResultJson: text('card_result_json'),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.ordinal] }),
    index('idx_message_media_view_content').on(t.groupId, t.accountId, t.contentId),
    index('idx_message_media_status').on(t.status),
    index('idx_message_media_card_status').on(t.cardStatus),
  ],
);

// Snapshots reference the prompt by hash: it is static per runtime, so storing it per turn
// would repeat the same text.
export const systemPromptVersions = sqliteTable('system_prompt_versions', {
  hash: text('hash').primaryKey(), // sha256 hex of text
  text: text('text').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const turnSnapshots = sqliteTable(
  'turn_snapshots',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id').references(() => entities.id, { onDelete: 'set null' }),
    groupId: text('group_id').references(() => groups.id, { onDelete: 'set null' }),
    triggerType: text('trigger_type').notNull(),
    outcome: text('outcome').notNull(), // 'completed' | 'error' | 'aborted' | 'timeout'
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    systemPromptHash: text('system_prompt_hash')
      .notNull()
      .references(() => systemPromptVersions.hash, { onDelete: 'restrict' }),
    sessionFile: text('session_file'), // null for in-memory sessions
    fromEntryId: text('from_entry_id'),
    toEntryId: text('to_entry_id'),
    deliveredFromSeq: integer('delivered_from_seq'),
    deliveredToSeq: integer('delivered_to_seq'),
    // Only the pi entries appended during this turn; earlier ones live in the session file.
    turnEntriesJson: text('turn_entries_json').notNull(),
    // The turn note goes into the requests only, so the entries above do not contain it.
    turnNote: text('turn_note').notNull().default(''),
    // Messages steered into the running turn: [{ steerId, toSeq, triggerSeqs, turnNote }].
    steeredJson: text('steered_json').notNull().default('[]'),
    sentMessageIdsJson: text('sent_message_ids_json').notNull().default('[]'),
    uncalledSendAnomaly: integer('uncalled_send_anomaly', { mode: 'boolean' })
      .notNull()
      .default(false),
    // The whole prompt; cachedInputTokens is the part the provider's cache served.
    inputTokens: integer('input_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    estimatedCostUsd: real('estimated_cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    error: text('error'),
    // Memory ids in her context because of this turn: in its user message, returned by
    // recall_memory or written by remember.
    recalledMemoryIdsJson: text('recalled_memory_ids_json').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_turn_snapshots_entity_created').on(t.entityId, t.createdAt),
    index('idx_turn_snapshots_group_created').on(t.groupId, t.createdAt),
    index('idx_turn_snapshots_created').on(t.createdAt),
    index('idx_turn_snapshots_from_entry').on(t.entityId, t.fromEntryId),
  ],
);

export const usageLedger = sqliteTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id').references(() => entities.id, { onDelete: 'set null' }),
    groupId: text('group_id').references(() => groups.id, { onDelete: 'set null' }),
    role: text('role').notNull(),
    providerId: text('provider_id'),
    modelId: text('model_id').notNull(),
    // The whole prompt; cachedInputTokens is the part the provider's cache served.
    inputTokens: integer('input_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    estimatedCostUsd: real('estimated_cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_usage_created').on(t.createdAt),
    index('idx_usage_entity').on(t.entityId),
    index('idx_usage_group').on(t.groupId),
  ],
);

// === Media & Sticker Packs ===

export const mediaItems = sqliteTable(
  'media_items',
  {
    contentId: text('content_id').primaryKey(),
    hashType: text('hash_type').notNull(), // 'md5' | 'sha256'
    mediaKind: text('media_kind').notNull(), // 'image' | 'gif' | 'video' | 'audio' | 'file'
    mimeType: text('mime_type').notNull(),
    filePath: text('file_path'), // relative to the media directory, POSIX separators
    byteSize: integer('byte_size').notNull().default(0),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    dhashHex: text('dhash_hex'),
    avgRgbJson: text('avg_rgb_json'),
    autoKind: text('auto_kind'),
    autoDescription: text('auto_description'),
    autoOcrText: text('auto_ocr_text'),
    manualDescription: text('manual_description'),
    lastSeenAt: integer('last_seen_at').notNull(),
    createdAt: integer('created_at').notNull(),
    // 'source': received, uploaded or converted; 'rendition': a file derived from another item.
    // Bytes of a rendition that later arrive in chat make it a source.
    origin: text('origin').notNull().default('source'),
    frameCount: integer('frame_count'),
    // Standard deviation of the first frame's greyscale on white (0–255); low means flat.
    greyStdev: real('grey_stdev'),
    videoCodec: text('video_codec'), // ffprobe codec_name of the first video stream
    analyzedAt: integer('analyzed_at'), // null: not analysed yet, or retried at startup
    analysisError: text('analysis_error'),
    describeStatus: text('describe_status').notNull().default('none'), // DescribeStatus
    describeError: text('describe_error'),
    describedAt: integer('described_at'),
    describeFailedAt: integer('describe_failed_at'),
    describedStep: text('described_step'), // 'providerId/modelId@level' that wrote auto_*
    describedFrom: text('described_from'), // content id whose auto_* were copied (visual twin)
    describeHeadsJson: text('describe_heads_json').notNull().default('[]'), // chain heads tried
    // Set when the cache removed the file; the row and its descriptions stay.
    evictedAt: integer('evicted_at'),
    // No send_variant of the GIF fits the upload limit, so a send refuses it at once.
    sendCompressFailed: integer('send_compress_failed', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (t) => [
    index('idx_media_last_seen').on(t.lastSeenAt),
    index('idx_media_items_describe').on(t.describeStatus, t.createdAt),
  ],
);

export const mediaLinks = sqliteTable(
  'media_links',
  {
    // No FK: the source of a gif_of_webp link is never stored.
    fromContentId: text('from_content_id').notNull(),
    relation: text('relation').notNull(), // 'gif_of_webp' | RenditionRelation
    toContentId: text('to_content_id')
      .notNull()
      .references(() => mediaItems.contentId, { onDelete: 'cascade' }),
    paramsJson: text('params_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromContentId, t.relation] }),
    index('idx_media_links_to').on(t.toContentId),
  ],
);

export const mediaDescribeLogs = sqliteTable(
  'media_describe_logs',
  {
    id: text('id').primaryKey(),
    contentId: text('content_id')
      .notNull()
      .references(() => mediaItems.contentId, { onDelete: 'cascade' }),
    demand: text('demand').notNull(), // DescribeDemand
    mediaClass: text('media_class').notNull(), // MediaClass
    inputForm: text('input_form').notNull(), // DescribeInputForm
    outcome: text('outcome').notNull(), // 'running' | 'ok' | 'failed' | 'timeout' | 'interrupted'
    // The step that answered, or the last one tried.
    providerId: text('provider_id'),
    modelId: text('model_id'),
    thinkingLevel: text('thinking_level'),
    durationMs: integer('duration_ms'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    mediaTokens: integer('media_tokens'),
    attemptsJson: text('attempts_json').notNull().default('[]'), // [{ step, category, error, durationMs }]
    question: text('question'),
    answer: text('answer'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_media_describe_logs_content').on(t.contentId, t.createdAt)],
);

// Attachments a turn showed without a description; the next turn of the entity gets the
// description in <media_update> once it exists.
export const mediaPendingUpdates = sqliteTable(
  'media_pending_updates',
  {
    entityId: text('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    contentId: text('content_id').notNull(),
    demand: text('demand').notNull(), // 'reply' | 'background': the demand recovery requeues with
    turnId: text('turn_id'), // set while a turn's <media_update> carries it
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.entityId, t.messageId, t.contentId] }),
    index('idx_media_pending_updates_entity').on(t.entityId, t.createdAt),
  ],
);

// What came with the owner's messages, as it was then: the library keeps it when the file itself is
// changed or deleted.
export const ownerFiles = sqliteTable(
  'owner_files',
  {
    entityId: text('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    path: text('path').notNull(), // as the character names it
    sentAt: integer('sent_at').notNull(),
    contentId: text('content_id'), // null: not kept, or not yet
  },
  (t) => [primaryKey({ columns: [t.entityId, t.path, t.sentAt] })],
);

// What the owner wrote to her outside the chat, until its turn has ended.
export const ownerMessages = sqliteTable(
  'owner_messages',
  {
    // In the order they were written.
    no: integer('no').primaryKey({ autoIncrement: true }),
    id: text('id').notNull(),
    entityId: text('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    sentAt: integer('sent_at').notNull(),
    status: text('status').notNull(), // OwnerMessage['status']
    error: text('error'), // why no turn took it
  },
  (t) => [
    uniqueIndex('uq_owner_messages_id').on(t.id),
    index('idx_owner_messages_entity').on(t.entityId, t.no),
  ],
);

export const stickerPacks = sqliteTable('sticker_packs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const stickers = sqliteTable(
  'stickers',
  {
    id: text('id').primaryKey(),
    packId: text('pack_id')
      .notNull()
      .references(() => stickerPacks.id, { onDelete: 'cascade' }),
    contentId: text('content_id')
      .notNull()
      .references(() => mediaItems.contentId, { onDelete: 'cascade' }),
    shortCode: text('short_code').notNull(),
    description: text('description').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_sticker_pack_code').on(t.packId, t.shortCode),
    index('idx_stickers_content').on(t.contentId),
  ],
);

export const personaStickerPacks = sqliteTable(
  'persona_sticker_packs',
  {
    personaId: text('persona_id')
      .notNull()
      .references(() => personas.id, { onDelete: 'cascade' }),
    packId: text('pack_id')
      .notNull()
      .references(() => stickerPacks.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.personaId, t.packId] })],
);

// === Skills ===

// Skills added from GitHub.
export const skills = sqliteTable('skills', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull(),
  repo: text('repo').notNull(),
  // The skill's folder in the repository; empty for the repository itself.
  path: text('path').notNull(),
  // The branch, tag or commit an update follows; null for the default branch.
  ref: text('ref'),
  commitSha: text('commit_sha').notNull(),
  // [{ path, sha, size }] of what was downloaded, sorted by path.
  filesJson: text('files_json').notNull(),
  // Where the files are, below the data directory's skills folder. An update downloads into a new
  // directory, so the row always names a complete one.
  dir: text('dir').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const personaSkills = sqliteTable(
  'persona_skills',
  {
    personaId: text('persona_id')
      .notNull()
      .references(() => personas.id, { onDelete: 'cascade' }),
    skillId: text('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.personaId, t.skillId] })],
);

// === Memory, Judgment Logs, Wakeups & URL Cache ===

// Memories belong to a group and persona (a book), so they survive deleting an entity or
// account. Rows are deleted only together with their persona: an entry that leaves the book keeps
// its row with a status.
export const memories = sqliteTable(
  'memories',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    personaId: text('persona_id')
      .notNull()
      .references(() => personas.id, { onDelete: 'restrict' }),
    category: text('category').notNull(), // MemoryCategory
    content: text('content').notNull(), // sanitized, one line
    aboutGroup: integer('about_group', { mode: 'boolean' }).notNull().default(false),
    aboutUserIdsJson: text('about_user_ids_json').notNull().default('[]'), // users.id[]
    // { [users.id]: display name when written }, for rename hints.
    aboutNamesJson: text('about_names_json').notNull().default('{}'),
    sourceMessageIdsJson: text('source_message_ids_json').notNull().default('[]'), // messages.id[]
    // The forgetting curve starts at the newest source message, not at extraction time.
    sourceLastMsgAt: integer('source_last_msg_at').notNull(),
    lastReviewedAt: integer('last_reviewed_at').notNull(),
    // Times the half-life the persona sets for the category; every review makes it longer.
    halfLifeFactor: real('half_life_factor').notNull(),
    reviewCount: integer('review_count').notNull().default(0),
    origin: text('origin').notNull(), // MemoryOrigin
    // An owner entry, written or pinned by the owner: never fades, merges or counts to the cap.
    isKept: integer('is_kept', { mode: 'boolean' }).notNull().default(false),
    status: text('status').notNull().default('active'), // MemoryStatus
    mergedIntoId: text('merged_into_id'),
    endedAt: integer('ended_at'),
    endReason: text('end_reason'), // MemoryEndReason
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_memories_scope_status').on(t.groupId, t.personaId, t.status),
    index('idx_memories_merged_into').on(t.mergedIntoId),
    // Every entry is about the whole chat or about one or more members, never both. Unqualified
    // column names: a table-qualified CHECK breaks drizzle-kit table rebuilds, which copy the
    // table under a temporary name.
    check('memories_about_present', sql`"about_group" = 1 OR "about_user_ids_json" <> '[]'`),
    check(
      'memories_about_exclusive',
      sql`NOT ("about_group" = 1 AND "about_user_ids_json" <> '[]')`,
    ),
  ],
);

// A stretch of one account's view of a group read under one persona: the view's rows with
// start_after_seq < seq <= end_seq (no upper bound while open). Each span keeps its own
// extraction cursor, so a book can read several views, or one view in several stretches.
export const memorySpans = sqliteTable(
  'memory_spans',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    // The persona whose book the span fills. null: nobody reads these rows, because her memory was
    // off or she was deleted; the span then only bounds the next one.
    personaId: text('persona_id').references(() => personas.id, { onDelete: 'set null' }),
    startAfterSeq: integer('start_after_seq').notNull(),
    endSeq: integer('end_seq'), // null: open (the view's current reader)
    // Every row of the span with seq <= this has been extracted, gated out or skipped.
    extractedToSeq: integer('extracted_to_seq').notNull(),
    // The highest seq a run may reach: raised by context exits, the backlog trigger and a manual
    // run; equal to end_seq once closed.
    releaseToSeq: integer('release_to_seq').notNull(),
    batchFailures: integer('batch_failures').notNull().default(0), // failed requests for the batch at the cursor
    failureStreak: integer('failure_streak').notNull().default(0), // service failures in a row
    nextAttemptAt: integer('next_attempt_at'), // retry time after a failed request
    lastRunAt: integer('last_run_at'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_memory_spans_open').on(t.groupId, t.accountId).where(sql`"end_seq" IS NULL`),
    index('idx_memory_spans_book').on(t.groupId, t.personaId),
    check(
      'memory_spans_order',
      sql`"start_after_seq" <= "extracted_to_seq" AND "extracted_to_seq" <= "release_to_seq"`,
    ),
    check('memory_spans_end', sql`"end_seq" IS NULL OR "release_to_seq" <= "end_seq"`),
  ],
);

export const memoryLogs = sqliteTable(
  'memory_logs',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id').references(() => entities.id, { onDelete: 'set null' }),
    groupId: text('group_id').references(() => groups.id, { onDelete: 'set null' }),
    personaId: text('persona_id').references(() => personas.id, { onDelete: 'set null' }),
    action: text('action').notNull(), // MemoryLogAction
    detailJson: text('detail_json').notNull().default('{}'), // MemoryLogDetail
    modelUsed: text('model_used'),
    durationMs: integer('duration_ms').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    turnId: text('turn_id'), // recall_tool, remember
    status: text('status').notNull().default('ok'), // 'ok' | 'failed' | 'skipped'
    error: text('error'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_memory_logs_entity_created').on(t.entityId, t.createdAt),
    index('idx_memory_logs_book_created').on(t.groupId, t.personaId, t.createdAt),
  ],
);

// Which entries a log names, so one entry's history is a single indexed read.
export const memoryLogEntries = sqliteTable(
  'memory_log_entries',
  {
    logId: text('log_id')
      .notNull()
      .references(() => memoryLogs.id, { onDelete: 'cascade' }),
    memoryId: text('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.logId, t.memoryId] }),
    index('idx_memory_log_entries_memory').on(t.memoryId),
  ],
);

// Content-addressed like system_prompt_versions: a judgment log stores the hash, not a copy.
export const judgmentConfigVersions = sqliteTable('judgment_config_versions', {
  hash: text('hash').primaryKey(), // sha256 hex of the canonical JSON
  json: text('json').notNull(), // JudgmentConfigSnapshot
  createdAt: integer('created_at').notNull(),
});

export const judgmentQuestionTemplates = sqliteTable('judgment_question_templates', {
  hash: text('hash').primaryKey(), // sha256 hex of the canonical JSON
  json: text('json').notNull(), // QuestionTemplate: family and texts with placeholders
  createdAt: integer('created_at').notNull(),
});

export const judgmentLogs = sqliteTable(
  'judgment_logs',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id').references(() => entities.id, { onDelete: 'set null' }),
    // Anchor: the newest judged message (on_message) or the newest trigger (pre_reply, pre_send).
    messageId: text('message_id').references(() => messages.id, { onDelete: 'set null' }),
    stage: text('stage').notNull(), // 'on_message' | 'pre_reply' | 'pre_send'
    turnId: text('turn_id'), // pre_reply and pre_send
    // The step that answered, or the last one tried.
    modelId: text('model_id'),
    providerId: text('provider_id'),
    serializedInput: text('serialized_input').notNull(),
    inputMediaJson: text('input_media_json').notNull().default('[]'), // InputMediaRef[]
    // Set when retention blanked serialized_input and input_media_json.
    inputPrunedAt: integer('input_pruned_at'),
    questionsJson: text('questions_json').notNull(), // StoredQuestion[] in send order
    answersJson: text('answers_json').notNull(), // Record<id, AnswerRecord>; {} on failure
    thresholdsJson: text('thresholds_json').notNull(), // Record<id, ThresholdRecord>
    paceSnapshotJson: text('pace_snapshot_json'), // PaceSnapshot (on_message)
    attemptsJson: text('attempts_json').notNull().default('[]'), // DecisionAttemptRecord[]
    configHash: text('config_hash')
      .notNull()
      .references(() => judgmentConfigVersions.hash, { onDelete: 'restrict' }),
    decisionJson: text('decision_json'), // PreReplyDecision | PreSendDecision
    outcome: text('outcome').notNull(), // 'ok' | 'failed'
    durationMs: integer('duration_ms').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_judgment_entity_created').on(t.entityId, t.createdAt),
    index('idx_judgment_turn').on(t.turnId),
  ],
);

// One row per judged inbound message: what was decided and what became of it.
export const judgmentPoints = sqliteTable(
  'judgment_points',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id').references(() => entities.id, { onDelete: 'set null' }),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    logId: text('log_id').references(() => judgmentLogs.id, { onDelete: 'set null' }),
    // This message's question ids inside the log.
    questionIdsJson: text('question_ids_json').notNull().default('[]'),
    signal: text('signal'), // TriggerKind | null
    route: text('route').notNull(), // 'judged' | 'fallback'
    decision: text('decision').notNull(), // PointDecision
    chimeEnd: text('chime_end'), // ChimeEnd | null
    chimeStillScore: real('chime_still_score'),
    chimeDetailJson: text('chime_detail_json'), // ChimeDetail
    // The turn that delivered the message as a trigger, steers included; for covered, the run whose
    // pre_reply found it needs no reply.
    turnId: text('turn_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_judgment_points_message').on(t.messageId),
    index('idx_judgment_points_entity_created').on(t.entityId, t.createdAt),
    index('idx_judgment_points_turn').on(t.turnId),
    index('idx_judgment_points_log').on(t.logId),
  ],
);

export const wakeups = sqliteTable(
  'wakeups',
  {
    id: text('id').primaryKey(),
    entityId: text('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    // Shown as w{no}; per entity and never reused, so a number she saw names one wakeup only.
    no: integer('no').notNull(),
    fireAt: integer('fire_at').notNull(),
    prompt: text('prompt').notNull(),
    status: text('status').notNull(), // WakeupStatus
    statusReason: text('status_reason'), // WakeupStatusReason | null
    createdBy: text('created_by').notNull(), // WakeupCreator
    // True once any agent create or update ran in a turn with a non-operator trigger; never
    // cleared, so a prompt a stranger asked for stays under the injection check.
    originNonOperator: integer('origin_non_operator', { mode: 'boolean' }).notNull(),
    turnId: text('turn_id'), // the turn that delivered it
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('uq_wakeups_entity_no').on(t.entityId, t.no),
    index('idx_wakeups_due').on(t.status, t.fireAt),
    index('idx_wakeups_entity_status').on(t.entityId, t.status),
    index('idx_wakeups_turn').on(t.turnId),
  ],
);

// Secrets the app itself holds outside provider rows, encrypted like provider keys.
export const appSecrets = sqliteTable('app_secrets', {
  key: text('key').primaryKey(), // AppSecretKey
  secretEnc: text('secret_enc').notNull(), // SecretCipher
  secretMask: text('secret_mask').notNull(), // SecretCipher.mask
  invalidAt: integer('invalid_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const urlCache = sqliteTable(
  'url_cache',
  {
    cacheKey: text('cache_key').primaryKey(), // `${kind}:v${payload version}:${key}`
    payloadJson: text('payload_json').notNull(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_url_cache_expires').on(t.expiresAt)],
);

// QQ file_info returned by rich-media upload, reusable for the same target until its TTL ends,
// so a sticker is not uploaded again on every send.
export const qqFileInfoCache = sqliteTable(
  'qq_file_info_cache',
  {
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    chatType: text('chat_type').notNull(), // 'group' | 'dm'
    targetId: text('target_id').notNull(), // group openid or user openid
    contentId: text('content_id').notNull(),
    fileInfo: text('file_info').notNull(),
    expiresAt: integer('expires_at'), // null: QQ returned ttl 0 (no expiry)
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.chatType, t.targetId, t.contentId] })],
);
