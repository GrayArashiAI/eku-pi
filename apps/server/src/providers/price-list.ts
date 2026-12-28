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

function toPricing(cost: z.infer<typeof costSchema>): ModelPricing | null {
  if (cost === undefined) return null;
  const pricing: ModelPricing = {
    ...(cost.input !== undefined ? { inputPerMillionUsd: cost.input } : {}),
    ...(cost.cache_read !== undefined ? { cachedInputPerMillionUsd: cost.cache_read } : {}),
    ...(cost.output !== undefined ? { outputPerMillionUsd: cost.output } : {}),
  };
  return Object.keys(pricing).length > 0 ? pricing : null;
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

/** The public model list of models.dev, whose entries are found by a service's address. */
export class PriceList {
  private catalog: { readAt: number; byAddress: Map<string, PublicModels> } | null = null;
  private reading: Promise<Map<string, PublicModels>> | null = null;

  constructor(private readonly opts: { clock: Clock; fetchImpl?: FetchLike }) {}

  /** null when the catalog does not know the service; throws when it cannot be read. */
  async modelsOf(service: {
    kind: ProviderKind;
    baseUrl: string | null;
  }): Promise<PublicModels | null> {
    if (service.kind !== 'google' && service.kind !== 'openai_compat') return null;
    const address =
      service.kind === 'google' ? 'google' : comparable(service.baseUrl ?? OPENAI_DEFAULT_BASE_URL);
    return (await this.byAddress()).get(address) ?? null;
  }

  private async byAddress(): Promise<Map<string, PublicModels>> {
    const now = this.opts.clock.now();
    if (this.catalog && now - this.catalog.readAt < CATALOG_TTL_MS) return this.catalog.byAddress;
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<Map<string, PublicModels>> {
    const res = await (this.opts.fetchImpl ?? fetch)(CATALOG_URL, {
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Price catalog answered ${res.status}`);
    const catalog = catalogSchema.parse(await res.json());
    const byAddress = new Map<string, PublicModels>();
    for (const [entry, service] of Object.entries(catalog)) {
      const address = service.api ?? ADDRESS_OF_ENTRY[entry];
      if (address === undefined && entry !== 'google') continue;
      const models = new Map<string, PublicModel>();
      for (const [modelId, model] of Object.entries(service.models)) {
        models.set(modelId, {
          pricing: toPricing(model.cost),
          reasons: model.reasoning ?? null,
          seesImages: model.modalities?.input.includes('image') ?? null,
          contextWindow: model.limit?.context ?? null,
        });
      }
      byAddress.set(address === undefined ? entry : comparable(address), models);
    }
    this.catalog = { readAt: this.opts.clock.now(), byAddress };
    return byAddress;
  }
}
