import {
  DEEPSEEK_SEARCH_MODEL,
  type ModelCategory,
  type ModelPricing,
  type ProviderKind,
  searchServiceOf,
  type VisionMode,
} from '@eku-pi/shared';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { errorText } from '../util/error-text.js';
import {
  GOOGLE_DEFAULT_BASE_URL,
  OPENAI_DEFAULT_BASE_URL,
  TYPESAFE_DEFAULT_BASE_URL,
} from './default-addresses.js';
import { isDeepseekApi } from './search/deepseek.js';

export interface DiscoveredModel {
  modelId: string;
  displayName: string;
  category: ModelCategory;
  visionMode: VisionMode;
  supportsThinking: boolean;
  contextWindow: number;
  /** What the service's list says the model costs. */
  pricing?: ModelPricing;
  /** What the list leaves out, so the value above goes by the model's name or a default. */
  guessed?: readonly GuessedAbility[];
}

export type GuessedAbility = 'visionMode' | 'supportsThinking' | 'contextWindow';

function guessedOf(
  category: ModelCategory,
  stated: Record<GuessedAbility, unknown>,
): Pick<DiscoveredModel, 'guessed'> {
  if (category !== 'llm') return {};
  const guessed = (Object.keys(stated) as GuessedAbility[]).filter((k) => stated[k] === undefined);
  return guessed.length > 0 ? { guessed } : {};
}

const UNSUPPORTED_MODEL_RE =
  /(^|[-_/])(embedding|embed|rerank|moderation|content-safety|safety|guard|shieldgemma|imagen|veo|lyria|nano-banana|flux|dall-e|sdxl|midjourney|sora|tts|aqa|bison|gecko|deep-research|antigravity-preview|computer-use|robotics|realtime)([-_/.]|$)|-image$/i;

export function classifyModelCategory(
  modelId: string,
  supportedActions?: readonly string[],
): ModelCategory {
  const lower = modelId.toLowerCase();
  if (lower.includes('decision')) return 'decision';
  if (lower.includes('transcribe') || lower.includes('whisper')) return 'transcribe';
  if (UNSUPPORTED_MODEL_RE.test(lower)) {
    return 'other';
  }
  if (
    supportedActions &&
    supportedActions.length > 0 &&
    !supportedActions.includes('generateContent')
  ) {
    return 'other';
  }
  if (lower.includes('sonar') || lower.endsWith('-search')) {
    return 'search';
  }
  return 'llm';
}

/** The kinds of model a service may state in its list (`type`), as models.dev names them. */
const LISTED_TYPE_CATEGORY: ReadonlyMap<string, ModelCategory> = new Map<string, ModelCategory>([
  ['chat', 'llm'],
  ['decision', 'decision'],
  ['transcription', 'transcribe'],
  ['embedding', 'other'],
  ['image', 'other'],
  ['video', 'other'],
  ['speech', 'other'],
]);

/** A service that does not know a model's window may list 0. */
const listedWindowSchema = z.number().int().positive().optional().catch(undefined);

const listedPriceSchema = z.number().nonnegative().optional().catch(undefined);

/** Text prices in US dollars per million tokens, as OpenCode lists them. */
const listedCostSchema = z
  .looseObject({
    text: z.looseObject({
      input: z
        .looseObject({
          price: listedPriceSchema,
          cache: z.looseObject({ read: listedPriceSchema }).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
      output: z.looseObject({ price: listedPriceSchema }).optional().catch(undefined),
    }),
  })
  .transform(
    ({ text }): ModelPricing => ({
      ...(text.input?.price !== undefined ? { inputPerMillionUsd: text.input.price } : {}),
      ...(text.input?.cache?.read !== undefined
        ? { cachedInputPerMillionUsd: text.input.cache.read }
        : {}),
      ...(text.output?.price !== undefined ? { outputPerMillionUsd: text.output.price } : {}),
    }),
  );

/**
 * A row of an OpenAI-compatible model list. OpenAI itself lists only the ID; the other fields are
 * what other services add, each in its own form, so one that reads differently counts as absent.
 */
const listedModelSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().min(1).optional().catch(undefined),
  type: z.string().optional().catch(undefined),
  context_length: listedWindowSchema,
  context_window: listedWindowSchema,
  limit: z.looseObject({ context: listedWindowSchema }).optional().catch(undefined),
  modalities: z
    .looseObject({ input: z.array(z.string()) })
    .optional()
    .catch(undefined),
  architecture: z
    .looseObject({ input_modalities: z.array(z.string()) })
    .optional()
    .catch(undefined),
  capabilities: z
    .looseObject({
      vision: z.boolean().optional().catch(undefined),
      reasoning: z
        .union([
          z.boolean(),
          z.looseObject({ supported: z.boolean() }).transform((r) => r.supported),
        ])
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
  cost: listedCostSchema.optional().catch(undefined),
});

/**
 * What an OpenAI-compatible list says about a model. Its name decides what the row leaves out,
 * except whether it sees pictures: most chat models do.
 */
function listedModel(row: z.infer<typeof listedModelSchema>): DiscoveredModel {
  const category = LISTED_TYPE_CATEGORY.get(row.type ?? '') ?? classifyModelCategory(row.id);
  const isChat = category === 'llm';
  const inputs = row.modalities?.input ?? row.architecture?.input_modalities;
  const seesImages =
    row.capabilities?.vision ??
    inputs?.some((kind) => kind === 'image' || kind.startsWith('image/'));
  const reasons =
    row.capabilities?.reasoning === true || /hy4|r1|thinking|glm-5|o1|o3|o4|reason/i.test(row.id);
  const contextWindow = row.context_length ?? row.context_window ?? row.limit?.context;
  return {
    modelId: row.id,
    displayName: row.name ?? row.id,
    category,
    visionMode: isChat && (seesImages ?? true) ? 'on_demand' : 'disabled',
    supportsThinking: isChat && reasons,
    contextWindow: contextWindow ?? 128_000,
    ...(row.cost ? { pricing: row.cost } : {}),
    ...guessedOf(category, {
      visionMode: seesImages,
      supportsThinking: row.capabilities?.reasoning,
      contextWindow,
    }),
  };
}

/** A search, which has no context window and sees no pictures. */
function searchModel(modelId: string, displayName: string): DiscoveredModel {
  return {
    modelId,
    displayName,
    category: 'search',
    visionMode: 'disabled',
    supportsThinking: false,
    contextWindow: 0,
  };
}

interface DiscoveryInput {
  kind: ProviderKind;
  apiKey: string;
  baseUrl?: string | null;
  modelsUrl?: string | null;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

const NO_MODEL_LIST = '这个地址返回的不是模型列表，请检查地址';

/** The reply of a model list that takes the key as a bearer token. */
async function readModelList(endpoint: string, input: DiscoveryInput): Promise<unknown> {
  const headers = new Headers({ authorization: `Bearer ${input.apiKey}` });
  for (const [name, value] of Object.entries(input.extraHeaders ?? {})) headers.set(name, value);
  let res: Response;
  try {
    res = await (input.fetchImpl ?? fetch)(endpoint, { method: 'GET', headers });
  } catch (err) {
    // The reason of a failed fetch is in its cause.
    const reason = err instanceof Error && err.cause ? err.cause : err;
    throw new Error(`连不上 ${endpoint}：${errorText(reason)}`, { cause: err });
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`服务返回 ${res.status} ${text}`);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(NO_MODEL_LIST, { cause: err });
  }
}

/**
 * TypeSafe lists only aliases, which move to a new release on their own. This is the release it
 * supports for the longest, so that thresholds can stay with one model.
 */
const TYPESAFE_PINNED_MODEL = 'jev-1.16.0';

const typesafeListSchema = z.looseObject({
  models: z.array(z.looseObject({ name: z.string().min(1) })),
});

function typesafeModel(modelId: string): DiscoveredModel {
  return {
    modelId,
    displayName: modelId,
    category: 'decision',
    visionMode: 'disabled',
    supportsThinking: false,
    contextWindow: 64_000,
    // The list has no prices; https://docs.typesafe.ai/models gives one for every release.
    pricing: { inputPerMillionUsd: 0.042, outputPerMillionUsd: 0 },
  };
}

export async function discoverProviderModels(input: DiscoveryInput): Promise<DiscoveredModel[]> {
  if (input.kind === 'google') {
    const ai = new GoogleGenAI({
      apiKey: input.apiKey,
      httpOptions: {
        fetch: input.fetchImpl ?? fetch,
        headers: input.extraHeaders ?? {},
        // Stored base URLs end in the version path, so the SDK must not add its own.
        baseUrl: input.baseUrl ?? GOOGLE_DEFAULT_BASE_URL,
        apiVersion: '',
      },
    });
    const pager = await ai.models.list();
    const out: DiscoveredModel[] = [];
    for await (const m of pager) {
      const rawName = m.name ?? '';
      const modelId = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
      if (!modelId) continue;

      const lower = modelId.toLowerCase();
      const category = classifyModelCategory(modelId, m.supportedActions);
      out.push({
        modelId,
        displayName: m.displayName ?? modelId,
        category,
        visionMode: category === 'llm' ? 'on_demand' : 'disabled',
        supportsThinking:
          category === 'llm' &&
          (Boolean(m.thinking) || lower.includes('gemini-3') || lower.includes('gemini-4')),
        contextWindow: m.inputTokenLimit || 1_000_000,
        ...guessedOf(category, {
          visionMode: undefined,
          supportsThinking: m.thinking,
          contextWindow: m.inputTokenLimit || undefined,
        }),
      });
    }
    // Google Decisions API model (v1beta/decisions) is not returned by generateContent models.list()
    if (!out.some((m) => m.modelId === 'gemini-decision-2')) {
      out.push({
        modelId: 'gemini-decision-2',
        displayName: 'Gemini Decision 2',
        category: 'decision',
        visionMode: 'disabled',
        supportsThinking: false,
        contextWindow: 256_000,
      });
    }
    return out;
  }

  const service = searchServiceOf(input.kind);
  if (service) {
    return [searchModel(service.modelId, `${service.label} 联网搜索`)];
  }

  if (input.kind === 'typesafe') {
    const base = (input.baseUrl ?? TYPESAFE_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const list = typesafeListSchema.safeParse(await readModelList(`${base}/v1/models`, input));
    if (!list.success) throw new Error(NO_MODEL_LIST);
    const names = new Set([TYPESAFE_PINNED_MODEL, ...list.data.models.map((m) => m.name)]);
    return [...names].map(typesafeModel);
  }

  // OpenAI-compatible (supports custom modelsUrl for subscription-scoped catalogs)
  const endpoint =
    input.modelsUrl?.trim() ||
    `${(input.baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '')}/models`;
  const payload = await readModelList(endpoint, input);
  const rows = z.looseObject({ data: z.array(z.unknown()) }).safeParse(payload);
  if (!rows.success) throw new Error(NO_MODEL_LIST);
  const listed = rows.data.data.flatMap((raw) => {
    const row = listedModelSchema.safeParse(raw);
    return row.success ? [listedModel(row.data)] : [];
  });
  // DeepSeek searches with the same key, which its model list does not say.
  return isDeepseekApi(input.baseUrl ?? null)
    ? [...listed, searchModel(DEEPSEEK_SEARCH_MODEL, 'DeepSeek 联网搜索')]
    : listed;
}
