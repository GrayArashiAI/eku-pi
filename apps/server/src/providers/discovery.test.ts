import type { ProviderKind } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { discoverProviderModels } from './discovery.js';

async function discover(
  data: unknown[],
  baseUrl = 'https://api.example.com/v1/',
  extraHeaders: Record<string, string> = { 'User-Agent': 'test' },
) {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const models = await discoverProviderModels({
    kind: 'openai_compat',
    apiKey: 'sk-test',
    baseUrl,
    extraHeaders,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) });
      return Response.json({ object: 'list', data });
    },
  });
  return { requests, models };
}

const only = async (row: unknown) => {
  const { models } = await discover([row]);
  expect(models).toHaveLength(1);
  return models[0];
};

describe('discoverProviderModels for Google', () => {
  it('asks the address of the service with its headers', async () => {
    const list = async (over: { baseUrl?: string; extraHeaders?: Record<string, string> }) => {
      const requests: Array<{ url: URL; headers: Headers }> = [];
      const models = await discoverProviderModels({
        kind: 'google',
        apiKey: 'g-test',
        ...over,
        fetchImpl: async (url, init) => {
          requests.push({ url: new URL(String(url)), headers: new Headers(init?.headers) });
          return Response.json({ models: [{ name: 'models/gemini-x', inputTokenLimit: 0 }] });
        },
      });
      expect(requests).toHaveLength(1);
      expect(models[0]).toMatchObject({ modelId: 'gemini-x', contextWindow: 1_000_000 });
      return requests[0];
    };
    const official = await list({});
    expect(`${official?.url.origin}${official?.url.pathname}`).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(official?.headers.get('x-goog-api-key')).toBe('g-test');
    const relay = await list({
      baseUrl: 'https://relay.example/gemini/v1beta',
      extraHeaders: { 'x-relay': 'yes' },
    });
    expect(`${relay?.url.origin}${relay?.url.pathname}`).toBe(
      'https://relay.example/gemini/v1beta/models',
    );
    expect(relay?.headers.get('x-relay')).toBe('yes');
  });
});

describe('discoverProviderModels for an OpenAI-compatible service', () => {
  it('asks the list below the base URL with the service headers', async () => {
    const { requests } = await discover([]);
    expect(requests[0]?.url).toBe('https://api.example.com/v1/models');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer sk-test');
    expect(requests[0]?.headers.get('user-agent')).toBe('test');

    const own = await discover([], undefined, { authorization: 'Basic abc' });
    expect(own.requests[0]?.headers.get('authorization')).toBe('Basic abc');
  });

  it('says why there is no list', async () => {
    const of = (fetchImpl: () => Promise<Response>) =>
      discoverProviderModels({
        kind: 'openai_compat',
        apiKey: 'k',
        baseUrl: 'https://api.example.com/v1',
        fetchImpl,
      });
    await expect(of(async () => new Response('<html>'))).rejects.toThrow('不是模型列表');
    await expect(of(async () => Response.json({ models: [] }))).rejects.toThrow('不是模型列表');
    await expect(of(async () => new Response('no key', { status: 401 }))).rejects.toThrow(
      '服务返回 401 no key',
    );
    const refused = new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') });
    await expect(of(() => Promise.reject(refused))).rejects.toThrow(
      '连不上 https://api.example.com/v1/models：ECONNREFUSED',
    );
  });

  it('takes the text prices a row states', async () => {
    const priced = await only({
      id: 'some-chat',
      cost: { text: { input: { price: 0.8, cache: { read: 0.04 } }, output: { price: 2.5 } } },
    });
    expect(priced?.pricing).toEqual({
      inputPerMillionUsd: 0.8,
      cachedInputPerMillionUsd: 0.04,
      outputPerMillionUsd: 2.5,
    });
    expect(
      (await only({ id: 'jev', cost: { text: { input: { price: 0.02 }, output: { price: 0 } } } }))
        ?.pricing,
    ).toEqual({ inputPerMillionUsd: 0.02, outputPerMillionUsd: 0 });
    expect(await only({ id: 'odd', cost: 'free' })).not.toHaveProperty('pricing');
  });

  it('takes the kind, window and abilities a row states', async () => {
    const { models } = await discover([
      {
        id: 'some-chat',
        name: 'Some Chat',
        type: 'chat',
        modalities: { input: ['text', 'image/png'], output: ['text'] },
        capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
        limit: { context: 1_000_000, output: 128_000 },
      },
      {
        id: 'jev-1.16',
        type: 'decision',
        modalities: { input: ['text', 'image/png'] },
        capabilities: { reasoning: { supported: false } },
        limit: { context: 64_000 },
      },
      { id: 'some-vectors', type: 'embedding' },
      { id: 'some-ears', type: 'transcription' },
    ]);
    expect(models).toEqual([
      {
        modelId: 'some-chat',
        displayName: 'Some Chat',
        category: 'llm',
        visionMode: 'on_demand',
        supportsThinking: true,
        contextWindow: 1_000_000,
      },
      {
        modelId: 'jev-1.16',
        displayName: 'jev-1.16',
        category: 'decision',
        visionMode: 'disabled',
        supportsThinking: false,
        contextWindow: 64_000,
      },
      expect.objectContaining({ modelId: 'some-vectors', category: 'other' }),
      expect.objectContaining({ modelId: 'some-ears', category: 'transcribe' }),
    ]);
  });

  it('goes by the name when a row states no kind it knows', async () => {
    expect(await only({ id: 'qwen-vl-max', object: 'model' })).toMatchObject({
      displayName: 'qwen-vl-max',
      category: 'llm',
      visionMode: 'on_demand',
      contextWindow: 128_000,
      guessed: ['visionMode', 'supportsThinking', 'contextWindow'],
    });
    expect(await only({ id: 'x-decision', type: 'model' })).toMatchObject({ category: 'decision' });
    expect(await only({ id: 'text-embedding-3-small' })).toMatchObject({ category: 'other' });
  });

  it('reads the flat fields of other services', async () => {
    expect(
      await only({
        id: 'vendor/chat',
        context_length: 200_000,
        capabilities: { vision: true, reasoning: true },
      }),
    ).toMatchObject({ visionMode: 'on_demand', supportsThinking: true, contextWindow: 200_000 });
    expect(await only({ id: 'claude-text', capabilities: { vision: false } })).toMatchObject({
      visionMode: 'disabled',
    });
    // OpenRouter and llama.cpp.
    expect(await only({ id: 'local', architecture: { input_modalities: ['text'] } })).toMatchObject(
      { visionMode: 'disabled' },
    );
  });

  it('takes a window of 0 for one the service does not know', async () => {
    expect(await only({ id: 'some-chat', context_length: 0 })).toMatchObject({
      contextWindow: 128_000,
      guessed: expect.arrayContaining(['contextWindow']),
    });
    expect(
      await only({ id: 'some-chat', context_length: 0, limit: { context: 32_000 } }),
    ).toMatchObject({ contextWindow: 32_000 });
  });

  it('leaves out a row without an ID and ignores fields of another form', async () => {
    const { models } = await discover([
      { name: 'nameless' },
      null,
      { id: 'odd', name: 7, type: 3, limit: 'big', capabilities: [], modalities: { input: 'x' } },
    ]);
    expect(models).toEqual([
      expect.objectContaining({ modelId: 'odd', displayName: 'odd', category: 'llm' }),
    ]);
  });

  it('adds the search of DeepSeek, which its list does not name', async () => {
    const ids = async (baseUrl: string) =>
      (await discover([{ id: 'deepseek-flash' }], baseUrl)).models.map((m) => m.modelId);
    expect(await ids('https://api.deepseek.com')).toEqual(['deepseek-flash', 'deepseek-search']);
    expect(await ids('https://api.deepseek.com/v1/')).toContain('deepseek-search');
    expect(await ids('https://deepseek.example.com')).toEqual(['deepseek-flash']);
  });
});

describe('discoverProviderModels for TypeSafe', () => {
  const discoverTypesafe = (reply: Response) => {
    const requests: Array<{ url: string; key: string | null }> = [];
    const models = discoverProviderModels({
      kind: 'typesafe',
      apiKey: 'sk-test',
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), key: new Headers(init?.headers).get('authorization') });
        return reply;
      },
    });
    return { requests, models };
  };

  it('lists the pinned release before the aliases, all as judgment models', async () => {
    const { requests, models } = discoverTypesafe(
      Response.json({
        models: [
          { name: 'jev-latest', description: 'General-purpose.', release_date: '2026-09-15' },
          { name: 'jev-preview', description: 'Preview.', release_date: '2026-12-16' },
        ],
      }),
    );
    const listed = await models;
    expect(requests).toEqual([{ url: 'https://api.typesafe.ai/v1/models', key: 'Bearer sk-test' }]);
    expect(listed.map((m) => m.modelId)).toEqual(['jev-1.16.0', 'jev-latest', 'jev-preview']);
    expect(listed.every((m) => m.category === 'decision' && m.pricing)).toBe(true);
  });

  it('lists the pinned release once and fails for a refused key', async () => {
    const { models } = discoverTypesafe(Response.json({ models: [{ name: 'jev-1.16.0' }] }));
    expect((await models).map((m) => m.modelId)).toEqual(['jev-1.16.0']);
    const refused = discoverTypesafe(Response.json({ detail: 'Invalid API key' }, { status: 401 }));
    await expect(refused.models).rejects.toThrow('401');
    await expect(discoverTypesafe(Response.json([])).models).rejects.toThrow('不是模型列表');
  });
});

describe('discoverProviderModels for a search service', () => {
  it('lists its search without a request', async () => {
    const ids = async (kind: ProviderKind) => {
      const models = await discoverProviderModels({
        kind,
        apiKey: 'k',
        fetchImpl: () => Promise.reject(new Error('no request expected')),
      });
      expect(models.every((m) => m.category === 'search')).toBe(true);
      return models.map((m) => m.modelId);
    };
    expect(await ids('tavily')).toEqual(['tavily-search']);
    expect(await ids('exa')).toEqual(['exa-search']);
    expect(await ids('firecrawl')).toEqual(['firecrawl-search']);
    expect(await ids('searxng')).toEqual(['searxng-search']);
  });
});
