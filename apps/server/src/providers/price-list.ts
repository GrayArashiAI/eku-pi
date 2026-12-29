import type { ModelPricing, ProviderKind } from '@eku-pi/shared';
import { z } from 'zod';
import type { Clock } from '../util/clock.js';
import type { FetchLike } from '../util/fetch.js';
import { OPENAI_DEFAULT_BASE_URL } from './default-addresses.js';

const CATALOG_URL = 'https://models.dev/api.json';
const CATALOG_TIMEOUT_MS = 20_000;
/** Adding several services in a row reads the catalog once. */
const CATALOG_TTL_MS = 3_600_000;

/** The address of catalog entries that name none. */
const ADDRESS_OF_ENTRY: Record<string, string> = {
  openai: OPENAI_DEFAULT_BASE_URL,
  xai: 'https://api.x.ai/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
};

const price = z.number().nonnegative().optional().catch(undefined);

/** US dollars per million tokens. Prices of other media and of long contexts are not read. */
const costSchema = z
  .looseObject({ input: price, output: price, cache_read: price })
  .optional()
  .catch(undefined);

const modelSchema = z.looseObject({
  cost: costSchema,
  reasoning: z.boolean().optional().catch(undefined),
  modalities: z
    .looseObject({ input: z.array(z.string()) })
    .optional()
    .catch(undefined),
  limit: z.looseObject({ context: z.number() }).optional().catch(undefined),
});

const catalogSchema = z.record(
  z.string(),
  z.looseObject({
    api: z.string().optional().catch(undefined),
    models: z.record(z.string(), modelSchema).catch({}),
  }),
);

/** An address as it is compared: services answer with and without the trailing `/v1`. */
function comparable(address: string): string {
  return address.trim().toLowerCase().replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** The address Alibaba Cloud gives one workspace in a region. */
const ALIBABA_WORKSPACE_RE =
  /^https:\/\/[^./]+\.([a-z0-9-]+)\.maas\.aliyuncs\.com(\/compatible-mode)$/;

/** Regions whose shared address is in the catalog, with their own prices. */
const ALIBABA_SHARED_ADDRESS: Record<string, string> = {
  'cn-beijing': 'https://dashscope.aliyuncs.com',
  'ap-southeast-1': 'https://dashscope-intl.aliyuncs.com',
};

/** A workspace's address has the models of its region's shared one, which the catalog lists. */
function alibabaWorkspaceModels(
  address: string,
  byAddress: ReadonlyMap<string, PublicModels>,
): PublicModels | null {
  const [, region, path] = ALIBABA_WORKSPACE_RE.exec(address) ?? [];
  if (region === undefined) return null;
  const shared = ALIBABA_SHARED_ADDRESS[region];
  if (shared !== undefined) return byAddress.get(`${shared}${path}`) ?? null;
  // The models are the same everywhere, but the prices are not.
  const abroad = byAddress.get(`${ALIBABA_SHARED_ADDRESS['ap-southeast-1']}${path}`);
  return abroad ? new Map([...abroad].map(([id, m]) => [id, { ...m, pricing: null }])) : null;
}

function toPricing(cost: z.infer<typeof costSchema>): ModelPricing | null {
  if (cost === undefined) return null;
  const pricing: ModelPricing = {
    ...(cost.input !== undefined ? { inputPerMillionUsd: cost.input } : {}),
    ...(cost.cache_read !== undefined ? { cachedInputPerMillionUsd: cost.cache_read } : {}),
    ...(cost.output !== undefined ? { outputPerMillionUsd: cost.output } : {}),
  };
  return Object.keys(pricing).length > 0 ? pricing : null;
}

function imageInput(model: z.infer<typeof modelSchema>): boolean | null {
  return model.modalities?.input.includes('image') ?? null;
}

/** What the public list says about a model; a field it does not state is null. */
export interface PublicModel {
  pricing: ModelPricing | null;
  reasons: boolean | null;
  seesImages: boolean | null;
  contextWindow: number | null;
}

/** One service's models in the public list, by model ID. */
export type PublicModels = ReadonlyMap<string, PublicModel>;

/** What the public list says for one service. */
export interface PublicService {
  /** null when the list does not know the service. */
  models: PublicModels | null;
  /**
   * Whether a model of that name sees pictures, as most services in the list say; null when they
   * are divided or none lists it.
   */
  seesImages(modelId: string): boolean | null;
}

interface Catalog {
  readAt: number;
  byAddress: Map<string, PublicModels>;
  /** By model name: services that say the model sees pictures, less those that say it does not. */
  sight: Map<string, number>;
}

/** A model's name whoever serves it: `vendor/Name:free` and `name` are the same model. */
function modelName(modelId: string): string {
  return modelId.toLowerCase().replace(/^.*\//, '').replace(/:.*$/, '');
}

/** The public model list of models.dev, whose entries are found by a service's address. */
export class PriceList {
  private catalog: Catalog | null = null;
  private reading: Promise<Catalog> | null = null;

  constructor(private readonly opts: { clock: Clock; fetchImpl?: FetchLike }) {}

  /** null for a kind of service the catalog has none of; throws when it cannot be read. */
  async service(service: {
    kind: ProviderKind;
    baseUrl: string | null;
  }): Promise<PublicService | null> {
    if (service.kind !== 'google' && service.kind !== 'openai_compat') return null;
    const address =
      service.kind === 'google' ? 'google' : comparable(service.baseUrl ?? OPENAI_DEFAULT_BASE_URL);
    const { byAddress, sight } = await this.current();
    return {
      models: byAddress.get(address) ?? alibabaWorkspaceModels(address, byAddress),
      seesImages: (modelId) => {
        const lead = sight.get(modelName(modelId)) ?? 0;
        return lead === 0 ? null : lead > 0;
      },
    };
  }

  private async current(): Promise<Catalog> {
    const now = this.opts.clock.now();
    if (this.catalog && now - this.catalog.readAt < CATALOG_TTL_MS) return this.catalog;
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<Catalog> {
    const res = await (this.opts.fetchImpl ?? fetch)(CATALOG_URL, {
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Price catalog answered ${res.status}`);
    const catalog = catalogSchema.parse(await res.json());
    const byAddress = new Map<string, PublicModels>();
    const sight = new Map<string, number>();
    for (const [entry, service] of Object.entries(catalog)) {
      for (const [modelId, model] of Object.entries(service.models)) {
        const sees = imageInput(model);
        const name = modelName(modelId);
        if (sees !== null) sight.set(name, (sight.get(name) ?? 0) + (sees ? 1 : -1));
      }
      const address = service.api ?? ADDRESS_OF_ENTRY[entry];
      if (address === undefined && entry !== 'google') continue;
      const models = new Map<string, PublicModel>();
      for (const [modelId, model] of Object.entries(service.models)) {
        models.set(modelId, {
          pricing: toPricing(model.cost),
          reasons: model.reasoning ?? null,
          seesImages: imageInput(model),
          contextWindow: model.limit?.context ?? null,
        });
      }
      byAddress.set(address === undefined ? entry : comparable(address), models);
    }
    this.catalog = { readAt: this.opts.clock.now(), byAddress, sight };
    return this.catalog;
  }
}
