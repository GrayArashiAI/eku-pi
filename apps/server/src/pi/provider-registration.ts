import type { ProviderStreams } from '@earendil-works/pi-ai';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { ModelRuntime, ProviderConfig } from '@earendil-works/pi-coding-agent';
import {
  type CompactionPolicy,
  effectiveCompactionPolicy,
  effectivePricing,
  type ModelFallbackStep,
  parseCompactionPolicy,
  type ThinkingLevel,
  type VisionMode,
  visionModeSchema,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { providerModels } from '../db/schema.js';
import {
  GOOGLE_DEFAULT_BASE_URL,
  OPENAI_DEFAULT_BASE_URL,
} from '../providers/default-addresses.js';
import type { ResolvedStep } from '../providers/key-pool.js';
import type { GoogleSearch } from './google-search.js';
import { repeatQuickFailures } from './repeat-request.js';
import { withoutEffortBesideTools } from './tool-choice.js';
import { markBeforeTurnNote } from './turn-note.js';

export type ProviderModelRow = typeof providerModels.$inferSelect;
type PiModelConfig = NonNullable<ProviderConfig['models']>[number];
type PiChatModelConfig = Extract<PiModelConfig, { reasoning: boolean }>;

/** pi's built-in default (core/defaults.js), not exported by the package. */
export const PI_DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium';

/**
 * pi resolves apiKey and header values as templates: `$NAME` reads the environment and a leading
 * `!` runs a shell command. Stored secrets are literals, so both markers are escaped.
 */
export function escapeConfigLiteral(value: string): string {
  return value.replace(/\$/g, '$$$$').replace(/^!/, '$!');
}

/** Only chat models with a context window can run a pi session; other categories are not pi models. */
export function isRegistrableModel(row: ProviderModelRow): boolean {
  return row.category === 'llm' && row.deprecatedAt === null;
}

/**
 * The api's requests with what pi does not add itself: their session ID in `sessionHeader`, for a
 * service that routes and caches by session, Google Search, and the last change of the body the
 * service needs. It repeats failed requests as often as pi was told to, in place of pi.
 */
function customStream(
  api: ProviderStreams,
  providerId: string,
  sessionHeader: string | null,
  googleSearch: GoogleSearch | null,
  finishPayload: ((payload: unknown) => unknown) | null,
): Pick<ProviderConfig, 'streamSimple'> {
  return {
    streamSimple: (model, context, options) => {
      const ownFetch = options?.fetch ?? globalThis.fetch;
      return api.streamSimple(model, context, {
        ...options,
        maxRetries: 0,
        fetch: repeatQuickFailures(
          googleSearch ? googleSearch.wrap({ providerId, modelId: model.id }, ownFetch) : ownFetch,
          {
            times: options?.maxRetries ?? 0,
            maxWaitMs: options?.maxRetryDelayMs || Number.POSITIVE_INFINITY,
          },
        ),
        ...(finishPayload
          ? {
              onPayload: async (payload, of) =>
                finishPayload((await options?.onPayload?.(payload, of)) ?? payload),
            }
          : {}),
        ...(sessionHeader && options?.sessionId
          ? { headers: { ...options.headers, [sessionHeader]: options.sessionId } }
          : {}),
      });
    },
  };
}

/** Whether the address is of `domain` or a subdomain of it. */
function isAddressOf(baseUrl: string, domain: string): boolean {
  if (!URL.canParse(baseUrl)) return false;
  const { hostname } = new URL(baseUrl);
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Alibaba Cloud turns the thinking of these models on and off with `enable_thinking`, and most of
 * them think at length when told nothing. For an effort, Qwen reserves a budget by itself and
 * refuses the request when our output limit is no larger, so it is told the budget instead.
 */
function alibabaThinking(modelId: string): Pick<PiChatModelConfig, 'compat' | 'thinkingLevelMap'> {
  if (!/^(qwen|deepseek-v|kimi-k3)/i.test(modelId)) return {};
  return {
    compat: {
      thinkingFormat: 'qwen',
      ...(/^qwen/i.test(modelId)
        ? { supportsReasoningEffort: false, thinkingTokenBudgetField: 'thinking_budget' }
        : {}),
    },
    // These cannot answer without thinking, and refuse being told to.
    ...(/thinking/i.test(modelId) ? { thinkingLevelMap: { off: null } } : {}),
  };
}

/** `googleSearch` goes into the chat requests of a Google service; null for any other search. */
export function toPiProviderConfig(
  provider: ResolvedStep['provider'],
  models: ProviderModelRow[],
  googleSearch: GoogleSearch | null = null,
): ProviderConfig {
  const api = provider.kind === 'google' ? 'google-generative-ai' : 'openai-completions';
  const baseUrl =
    provider.baseUrl ??
    (provider.kind === 'google' ? GOOGLE_DEFAULT_BASE_URL : OPENAI_DEFAULT_BASE_URL);
  const isOpenRouter = isAddressOf(baseUrl, 'openrouter.ai');
  const isAlibaba = isAddressOf(baseUrl, 'aliyuncs.com');
  const headers = Object.fromEntries(
    Object.entries(provider.extraHeaders).map(([name, value]) => [
      name,
      escapeConfigLiteral(value),
    ]),
  );
  return {
    name: provider.name,
    baseUrl,
    apiKey: escapeConfigLiteral(provider.secret),
    api,
    headers,
    ...customStream(
      api === 'google-generative-ai' ? googleGenerativeAIApi() : openAICompletionsApi(),
      provider.id,
      provider.sessionHeader,
      provider.kind === 'google' ? googleSearch : null,
      isAddressOf(baseUrl, 'api.openai.com')
        ? withoutEffortBesideTools
        : isOpenRouter
          ? markBeforeTurnNote
          : null,
    ),
    models: models.filter(isRegistrableModel).map((row): PiModelConfig => {
      const pricing = effectivePricing(row);
      // OpenRouter caches Claude only where the request marks it. pi does that for a provider
      // named openrouter, and ours are named by the ID of their row.
      // The ~ is part of the names that follow the newest version, ~anthropic/claude-opus-latest.
      const marksCache = isOpenRouter && /^~?anthropic\//.test(row.modelId);
      return {
        id: row.modelId,
        name: row.displayName,
        api,
        reasoning: row.supportsThinking,
        input: row.visionMode === 'disabled' ? ['text'] : ['text', 'image'],
        contextWindow: row.contextWindow,
        maxTokens: row.maxOutputTokens,
        cost: {
          input: pricing.inputPerMillionUsd ?? 0,
          output: pricing.outputPerMillionUsd ?? 0,
          // Without a price of their own, cached tokens cost what others do rather than nothing.
          cacheRead: pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd ?? 0,
          // Storing what Claude's cache keeps for five minutes costs a quarter more than input.
          cacheWrite: (pricing.inputPerMillionUsd ?? 0) * (marksCache ? 1.25 : 1),
        },
        ...(marksCache ? { compat: { cacheControlFormat: 'anthropic' } } : {}),
        ...(isAlibaba ? alibabaThinking(row.modelId) : {}),
      };
    }),
  };
}

/**
 * A step's vision mode: a model row that cannot see images never does, whatever the step says;
 * otherwise the step's own mode, else the row's.
 */
export function effectiveVisionMode(row: ProviderModelRow, step: ModelFallbackStep): VisionMode {
  const rowMode = visionModeSchema.parse(row.visionMode);
  if (rowMode === 'disabled') return 'disabled';
  return step.visionMode ?? rowMode;
}

export function loadProviderModels(handle: DatabaseHandle, providerId: string): ProviderModelRow[] {
  return handle.db
    .select()
    .from(providerModels)
    .where(eq(providerModels.providerId, providerId))
    .all();
}

/**
 * Registers each provider row once with all its chat models (pi replaces a provider's model list
 * on every registerProvider call). Extra registrations replace the row of the same id; their
 * models take the DB row's context window and output limit so limits stay owner-controlled.
 * Returns the effective compaction policy of every registered model, keyed "providerId/modelId".
 */
export function registerProviders(input: {
  modelRuntime: ModelRuntime;
  handle: DatabaseHandle;
  providers: readonly ResolvedStep['provider'][];
  extras: ReadonlyArray<{ providerId: string; config: ProviderConfig }>;
  googleSearch: GoogleSearch | null;
}): Map<string, CompactionPolicy> {
  const policies = new Map<string, CompactionPolicy>();
  const extraIds = new Set(input.extras.map((e) => e.providerId));
  const seen = new Set<string>();

  const collectPolicies = (providerId: string, rows: ProviderModelRow[]) => {
    for (const row of rows.filter(isRegistrableModel)) {
      policies.set(
        `${providerId}/${row.modelId}`,
        effectiveCompactionPolicy(
          row.contextWindow,
          parseCompactionPolicy(row.compactionPolicyJson),
        ),
      );
    }
  };

  for (const provider of input.providers) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    const rows = loadProviderModels(input.handle, provider.id);
    collectPolicies(provider.id, rows);
    if (extraIds.has(provider.id)) continue;
    input.modelRuntime.registerProvider(
      provider.id,
      toPiProviderConfig(provider, rows, input.googleSearch),
    );
  }

  for (const extra of input.extras) {
    const rows = loadProviderModels(input.handle, extra.providerId).filter(isRegistrableModel);
    if (!seen.has(extra.providerId)) collectPolicies(extra.providerId, rows);
    const byId = new Map(rows.map((r) => [r.modelId, r]));
    const models = extra.config.models?.map((model): PiModelConfig => {
      const row = byId.get(model.id);
      // Image and classifier models have no chat limits to take over.
      if (!row || (model.type !== undefined && model.type !== 'chat')) return model;
      return { ...model, contextWindow: row.contextWindow, maxTokens: row.maxOutputTokens };
    });
    input.modelRuntime.registerProvider(extra.providerId, { ...extra.config, models });
  }
  return policies;
}
