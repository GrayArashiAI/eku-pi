import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODEL_GROUP_OPTIONS,
  DEFAULT_PERSONA_CAPABILITIES,
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  DEFAULT_PERSONA_JUDGMENT_SETTINGS,
  DEFAULT_PERSONA_MEMORY_CONFIG,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
  defaultMaxOutputTokens,
  deriveCompactionPolicy,
  effectiveCompactionPolicy,
} from '../types/domain.js';
import {
  compactionPolicySchema,
  createPersonaSchema,
  createProviderSchema,
  createWakeupSchema,
  judgmentSettingsOf,
  judgmentTuningSchema,
  mediaListQuerySchema,
  memorySettingsOf,
  modelGroupOptionsInputSchema,
  parseCompactionPolicy,
  parseModelGroupOptions,
  parseModelPricing,
  parsePersonaAliases,
  parsePersonaCapabilities,
  parsePersonaJudgmentConfig,
  parsePersonaMemoryConfig,
  personaCapabilitiesInputSchema,
  personaJudgmentConfigSchema,
  personaMemoryConfigPatchSchema,
  personaMemoryConfigSchema,
  sessdataSchema,
  updateAccountSchema,
  updateMediaSchema,
  updateModelGroupSchema,
  updatePersonaSchema,
  updateProviderModelSchema,
  updateProviderSchema,
  updateWakeupSchema,
  validateIdleCompactRatio,
  validateModelLimits,
  wakeupCursorSchema,
  wakeupStatusSchema,
} from './api.js';
import { entityIdSchema } from './ids.js';
import {
  appSettingsInputSchema,
  appSettingsSchema,
  DEFAULT_APP_SETTINGS,
  isValidTimeZone,
} from './settings.js';

describe('app settings schema', () => {
  const gateway = (patch: Record<string, unknown>) => ({
    ...DEFAULT_APP_SETTINGS,
    gateway: { ...DEFAULT_APP_SETTINGS.gateway, ...patch },
  });

  it('fills every default from an empty object', () => {
    expect(DEFAULT_APP_SETTINGS).toEqual({
      timeZone: null,
      gateway: {
        initialContextMessages: 30,
        maxDeliveredMessages: 100,
        triggerMaxAgeSec: 600,
        sendApprovalWaitSec: 60,
      },
      media: {
        downloadKinds: ['image', 'gif', 'video', 'audio'],
        cacheMaxBytes: 1_000_000_000,
      },
      transcript: { showReasons: false },
    });
    // A stored row missing one field of a section reads that field as its default.
    expect(appSettingsSchema.parse({ gateway: { maxDeliveredMessages: 50 } }).gateway).toEqual({
      ...DEFAULT_APP_SETTINGS.gateway,
      maxDeliveredMessages: 50,
    });
  });

  it('drops unknown stored fields and rejects them in the PUT form', () => {
    expect(
      appSettingsSchema.parse({
        timeZone: 'Asia/Tokyo',
        gateway: { triggerMaxAgeSec: 300, notStartedRetrySec: 30 },
        sandbox: { bashDefaultTimeoutSec: 30 },
      }),
    ).toEqual({ ...gateway({ triggerMaxAgeSec: 300 }), timeZone: 'Asia/Tokyo' });
    expect(appSettingsInputSchema.safeParse({ ...DEFAULT_APP_SETTINGS, sandbox: {} }).success).toBe(
      false,
    );
    expect(appSettingsInputSchema.safeParse(gateway({ notStartedRetrySec: 30 })).success).toBe(
      false,
    );
  });

  it('requires every field in the PUT form', () => {
    expect(appSettingsInputSchema.parse(DEFAULT_APP_SETTINGS)).toEqual(DEFAULT_APP_SETTINGS);
    expect(appSettingsInputSchema.safeParse({}).success).toBe(false);
    const { media: _media, ...withoutMedia } = DEFAULT_APP_SETTINGS;
    expect(appSettingsInputSchema.safeParse(withoutMedia).success).toBe(false);
    const { cacheMaxBytes: _cache, ...partialMedia } = DEFAULT_APP_SETTINGS.media;
    expect(
      appSettingsInputSchema.safeParse({ ...DEFAULT_APP_SETTINGS, media: partialMedia }).success,
    ).toBe(false);
  });

  it('accepts IANA zones only', () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    // Current IANA names that Intl.supportedValuesOf lists under their legacy links.
    for (const tz of [
      'Asia/Kolkata',
      'Etc/UTC',
      'Europe/Kyiv',
      'Asia/Ho_Chi_Minh',
      'America/Argentina/Buenos_Aires',
    ]) {
      expect(isValidTimeZone(tz)).toBe(true);
    }
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
    expect(isValidTimeZone('+08:00')).toBe(false);
    expect(isValidTimeZone('-0800')).toBe(false);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(appSettingsSchema.safeParse({ timeZone: 'Asia/Tokyo' }).success).toBe(true);
    expect(
      appSettingsInputSchema.safeParse({ ...DEFAULT_APP_SETTINGS, timeZone: 'Asia/Kolkata' })
        .success,
    ).toBe(true);
    expect(
      appSettingsInputSchema.safeParse({ ...DEFAULT_APP_SETTINGS, timeZone: null }).success,
    ).toBe(true);
    expect(appSettingsSchema.safeParse({ timeZone: '' }).success).toBe(false);
    expect(appSettingsSchema.safeParse({ timeZone: '+08:00' }).success).toBe(false);
    expect(appSettingsSchema.safeParse({ timeZone: 'Mars/Base' }).success).toBe(false);
  });

  it('bounds every number', () => {
    const bounds: Array<[string, number, number]> = [
      ['initialContextMessages', 0, 200],
      ['maxDeliveredMessages', 1, 500],
      ['triggerMaxAgeSec', 60, 86_400],
      ['sendApprovalWaitSec', 10, 3600],
    ];
    for (const [key, min, max] of bounds) {
      const ok = (value: unknown) =>
        appSettingsInputSchema.safeParse(gateway({ [key]: value })).success;
      expect([min, max].map(ok), key).toEqual([true, true]);
      expect([min - 1, max + 1, min + 0.5, String(min), null].map(ok), key).toEqual(
        Array(5).fill(false),
      );
    }
    const cache = (value: unknown) =>
      appSettingsSchema.safeParse({ media: { cacheMaxBytes: value } }).success;
    expect([1_000_000_000, 1_000_000_000_000].map(cache)).toEqual([true, true]);
    expect([999_999_999, 1_000_000_000_001, null].map(cache)).toEqual([false, false, false]);
  });

  it('takes each download kind once', () => {
    const kinds = (value: unknown) =>
      appSettingsSchema.safeParse({ media: { downloadKinds: value } }).success;
    expect(kinds([])).toBe(true);
    expect(kinds(['image', 'file'])).toBe(true);
    expect(kinds(['image', 'image'])).toBe(false);
    expect(kinds(['sticker'])).toBe(false);
  });
});

describe('model limits', () => {
  it('derives compaction policies and output limits from the window', () => {
    expect(deriveCompactionPolicy(128_000)).toEqual({
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });
    expect(deriveCompactionPolicy(8192)).toEqual({ reserveTokens: 2048, keepRecentTokens: 2048 });
    expect(deriveCompactionPolicy(200_000).reserveTokens).toBe(16_384);
    // A larger window no longer moves the point where the session is compacted.
    for (const contextWindow of [1_048_576, 10_000_000]) {
      const policy = deriveCompactionPolicy(contextWindow);
      expect(contextWindow - policy.reserveTokens).toBe(200_000);
      expect(compactionPolicySchema.parse(policy)).toEqual(policy);
    }
    expect(defaultMaxOutputTokens(8192)).toBe(4096);
    expect(defaultMaxOutputTokens(128_000)).toBe(8192);
    const stored = { reserveTokens: 4096, keepRecentTokens: 8192 };
    expect(effectiveCompactionPolicy(128_000, stored)).toBe(stored);
  });

  it('validates llm rows and skips other categories', () => {
    const llm = { category: 'llm' as const, contextWindow: 32_000, maxOutputTokens: 8192 };
    expect(validateModelLimits({ ...llm, storedPolicy: null })).toBeNull();
    expect(
      validateModelLimits({
        ...llm,
        storedPolicy: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
      }),
    ).toMatch(/保留/);
    expect(
      validateModelLimits({
        ...llm,
        storedPolicy: { reserveTokens: 32_000, keepRecentTokens: 1024 },
      }),
    ).toMatch(/压缩预留/);
    expect(validateModelLimits({ ...llm, maxOutputTokens: 32_000, storedPolicy: null })).toMatch(
      /最大输出/,
    );
    expect(
      validateModelLimits({
        ...llm,
        contextWindow: 1000,
        maxOutputTokens: 500,
        storedPolicy: null,
      }),
    ).toMatch(/1024/);
    expect(
      validateModelLimits({
        category: 'search',
        contextWindow: 0,
        maxOutputTokens: 8192,
        storedPolicy: null,
      }),
    ).toBeNull();
    // The derived policy keeps small windows valid.
    expect(
      validateModelLimits({
        category: 'llm',
        contextWindow: 1024,
        maxOutputTokens: defaultMaxOutputTokens(1024),
        storedPolicy: null,
      }),
    ).toBeNull();
  });

  it('parses stored policy and pricing JSON strictly', () => {
    expect(parseCompactionPolicy('{}')).toBeNull();
    expect(parseCompactionPolicy('{"reserveTokens":4096,"keepRecentTokens":8192}')).toEqual({
      reserveTokens: 4096,
      keepRecentTokens: 8192,
    });
    expect(() => parseCompactionPolicy('{"reserveTokens":4096}')).toThrow();
    expect(() =>
      parseCompactionPolicy('{"reserveTokens":4096,"keepRecentTokens":8192,"enabled":true}'),
    ).toThrow();
    expect(() => parseCompactionPolicy('null')).toThrow();
    expect(parseModelPricing('{}')).toEqual({});
    expect(parseModelPricing('{"inputPerMillionUsd":0.5}')).toEqual({ inputPerMillionUsd: 0.5 });
    expect(() => parseModelPricing('{"input":0.5}')).toThrow();
    expect(updateProviderModelSchema.parse({ compactionPolicy: null })).toEqual({
      compactionPolicy: null,
    });
    expect(updateProviderModelSchema.safeParse({ maxTokens: 10 }).success).toBe(false);
  });

  it('bounds the idle compaction ratio and checks it against the effective policy', () => {
    expect(updateProviderModelSchema.parse({ idleCompactRatio: 0 })).toEqual({
      idleCompactRatio: 0,
    });
    expect(updateProviderModelSchema.safeParse({ idleCompactRatio: 1 }).success).toBe(true);
    expect(updateProviderModelSchema.safeParse({ idleCompactRatio: -0.1 }).success).toBe(false);
    expect(updateProviderModelSchema.safeParse({ idleCompactRatio: 1.1 }).success).toBe(false);
    expect(updateProviderModelSchema.safeParse({ idleCompactRatio: null }).success).toBe(false);

    const llm = { category: 'llm' as const, contextWindow: 128_000, storedPolicy: null };
    // (128000 - 16384) × 0.5 = 55808 > 20000 kept tokens.
    expect(validateIdleCompactRatio({ ...llm, idleCompactRatio: 0.5 })).toBeNull();
    // (128000 - 16384) × 0.17 = 18975 ≤ 20000.
    expect(validateIdleCompactRatio({ ...llm, idleCompactRatio: 0.17 })).toBe(
      '空闲压缩阈值必须大于保留的最近上下文',
    );
    expect(validateIdleCompactRatio({ ...llm, idleCompactRatio: 0 })).toBeNull();
    const stored = { reserveTokens: 1024, keepRecentTokens: 30_000 };
    expect(
      validateIdleCompactRatio({
        ...llm,
        contextWindow: 32_768,
        storedPolicy: stored,
        idleCompactRatio: 0.5,
      }),
    ).not.toBeNull();
    expect(
      validateIdleCompactRatio({
        ...llm,
        contextWindow: 32_768,
        storedPolicy: stored,
        idleCompactRatio: 0.95,
      }),
    ).toBeNull();
    expect(
      validateIdleCompactRatio({
        category: 'decision',
        contextWindow: 0,
        storedPolicy: null,
        idleCompactRatio: 0.5,
      }),
    ).toBeNull();
    // The default ratio passes with the derived policy of every window, small ones included.
    for (const contextWindow of [1024, 8192, 32_768, 65_536, 80_000, 128_000, 1_000_000]) {
      expect(
        validateIdleCompactRatio({ ...llm, contextWindow, idleCompactRatio: 0.5 }),
        String(contextWindow),
      ).toBeNull();
    }
  });
});

describe('persona config schemas', () => {
  it('rejects unknown judgment keys and a minimum wait above the maximum', () => {
    expect(personaJudgmentConfigSchema.parse({ waitMinSec: 1 })).toEqual({ waitMinSec: 1 });
    expect(personaJudgmentConfigSchema.safeParse({ waitMinSecs: 1 }).success).toBe(false);
    expect(personaJudgmentConfigSchema.safeParse({ waitMinSec: 30, waitMaxSec: 10 }).success).toBe(
      false,
    );
    expect(personaJudgmentConfigSchema.safeParse({ wakeThreshold: 1.5 }).success).toBe(false);
    expect(personaJudgmentConfigSchema.safeParse({ chimeMaxWaitSec: 2.5 }).success).toBe(false);
    // A constant is no setting.
    expect(personaJudgmentConfigSchema.safeParse({ doneThreshold: 0.6 }).success).toBe(false);
    expect(personaJudgmentConfigSchema.safeParse({ paceCrowd: 10 }).success).toBe(true);
    expect(personaJudgmentConfigSchema.safeParse({ paceCrowd: 10.1 }).success).toBe(false);
  });

  it('re-validates the merged judgment config', () => {
    expect(parsePersonaJudgmentConfig('{}')).toEqual(DEFAULT_PERSONA_JUDGMENT_CONFIG);
    expect(parsePersonaJudgmentConfig('{"waitMinSec":5}').waitMinSec).toBe(5);
    // Valid alone, but larger than the default waitMaxSec of 20 once merged.
    expect(() => parsePersonaJudgmentConfig('{"waitMinSec":30}')).toThrow();
    expect(() => parsePersonaJudgmentConfig('{"waitMinSec":"soon"}')).toThrow();
    // What a stored row holds besides the settings is dropped.
    expect(parsePersonaJudgmentConfig('{"doneThreshold":0.9,"unknown":1}')).toEqual(
      DEFAULT_PERSONA_JUDGMENT_CONFIG,
    );
    expect(judgmentSettingsOf('{"wakeThreshold":0.4,"doneThreshold":0.9}')).toEqual({
      ...DEFAULT_PERSONA_JUDGMENT_SETTINGS,
      wakeThreshold: 0.4,
    });
  });

  it('scales the share with one other person along with the one in a crowd', () => {
    expect(DEFAULT_PERSONA_JUDGMENT_CONFIG.paceAlone).toBeCloseTo(
      (DEFAULT_PERSONA_JUDGMENT_CONFIG.paceCrowd * 5) / 12,
      12,
    );
    const talkative = parsePersonaJudgmentConfig('{"paceCrowd":6}');
    expect(talkative.paceAlone).toBeCloseTo(2.5, 12);
    const silent = parsePersonaJudgmentConfig('{"paceCrowd":0}');
    expect([silent.paceAlone, silent.paceCrowd]).toEqual([0, 0]);
    // A tuned share scales it as a stored one does, unless the tuning sets both.
    expect(parsePersonaJudgmentConfig('{}', { paceCrowd: 6 }).paceAlone).toBeCloseTo(2.5, 12);
    expect(parsePersonaJudgmentConfig('{}', { paceCrowd: 0.3 }).paceAlone).toBeCloseTo(0.125, 12);
    expect(parsePersonaJudgmentConfig('{}', { paceCrowd: 6, paceAlone: 1 }).paceAlone).toBe(1);
  });

  it('puts a tuning over the settings and checks the result', () => {
    const tuned = parsePersonaJudgmentConfig('{"wakeThreshold":0.4}', {
      wakeThreshold: 0.3,
      doneThreshold: 0.9,
    });
    expect([tuned.wakeThreshold, tuned.doneThreshold]).toEqual([0.3, 0.9]);
    expect(() => parsePersonaJudgmentConfig('{}', { normalPauseMinGaps: 21 })).toThrow();
    expect(parsePersonaMemoryConfig('{}', { extractBatchSize: 3 }).extractBatchSize).toBe(3);
  });

  it('has the judgment defaults and bounds every field away from a division by zero', () => {
    expect(DEFAULT_PERSONA_JUDGMENT_CONFIG).toMatchObject({
      doneThreshold: 0.5,
      notDoneWaitCadences: 1.5,
      followSplitterWaitCadences: 2,
      cadenceFloorSec: 3,
      cadenceDefaultSec: 10,
      cadenceMinSamples: 3,
      chimePauseCadences: 2,
      chimePauseSpread: 0.9,
      preSendMaxRevisions: 1,
      normalPauseWindowGaps: 20,
      normalPauseMinGaps: 10,
      normalPauseDefaultSec: 600,
      normalPauseQuantileZ: 1.645,
    });
    for (const bad of [
      { addresseeCandidates: 21 },
      { doneThreshold: 1.01 },
      { cadenceFloorSec: 0.4 },
      { cadenceDefaultSec: 0.5 },
      { cadenceMinSamples: 0 },
      { chimeWithinMessages: 0 },
      { chimeMaxWaitSec: 0 },
      { chimePauseSpread: 5.1 },
      { preSendMaxRevisions: 6 },
      { paceMemorySteps: 0 },
      { paceSilenceStepSec: 0 },
      { pacePauseMaxSec: 0 },
      { normalPauseWindowGaps: 1 },
      { normalPauseMinGaps: 0 },
      { normalPauseDefaultSec: 0 },
      { normalPauseQuantileZ: -0.1 },
      { paceGrowth: 0 },
      { inConversationWindowMessages: 0 },
      { inConversationWindowSec: 0 },
      { inputContextMessages: 0 },
      { inputTruncateChars: 19 },
    ]) {
      expect(judgmentTuningSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('accepts null judgment fields only in the PATCH form', () => {
    expect(updatePersonaSchema.parse({ judgmentConfig: { wakeThreshold: null } })).toEqual({
      judgmentConfig: { wakeThreshold: null },
    });
    expect(
      updatePersonaSchema.safeParse({ judgmentConfig: { waitMinSec: 30, waitMaxSec: 10 } }).success,
    ).toBe(false);
    // A null side is not compared; the route checks the merged result.
    expect(
      updatePersonaSchema.safeParse({ judgmentConfig: { waitMinSec: 30, waitMaxSec: null } })
        .success,
    ).toBe(true);
    expect(updatePersonaSchema.safeParse({ judgmentConfig: { nope: null } }).success).toBe(false);
    expect(
      createPersonaSchema.safeParse({ name: 'x', judgmentConfig: { wakeThreshold: null } }).success,
    ).toBe(false);
    expect(personaJudgmentConfigSchema.safeParse({ wakeThreshold: null }).success).toBe(false);
  });

  it('validates judgment rules and the thinking levels offered to pre_reply', () => {
    expect(createPersonaSchema.parse({ name: 'x' }).judgmentRules).toBe('');
    expect(
      createPersonaSchema.safeParse({ name: 'x', judgmentRules: 'a'.repeat(2001) }).success,
    ).toBe(false);
    expect(updatePersonaSchema.parse({ judgmentRules: '规则' })).toEqual({ judgmentRules: '规则' });
    expect(DEFAULT_MODEL_GROUP_OPTIONS.thinkingChoiceLevels).toEqual([]);
    expect(modelGroupOptionsInputSchema.parse({ thinkingChoiceLevels: ['low', 'high'] })).toEqual({
      thinkingChoiceLevels: ['low', 'high'],
    });
    for (const bad of [
      ['low', 'low'],
      ['max'],
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'off'],
    ]) {
      expect(modelGroupOptionsInputSchema.safeParse({ thinkingChoiceLevels: bad }).success).toBe(
        false,
      );
    }
  });

  it('derives the half-lives from the days until an entry is forgotten', () => {
    expect(personaMemoryConfigSchema.safeParse({ forgetAfterDays: { gossip: 3 } }).success).toBe(
      false,
    );
    const settings = memorySettingsOf('{"forgetAfterDays":{"news":10},"extractDecisionGate":0.5}');
    expect(settings).toEqual({
      maxEntriesPerNotebook: 300,
      extractDecisionGate: 0.5,
      forgetAfterDays: { ...DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays, news: 10 },
    });
    const { halfLifeDays, forgetClarityThreshold } = parsePersonaMemoryConfig(
      '{"forgetAfterDays":{"news":10}}',
    );
    for (const [category, days] of Object.entries(settings.forgetAfterDays)) {
      const halfLife = halfLifeDays[category as keyof typeof halfLifeDays];
      expect(0.5 ** (days / halfLife), category).toBeCloseTo(forgetClarityThreshold, 12);
    }
  });

  it('has the memory defaults and drops stored fields that are no settings', () => {
    const { halfLifeDays, ...numbers } = DEFAULT_PERSONA_MEMORY_CONFIG;
    expect(numbers).toEqual({
      keepRecentUnextracted: 50,
      backlogMessages: 200,
      extractBatchSize: 100,
      extractContextBefore: 30,
      extractContextAfter: 50,
      extractMaxCharsPerMessage: 1000,
      extractDecisionGate: 0.4,
      maxEntriesPerNotebook: 300,
      compactTargetRatio: 5 / 6,
      forgetClarityThreshold: 0.2,
      reviewFactorMention: 3,
      reviewFactorRecall: 1,
      presentWindowMessages: 20,
      proactiveRecallCandidates: 60,
      proactiveRecallTopicMinShared: 2,
      proactiveRecallMaxItems: 3,
      noteKnownPeopleMax: 8,
      recallToolMaxItems: 5,
      recallToolContextMessages: 8,
    });
    expect(
      Object.fromEntries(Object.entries(halfLifeDays).map(([k, v]) => [k, v.toFixed(1)])),
    ).toEqual({
      personal: '90.4',
      group_meme: '60.3',
      bot_directive: '60.3',
      ephemeral_event: '6.9',
      news: '2.2',
    });
    expect(parsePersonaMemoryConfig('{}')).toEqual(DEFAULT_PERSONA_MEMORY_CONFIG);
    expect(parsePersonaMemoryConfig('{"extractBatchSize":80,"enabled":false}')).toEqual(
      DEFAULT_PERSONA_MEMORY_CONFIG,
    );
    expect(() => parsePersonaMemoryConfig('{"maxEntriesPerNotebook":"100"}')).toThrow();
    expect(() => parsePersonaMemoryConfig('{"forgetAfterDays":null}')).toThrow();
  });

  it('bounds the memory settings', () => {
    const parses = (input: unknown) => personaMemoryConfigSchema.safeParse(input).success;
    for (const [value, ok] of [
      [9, false],
      [10, true],
      [1000, true],
      [1001, false],
      [10.5, false],
    ] as const) {
      expect(parses({ maxEntriesPerNotebook: value }), String(value)).toBe(ok);
    }
    expect(parses({ extractDecisionGate: 1.1 })).toBe(false);
    expect(parses({ extractBatchSize: 80 })).toBe(false);
    for (const category of Object.keys(DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays)) {
      const days = (value: number) => parses({ forgetAfterDays: { [category]: value } });
      expect([days(0), days(1), days(1.5), days(3650), days(3651)], category).toEqual([
        false,
        true,
        false,
        true,
        false,
      ]);
    }
  });

  it('accepts null memory fields and days only in the PATCH form', () => {
    const memoryConfig = {
      maxEntriesPerNotebook: null,
      forgetAfterDays: { news: null, personal: 30 },
    };
    expect(updatePersonaSchema.parse({ memoryConfig })).toEqual({ memoryConfig });
    expect(personaMemoryConfigPatchSchema.safeParse({ maxEntriesPerNotebook: 0 }).success).toBe(
      false,
    );
    expect(personaMemoryConfigPatchSchema.safeParse({ forgetAfterDays: null }).success).toBe(false);
    expect(personaMemoryConfigPatchSchema.safeParse({ enabled: null }).success).toBe(false);
    expect(
      personaMemoryConfigPatchSchema.safeParse({ forgetAfterDays: { gossip: null } }).success,
    ).toBe(false);
    for (const bad of [{ maxEntriesPerNotebook: null }, { forgetAfterDays: { news: null } }]) {
      expect(createPersonaSchema.safeParse({ name: 'x', memoryConfig: bad }).success).toBe(false);
      expect(personaMemoryConfigSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('keeps update schemas free of defaults so a partial edit changes nothing else', () => {
    expect(updatePersonaSchema.parse({ name: '小助手' })).toEqual({ name: '小助手' });
    expect(updatePersonaSchema.parse({ capabilities: { allowReplyQuote: true } })).toEqual({
      capabilities: { allowReplyQuote: true },
    });
    expect(updatePersonaSchema.safeParse({ judgmentConfig: { nope: 1 } }).success).toBe(false);
    expect(createPersonaSchema.safeParse({ name: 'x', memoryConfig: { nope: 1 } }).success).toBe(
      false,
    );
    expect(updateAccountSchema.parse({ name: 'bot' })).toEqual({ name: 'bot' });
  });

  it('reads stored aliases and refuses an empty or overlong one', () => {
    expect(parsePersonaAliases('["小艾","Ai"]')).toEqual(['小艾', 'Ai']);
    expect(() => parsePersonaAliases('[""]')).toThrow();
    expect(() => parsePersonaAliases(JSON.stringify(['x'.repeat(65)]))).toThrow();
  });

  it('reads stored capabilities over the defaults and drops what is no setting', () => {
    expect(parsePersonaCapabilities('{}')).toEqual(DEFAULT_PERSONA_CAPABILITIES);
    expect(parsePersonaCapabilities('{"workspace":"commands","sandboxBashLevel":"off"}')).toEqual({
      ...DEFAULT_PERSONA_CAPABILITIES,
      workspace: 'commands',
    });
    expect(() => parsePersonaCapabilities('{"workspace":"all"}')).toThrow();
    expect(personaCapabilitiesInputSchema.parse({})).toEqual({});
    expect(personaCapabilitiesInputSchema.safeParse({ sandboxFsEnabled: true }).success).toBe(
      false,
    );
    expect(personaCapabilitiesInputSchema.safeParse({ habitRepeats: 8 }).success).toBe(true);
    expect(personaCapabilitiesInputSchema.safeParse({ habitRepeats: 9 }).success).toBe(false);
    expect(personaCapabilitiesInputSchema.safeParse({ habitLongChars: 1001 }).success).toBe(false);
  });

  it('reads the options of a model group over the defaults', () => {
    expect(parseModelGroupOptions('{}')).toEqual({
      thinkingChoiceLevels: [],
      lookupThinkingFloor: 'high',
      judgmentImageMode: 'text_description',
    });
    expect(parseModelGroupOptions('{"lookupThinkingFloor":null,"unknown":1}')).toEqual({
      ...DEFAULT_MODEL_GROUP_OPTIONS,
      lookupThinkingFloor: null,
    });
    expect(() => parseModelGroupOptions('{"judgmentImageMode":"none"}')).toThrow();
    expect(modelGroupOptionsInputSchema.parse({ lookupThinkingFloor: 'medium' })).toEqual({
      lookupThinkingFloor: 'medium',
    });
    expect(modelGroupOptionsInputSchema.safeParse({ lookupThinkingFloor: 'max' }).success).toBe(
      false,
    );
    expect(updateModelGroupSchema.parse({ name: 'g' })).toEqual({ name: 'g' });
  });
});

describe('external tool inputs', () => {
  it('requires a base URL for a SearXNG provider', () => {
    const provider = (patch: Record<string, unknown>) =>
      createProviderSchema.safeParse({
        name: 'searx',
        kind: 'searxng',
        secretSource: 'none',
        ...patch,
      });
    expect(provider({ baseUrl: 'https://searx.example' }).success).toBe(true);
    const missing = provider({});
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([
      [['baseUrl'], '这种服务必须填写接口地址'],
    ]);
    expect(provider({ baseUrl: null }).success).toBe(false);
    expect(provider({ baseUrl: '' }).success).toBe(false);
    expect(
      createProviderSchema.safeParse({ name: 'tavily', kind: 'tavily', secretSource: 'none' })
        .success,
    ).toBe(true);
  });

  it('takes a session header only as a header name the request does not set itself', () => {
    const provider = (sessionHeader: unknown) =>
      createProviderSchema.safeParse({
        name: 'go',
        kind: 'openai_compat',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        secretSource: 'env',
        envVarName: 'OPENCODE_API_KEY',
        sessionHeader,
      }).success;
    expect(provider('x-opencode-session')).toBe(true);
    expect(provider(null)).toBe(true);
    expect(provider('')).toBe(false);
    expect(provider('x session')).toBe(false);
    expect(provider('Authorization')).toBe(false);
    expect(updateProviderSchema.safeParse({ sessionHeader: 'content-type' }).success).toBe(false);
  });

  it('takes a SESSDATA value only in the cookie character set', () => {
    const value = (v: unknown) => sessdataSchema.safeParse({ value: v }).success;
    expect(value('abc%2C123%2Cdef*0_x-y.z')).toBe(true);
    expect(value('a'.repeat(512))).toBe(true);
    expect(value('a'.repeat(513))).toBe(false);
    expect(value('')).toBe(false);
    for (const bad of ['abc def', 'abc\tdef', 'abc\ndef', 'abc;def', 'abc=def', ' abc', 'abc"']) {
      expect(value(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(sessdataSchema.safeParse({ value: 'abc', extra: 1 }).success).toBe(false);
  });

  it('reads wakeup bodies and cursors strictly', () => {
    expect(
      createWakeupSchema.parse({ entityId: 'ent_1', at: '2026-12-20 09:30', prompt: '提醒' }),
    ).toEqual({ entityId: 'ent_1', at: '2026-12-20 09:30', prompt: '提醒' });
    expect(updateWakeupSchema.parse({ at: '2026-12-20T09:30' })).toEqual({
      at: '2026-12-20 09:30',
    });
    for (const at of [
      '2026-12-20 9:30',
      '2026-12-20T09:30Z',
      '2026-12-20 09:30:00',
      ' 2026-12-20 09:30',
    ]) {
      expect(createWakeupSchema.safeParse({ entityId: 'ent_1', at, prompt: 'x' }).success, at).toBe(
        false,
      );
    }
    expect(
      createWakeupSchema.safeParse({ entityId: '', at: '2026-12-20 09:30', prompt: 'x' }).success,
    ).toBe(false);
    expect(
      createWakeupSchema.safeParse({ entityId: 'ent_1', at: '2026-12-20 09:30' }).success,
    ).toBe(false);
    expect(updateWakeupSchema.parse({ prompt: '' })).toEqual({ prompt: '' });
    expect(updateWakeupSchema.parse({ at: '2026-12-21 08:00' })).toEqual({
      at: '2026-12-21 08:00',
    });
    const empty = updateWakeupSchema.safeParse({});
    expect(empty.error?.issues.map((issue) => issue.message)).toEqual([
      '至少修改时间或提示中的一项',
    ]);
    expect(updateWakeupSchema.safeParse({ prompt: 'x', entityId: 'ent_2' }).success).toBe(false);
    expect(wakeupCursorSchema.safeParse('1766190000000:wku_abc123').success).toBe(true);
    for (const bad of [
      '',
      ':wku_1',
      '1766190000000:',
      '1766190000000-wku_1',
      '1:wku-1',
      '1234567890123456:wku_1',
    ]) {
      expect(wakeupCursorSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(wakeupStatusSchema.options).toEqual([
      'scheduled',
      'fired',
      'delivered',
      'cancelled',
      'missed',
    ]);
  });
});

describe('media library input', () => {
  it('pages the media list with strict query strings', () => {
    expect(mediaListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(
      mediaListQuerySchema.parse({
        kind: 'gif',
        state: 'failed',
        cached: 'no',
        q: '猫',
        cursor: `1797000000000:${'a'.repeat(32)}`,
        limit: '100',
      }),
    ).toEqual({
      kind: 'gif',
      state: 'failed',
      cached: 'no',
      q: '猫',
      cursor: `1797000000000:${'a'.repeat(32)}`,
      limit: 100,
    });
    for (const bad of [
      { limit: '0' },
      { limit: '101' },
      { limit: '05' },
      { limit: ' 5' },
      { limit: '5.0' },
      { kind: 'audio' },
      { state: 'none' },
      { q: '' },
      { cursor: 'abc' },
      { cursor: `1:${'A'.repeat(32)}` },
      { extra: '1' },
    ]) {
      expect(mediaListQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('takes a manual description as written: one line, no surrounding space', () => {
    expect(updateMediaSchema.parse({ manualDescription: '群主的猫' })).toEqual({
      manualDescription: '群主的猫',
    });
    expect(updateMediaSchema.parse({ manualDescription: null })).toEqual({
      manualDescription: null,
    });
    expect(updateMediaSchema.safeParse({ manualDescription: '字'.repeat(500) }).success).toBe(true);
    for (const bad of [
      '',
      '字'.repeat(501),
      ' 群主的猫',
      '群主的猫 ',
      '群主的\n猫',
      '群主的\r猫',
    ]) {
      expect(updateMediaSchema.safeParse({ manualDescription: bad }).success, bad).toBe(false);
    }
    expect(updateMediaSchema.safeParse({}).success).toBe(false);
    expect(updateMediaSchema.safeParse({ manualDescription: '猫', extra: 1 }).success).toBe(false);
  });
});

describe('shared ids and module graph', () => {
  it('matches entity ids produced by newId', () => {
    expect(entityIdSchema.safeParse('ent_0123456789abcdef').success).toBe(true);
    expect(entityIdSchema.safeParse('ent_test_group').success).toBe(false);
    expect(entityIdSchema.safeParse('ent_0123456789ABCDEF').success).toBe(false);
  });

  it('evaluates the package index in a fresh module graph', async () => {
    vi.resetModules();
    const mod = await import('../index.js');
    expect(mod.entityIdSchema).toBeDefined();
    expect(mod.sandboxBashRequestSchema).toBeDefined();
    expect(mod.parsePersonaCapabilities('{}').workspace).toBe('files');
  });
});
