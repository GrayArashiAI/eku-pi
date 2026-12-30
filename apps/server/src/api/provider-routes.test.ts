import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { providerModels, providers } from '../db/schema.js';
import { classifyModelCategory, type DiscoveredModel } from '../providers/discovery.js';
import { loggedIn } from '../test-harness/api-fixture.js';

describe('providers and models', () => {
  const discovered = (over: Partial<DiscoveredModel> & { modelId: string }): DiscoveredModel => ({
    displayName: over.modelId,
    category: 'llm',
    visionMode: 'disabled',
    supportsThinking: false,
    contextWindow: 256_000,
    ...over,
  });

  it('takes a key by itself, and says what the service has against it', async () => {
    const h = await loggedIn({
      discoverModels: () => Promise.reject(new Error(`服务返回 401 ${'长'.repeat(600)}`)),
    });
    const add = (body: object) =>
      h.json<{ id: string; error: string }>('/api/providers', 'POST', {
        name: 'Example',
        kind: 'openai_compat',
        ...body,
      });
    const { status, body } = await add({ secret: 'sk-1' });
    expect(status).toBe(201);
    expect(h.handle.db.select().from(providers).all()).toMatchObject([{ secretSource: 'inline' }]);
    expect((await add({})).status).toBe(400);

    const refused = await h.json<{ error: string }>(
      `/api/providers/${body.id}/sync-models`,
      'POST',
    );
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/^服务返回 401 长+…$/);
    expect(refused.body.error).toHaveLength(500);
  });

  it('never lists a secret and fills output limits from the window on sync', async () => {
    let catalog: DiscoveredModel[] = [
      discovered({ modelId: 'example/chat-v1' }),
      discovered({ modelId: 'example/small', contextWindow: 10_000 }),
      discovered({ modelId: 'example/search', category: 'search', contextWindow: 0 }),
    ];
    const h = await loggedIn({ discoverModels: async () => catalog });

    const created = await h.json<{ id: string }>('/api/providers', 'POST', {
      name: 'Example OpenAI',
      kind: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      secretSource: 'inline',
      secret: 'sk-test-secret-9999',
    });
    expect(created.status).toBe(201);
    const prvId = created.body.id;

    const sessionHeaderOf = async () =>
      (
        await h.json<{ providers: Array<{ id: string; sessionHeader: string | null }> }>(
          '/api/providers',
        )
      ).body.providers.find((p) => p.id === prvId)?.sessionHeader;
    expect(await sessionHeaderOf()).toBeNull();
    expect(
      (await h.request(`/api/providers/${prvId}`, 'PATCH', { sessionHeader: 'x-opencode-session' }))
        .status,
    ).toBe(200);
    expect(await sessionHeaderOf()).toBe('x-opencode-session');
    expect(
      (await h.request(`/api/providers/${prvId}`, 'PATCH', { sessionHeader: 'Authorization' }))
        .status,
    ).toBe(400);
    expect(
      (await h.request(`/api/providers/${prvId}`, 'PATCH', { sessionHeader: null })).status,
    ).toBe(200);
    expect(await sessionHeaderOf()).toBeNull();

    expect(await h.json(`/api/providers/${prvId}/sync-models`, 'POST')).toEqual({
      status: 200,
      body: { synced: 3 },
    });
    const listText = await (await h.request('/api/providers')).text();
    expect(listText).not.toContain('sk-test-secret-9999');

    type ModelDto = {
      id: string;
      modelId: string;
      category: string;
      contextWindow: number;
      maxOutputTokens: number;
      compactionPolicy: unknown;
      effectiveCompactionPolicy: { reserveTokens: number; keepRecentTokens: number };
      pricing: unknown;
    };
    const models = async () => {
      const list = await h.json<{ providers: Array<{ id: string; models: ModelDto[] }> }>(
        '/api/providers',
      );
      const byId = new Map(
        (list.body.providers.find((p) => p.id === prvId)?.models ?? []).map((m) => [m.modelId, m]),
      );
      return (modelId: string) => {
        const m = byId.get(modelId);
        if (!m) throw new Error(`model ${modelId} missing`);
        return m;
      };
    };
    let model = await models();
    expect(model('example/chat-v1')).toMatchObject({
      maxOutputTokens: 8192,
      compactionPolicy: null,
      effectiveCompactionPolicy: { reserveTokens: 56_000, keepRecentTokens: 20_000 },
      pricing: {},
    });
    expect(model('example/small').maxOutputTokens).toBe(5000);
    expect(model('example/search')).toMatchObject({ category: 'search', contextWindow: 0 });

    // A later sync keeps every value the owner can edit; discovery may only have guessed them.
    const chatId = model('example/chat-v1').id;
    expect(
      (
        await h.request(`/api/models/${chatId}`, 'PATCH', {
          maxOutputTokens: 4096,
          contextWindow: 64_000,
          supportsThinking: true,
        })
      ).status,
    ).toBe(200);
    catalog = [
      discovered({ modelId: 'example/chat-v1', displayName: 'Chat v1', contextWindow: 128_000 }),
      discovered({ modelId: 'example/search', category: 'llm', contextWindow: 128_000 }),
    ];
    expect((await h.json(`/api/providers/${prvId}/sync-models`, 'POST')).status).toBe(200);
    model = await models();
    expect(model('example/chat-v1')).toMatchObject({
      displayName: 'Chat v1',
      maxOutputTokens: 4096,
      contextWindow: 64_000,
      supportsThinking: true,
    });
    expect(model('example/search')).toMatchObject({ category: 'search', contextWindow: 0 });

    // A stored row that fits only its own window does not block a sync that adds a model.
    expect(
      (
        await h.request(`/api/models/${chatId}`, 'PATCH', {
          contextWindow: 1_000_000,
          maxOutputTokens: 200_000,
        })
      ).status,
    ).toBe(200);
    catalog = [
      discovered({ modelId: 'example/chat-v1', contextWindow: 128_000 }),
      discovered({ modelId: 'example/chat-v2' }),
    ];
    expect((await h.json(`/api/providers/${prvId}/sync-models`, 'POST')).status).toBe(200);
    model = await models();
    expect(model('example/chat-v1').contextWindow).toBe(1_000_000);
    expect(model('example/chat-v2').maxOutputTokens).toBe(8192);

    // A model the runtime would refuse as a chat model is kept as one that is not used.
    catalog = [
      discovered({ modelId: 'example/tiny', contextWindow: 512 }),
      discovered({ modelId: 'example/chat-v3' }),
    ];
    expect((await h.json(`/api/providers/${prvId}/sync-models`, 'POST')).body).toEqual({
      synced: 2,
    });
    model = await models();
    expect(model('example/tiny')).toMatchObject({ category: 'other', contextWindow: 512 });
    expect(model('example/chat-v3').category).toBe('llm');
  });

  it('gives a service that was cooling down a new try when it is saved', async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/providers', 'POST', {
      name: 'Relay',
      kind: 'openai_compat',
      secretSource: 'inline',
      secret: 'old-key',
    });
    const { keyPool } = h.services;
    keyPool.recordFailure(
      { providerId: body.id, modelId: 'm' },
      { category: 'auth', status: 401, message: 'Unauthorized' },
    );
    expect(keyPool.isInCooldown(body.id)).toBe(true);
    expect((await h.json(`/api/providers/${body.id}`, 'PATCH', { secret: 'new-key' })).status).toBe(
      200,
    );
    expect(keyPool.isInCooldown(body.id)).toBe(false);
  });

  it('validates the merged model row on create and update', async () => {
    const h = await loggedIn();
    const prv = await h.json<{ id: string }>('/api/providers', 'POST', {
      name: 'Local',
      kind: 'openai_compat',
      baseUrl: 'https://llm.example.com/v1',
      secretSource: 'none',
    });
    const add = (body: Record<string, unknown>) =>
      h.json<{ id: string; error?: string }>(`/api/providers/${prv.body.id}/models`, 'POST', body);

    const small = await add({ modelId: 'small-16k', contextWindow: 16_000 });
    expect(small.status).toBe(201);
    const row = h.handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.id, small.body.id))
      .get();
    expect(row).toMatchObject({ maxOutputTokens: 8000, visionMode: 'on_demand' });

    const patch = (body: Record<string, unknown>) =>
      h.request(`/api/models/${small.body.id}`, 'PATCH', body);
    expect((await patch({ maxOutputTokens: 16_000 })).status).toBe(400);
    expect((await patch({ toolTerminationClosure: true })).status).toBe(200);
    expect(
      (await patch({ compactionPolicy: { reserveTokens: 8000, keepRecentTokens: 8000 } })).status,
    ).toBe(400);
    // Valid limits, but half of the 12000 tokens above the reserve is not more than the 6000
    // kept: the default idle ratio would find nothing to compact.
    const tooMuchKept = await h.json<{ error: string }>(`/api/models/${small.body.id}`, 'PATCH', {
      compactionPolicy: { reserveTokens: 4000, keepRecentTokens: 6000 },
    });
    expect(tooMuchKept).toEqual({
      status: 400,
      body: { error: '空闲压缩阈值必须大于保留的最近上下文' },
    });
    expect(
      (
        await patch({
          compactionPolicy: { reserveTokens: 4000, keepRecentTokens: 6000 },
          idleCompactRatio: 0.6,
        })
      ).status,
    ).toBe(200);
    expect((await patch({ compactionPolicy: null })).status).toBe(200);
    expect(
      h.handle.db.select().from(providerModels).where(eq(providerModels.id, small.body.id)).get(),
    ).toMatchObject({
      toolTerminationClosure: true,
      compactionPolicyJson: '{}',
      idleCompactRatio: 0.6,
    });
    // Derived policy of 16000: 4000 reserved, 4000 kept; 0.3 × 12000 is not above 4000.
    expect((await patch({ idleCompactRatio: 0.3 })).status).toBe(400);
    expect((await patch({ idleCompactRatio: 0.34 })).status).toBe(200);
    expect((await patch({ idleCompactRatio: 0 })).status).toBe(200);
    expect((await patch({ idleCompactRatio: 1.5 })).status).toBe(400);
    expect((await patch({ idleCompactRatio: -0.1 })).status).toBe(400);
    const listed = await h.json<{
      providers: Array<{ models: Array<{ id: string; idleCompactRatio: number }> }>;
    }>('/api/providers');
    expect(
      listed.body.providers.flatMap((p) => p.models).find((m) => m.id === small.body.id)
        ?.idleCompactRatio,
    ).toBe(0);
    expect((await patch({ temperature: 0.2 })).status).toBe(400);

    expect((await add({ modelId: 'tiny', contextWindow: 512 })).status).toBe(400);
    expect((await add({ modelId: ' padded' })).status).toBe(400);
    const search = await add({ modelId: 'web-search', category: 'search', contextWindow: 0 });
    expect(search.status).toBe(201);
    expect(
      (await h.request(`/api/models/${search.body.id}`, 'PATCH', { displayName: '搜索' })).status,
    ).toBe(200);
    // Only a chat model runs sessions, so the ratio is not checked against a window here.
    expect(
      (await h.request(`/api/models/${search.body.id}`, 'PATCH', { idleCompactRatio: 0.1 })).status,
    ).toBe(200);
    expect((await h.request('/api/models/mdl_missing', 'PATCH', { displayName: 'x' })).status).toBe(
      404,
    );
  });

  it('refuses an address with a password in it', async () => {
    const h = await loggedIn();
    const base = { name: 'Example', kind: 'openai_compat', secretSource: 'none' };
    const address = 'https://api.example.com/v1/@org';
    const created = await h.json<{ id: string }>('/api/providers', 'POST', {
      ...base,
      baseUrl: address,
    });
    expect(created.status).toBe(201);
    for (const wrong of ['https://me:pass@api.example.com/v1', 'https://me@api.example.com']) {
      for (const field of ['baseUrl', 'modelsUrl']) {
        const made = await h.json('/api/providers', 'POST', { ...base, [field]: wrong });
        expect([made.status, JSON.stringify(made.body)]).toEqual([
          400,
          expect.stringContaining('不能带用户名和密码'),
        ]);
        const path = `/api/providers/${created.body.id}`;
        expect((await h.request(path, 'PATCH', { [field]: wrong })).status).toBe(400);
      }
    }
  });

  it('stores a key as sent and refuses padded keys and fields of another source', async () => {
    const h = await loggedIn();
    const stored = (id: string) => {
      const row = h.handle.db.select().from(providers).where(eq(providers.id, id)).get();
      if (!row) throw new Error(`provider ${id} missing`);
      return {
        secretSource: row.secretSource,
        envVarName: row.envVarName,
        secret: row.secretEnc ? h.cipher.decrypt(row.secretEnc) : '',
      };
    };
    const base = { name: 'Example', kind: 'openai_compat', baseUrl: 'https://api.example.com/v1' };

    expect(
      (
        await h.request('/api/providers', 'POST', {
          ...base,
          secretSource: 'inline',
          secret: '  sk-padded-1234  ',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.request('/api/providers', 'POST', {
          ...base,
          secretSource: 'inline',
          secret: 'sk-x-1234',
          envVarName: 'OTHER_KEY',
        })
      ).status,
    ).toBe(400);
    expect(
      (await h.request('/api/providers', 'POST', { ...base, secretSource: 'none', secret: 'sk' }))
        .status,
    ).toBe(400);

    const created = await h.json<{ id: string }>('/api/providers', 'POST', {
      ...base,
      secretSource: 'inline',
      secret: 'sk-original-1234',
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const patch = (body: Record<string, unknown>) =>
      h.request(`/api/providers/${id}`, 'PATCH', body);

    expect((await patch({ secret: '   ' })).status).toBe(400);
    expect((await patch({ secret: '' })).status).toBe(400);
    expect((await patch({ secret: 'sk-new-5678\n' })).status).toBe(400);
    expect(
      (await patch({ secretSource: 'inline', secret: 'sk-new-5678', envVarName: 'OLD_KEY' }))
        .status,
    ).toBe(400);
    expect((await patch({ secretSource: 'none', secret: 'sk-dropped' })).status).toBe(400);
    expect((await patch({ envVarName: 'OLD_KEY', secret: 'sk-new-5678' })).status).toBe(400);
    expect(stored(id)).toEqual({
      secretSource: 'inline',
      envVarName: null,
      secret: 'sk-original-1234',
    });

    // An inline row keeps its key when the edit form leaves the key empty.
    expect((await patch({ name: '改名', secretSource: 'inline' })).status).toBe(200);
    expect(stored(id).secret).toBe('sk-original-1234');
    expect((await patch({ secret: 'sk-new-5678' })).status).toBe(200);
    expect(stored(id)).toMatchObject({ secretSource: 'inline', secret: 'sk-new-5678' });
    expect((await patch({ secretSource: 'env', envVarName: 'EXAMPLE_KEY' })).status).toBe(200);
    expect(stored(id)).toEqual({ secretSource: 'env', envVarName: 'EXAMPLE_KEY', secret: '' });
    expect((await patch({ secretSource: 'inline' })).status).toBe(400);
  });

  it('reads env-var keys by name and refuses internal secrets', async () => {
    const testEnv: NodeJS.ProcessEnv = {
      TAVILY_API_KEY: 'fake-tavily-val',
      EKU_MASTER_KEY: 'must-never-be-exposed',
    };
    const h = await loggedIn({ env: testEnv });

    expect(classifyModelCategory('gemini-embedding-2', ['embedContent'])).toBe('other');
    expect(classifyModelCategory('gemini-3.5-flash-lite', ['generateContent'])).toBe('llm');
    expect(classifyModelCategory('gemini-decision-2')).toBe('decision');
    expect(classifyModelCategory('tavily-search')).toBe('search');

    const bad = await h.request('/api/providers', 'POST', {
      name: 'Bad Service',
      kind: 'tavily',
      baseUrl: 'https://api.tavily.com',
      secretSource: 'env',
      envVarName: 'EKU_MASTER_KEY',
    });
    expect(bad.status).toBe(400);

    const tav = await h.json<{ id: string }>('/api/providers', 'POST', {
      name: 'Tavily Search',
      kind: 'tavily',
      baseUrl: 'https://api.tavily.com',
      secretSource: 'env',
      envVarName: 'TAVILY_API_KEY',
    });
    expect(tav.status).toBe(201);
    expect((await h.json(`/api/providers/${tav.body.id}/sync-models`, 'POST')).body).toEqual({
      synced: 1,
    });
    const rows = h.handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, tav.body.id))
      .all();
    expect(rows.map((r) => [r.modelId, r.category, r.contextWindow])).toEqual([
      ['tavily-search', 'search', 0],
    ]);
    const resolved = h.services.keyPool.resolveSteps([
      { providerId: tav.body.id, modelId: 'tavily-search' },
    ]);
    expect(resolved[0]?.provider.secret).toBe('fake-tavily-val');
  });

  it('keeps an address on every SearXNG row and lists its one search model', async () => {
    const h = await loggedIn();
    const create = (body: Record<string, unknown>) =>
      h.json<{ id: string }>('/api/providers', 'POST', {
        name: 'SearXNG',
        kind: 'searxng',
        secretSource: 'none',
        ...body,
      });
    expect((await create({})).status).toBe(400);
    expect((await create({ baseUrl: null })).status).toBe(400);
    const searx = await create({
      baseUrl: 'https://searx.example',
      extraHeaders: { authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(searx.status).toBe(201);

    expect((await h.json(`/api/providers/${searx.body.id}/sync-models`, 'POST')).body).toEqual({
      synced: 1,
    });
    const rows = h.handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, searx.body.id))
      .all();
    expect(rows.map((r) => [r.modelId, r.category, r.contextWindow])).toEqual([
      ['searxng-search', 'search', 0],
    ]);

    const patch = (id: string, body: Record<string, unknown>) =>
      h.json<{ error?: string }>(`/api/providers/${id}`, 'PATCH', body);
    expect(await patch(searx.body.id, { baseUrl: null })).toEqual({
      status: 400,
      body: { error: '这种服务必须填写接口地址' },
    });
    expect((await patch(searx.body.id, { name: '自建搜索' })).status).toBe(200);
    expect((await patch(searx.body.id, { baseUrl: 'https://searx2.example' })).status).toBe(200);

    const other = await h.json<{ id: string }>('/api/providers', 'POST', {
      name: 'Other',
      kind: 'openai_compat',
      secretSource: 'none',
    });
    expect(other.status).toBe(201);
    expect((await patch(other.body.id, { kind: 'searxng' })).status).toBe(400);
    expect(
      (await patch(other.body.id, { kind: 'searxng', baseUrl: 'https://searx3.example' })).status,
    ).toBe(200);
  });
});
