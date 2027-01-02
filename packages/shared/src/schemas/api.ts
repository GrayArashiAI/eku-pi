import { z } from 'zod';
import type { ProviderKind } from '../types/domain.js';
import {
  type ChatType,
  type CompactionPolicy,
  DEFAULT_MODEL_GROUP_OPTIONS,
  DEFAULT_PERSONA_CAPABILITIES,
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  DEFAULT_PERSONA_JUDGMENT_SETTINGS,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
  effectiveCompactionPolicy,
  type ModelCategory,
  type ModelGroupOptions,
  type ModelPricing,
  memoryConfigOf,
  PACE_ALONE_RATIO,
  type PersonaCapabilities,
  type PersonaJudgmentConfig,
  type PersonaJudgmentSettings,
  type PersonaMemoryConfig,
  type PersonaMemorySettings,
  type WakeupCreator,
  type WakeupStatus,
  type WakeupStatusReason,
} from '../types/domain.js';
import { HABIT_WINDOW } from '../types/limits.js';
import type {
  AppliedOp,
  ExitReason,
  MemoryCategory,
  MemoryEndReason,
  MemoryLogDetail,
  OneShotAttemptRecord,
  RejectReason,
} from '../types/memory.js';

export const providerKindSchema = z.enum([
  'google',
  'openai_compat',
  'typesafe',
  'tavily',
  'exa',
  'firecrawl',
  'searxng',
]);
export const secretSourceSchema = z.enum(['inline', 'env', 'none']);
export const ownerMessageStatusSchema = z.enum(['queued', 'running', 'failed']);
export const modelCategorySchema = z.enum(['llm', 'decision', 'transcribe', 'search', 'other']);
export const visionModeSchema = z.enum(['disabled', 'on_demand', 'auto_current_turn']);
export const thinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export const modelRoleSchema = z.enum([
  'main',
  'media_describe',
  'decision',
  'web_search',
  'memory_extract',
  'memory_recall',
  'transcribe',
  'compaction_summary',
]);

export const ENV_VAR_NAME_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;

/** An HTTP header name that the service request does not set itself. */
export const sessionHeaderSchema = z
  .string()
  .regex(
    /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/,
    '会话 ID 请求头要写成 HTTP 头名，如 x-opencode-session',
  )
  .refine(
    (name) =>
      !['authorization', 'content-type', 'accept', 'host', 'content-length'].includes(
        name.toLowerCase(),
      ),
    {
      message: '会话 ID 请求头不能是请求自带的头',
    },
  );

/** Whether a service has to be given its address: every SearXNG instance has its own. */
export function needsServiceAddress(kind: ProviderKind): boolean {
  return kind === 'searxng';
}

export const SERVICE_ADDRESS_MISSING = '这种服务必须填写接口地址';

/** No request can be sent to an address with a password in it, and the error would show it. */
const serviceAddressSchema = z
  .string()
  .url()
  .refine((address) => !/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(address), {
    message: '地址里不能带用户名和密码',
  });

export const createProviderSchema = z
  .strictObject({
    name: z.string().min(1).max(120),
    kind: providerKindSchema,
    baseUrl: serviceAddressSchema.optional().nullable(),
    modelsUrl: serviceAddressSchema.optional().nullable(),
    extraHeaders: z.record(z.string(), z.string()).optional(),
    sessionHeader: sessionHeaderSchema.nullable().optional(),
    /** Without it, what is given of the next two tells. */
    secretSource: secretSourceSchema.optional(),
    envVarName: z.string().regex(ENV_VAR_NAME_REGEX).optional().nullable(),
    secret: z.string().optional(),
    enabled: z.boolean().default(true),
  })
  .transform((d) => ({ ...d, secretSource: d.secretSource ?? (d.secret ? 'inline' : 'env') }))
  .refine(
    (d) => {
      if (d.secretSource === 'none') return true;
      if (d.secretSource === 'env') return Boolean(d.envVarName);
      return Boolean(d.secret && d.secret.trim().length > 0);
    },
    { message: '请填写环境变量名或密钥内容，或选择无需密钥' },
  )
  .refine((d) => !needsServiceAddress(d.kind) || Boolean(d.baseUrl), {
    message: SERVICE_ADDRESS_MISSING,
    path: ['baseUrl'],
  });

export const updateProviderSchema = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  kind: providerKindSchema.optional(),
  baseUrl: serviceAddressSchema.optional().nullable(),
  modelsUrl: serviceAddressSchema.optional().nullable(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  sessionHeader: sessionHeaderSchema.nullable().optional(),
  secretSource: secretSourceSchema.optional(),
  envVarName: z.string().regex(ENV_VAR_NAME_REGEX).optional().nullable(),
  secret: z.string().optional(),
  enabled: z.boolean().optional(),
});

// === Provider models ===

const MAX_CONTEXT_WINDOW = 10_000_000;

export const compactionPolicySchema = z.strictObject({
  // The derived reserve of the largest window has to fit, since the editor starts from it.
  reserveTokens: z.number().int().min(1024).max(MAX_CONTEXT_WINDOW),
  keepRecentTokens: z.number().int().min(1024).max(1_000_000),
});

/**
 * Parses provider_models.compaction_policy_json. '{}' means "derived from the window" and
 * returns null; anything else must be a complete policy, and unknown keys are rejected.
 */
export function parseCompactionPolicy(json: string): CompactionPolicy | null {
  const value: unknown = JSON.parse(json);
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  ) {
    return null;
  }
  return compactionPolicySchema.parse(value);
}

export const modelPricingSchema = z.strictObject({
  inputPerMillionUsd: z.number().nonnegative().optional(),
  cachedInputPerMillionUsd: z.number().nonnegative().optional(),
  outputPerMillionUsd: z.number().nonnegative().optional(),
});

/** Parses provider_models.pricing_json or listed_pricing_json; unknown keys are rejected. */
export function parseModelPricing(json: string): ModelPricing {
  return modelPricingSchema.parse(JSON.parse(json));
}

/** What a model costs: the owner's price, or the public one where the owner entered none. */
export function effectivePricing(row: {
  pricingJson: string;
  listedPricingJson: string;
}): ModelPricing {
  return { ...parseModelPricing(row.listedPricingJson), ...parseModelPricing(row.pricingJson) };
}

export const createProviderModelSchema = z.strictObject({
  modelId: z.string().min(1).max(160),
  displayName: z.string().min(1).max(160).optional(),
  category: modelCategorySchema.default('llm'),
  // Absent: a chat model is taken for one that sees pictures.
  visionMode: visionModeSchema.optional(),
  supportsThinking: z.boolean().default(false),
  // 0 is allowed because search, decision and transcribe rows have no context window.
  contextWindow: z.number().int().min(0).max(MAX_CONTEXT_WINDOW).default(128_000),
  // Absent: the route chooses one from the category and the window.
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
  toolTerminationClosure: z.boolean().default(false),
});

export const updateProviderModelSchema = z.strictObject({
  displayName: z.string().min(1).max(160).optional(),
  category: modelCategorySchema.optional(),
  visionMode: visionModeSchema.optional(),
  supportsThinking: z.boolean().optional(),
  contextWindow: z.number().int().min(0).max(MAX_CONTEXT_WINDOW).optional(),
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
  cacheTtlSec: z.number().int().min(0).max(86_400).optional(),
  toolTerminationClosure: z.boolean().optional(),
  // null switches the model back to the policy derived from its window.
  compactionPolicy: compactionPolicySchema.nullable().optional(),
  pricing: modelPricingSchema.optional(),
  /** Share of the compaction threshold above which a session is compacted once its cache expired; 0 turns it off. */
  idleCompactRatio: z.number().min(0).max(1).optional(),
});

/**
 * Cross-field check for a merged provider model row. Rows other than 'llm' are never
 * registered in pi, so they have no limits to check. The derived compaction policy always
 * passes, so editing an unrelated field of a small-window model never fails.
 * Returns an error message, or null when the row is valid.
 */
export function validateModelLimits(m: {
  category: ModelCategory;
  contextWindow: number;
  maxOutputTokens: number;
  storedPolicy: CompactionPolicy | null;
}): string | null {
  if (m.category !== 'llm') return null;
  if (m.contextWindow < 1024) {
    return `语言模型的上下文窗口至少为 1024（当前 ${m.contextWindow}）`;
  }
  if (m.maxOutputTokens >= m.contextWindow) {
    return `最大输出（${m.maxOutputTokens}）必须小于上下文窗口（${m.contextWindow}）`;
  }
  const policy = effectiveCompactionPolicy(m.contextWindow, m.storedPolicy);
  if (policy.reserveTokens >= m.contextWindow) {
    return `压缩预留（${policy.reserveTokens}）必须小于上下文窗口（${m.contextWindow}）`;
  }
  if (policy.keepRecentTokens >= m.contextWindow - policy.reserveTokens) {
    return `保留的近期内容（${policy.keepRecentTokens}）必须小于上下文窗口减去压缩预留（${
      m.contextWindow - policy.reserveTokens
    }）`;
  }
  return null;
}

/**
 * Cross-field check of a merged provider model row's idle compaction: above the ratio of the
 * compaction threshold the session must hold more than the recent part compaction keeps, or an
 * idle compaction would find nothing to summarise. Rows other than 'llm' never run a session.
 * Returns an error message, or null when the row is valid.
 */
export function validateIdleCompactRatio(m: {
  category: ModelCategory;
  contextWindow: number;
  storedPolicy: CompactionPolicy | null;
  idleCompactRatio: number;
}): string | null {
  if (m.category !== 'llm' || m.idleCompactRatio === 0) return null;
  const policy = effectiveCompactionPolicy(m.contextWindow, m.storedPolicy);
  if (m.idleCompactRatio * (m.contextWindow - policy.reserveTokens) > policy.keepRecentTokens) {
    return null;
  }
  return '空闲压缩阈值必须大于保留的最近上下文';
}

// === Model groups ===

/** The highest one the services take. */
export const MAX_TEMPERATURE = 2;

export const modelFallbackStepSchema = z.strictObject({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  thinkingLevel: thinkingLevelSchema.optional(),
  visionMode: visionModeSchema.optional(),
  temperature: z.number().min(0).max(MAX_TEMPERATURE).optional(),
});

export const modelGroupRolesSchema = z
  .partialRecord(modelRoleSchema, z.array(modelFallbackStepSchema))
  .refine(
    (roles) =>
      Object.entries(roles).every(
        ([role, steps]) => role === 'main' || steps.every((s) => s.temperature === undefined),
      ),
    { error: 'temperature 只能写在 main 里' },
  );

/** A role that is not listed falls back. */
export const modelGroupRoleModesSchema = z.partialRecord(
  modelRoleSchema,
  z.enum(['fallback', 'rotate']),
);

const modelGroupOptionFields = {
  thinkingChoiceLevels: z
    .array(thinkingLevelSchema)
    .max(6)
    .refine((levels) => new Set(levels).size === levels.length, {
      message: 'thinkingChoiceLevels 不能重复',
    }),
  lookupThinkingFloor: thinkingLevelSchema.nullable(),
  judgmentImageMode: z.enum(['text_description', 'raw_image']),
} satisfies Record<keyof ModelGroupOptions, z.ZodType>;

/** Options input: a field that is absent keeps its value. */
export const modelGroupOptionsInputSchema = z.strictObject(modelGroupOptionFields).partial();

/** Reads model_groups.options_json: the stored partial over the defaults. */
export function parseModelGroupOptions(json: string): ModelGroupOptions {
  const stored = z.object(modelGroupOptionFields).partial().parse(JSON.parse(json));
  return { ...DEFAULT_MODEL_GROUP_OPTIONS, ...stored };
}

export const createModelGroupSchema = z.strictObject({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(''),
  roles: modelGroupRolesSchema.default({}),
  roleModes: modelGroupRoleModesSchema.default({}),
  options: modelGroupOptionsInputSchema.default({}),
});

// A separate schema instead of createModelGroupSchema.partial(): partial() keeps the defaults,
// so a PATCH that only renames would also reset the description, the roles and their modes.
export const updateModelGroupSchema = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  roles: modelGroupRolesSchema.optional(),
  roleModes: modelGroupRoleModesSchema.optional(),
  options: modelGroupOptionsInputSchema.optional(),
});

// === Personas ===

const personaCapabilityFields = {
  workspace: z.enum(['off', 'files', 'commands']),
  webSearchEnabled: z.boolean(),
  fetchUrlEnabled: z.boolean(),
  bilibiliEnabled: z.boolean(),
  xPostEnabled: z.boolean(),
  douyinEnabled: z.boolean(),
  groupInfoEnabled: z.boolean(),
  wakeupEnabled: z.boolean(),
  memoryEnabled: z.boolean(),
  mediaInspectEnabled: z.boolean(),
  preSendInjectionCheck: z.boolean(),
  allowReplyQuote: z.boolean(),
  allowMention: z.boolean(),
  allowLinkCard: z.boolean(),
  allowUnsend: z.boolean(),
  joinNotices: z.boolean(),
  leaveNotices: z.boolean(),
  hideModelName: z.boolean(),
  splitMessages: z.boolean(),
  habitRepeats: z.number().int().min(0).max(HABIT_WINDOW),
  habitLongChars: z.number().int().min(0).max(1000),
} satisfies Record<keyof PersonaCapabilities, z.ZodType>;

/** Capability input: every field optional and without defaults, so a partial edit keeps the rest. */
export const personaCapabilitiesInputSchema = z.strictObject(personaCapabilityFields).partial();

/** The stored overrides of personas.capabilities_json; fields that are no settings are dropped. */
export function storedPersonaCapabilities(json: string): Partial<PersonaCapabilities> {
  return z.object(personaCapabilityFields).partial().parse(JSON.parse(json));
}

/** Reads personas.capabilities_json: the stored partial over the defaults. */
export function parsePersonaCapabilities(json: string): PersonaCapabilities {
  return { ...DEFAULT_PERSONA_CAPABILITIES, ...storedPersonaCapabilities(json) };
}

const personaAliasesSchema = z.array(z.string().min(1).max(64));

/** Reads personas.aliases_json. */
export function parsePersonaAliases(json: string): string[] {
  return personaAliasesSchema.parse(JSON.parse(json));
}

const unitInterval = z.number().min(0).max(1);

function intRange(min: number, max: number) {
  return z.number().int().min(min).max(max);
}

function numRange(min: number, max: number) {
  return z.number().min(min).max(max);
}

// The lower bounds keep every pacing and wait formula away from a division by zero or an empty
// sample window.
const judgmentConfigFields = {
  wakeThreshold: unitInterval,
  addresseeCandidates: intRange(0, 20),
  addresseeMarkThreshold: unitInterval,
  addresseeOthersThreshold: unitInterval,
  doneThreshold: unitInterval,
  waitMinSec: numRange(0, 600),
  waitMaxSec: numRange(0, 3600),
  notDoneWaitCadences: numRange(0, 20),
  followSplitterWaitCadences: numRange(0, 20),
  cadenceFloorSec: numRange(0.5, 600),
  cadenceDefaultSec: numRange(1, 600),
  cadenceMinSamples: intRange(1, 100),
  followThreshold: unitInterval,
  chimeThreshold: unitInterval,
  chimeStillThreshold: unitInterval,
  chimeWithinMessages: intRange(1, 100),
  chimeMaxWaitSec: intRange(1, 3600),
  chimePauseCadences: numRange(0, 20),
  chimePauseSpread: numRange(0, 5),
  lookupThreshold: unitInterval,
  recallThreshold: unitInterval,
  coveredThreshold: unitInterval,
  coveredWindowSec: intRange(0, 3600),
  preSendRetractedThreshold: unitInterval,
  preSendAnsweredThreshold: unitInterval,
  preSendReviseThreshold: unitInterval,
  preSendInjectionThreshold: unitInterval,
  preSendMaxRevisions: intRange(0, 5),
  paceMemorySteps: intRange(1, 10_000),
  paceSilenceStepSec: intRange(1, 86_400),
  pacePauseMaxSec: intRange(1, 86_400),
  normalPauseWindowGaps: intRange(2, 200),
  normalPauseMinGaps: intRange(1, 200),
  normalPauseDefaultSec: intRange(1, 86_400),
  normalPauseQuantileZ: numRange(0, 5),
  paceAlone: numRange(0, 100),
  paceCrowd: numRange(0, 100),
  paceGrowth: numRange(0.1, 100),
  paceStepLogit: numRange(0, 100),
  paceCap: unitInterval,
  inConversationWindowMessages: intRange(1, 100),
  inConversationWindowSec: intRange(1, 86_400),
  inputContextMessages: intRange(1, 100),
  inputTruncateChars: intRange(20, 10_000),
} satisfies Record<keyof PersonaJudgmentConfig, z.ZodNumber>;

type JudgmentConfigKey = keyof PersonaJudgmentConfig;

/** Pairs whose first field must not exceed the second; checked where both are numbers. */
const JUDGMENT_ORDER: ReadonlyArray<readonly [JudgmentConfigKey, JudgmentConfigKey]> = [
  ['waitMinSec', 'waitMaxSec'],
  ['paceAlone', 'paceCrowd'],
  ['normalPauseMinGaps', 'normalPauseWindowGaps'],
];

function withJudgmentOrder<T extends z.ZodType<Partial<Record<JudgmentConfigKey, number | null>>>>(
  schema: T,
): T {
  let out = schema;
  for (const [low, high] of JUDGMENT_ORDER) {
    out = out.refine(
      (c) => {
        const a = c[low];
        const b = c[high];
        return typeof a !== 'number' || typeof b !== 'number' || a <= b;
      },
      { message: `${low} 不能大于 ${high}`, path: [low] },
    );
  }
  return out;
}

function nullableFields<T extends Record<string, z.ZodNumber>>(
  fields: T,
): { [K in keyof T]: z.ZodNullable<T[K]> } {
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [key, field.nullable()]),
  ) as { [K in keyof T]: z.ZodNullable<T[K]> };
}

/** A complete judgment config, as stored in judgment config snapshots. */
export const fullJudgmentConfigSchema = withJudgmentOrder(z.strictObject(judgmentConfigFields));

const judgmentSettingFields = {
  wakeThreshold: judgmentConfigFields.wakeThreshold,
  followThreshold: judgmentConfigFields.followThreshold,
  chimeThreshold: judgmentConfigFields.chimeThreshold,
  paceCrowd: numRange(0, 10),
  waitMinSec: judgmentConfigFields.waitMinSec,
  waitMaxSec: judgmentConfigFields.waitMaxSec,
  chimeMaxWaitSec: judgmentConfigFields.chimeMaxWaitSec,
  coveredThreshold: judgmentConfigFields.coveredThreshold,
  lookupThreshold: judgmentConfigFields.lookupThreshold,
  recallThreshold: judgmentConfigFields.recallThreshold,
} satisfies Record<keyof PersonaJudgmentSettings, z.ZodNumber>;

/** Persona judgment input: every field optional, unknown keys rejected. */
export const personaJudgmentConfigSchema = withJudgmentOrder(
  z.strictObject(judgmentSettingFields).partial(),
);

/** PATCH form of the judgment input: null removes the stored override, so the default applies. */
export const personaJudgmentConfigPatchSchema = withJudgmentOrder(
  z.strictObject(nullableFields(judgmentSettingFields)).partial(),
);

/** The stored overrides of personas.judgment_config_json; unknown keys are dropped. */
export function storedJudgmentSettings(json: string): Partial<PersonaJudgmentSettings> {
  return z.object(judgmentSettingFields).partial().parse(JSON.parse(json));
}

/** The judgment settings a persona's row gives: its overrides over the defaults. */
export function judgmentSettingsOf(json: string): PersonaJudgmentSettings {
  return { ...DEFAULT_PERSONA_JUDGMENT_SETTINGS, ...storedJudgmentSettings(json) };
}

/** Values for a replay or a test: any number of the config, constants included. */
export const judgmentTuningSchema = z.strictObject(judgmentConfigFields).partial();
export type JudgmentTuning = Partial<PersonaJudgmentConfig>;

/**
 * Reads personas.judgment_config_json: the settings over the constants, and `tuning` over both.
 * The result is validated because the cross-field rules must hold after the merge as well.
 */
export function parsePersonaJudgmentConfig(
  json: string,
  tuning: JudgmentTuning = {},
): PersonaJudgmentConfig {
  const settings = judgmentSettingsOf(json);
  return fullJudgmentConfigSchema.parse({
    ...DEFAULT_PERSONA_JUDGMENT_CONFIG,
    ...settings,
    paceAlone: (tuning.paceCrowd ?? settings.paceCrowd) * PACE_ALONE_RATIO,
    ...tuning,
  });
}

const forgetAfterDaysField = intRange(1, 3650);

const forgetAfterDaysFields = {
  personal: forgetAfterDaysField,
  group_meme: forgetAfterDaysField,
  bot_directive: forgetAfterDaysField,
  ephemeral_event: forgetAfterDaysField,
  news: forgetAfterDaysField,
} satisfies Record<MemoryCategory, z.ZodNumber>;

const memorySettingFields = {
  maxEntriesPerNotebook: intRange(10, 1000),
  extractDecisionGate: unitInterval,
} satisfies Record<Exclude<keyof PersonaMemorySettings, 'forgetAfterDays'>, z.ZodNumber>;

/** Persona memory input: every field optional, unknown keys rejected. */
export const personaMemoryConfigSchema = z
  .strictObject({
    ...memorySettingFields,
    forgetAfterDays: z.strictObject(forgetAfterDaysFields).partial(),
  })
  .partial();

/**
 * PATCH form of the memory input: null removes the stored override, so the default applies;
 * the days of a category are removed the same way.
 */
export const personaMemoryConfigPatchSchema = z
  .strictObject({
    ...nullableFields(memorySettingFields),
    forgetAfterDays: z.strictObject(nullableFields(forgetAfterDaysFields)).partial(),
  })
  .partial();

/** The stored overrides of personas.memory_config_json; unknown keys are dropped. */
export function storedMemorySettings(json: string): z.infer<typeof personaMemoryConfigSchema> {
  return z
    .object({ ...memorySettingFields, forgetAfterDays: z.object(forgetAfterDaysFields).partial() })
    .partial()
    .parse(JSON.parse(json));
}

/** The memory settings a persona's row gives: its overrides over the defaults. */
export function memorySettingsOf(json: string): PersonaMemorySettings {
  const stored = storedMemorySettings(json);
  return {
    ...DEFAULT_PERSONA_MEMORY_SETTINGS,
    ...stored,
    forgetAfterDays: {
      ...DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays,
      ...stored.forgetAfterDays,
    },
  };
}

export type MemoryTuning = Partial<PersonaMemoryConfig>;

/** Reads personas.memory_config_json: the settings over the constants, and `tuning` over both. */
export function parsePersonaMemoryConfig(
  json: string,
  tuning: MemoryTuning = {},
): PersonaMemoryConfig {
  return { ...memoryConfigOf(memorySettingsOf(json)), ...tuning };
}

/** First-person rules shown in every judgment input after the name line. */
const judgmentRulesField = z.string().max(2000);

export const createPersonaSchema = z.strictObject({
  name: z.string().min(1).max(120),
  aliases: personaAliasesSchema.default([]),
  systemPrompt: z.string().default(''),
  background: z.string().default(''),
  judgmentRules: judgmentRulesField.default(''),
  capabilities: personaCapabilitiesInputSchema.optional(),
  judgmentConfig: personaJudgmentConfigSchema.optional(),
  memoryConfig: personaMemoryConfigSchema.optional(),
  stickerPackIds: z.array(z.string()).optional(),
});

// A separate schema instead of createPersonaSchema.partial(): partial() keeps the defaults,
// so a PATCH that only renames would also clear aliases, prompt and background.
export const updatePersonaSchema = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  aliases: personaAliasesSchema.optional(),
  systemPrompt: z.string().optional(),
  background: z.string().optional(),
  judgmentRules: judgmentRulesField.optional(),
  capabilities: personaCapabilitiesInputSchema.optional(),
  judgmentConfig: personaJudgmentConfigPatchSchema.optional(),
  memoryConfig: personaMemoryConfigPatchSchema.optional(),
  stickerPackIds: z.array(z.string()).optional(),
});

// === Accounts, entities, users, groups ===

export const createAccountSchema = z.strictObject({
  name: z.string().min(1).max(120),
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  markdownEnabled: z.boolean().default(true),
});

// A separate schema instead of createAccountSchema.partial(): partial() keeps the defaults,
// so a PATCH that only renames would also switch markdown back on.
export const updateAccountSchema = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  appId: z.string().min(1).optional(),
  appSecret: z.string().min(1).optional(),
  markdownEnabled: z.boolean().optional(),
});

export const chatTypeSchema = z.enum(['group', 'dm']) satisfies z.ZodType<ChatType>;

export const createEntityBaseSchema = z.strictObject({
  accountId: z.string().min(1),
  groupId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  platformTargetId: z.string().min(1).optional(),
  personaId: z.string().min(1),
  modelGroupId: z.string().min(1),
  chatType: chatTypeSchema.default('group'),
  enabled: z.boolean().default(true),
});

export const createEntitySchema = createEntityBaseSchema.refine(
  (d) => {
    if (d.chatType === 'group') return Boolean(d.groupId);
    return Boolean(d.groupId || d.userId || d.platformTargetId);
  },
  { message: '群聊需选择群组，私聊需选择用户或填写对方平台 ID' },
);

export const updateEntitySchema = z.strictObject({
  personaId: z.string().min(1).optional(),
  modelGroupId: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
});

/** groupId names the new account's own record of the chat, when it has a separate one. */
export const switchEntityAccountSchema = z.strictObject({
  accountId: z.string().min(1),
  groupId: z.string().min(1).optional(),
});

export const updateUserSchema = z.strictObject({
  displayName: z.string().max(120).optional(),
  isOperator: z.boolean().optional(),
  salutation: z.string().max(64).nullable().optional(),
  isBotManual: z.boolean().optional(),
  botAllowAtReply: z.boolean().optional(),
  botCountInPace: z.boolean().optional(),
  decisionOddsMultiplier: z.number().min(0.05).max(20).optional(),
});

export const updateGroupSchema = z.strictObject({
  name: z.string().max(120).optional(),
  notes: z.string().max(1000).nullable().optional(),
});

// === Skills ===

export const previewSkillsSchema = z.strictObject({
  url: z.string().min(1).max(2000),
});

export const addSkillsSchema = z.strictObject({
  repo: z.string().regex(/^[\w-]{1,64}\/[\w.-]{1,100}$/),
  ref: z.string().min(1).max(255).nullable(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  /** The folders of the chosen skills, as the preview named them. */
  paths: z.array(z.string().max(1000)).min(1).max(100),
  personaIds: z.array(z.string().min(1)),
});

export const updateSkillSchema = z.strictObject({
  personaIds: z.array(z.string().min(1)),
});

// === Sticker packs ===

export const createStickerPackSchema = z.strictObject({
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
});

export const updateStickerPackSchema = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  description: z.string().min(1).max(1000).optional(),
});

export const updateStickerSchema = z.strictObject({
  /** Another pack to move it to. */
  packId: z.string().min(1).optional(),
  shortCode: z.string().min(1).max(64).optional(),
  description: z.string().min(1).max(1000).optional(),
});

// === Long-term memory ===

export const memoryCategorySchema = z.enum([
  'personal',
  'group_meme',
  'bot_directive',
  'ephemeral_event',
  'news',
]) satisfies z.ZodType<MemoryCategory>;

export const memoryEndReasonSchema = z.enum([
  'faded',
  'trimmed',
  'merged',
  'model_delete',
  'owner_delete',
]) satisfies z.ZodType<MemoryEndReason>;

const exitReasonSchema = z.enum([
  'compaction',
  'reset',
  'prompt_change',
  'persona_change',
  'backlog',
  'manual',
  'account_switch',
  'memory_off',
]) satisfies z.ZodType<ExitReason>;

const rejectReasonSchema = z.enum([
  'unknown_op',
  'field_count',
  'bad_category',
  'bad_about',
  'unknown_uid',
  'self_about',
  'bad_source',
  'source_outside_batch',
  'unknown_entry',
  'entry_reused',
  'merge_needs_two',
  'empty_content',
  'too_long',
  'example_copied',
  'owner_word',
  'already_forgotten',
  'mixed_category',
  'mixed_about',
  'entry_changed',
]) satisfies z.ZodType<RejectReason>;

const seqField = z.number().int().nonnegative();
const countOf = z.number().int().nonnegative();
const timeField = z.number().int().nonnegative();
const memoryIdList = z.array(z.string().min(1));

const oneShotAttemptRecordSchema: z.ZodType<OneShotAttemptRecord> = z.strictObject({
  providerId: z.string(),
  modelId: z.string(),
  durationMs: z.number().nonnegative(),
  status: z.enum(['ok', 'bad_answer', 'error']),
  category: z.string().nullable(),
  error: z.string().nullable(),
  answer: z.string().nullable(),
});

const rejectedLineSchema = z.strictObject({ line: z.string(), reason: rejectReasonSchema });

const appliedOpSchema: z.ZodType<AppliedOp> = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('add'),
    memoryId: z.string().min(1),
    content: z.string(),
    ownerWordReplaced: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('rewrite'),
    memoryId: z.string().min(1),
    before: z.string(),
    after: z.string(),
    halfLifeBefore: z.number().positive(),
    halfLifeAfter: z.number().positive(),
    ownerWordReplaced: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('merge'),
    memoryId: z.string().min(1),
    fromIds: memoryIdList.min(2),
    content: z.string(),
    halfLifeAfter: z.number().positive(),
    ownerWordReplaced: z.boolean(),
  }),
  z.strictObject({ op: z.literal('delete'), memoryId: z.string().min(1), content: z.string() }),
]);

/** memory_logs.detail_json: checked when a log is written and again when it is read. */
export const memoryLogDetailSchema: z.ZodType<MemoryLogDetail> = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('position'),
    spanId: z.string().min(1),
    accountId: z.string().min(1),
    reason: exitReasonSchema,
    leftToSeq: seqField,
    releaseToSeq: seqField,
  }),
  z.strictObject({
    action: z.literal('gate'),
    spanId: z.string().min(1),
    fromSeq: seqField,
    toSeq: seqField,
    probability: unitInterval.nullable(),
    threshold: unitInterval,
    passed: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('extract'),
    spanId: z.string().min(1),
    fromSeq: seqField,
    toSeq: seqField,
    beforeRows: countOf,
    afterRows: countOf,
    gate: unitInterval.nullable(),
    answer: z.string(),
    applied: z.array(appliedOpSchema),
    rejected: z.array(rejectedLineSchema),
    attempts: z.array(oneShotAttemptRecordSchema),
  }),
  z.strictObject({
    action: z.literal('extract_failed'),
    spanId: z.string().min(1),
    fromSeq: seqField,
    toSeq: seqField,
    gate: unitInterval.nullable(),
    kind: z.enum(['batch', 'service']),
    failures: countOf,
    attempts: z.array(oneShotAttemptRecordSchema),
  }),
  z.strictObject({
    action: z.literal('batch_skipped'),
    spanId: z.string().min(1),
    fromSeq: seqField,
    toSeq: seqField,
    failures: countOf,
  }),
  z.strictObject({
    action: z.literal('age_skipped'),
    spanId: z.string().min(1),
    fromSeq: seqField,
    toSeq: seqField,
    rows: countOf,
    maxAgeDays: countOf,
  }),
  z.strictObject({
    action: z.literal('compact'),
    before: countOf,
    target: countOf,
    answer: z.string().nullable(),
    merged: z.array(z.strictObject({ into: z.string().min(1), from: memoryIdList.min(2) })),
    rejected: z.array(rejectedLineSchema),
    attempts: z.array(oneShotAttemptRecordSchema),
  }),
  z.strictObject({
    action: z.literal('trim'),
    removed: memoryIdList,
    reason: z.enum(['over_target', 'merge_failed']),
  }),
  z.strictObject({
    action: z.literal('forget'),
    memoryId: z.string().min(1),
    category: memoryCategorySchema,
    halfLifeDays: z.number().positive(),
    lastReviewedAt: timeField,
    forgetAt: timeField,
  }),
  z.strictObject({
    action: z.literal('recall_tool'),
    query: z.string(),
    picked: memoryIdList,
    answer: z.string().nullable(),
    attempts: z.array(oneShotAttemptRecordSchema),
  }),
  z.strictObject({
    action: z.literal('remember'),
    memoryId: z.string().min(1),
    sourceMessageId: z.string().min(1),
  }),
  z.strictObject({
    action: z.enum(['owner_create', 'owner_edit', 'owner_pin', 'owner_unpin', 'owner_delete']),
    memoryId: z.string().min(1),
    before: z.string().nullable(),
    after: z.string().nullable(),
  }),
]);

/** Whom an owner entry is about: the whole chat, or one or more members (users.id). */
export const memoryAboutInputSchema = z.union(
  [
    z.strictObject({ group: z.literal(true) }),
    z.strictObject({
      userIds: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .refine((ids) => new Set(ids).size === ids.length, { message: 'userIds 不能重复' }),
    }),
  ],
  { error: 'about 要写成 {"group":true} 或 {"userIds":["usr_…"]}，最多 20 个人，不能重复' },
);

// Content is sanitized and measured against settings.memory.entryMaxChars by the route.
export const createMemoryEntrySchema = z.strictObject({
  groupId: z.string().min(1),
  personaId: z.string().min(1),
  category: memoryCategorySchema,
  content: z.string().min(1),
  about: memoryAboutInputSchema,
});

/** An edit changes what the entry says, never its forgetting curve. */
export const updateMemoryEntrySchema = z.strictObject({
  content: z.string().min(1).optional(),
  category: memoryCategorySchema.optional(),
  about: memoryAboutInputSchema.optional(),
});

// === Media library ===

export const mediaListQuerySchema = z.strictObject({
  kind: z.enum(['image', 'gif', 'video']).optional(),
  state: z.enum(['manual', 'auto', 'pending', 'failed']).optional(),
  cached: z.enum(['yes', 'no']).optional(),
  /** LIKE over the manual and auto descriptions and the OCR text. */
  q: z.string().min(1).max(100).optional(),
  /** "<lastSeenAt>:<contentId>" of the last item of the previous page. */
  cursor: z
    .string()
    .regex(/^\d+:[0-9a-f]{32,64}$/)
    .optional(),
  // Query strings are digits only: no sign, no spaces, no leading zero.
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/, '必须是正整数')
    .transform(Number)
    .pipe(z.number().max(100))
    .default(50),
});

export const updateMediaSchema = z.strictObject({
  // Checked, never trimmed: the owner sees exactly what is stored.
  manualDescription: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[^\r\n]*$/, '说明只能写一行')
    .refine((s) => s.trim() === s, { message: '说明前后不能有空白' })
    .nullable(),
});

// === Bilibili login ===

/**
 * PUT /api/bilibili/sessdata. The cookie value as the browser shows it; the character set keeps
 * anything that could break the cookie file line (tab, newline, space, ';') out.
 */
export const sessdataSchema = z.strictObject({
  value: z.string().regex(/^[A-Za-z0-9%,*._-]{1,512}$/),
});

// === Wakeups ===

export const wakeupStatusSchema = z.enum([
  'scheduled',
  'fired',
  'delivered',
  'cancelled',
  'missed',
]) satisfies z.ZodType<WakeupStatus>;

export const wakeupStatusReasonSchema = z.enum([
  'cancelled_by_agent',
  'cancelled_by_owner',
  'missed_entity_disabled',
  'missed_turn_failed',
  'missed_capability_off',
]) satisfies z.ZodType<WakeupStatusReason>;

export const wakeupCreatorSchema = z.enum(['agent', 'owner']) satisfies z.ZodType<WakeupCreator>;

/** 'YYYY-MM-DD HH:mm' in the app time zone; whether the time exists there is checked later. */
export const localDateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/, '时间要写成 2026-12-30T20:15')
  .transform((time) => time.replace('T', ' '));

// The prompt is checked against settings.wakeup.promptMaxChars by the service, not here.
export const createWakeupSchema = z.strictObject({
  entityId: z.string().min(1),
  at: localDateTimeSchema,
  prompt: z.string(),
});

export const updateWakeupSchema = z
  .strictObject({
    at: localDateTimeSchema.optional(),
    prompt: z.string().optional(),
  })
  .refine((b) => b.at !== undefined || b.prompt !== undefined, {
    message: '至少修改时间或提示中的一项',
  });

/** "{fireAt}:{id}" of the last row of the previous page; pages are ordered by (fire_at DESC, id DESC). */
export const wakeupCursorSchema = z.string().regex(/^\d{1,15}:[A-Za-z0-9_]{1,64}$/);
