import crypto from 'node:crypto';
import { effectivePricing } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { providerModels, providers } from '../db/schema.js';
import type { FetchLike } from '../util/fetch.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { ProviderCatalog } from './catalog.js';
import type { DiscoveredModel, discoverProviderModels } from './discovery.js';
import { PriceList } from './price-list.js';

const PUBLIC_PRICES = {
  google: { models: { 'gemini-x': { cost: { input: 0.3, output: 2.5, cache_read: 0.03 } } } },
  openai: { models: { 'gpt-x': { cost: { input: 1, output: 4 } } } },
  deepseek: {
    api: 'https://api.deepseek.com',
    models: {
      'deepseek-x': { cost: { input: 0.15, output: 0.6, cache_read: 0.003, tiers: [] } },
      unpriced: {},
    },
  },
  broken: { api: 7, models: 'none' },
};

function chatModel(modelId: string, over: Partial<DiscoveredModel> = {}): DiscoveredModel {
  return {
    modelId,
    displayName: modelId,
    category: 'llm',
    visionMode: 'disabled',
    supportsThinking: false,
    contextWindow: 128_000,
    ...over,
  };
}

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

function setup(
  opts: {
    env?: NodeJS.ProcessEnv;
    discover?: typeof discoverProviderModels;
    priceFetch?: FetchLike;
    handle?: DatabaseHandle;
  } = {},
) {
  const handle = opts.handle ?? openDatabase(':memory:');
  if (!opts.handle) handles.push(handle);
  const clock = new VirtualClock();
  const changed: string[] = [];
  const priceRequests: string[] = [];
  const listed: Array<{ kind: string; apiKey: string }> = [];
  const discover =
    opts.discover ??
    (async ({ kind }) => (kind === 'google' ? [chatModel('gemini-x')] : [chatModel('deepseek-x')]));
  const catalog = new ProviderCatalog({
    handle,
    cipher: new SecretCipher(crypto.randomBytes(32)),
    prices: new PriceList({
      clock,
      fetchImpl: async (url) => {
        priceRequests.push(url);
        return opts.priceFetch ? opts.priceFetch(url) : Response.json(PUBLIC_PRICES);
      },
    }),
    alerts: new AlertRepository(handle),
    onChanged: (id) => changed.push(id),
    clock,
    logger: pino({ level: 'silent' }),
    env: opts.env ?? {},
    discover: async (input) => {
      listed.push({ kind: input.kind, apiKey: input.apiKey });
      return discover(input);
    },
  });
  const rows = () => handle.db.select().from(providers).all();
  const addProvider = (over: Partial<typeof providers.$inferInsert> = {}) => {
    handle.db
      .insert(providers)
      .values({
        id: 'prv1',
        name: 'DeepSeek',
        kind: 'openai_compat',
        baseUrl: 'https://api.deepseek.com/v1/',
        createdAt: 1,
        updatedAt: 1,
        ...over,
      })
      .run();
  };
  const model = (modelId: string) => {
    const row = handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.modelId, modelId))
      .get();
    if (!row) throw new Error(`no model ${modelId}`);
    return row;
  };
  const alerts = () => new AlertRepository(handle).list();
  return {
    handle,
    clock,
    catalog,
    changed,
    priceRequests,
    listed,
    rows,
    addProvider,
    model,
    alerts,
  };
}

describe('ProviderCatalog.start', () => {
  it('adds a service for every known key in the environment and lists its models', async () => {
    const h = setup({
      env: { DEEPSEEK_API_KEY: 'sk-d', GEMINI_API_KEY: 'g', OPENAI_API_KEY: ' ' },
    });
    await h.catalog.start();
    expect(h.rows()).toMatchObject([
      { name: 'Google Gemini', kind: 'google', secretSource: 'env', envVarName: 'GEMINI_API_KEY' },
      { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', envVarName: 'DEEPSEEK_API_KEY' },
    ]);
    expect(h.listed).toEqual([
      { kind: 'google', apiKey: 'g' },
      { kind: 'openai_compat', apiKey: 'sk-d' },
    ]);
    expect(effectivePricing(h.model('gemini-x'))).toEqual({
      inputPerMillionUsd: 0.3,
      cachedInputPerMillionUsd: 0.03,
      outputPerMillionUsd: 2.5,
    });
    expect(h.priceRequests).toHaveLength(1);
    expect(h.alerts().map((a) => a.code)).toEqual(['PROVIDER_ADDED', 'PROVIDER_ADDED']);
    // The key itself never leaves the environment.
    expect(JSON.stringify([h.rows(), h.alerts()])).not.toContain('sk-d');
  });

  it('leaves a key alone that a service already uses', async () => {
    const h = setup({ env: { DEEPSEEK_API_KEY: 'sk-d' } });
    h.addProvider({ name: '我的', secretSource: 'env', envVarName: 'DEEPSEEK_API_KEY' });
    await h.catalog.start();
    expect(h.rows().map((r) => r.name)).toEqual(['我的']);
    // It had no models yet, so they are listed now.
    expect(h.model('deepseek-x').providerId).toBe('prv1');
    expect(h.alerts()).toEqual([]);
  });

  it('does not bring back a deleted service until its variable was gone', async () => {
    const env: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: 'sk-d' };
    const h = setup({ env });
    await h.catalog.start();
    h.handle.db.delete(providers).run();
    await h.catalog.start();
    expect(h.rows()).toEqual([]);

    delete env.DEEPSEEK_API_KEY;
    await h.catalog.start();
    env.DEEPSEEK_API_KEY = 'sk-new';
    await h.catalog.start();
    expect(h.rows()).toHaveLength(1);
  });

  it('keeps a name that is taken apart by a number', async () => {
    const h = setup({ env: { DEEPSEEK_API_KEY: 'sk-d' } });
    h.addProvider({ enabled: false });
    await h.catalog.start();
    expect(h.rows().map((r) => r.name)).toEqual(['DeepSeek', 'DeepSeek 2']);
  });

  it('goes on past a service whose models cannot be listed', async () => {
    const h = setup({
      env: { DEEPSEEK_API_KEY: 'sk-d', GEMINI_API_KEY: 'g' },
      discover: async ({ kind }) => {
        if (kind === 'google') throw new Error('Model discovery failed (400)');
        return [chatModel('deepseek-x')];
      },
    });
    await h.catalog.start();
    expect(h.model('deepseek-x')).toBeDefined();
    expect(h.alerts().find((a) => a.code === 'PROVIDER_SYNC_FAILED')).toMatchObject({
      title: '没有取到服务「Google Gemini」的模型列表',
    });
  });

  it('asks nothing of a disabled service or without the key', async () => {
    const h = setup();
    h.addProvider({ enabled: false });
    h.addProvider({ id: 'prv2', secretSource: 'env', envVarName: 'DEEPSEEK_API_KEY' });
    await h.catalog.start();
    expect(h.listed).toEqual([]);
    expect(h.alerts()).toEqual([]);
  });
});

describe('abilities', () => {
  const PUBLIC_MODELS = {
    openai: {
      models: {
        thinker: {
          reasoning: true,
          modalities: { input: ['text', 'image'] },
          limit: { context: 1_050_000 },
        },
        plain: { reasoning: false, modalities: { input: ['text'] }, limit: { context: 16_000 } },
        odd: { reasoning: 'yes', modalities: 'all', limit: { context: 0 } },
        tiny: { reasoning: false, modalities: { input: ['text'] }, limit: { context: 512 } },
      },
    },
  };
  const guessed = ['visionMode', 'supportsThinking', 'contextWindow'] as const;
  const abilities = (row: typeof providerModels.$inferSelect) => [
    row.visionMode,
    row.supportsThinking,
    row.contextWindow,
  ];

  it('takes the first of the entries that a service lists under one id', async () => {
    const h = setup({
      discover: async () => [
        chatModel('dup', { displayName: 'First' }),
        chatModel('other'),
        chatModel('dup', { displayName: 'Second', contextWindow: 200_000 }),
      ],
    });
    h.addProvider();
    // A new row, and then a stored one.
    for (let i = 0; i < 2; i++) {
      expect(await h.catalog.syncModels('prv1')).toBe(2);
      expect(h.model('dup').displayName).toBe('First');
      expect(h.model('other').displayName).toBe('other');
    }
  });

  it('takes what the service leaves out from the public list', async () => {
    const h = setup({
      priceFetch: async () => Response.json(PUBLIC_MODELS),
      discover: async () => [
        chatModel('thinker', { guessed }),
        chatModel('plain', { guessed, visionMode: 'on_demand', supportsThinking: true }),
        chatModel('odd', { guessed, supportsThinking: true }),
        chatModel('tiny', { guessed }),
        chatModel('unknown', { guessed, visionMode: 'on_demand' }),
      ],
    });
    h.addProvider({ baseUrl: null });
    await h.catalog.syncModels('prv1');
    expect(abilities(h.model('thinker'))).toEqual(['on_demand', true, 1_050_000]);
    expect(abilities(h.model('plain'))).toEqual(['disabled', false, 16_000]);
    expect(h.model('plain').maxOutputTokens).toBe(8_000);
    expect(abilities(h.model('odd'))).toEqual(['disabled', true, 128_000]);
    // Too small to chat in, so the name was wrong about its kind.
    expect(h.model('tiny')).toMatchObject({ category: 'other', contextWindow: 512 });
    expect(abilities(h.model('unknown'))).toEqual(['on_demand', false, 128_000]);
  });

  it('knows the models of an Alibaba Cloud workspace by its region, and dated releases', async () => {
    const plus = (input: number) => ({
      models: {
        'qwen-plus': {
          reasoning: true,
          modalities: { input: ['text', 'image'] },
          limit: { context: 1_000_000 },
          cost: { input },
        },
      },
    });
    const listed = {
      'alibaba-cn': { api: 'https://dashscope.aliyuncs.com/compatible-mode/v1', ...plus(1) },
      alibaba: { api: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', ...plus(2) },
    };
    const synced = async (host: string) => {
      const h = setup({
        priceFetch: async () => Response.json(listed),
        discover: async () => [
          chatModel('qwen-plus', { guessed }),
          chatModel('qwen-plus-2026-05-26', { guessed }),
        ],
      });
      h.addProvider({ baseUrl: `https://${host}/compatible-mode/v1` });
      await h.catalog.syncModels('prv1');
      expect(abilities(h.model('qwen-plus-2026-05-26'))).toEqual(abilities(h.model('qwen-plus')));
      expect(h.model('qwen-plus-2026-05-26').listedPricingJson).toBe('{}');
      const model = h.model('qwen-plus');
      return [...abilities(model), JSON.parse(model.listedPricingJson)];
    };
    const known = ['on_demand', true, 1_000_000];
    expect(await synced('ws-1.cn-beijing.maas.aliyuncs.com')).toEqual([
      ...known,
      { inputPerMillionUsd: 1 },
    ]);
    expect(await synced('ws-1.ap-southeast-1.maas.aliyuncs.com')).toEqual([
      ...known,
      { inputPerMillionUsd: 2 },
    ]);
    // The list has no prices of this region.
    expect(await synced('ws-1.ap-northeast-1.maas.aliyuncs.com')).toEqual([...known, {}]);
  });

  it('goes by what most services say about pictures where the list lacks the service', async () => {
    const sees = { modalities: { input: ['text', 'image'] } };
    const blind = { modalities: { input: ['text'] } };
    const h = setup({
      priceFetch: async () =>
        Response.json({
          a: { api: 'https://a.example/v1', models: { flash: sees, old: blind, split: sees } },
          b: { api: 'https://b.example/v1', models: { 'vendor/Flash:free': sees, split: blind } },
          c: { models: { flash: blind, old: blind } },
        }),
      discover: async () => [
        chatModel('Vendor/flash', { guessed }),
        chatModel('old', { guessed, visionMode: 'on_demand' }),
        chatModel('split', { guessed, visionMode: 'on_demand' }),
        chatModel('flash', { guessed: ['contextWindow'] }),
      ],
    });
    h.addProvider({ baseUrl: 'https://relay.example/v1' });
    await h.catalog.syncModels('prv1');
    expect(h.model('Vendor/flash').visionMode).toBe('on_demand');
    expect(h.model('old').visionMode).toBe('disabled');
    expect(h.model('split').visionMode).toBe('on_demand');
    expect(h.model('flash').visionMode).toBe('disabled');
  });

  it('keeps what the service states, and every value of a stored model', async () => {
    let models = [chatModel('thinker', { contextWindow: 200_000, guessed: ['visionMode'] })];
    const h = setup({
      priceFetch: async () => Response.json(PUBLIC_MODELS),
      discover: async () => models,
    });
    h.addProvider({ baseUrl: null });
    await h.catalog.syncModels('prv1');
    expect(abilities(h.model('thinker'))).toEqual(['on_demand', false, 200_000]);
    models = [chatModel('thinker', { guessed })];
    await h.catalog.syncModels('prv1');
    expect(abilities(h.model('thinker'))).toEqual(['on_demand', false, 200_000]);
  });
});

describe('prices', () => {
  it('updates public prices, keeps the entered ones and reports only changed services', async () => {
    const h = setup();
    h.addProvider();
    await h.catalog.syncModels('prv1');
    h.handle.db
      .update(providerModels)
      .set({ pricingJson: '{"inputPerMillionUsd":0}', listedPricingJson: '{}' })
      .run();
    h.changed.length = 0;
    await h.catalog.refreshPrices();
    expect(effectivePricing(h.model('deepseek-x'))).toEqual({
      inputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0.003,
      outputPerMillionUsd: 0.6,
    });
    expect(h.changed).toEqual(['prv1']);
    await h.catalog.refreshPrices();
    expect(h.changed).toEqual(['prv1']);
  });

  it("falls back to the price in the service's own list", async () => {
    const h = setup({
      discover: async () => [
        chatModel('deepseek-x', { pricing: { inputPerMillionUsd: 9 } }),
        chatModel('own', { pricing: { inputPerMillionUsd: 7 } }),
        chatModel('unpriced'),
      ],
    });
    h.addProvider();
    await h.catalog.syncModels('prv1');
    expect(effectivePricing(h.model('deepseek-x')).inputPerMillionUsd).toBe(0.15);
    expect(effectivePricing(h.model('own'))).toEqual({ inputPerMillionUsd: 7 });
    expect(effectivePricing(h.model('unpriced'))).toEqual({});
  });

  it('lists models and keeps stored prices while the price list is unavailable', async () => {
    let down = false;
    const h = setup({
      priceFetch: async () =>
        down ? new Response('busy', { status: 503 }) : Response.json(PUBLIC_PRICES),
    });
    h.addProvider();
    expect(await h.catalog.syncModels('prv1')).toBe(1);
    down = true;
    await h.clock.advanceBy(3_600_000);
    expect(await h.catalog.syncModels('prv1')).toBe(1);
    expect(h.priceRequests).toHaveLength(2);
    expect(effectivePricing(h.model('deepseek-x')).inputPerMillionUsd).toBe(0.15);
  });

  it("knows OpenAI's address, which a service may leave out", async () => {
    const h = setup({ discover: async () => [chatModel('gpt-x')] });
    h.addProvider({ baseUrl: null });
    await h.catalog.syncModels('prv1');
    expect(effectivePricing(h.model('gpt-x'))).toEqual({
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 4,
    });
  });
});
