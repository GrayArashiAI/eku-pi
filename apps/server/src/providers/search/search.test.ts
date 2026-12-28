import crypto from 'node:crypto';
import type { ModelFallbackStep } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../../config/crypto.js';
import { AlertRepository } from '../../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../../db/database.js';
import { modelGroups, providerModels, providers, usageLedger } from '../../db/schema.js';
import { AppSettingsService } from '../../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../../settings/runtime-settings.js';
import { createWebSearchTool } from '../../tools/web-search.js';
import type { FetchLike } from '../../util/fetch.js';
import { ToolDeadlineError, type ToolTimeSlot } from '../../util/tool-budget.js';
import { VirtualClock } from '../../util/virtual-clock.js';
import { KeyPool } from '../key-pool.js';
import { RoleStepRunner, RoleStepsFailedError, RoleUnavailableError } from '../role-steps.js';
import { ModelGroupSearchClient } from './client.js';
import { DeepseekSearchTransport, deepseekSearchSteps } from './deepseek.js';
import { ExaSearchTransport } from './exa.js';
import { FirecrawlSearchTransport } from './firecrawl.js';
import { SearxngSearchTransport } from './searxng.js';
import { TavilySearchTransport } from './tavily.js';
import type { SearchTransport } from './types.js';

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

type Reply = { status: number; body: unknown; headers?: Record<string, string> } | 'hang';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
}

// Recorded replies, trimmed to a few results; ids and links are made up.
const TAVILY_REPLY = {
  query: '显卡驱动最新版本',
  follow_up_questions: null,
  answer: null,
  images: [],
  results: [
    {
      url: 'https://news.example/driver',
      title: '显卡驱动 1.2 发布',
      content: '新版驱动修复了几个游戏的闪退。',
      score: 0.82,
      raw_content: null,
    },
    {
      url: 'https://forum.example/t/1',
      title: '1.2 驱动讨论',
      content: '',
      score: 0.61,
      raw_content: null,
    },
  ],
  response_time: 1.07,
  request_id: 'req-0000',
};

const EXA_REPLY = {
  requestId: '00',
  results: [
    {
      id: 'https://news.example/driver',
      title: '显卡驱动 1.2 发布',
      url: 'https://news.example/driver',
      publishedDate: '2026-12-17T00:00:00.000Z',
      author: null,
      highlights: ['新版驱动修复了几个游戏的闪退。', '下载地址在官网。'],
    },
    { id: 'https://forum.example/t/1', title: null, url: 'https://forum.example/t/1' },
  ],
  costDollars: { total: 0.007 },
};

const FIRECRAWL_REPLY = {
  success: true,
  data: {
    web: [
      {
        url: 'https://news.example/driver',
        title: '显卡驱动 1.2 发布',
        description: '新版驱动修复了几个游戏的闪退。',
        position: 1,
      },
      { url: 'https://forum.example/t/1', title: '', description: null, position: 2 },
    ],
    images: [
      {
        title: '安装界面',
        imageUrl: 'https://news.example/1.png',
        imageWidth: 800,
        imageHeight: 600,
        url: 'https://news.example/driver',
        position: 1,
      },
      { title: '', imageUrl: 'https://news.example/2.png', url: 'https://news.example/driver' },
    ],
  },
  creditsUsed: 2,
};

const DEEPSEEK_REPLY = {
  results: [
    {
      title: '显卡驱动 1.2 发布',
      site_name: '新闻',
      authority: 4,
      rerank_score: 1.8,
      date: '2026-12-16T16:00:00+00:00',
      url: 'https://news.example/driver#1',
      snippet: '新版驱动修复了几个游戏的闪退。',
      summary: '一篇长得多的摘要。',
      content: null,
    },
    {
      title: null,
      date: null,
      url: 'https://forum.example/t/1#section',
      snippet: '',
      summary: '1.2 驱动讨论',
    },
  ],
};

const SEARXNG_REPLY = {
  query: '显卡驱动最新版本',
  number_of_results: 0,
  results: [
    { url: 'https://a.example/1', title: '第一条', content: '摘要一', engine: 'bing', score: 3 },
    { url: 'https://a.example/2', title: '第二条', content: '', engine: 'duckduckgo', score: 2 },
    { url: 'https://a.example/3', title: '第三条', content: '摘要三', engine: 'bing', score: 1 },
  ],
  answers: [],
  corrections: [],
  infoboxes: [],
  suggestions: [],
  unresponsive_engines: [],
};

const OK: Record<string, Reply> = {
  'api.tavily.com': { status: 200, body: TAVILY_REPLY },
  'tavily2.example': { status: 200, body: TAVILY_REPLY },
  'api.exa.ai': { status: 200, body: EXA_REPLY },
  'api.firecrawl.dev': { status: 200, body: FIRECRAWL_REPLY },
  'proxy.example': { status: 200, body: FIRECRAWL_REPLY },
  'api.deepseek.com': { status: 200, body: DEEPSEEK_REPLY },
  'searx.example': { status: 200, body: SEARXNG_REPLY },
};

const tv = { providerId: 'tv', modelId: 'tavily-search' };
const tv2 = { providerId: 'tv2', modelId: 'tavily-search' };
const ex = { providerId: 'ex', modelId: 'exa-search' };
const fc = { providerId: 'fc', modelId: 'firecrawl-search' };
const fp = { providerId: 'fp', modelId: 'firecrawl-search' };
const ds = { providerId: 'ds', modelId: 'deepseek-search' };
const sx = { providerId: 'sx', modelId: 'searxng-search' };

function setup(steps: ModelFallbackStep[], main: ModelFallbackStep[] = []) {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const env: NodeJS.ProcessEnv = {
    TAVILY_KEY: 'tvly-test',
    TAVILY_KEY2: 'tvly-two',
    EXA_KEY: 'exa-test',
    FIRECRAWL_KEY: 'fc-test',
    DEEPSEEK_KEY: 'ds-test',
  };
  const keyPool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock, env);
  const settings = new AppSettingsService(handle, clock);
  const alerts = new AlertRepository(handle);
  const now = clock.now();

  const rows: Array<{
    id: string;
    kind: string;
    baseUrl: string | null;
    envVarName: string | null;
    extraHeaders?: Record<string, string>;
    models: Array<[modelId: string, category: string]>;
  }> = [
    {
      id: 'tv',
      kind: 'tavily',
      baseUrl: null,
      envVarName: 'TAVILY_KEY',
      models: [
        ['tavily-search', 'search'],
        ['other-search', 'search'],
      ],
    },
    {
      id: 'tv2',
      kind: 'tavily',
      baseUrl: 'https://tavily2.example/',
      envVarName: 'TAVILY_KEY2',
      models: [['tavily-search', 'search']],
    },
    {
      id: 'ex',
      kind: 'exa',
      baseUrl: null,
      envVarName: 'EXA_KEY',
      models: [['exa-search', 'search']],
    },
    {
      id: 'fc',
      kind: 'firecrawl',
      baseUrl: null,
      envVarName: 'FIRECRAWL_KEY',
      models: [['firecrawl-search', 'search']],
    },
    {
      id: 'fp',
      kind: 'firecrawl',
      baseUrl: 'https://proxy.example/',
      envVarName: null,
      models: [['firecrawl-search', 'search']],
    },
    {
      id: 'ds',
      kind: 'openai_compat',
      baseUrl: 'https://api.deepseek.com',
      envVarName: 'DEEPSEEK_KEY',
      models: [
        ['deepseek-flash', 'llm'],
        ['deepseek-search', 'search'],
      ],
    },
    {
      id: 'other',
      kind: 'openai_compat',
      baseUrl: 'https://proxy.example/v1',
      envVarName: null,
      models: [
        ['deepseek-flash', 'llm'],
        ['deepseek-search', 'search'],
      ],
    },
    {
      id: 'sx',
      kind: 'searxng',
      baseUrl: 'https://searx.example/',
      envVarName: null,
      extraHeaders: { authorization: 'Basic dXNlcjpwYXNz' },
      models: [['searxng-search', 'search']],
    },
  ];
  for (const row of rows) {
    handle.db
      .insert(providers)
      .values({
        id: row.id,
        name: row.id,
        kind: row.kind,
        baseUrl: row.baseUrl,
        extraHeadersJson: JSON.stringify(row.extraHeaders ?? {}),
        secretSource: row.envVarName ? 'env' : 'none',
        envVarName: row.envVarName,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    for (const [modelId, category] of row.models) {
      handle.db
        .insert(providerModels)
        .values({
          id: `pm_${row.id}_${modelId}`,
          providerId: row.id,
          modelId,
          displayName: modelId,
          category,
          contextWindow: 0,
        })
        .run();
    }
  }
  for (const [id, roleSteps] of [
    ['mg1', steps],
    ['mg_other', [{ providerId: 'tv', modelId: 'other-search' }]],
  ] as const) {
    handle.db
      .insert(modelGroups)
      .values({
        id,
        name: id,
        rolesJson: JSON.stringify({ main, web_search: roleSteps }),
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  const scripts = new Map<string, Reply[]>();
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const host = new URL(url).hostname;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const signal = init?.signal ?? new AbortController().signal;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      signal,
    });
    const reply = scripts.get(host)?.shift() ?? OK[host];
    if (!reply) throw new Error(`No reply for ${host}`);
    if (reply === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  };
  const transports: SearchTransport[] = [
    new TavilySearchTransport({ fetch }),
    new ExaSearchTransport({ fetch }),
    new FirecrawlSearchTransport({ fetch }),
    new SearxngSearchTransport({ fetch }),
    new DeepseekSearchTransport({ fetch }),
  ];
  const client = new ModelGroupSearchClient({
    runner: new RoleStepRunner<SearchTransport>({
      handle,
      keyPool,
      alerts,
      clock,
      role: 'web_search',
      transports,
      defaultSteps: (modelGroupId) => deepseekSearchSteps(handle, modelGroupId),
    }),
    settings,
  });
  // The usage ledger's entity and group columns reference rows this test does not create.
  const scope = { entityId: null, groupId: null, modelGroupId: 'mg1' };
  /** A slot like a span's: its signal aborts with ToolDeadlineError at the deadline. */
  const slot = (ms = 600_000): ToolTimeSlot & { halt(): void } => {
    const controller = new AbortController();
    const deadline = clock.now() + ms;
    clock.setTimeout(() => controller.abort(new ToolDeadlineError('budget ran out')), ms);
    return { signal: controller.signal, deadline, halt: () => controller.abort(new Error('halt')) };
  };
  let toolBudgetMs = 600_000;
  const tool = createWebSearchTool({
    client,
    scope,
    settings,
    pictures: true,
    time: {
      begin: () => ({ ...slot(toolBudgetMs), end: () => {} }),
    },
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const runTool = async (query: string, budgetMs = 600_000) => {
    toolBudgetMs = budgetMs;
    const res = await tool.execute('call_1', { query }, undefined, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return {
      text: block.text,
      isError: (res as { isError?: boolean }).isError ?? false,
      details: res.details,
    };
  };
  const setWebSearch = (patch: Partial<RuntimeSettings['webSearch']>) =>
    settings.override({
      ...DEFAULT_SETTINGS,
      webSearch: { ...DEFAULT_SETTINGS.webSearch, ...patch },
    });
  const script = (host: string, ...replies: Reply[]) => scripts.set(host, replies);
  const alertList = () => alerts.list();
  const failure = async (query = '显卡驱动最新版本') => {
    const err = await client.search(scope, query, slot()).catch((e: unknown) => e);
    if (!(err instanceof RoleStepsFailedError)) throw new Error(`expected a failure, got ${err}`);
    return err;
  };
  return {
    handle,
    clock,
    keyPool,
    client,
    scope,
    calls,
    slot,
    runTool,
    setWebSearch,
    script,
    alertList,
    failure,
  };
}

describe('web_search transports', () => {
  it('sends Tavily the query with the key and reads its hits', async () => {
    const h = setup([tv]);
    const answer = await h.client.search(h.scope, '显卡驱动最新版本', h.slot());
    expect(h.calls.map(({ signal: _, ...c }) => c)).toEqual([
      {
        url: 'https://api.tavily.com/search',
        method: 'POST',
        headers: { authorization: 'Bearer tvly-test', 'content-type': 'application/json' },
        body: {
          query: '显卡驱动最新版本',
          max_results: 5,
          search_depth: 'basic',
          include_answer: false,
          include_raw_content: false,
        },
      },
    ]);
    expect(answer).toEqual({
      result: {
        hits: [
          {
            title: '显卡驱动 1.2 发布',
            url: 'https://news.example/driver',
            snippet: '新版驱动修复了几个游戏的闪退。',
          },
          { title: '1.2 驱动讨论', url: 'https://forum.example/t/1', snippet: '' },
        ],
      },
      providerId: 'tv',
      modelId: 'tavily-search',
    });
    expect(h.handle.db.select().from(usageLedger).all()).toMatchObject([
      { role: 'web_search', providerId: 'tv', modelId: 'tavily-search' },
    ]);
    // The base URL's trailing slash is dropped.
    const two = setup([tv2]);
    await two.client.search(two.scope, '问题', two.slot());
    expect(two.calls[0]?.url).toBe('https://tavily2.example/search');
  });

  it('asks Exa for the passages that match and joins them', async () => {
    const h = setup([ex]);
    const answer = await h.client.search(h.scope, '显卡驱动最新版本', h.slot());
    expect(h.calls.map(({ signal: _, ...c }) => c)).toEqual([
      {
        url: 'https://api.exa.ai/search',
        method: 'POST',
        headers: { authorization: 'Bearer exa-test', 'content-type': 'application/json' },
        body: {
          query: '显卡驱动最新版本',
          type: 'auto',
          numResults: 5,
          contents: { highlights: { maxCharacters: 300 } },
        },
      },
    ]);
    expect(answer.result).toEqual({
      hits: [
        {
          title: '显卡驱动 1.2 发布',
          url: 'https://news.example/driver',
          snippet: '新版驱动修复了几个游戏的闪退。 … 下载地址在官网。',
        },
        { title: 'https://forum.example/t/1', url: 'https://forum.example/t/1', snippet: '' },
      ],
    });
  });

  it('asks Firecrawl for web pages, and for pictures only when they are wanted', async () => {
    const h = setup([fc]);
    const answer = await h.client.search(h.scope, '显卡驱动最新版本', h.slot());
    expect(h.calls.map(({ signal: _, ...c }) => c)).toEqual([
      {
        url: 'https://api.firecrawl.dev/v2/search',
        method: 'POST',
        headers: { authorization: 'Bearer fc-test', 'content-type': 'application/json' },
        body: { query: '显卡驱动最新版本', limit: 5, sources: ['web'] },
      },
    ]);
    const hits = [
      {
        title: '显卡驱动 1.2 发布',
        url: 'https://news.example/driver',
        snippet: '新版驱动修复了几个游戏的闪退。',
      },
      { title: 'https://forum.example/t/1', url: 'https://forum.example/t/1', snippet: '' },
    ];
    expect(answer.result).toEqual({ hits });

    const withPictures = await h.client.search(h.scope, '显卡', h.slot(), { pictures: true });
    expect(h.calls[1]?.body).toMatchObject({ sources: ['web', 'images'] });
    expect(withPictures.result).toEqual({
      hits,
      pictures: [
        { url: 'https://news.example/1.png', description: '安装界面' },
        { url: 'https://news.example/2.png', description: null },
      ],
    });
    // A source without results is not in the reply.
    h.script('api.firecrawl.dev', { status: 200, body: { success: true, data: {} } });
    expect((await h.client.search(h.scope, '问题', h.slot())).result).toEqual({ hits: [] });
  });

  it('uses the base URL of the row and sends no key without one', async () => {
    const h = setup([fp]);
    await h.client.search(h.scope, '问题', h.slot());
    expect(h.calls[0]?.url).toBe('https://proxy.example/v2/search');
    expect(h.calls[0]?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it("asks DeepSeek's search with the key of the chat models", async () => {
    const h = setup([ds]);
    const answer = await h.client.search(h.scope, '显卡驱动最新版本', h.slot());
    expect(h.calls.map(({ signal: _, ...c }) => c)).toEqual([
      {
        url: 'https://api.deepseek.com/v1/tools/search',
        method: 'POST',
        headers: { authorization: 'Bearer ds-test', 'content-type': 'application/json' },
        body: { query: '显卡驱动最新版本', count: 5, need_content: false },
      },
    ]);
    // The passage number is not part of the address; a page's own fragment is.
    expect(answer.result).toEqual({
      hits: [
        {
          title: '显卡驱动 1.2 发布',
          url: 'https://news.example/driver',
          snippet: '新版驱动修复了几个游戏的闪退。',
        },
        {
          title: 'https://forum.example/t/1#section',
          url: 'https://forum.example/t/1#section',
          snippet: '1.2 驱动讨论',
        },
      ],
    });
  });

  it("does not send DeepSeek's search to another service", async () => {
    const h = setup([{ providerId: 'other', modelId: 'deepseek-search' }]);
    const err = await h.failure();
    expect(err.attempts).toEqual([
      { providerId: 'other', modelId: 'deepseek-search', category: 'unknown' },
    ]);
    expect(h.calls).toEqual([]);
  });

  it('asks SearXNG for JSON with the extra headers only and keeps the first results', async () => {
    const h = setup([sx]);
    h.setWebSearch({ resultCount: 2 });
    const answer = await h.client.search(h.scope, '显卡 驱动&版本', h.slot());
    const [call] = h.calls;
    const url = new URL(call?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://searx.example/search');
    expect([...url.searchParams]).toEqual([
      ['q', '显卡 驱动&版本'],
      ['format', 'json'],
    ]);
    expect(call?.method).toBe('GET');
    expect(call?.headers).toEqual({ authorization: 'Basic dXNlcjpwYXNz' });
    expect(answer.result).toEqual({
      hits: [
        { title: '第一条', url: 'https://a.example/1', snippet: '摘要一' },
        { title: '第二条', url: 'https://a.example/2', snippet: '' },
      ],
    });
  });
});

describe('web_search for pictures', () => {
  it('asks a step that finds pictures first, and falls back to one that does not', async () => {
    const h = setup([ex, tv]);
    expect(h.client.findsPictures('mg1')).toBe(true);
    h.script('api.tavily.com', {
      status: 200,
      body: {
        ...TAVILY_REPLY,
        images: [
          { url: 'https://a.example/1.jpg', description: '雪地里\n的狐狸' },
          { url: 'https://a.example/2.jpg' },
          'https://a.example/3.jpg',
        ],
      },
    });
    const found = await h.client.search(h.scope, '狐狸', h.slot(), { pictures: true });
    expect(h.calls.map((c) => c.body)).toMatchObject([
      { query: '狐狸', include_images: true, include_image_descriptions: true },
    ]);
    expect(found).toMatchObject({
      providerId: 'tv',
      result: {
        pictures: [
          { url: 'https://a.example/1.jpg', description: '雪地里 的狐狸' },
          { url: 'https://a.example/2.jpg', description: null },
          { url: 'https://a.example/3.jpg', description: null },
        ],
      },
    });
    h.script('api.tavily.com', { status: 400, body: { detail: { error: 'bad' } } });
    const fallback = await h.client.search(h.scope, '狐狸', h.slot(), { pictures: true });
    expect(fallback.providerId).toBe('ex');
    // A plain search keeps the order of the steps.
    expect((await h.client.search(h.scope, '狐狸', h.slot())).providerId).toBe('ex');
    expect(setup([ex]).client.findsPictures('mg1')).toBe(false);
  });

  it('does not move a rotating role to the step it only prefers for pictures', async () => {
    const h = setup([ex, tv]);
    h.handle.db
      .update(modelGroups)
      .set({ roleModesJson: JSON.stringify({ web_search: 'rotate' }) })
      .run();
    const search = async (options?: { pictures: boolean }) =>
      (await h.client.search(h.scope, '狐狸', h.slot(), options)).providerId;
    expect(await search({ pictures: true })).toBe('tv');
    expect(await search()).toBe('ex');

    h.script('api.exa.ai', { status: 503, body: {} });
    expect(await search()).toBe('tv');
    await h.clock.advanceBy(3_600_000);
    expect(await search()).toBe('tv');
  });
});

describe('web_search steps', () => {
  it('moves on without a cooldown when a reply lacks a field it needs', async () => {
    const h = setup([tv, sx]);
    h.script('api.tavily.com', {
      status: 200,
      body: { results: [{ title: 't', url: 'https://a.example/' }] },
    });
    const answer = await h.client.search(h.scope, '问题', h.slot());
    expect(answer.providerId).toBe('sx');
    expect(h.keyPool.isInCooldown('tv')).toBe(false);
    h.script('api.tavily.com', { status: 200, body: { results: [{ title: 't' }] } });
    h.script('searx.example', { status: 200, body: { results: 'none' } });
    const err = await h.failure();
    expect(err.attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'unknown' },
      { providerId: 'sx', modelId: 'searxng-search', category: 'unknown' },
    ]);
  });

  it('cools a rate-limited step down and answers with the next one', async () => {
    const h = setup([tv, sx]);
    h.script('api.tavily.com', {
      status: 429,
      body: { detail: { error: 'Too many requests' } },
      headers: { 'retry-after': '30' },
    });
    const answer = await h.client.search(h.scope, '问题', h.slot());
    expect(answer.providerId).toBe('sx');
    expect(h.keyPool.getCooldownUntil('tv')).toBe(h.clock.now() + 30_000);
  });

  it('lists every attempt and words the error after the last one when all fail', async () => {
    const h = setup([tv, ex]);
    h.script('api.tavily.com', { status: 429, body: {} });
    h.script('api.exa.ai', {
      status: 401,
      body: { error: { message: 'unauthorized' } },
    });
    const err = await h.failure();
    expect(err.attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'rate_limit' },
      { providerId: 'ex', modelId: 'exa-search', category: 'auth' },
    ]);
    expect(h.alertList().map((a) => a.code)).toContain('ALL_FALLBACK_STEPS_FAILED');

    const wording = async (status: number, last: string) => {
      const w = setup([tv]);
      w.script('api.tavily.com', { status, body: {} });
      expect(await w.runTool('问题')).toMatchObject({ text: last, isError: true });
    };
    await wording(429, '搜索失败：请求太频繁。');
    await wording(401, '搜索失败：密钥或额度有问题。');
    await wording(402, '搜索失败：密钥或额度有问题。');
    await wording(503, '搜索失败：服务出错。');
  });

  it('reads a SearXNG 403 as its configuration, not as a key or a cooldown', async () => {
    const h = setup([sx]);
    h.script('searx.example', { status: 403, body: { message: 'Forbidden' } });
    const err = await h.failure();
    expect(err.attempts).toEqual([
      { providerId: 'sx', modelId: 'searxng-search', category: 'unknown' },
    ]);
    expect(h.keyPool.isInCooldown('sx')).toBe(false);
    const codes = h.alertList().map((a) => a.code);
    expect(codes).not.toContain('PROVIDER_AUTH_FAILED');
    const fallback = h.alertList().find((a) => a.code === 'ALL_FALLBACK_STEPS_FAILED');
    expect(JSON.parse(fallback?.detailJson ?? '{}')).toMatchObject({
      errors: [
        {
          error: 'SearXNG refused format=json; the instance must list json under search.formats',
        },
      ],
    });
  });

  it('takes no results from SearXNG as a failure only when an engine did not answer', async () => {
    const h = setup([sx]);
    h.script(
      'searx.example',
      { status: 200, body: { results: [], unresponsive_engines: [] } },
      {
        status: 200,
        body: { results: [], unresponsive_engines: [['brave', 'Suspended: too many requests']] },
      },
    );
    expect((await h.client.search(h.scope, '狐狸', h.slot())).result).toEqual({ hits: [] });
    expect((await h.failure()).attempts).toEqual([
      { providerId: 'sx', modelId: 'searxng-search', category: 'unknown' },
    ]);
    expect(h.keyPool.isInCooldown('sx')).toBe(false);
  });

  it('collapses and cuts snippets', async () => {
    const h = setup([tv]);
    h.setWebSearch({ snippetMaxChars: 50 });
    h.script('api.tavily.com', {
      status: 200,
      body: {
        results: [
          {
            title: '  标题\n  第二行 ',
            url: 'https://a.example/',
            content: `开头\n\n${'字'.repeat(80)}`,
          },
        ],
      },
    });
    const hits = await h.client.search(h.scope, '问题', h.slot());
    expect(hits.result).toEqual({
      hits: [
        { title: '标题 第二行', url: 'https://a.example/', snippet: `开头 ${'字'.repeat(46)}…` },
      ],
    });
  });

  it('is unavailable for a group whose only step no transport answers, and alerts once', () => {
    const h = setup([tv]);
    expect(h.client.isAvailable('mg1')).toBe(true);
    expect(h.client.isAvailable('mg_other')).toBe(false);
    expect(h.client.isAvailable('mg_other')).toBe(false);
    const unusable = h.alertList().filter((a) => a.code === 'MODEL_STEP_UNUSABLE');
    expect(unusable.map((a) => JSON.parse(a.detailJson))).toEqual([
      { role: 'web_search', providerId: 'tv', modelId: 'other-search', reason: 'no_transport' },
    ]);
  });

  it('throws RoleUnavailableError without a usable step', async () => {
    const h = setup([]);
    const err = await h.client.search(h.scope, '问题', h.slot()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoleUnavailableError);
    expect(await h.runTool('问题')).toMatchObject({ text: '搜索失败：服务出错。', isError: true });
  });
});

describe('web_search of a group without steps of its own', () => {
  const chat = (providerId: string) => ({ providerId, modelId: 'deepseek-flash' });

  it("searches with DeepSeek when a main step is DeepSeek's own API", async () => {
    const h = setup([], [chat('other'), chat('ds'), chat('ds')]);
    expect(h.client.isAvailable('mg1')).toBe(true);
    expect(h.client.findsPictures('mg1')).toBe(false);
    const answer = await h.client.search(h.scope, '问题', h.slot());
    expect(answer).toMatchObject({ providerId: 'ds', modelId: 'deepseek-search' });
    expect(h.calls.map((c) => c.url)).toEqual(['https://api.deepseek.com/v1/tools/search']);
  });

  it('has no search with any other service, nor before the search is synced', () => {
    expect(setup([], [chat('other')]).client.isAvailable('mg1')).toBe(false);
    const h = setup([], [chat('ds')]);
    h.handle.db.delete(providerModels).where(eq(providerModels.modelId, 'deepseek-search')).run();
    expect(h.client.isAvailable('mg1')).toBe(false);
    expect(h.alertList()).toEqual([]);
  });

  it('leaves DeepSeek out when the group has steps', async () => {
    const h = setup([tv], [chat('ds')]);
    h.script('api.tavily.com', { status: 503, body: {} });
    expect((await h.failure()).attempts.map((a) => a.providerId)).toEqual(['tv']);
  });
});

describe('web_search and the tool budget', () => {
  it('caps an attempt late in the budget at the deadline, without a cooldown or a next step', async () => {
    const h = setup([tv, sx]);
    h.script('api.tavily.com', 'hang');
    const start = h.clock.now();
    // 5 s of budget left, under the 20 s search timeout.
    const searching = h.client.search(h.scope, '问题', h.slot(5_000)).catch((e: unknown) => e);
    await h.clock.advanceBy(5_000);
    const err = await searching;
    expect(err).toBeInstanceOf(RoleStepsFailedError);
    expect((err as RoleStepsFailedError).attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'timeout' },
    ]);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.signal.aborted).toBe(true);
    expect(h.clock.now()).toBe(start + 5_000);
    expect(h.keyPool.isInCooldown('tv')).toBe(false);
    expect(h.alertList().map((a) => a.code)).not.toContain('ALL_FALLBACK_STEPS_FAILED');
  });

  it('ends the attempt through the slot when its deadline timer was armed after the attempt', async () => {
    const h = setup([tv, sx]);
    h.script('api.tavily.com', 'hang');
    const controller = new AbortController();
    const time = { signal: controller.signal, deadline: h.clock.now() + 5_000 };
    const searching = h.client.search(h.scope, '问题', time).catch((e: unknown) => e);
    // Armed after the attempt started: on a tie it fires after any timer the attempt armed.
    h.clock.setTimeout(() => controller.abort(new ToolDeadlineError('budget ran out')), 5_000);
    await h.clock.advanceBy(5_000);
    const err = await searching;
    expect(err).toBeInstanceOf(RoleStepsFailedError);
    expect((err as RoleStepsFailedError).attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'timeout' },
    ]);
    expect(h.calls).toHaveLength(1);
    expect(h.keyPool.isInCooldown('tv')).toBe(false);
    expect(h.alertList()).toEqual([]);
  });

  it('starts no request once the deadline has passed, even before the slot aborts', async () => {
    const h = setup([tv, sx]);
    const time = { signal: new AbortController().signal, deadline: h.clock.now() };
    const err = await h.client.search(h.scope, '问题', time).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoleStepsFailedError);
    expect((err as RoleStepsFailedError).attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'timeout' },
    ]);
    expect(h.calls).toEqual([]);
    expect(h.alertList()).toEqual([]);
  });

  it('reads an abort as the deadline by its reason, while the clock is a moment short of it', async () => {
    const h = setup([tv]);
    h.script('api.tavily.com', 'hang');
    const controller = new AbortController();
    const time = { signal: controller.signal, deadline: h.clock.now() + 5_000 };
    const searching = h.client.search(h.scope, '问题', time).catch((e: unknown) => e);
    await h.clock.advanceBy(4_999);
    controller.abort(new ToolDeadlineError('budget ran out'));
    const err = await searching;
    expect(err).toBeInstanceOf(RoleStepsFailedError);
    expect((err as RoleStepsFailedError).attempts).toEqual([
      { providerId: 'tv', modelId: 'tavily-search', category: 'timeout' },
    ]);
    expect(h.alertList()).toEqual([]);
  });

  it('times a step out at its own timeout with a cooldown when the budget is far', async () => {
    const h = setup([tv, sx]);
    h.setWebSearch({ timeoutSec: 20 });
    h.script('api.tavily.com', 'hang');
    const searching = h.client.search(h.scope, '问题', h.slot());
    await h.clock.advanceBy(20_000);
    expect((await searching).providerId).toBe('sx');
    expect(h.keyPool.isInCooldown('tv')).toBe(true);
  });

  it('says the search timed out, whether the step or the budget ended it', async () => {
    const own = setup([tv]);
    own.setWebSearch({ timeoutSec: 20 });
    own.script('api.tavily.com', 'hang');
    const stepTimeout = own.runTool('问题');
    await own.clock.advanceBy(20_000);
    expect(await stepTimeout).toMatchObject({ text: '搜索失败：超时。', isError: true });

    const budget = setup([tv]);
    budget.script('api.tavily.com', 'hang');
    const budgetTimeout = budget.runTool('问题', 5_000);
    await budget.clock.advanceBy(5_000);
    expect(await budgetTimeout).toMatchObject({ text: '搜索失败：超时。', isError: true });
  });

  it('rejects with the reason of a halt and blames no step', async () => {
    const h = setup([tv]);
    h.script('api.tavily.com', 'hang');
    const slot = h.slot();
    const searching = h.client.search(h.scope, '问题', slot).catch((e: unknown) => e);
    await h.clock.advanceBy(1_000);
    slot.halt();
    const err = await searching;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('halt');
    expect(h.keyPool.isInCooldown('tv')).toBe(false);
    expect(h.alertList()).toEqual([]);
  });
});
