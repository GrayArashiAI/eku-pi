import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { eq } from 'drizzle-orm';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { providerModels, providers } from '../db/schema.js';
import { classifyProviderError, type ResolvedStep } from '../providers/key-pool.js';
import { toPiProviderConfig } from './provider-registration.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((resolve) => s.close(resolve));
});

/** A Chat Completions server that answers `content` and keeps each request's headers. */
async function completionsServer(
  content = 'ok',
  finish = 'stop',
): Promise<{
  baseUrl: string;
  headers: http.IncomingHttpHeaders[];
}> {
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    headers.push(req.headers);
    req.resume();
    req.on('end', () => {
      const chunk = (delta: object, finish: string | null, usage?: object) =>
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'm1',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        chunk({ role: 'assistant', content }, null) +
          chunk({}, finish, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }) +
          'data: [DONE]\n\n',
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, headers };
}

async function ask(
  baseUrl: string,
  sessionHeader: string | null,
  sessionId: string | undefined,
): Promise<AssistantMessage> {
  const handle = openDatabase(':memory:');
  try {
    handle.db
      .insert(providers)
      .values({ id: 'prvG', name: 'Go', kind: 'openai_compat', createdAt: NOW, updatedAt: NOW })
      .run();
    handle.db
      .insert(providerModels)
      .values({ id: 'pm1', providerId: 'prvG', modelId: 'm1', displayName: 'M1' })
      .run();
    const rows = handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, 'prvG'))
      .all();
    const provider: ResolvedStep['provider'] = {
      id: 'prvG',
      name: 'Go',
      kind: 'openai_compat',
      baseUrl,
      extraHeaders: { 'User-Agent': 'Eku-pi' },
      sessionHeader,
      secret: 'key',
    };
    const runtime = await ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: null,
    });
    runtime.registerProvider('prvG', toPiProviderConfig(provider, rows));
    const model = runtime.getModel('prvG', 'm1');
    if (!model) throw new Error('m1 is not registered');
    return await runtime.completeSimple(
      model,
      { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi', timestamp: NOW }] },
      sessionId === undefined ? {} : { sessionId },
    );
  } finally {
    handle.close();
  }
}

describe('toPiProviderConfig session header', () => {
  it("sends the request's session ID in the provider's session header", async () => {
    const server = await completionsServer();
    const message = await ask(server.baseUrl, 'x-opencode-session', 'ses-1');
    expect(message.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(server.headers[0]?.['x-opencode-session']).toBe('ses-1');
    expect(server.headers[0]?.['user-agent']).toBe('Eku-pi');
    expect(server.headers[0]?.authorization).toBe('Bearer key');
  });

  it('sends no session header for a provider without one or a request without an ID', async () => {
    const server = await completionsServer();
    await ask(server.baseUrl, null, 'ses-1');
    await ask(server.baseUrl, 'x-opencode-session', undefined);
    expect(server.headers.map((h) => h['x-opencode-session'])).toEqual([undefined, undefined]);
  });
});

describe('toPiProviderConfig request bodies', () => {
  /** The body pi would send for a request with one tool, after `onPayload` of the caller. */
  const bodyFor = async (
    baseUrl: string | null,
    modelId = 'gpt-5.4',
    text = 'hi',
    reasoning: 'low' | 'medium' | 'high' | null = 'medium',
  ) => {
    const handle = openDatabase(':memory:');
    try {
      handle.db
        .insert(providers)
        .values({ id: 'prvO', name: 'O', kind: 'openai_compat', createdAt: NOW, updatedAt: NOW })
        .run();
      handle.db
        .insert(providerModels)
        .values({
          id: 'pm1',
          providerId: 'prvO',
          modelId,
          displayName: 'O',
          supportsThinking: true,
        })
        .run();
      const rows = handle.db.select().from(providerModels).all();
      const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        allowModelNetwork: false,
        modelsPath: null,
      });
      runtime.registerProvider(
        'prvO',
        toPiProviderConfig(
          {
            id: 'prvO',
            name: 'O',
            kind: 'openai_compat',
            baseUrl,
            extraHeaders: {},
            sessionHeader: null,
            secret: 'key',
          },
          rows,
        ),
      );
      const model = runtime.getModel('prvO', modelId);
      if (!model) throw new Error(`${modelId} is not registered`);
      const bodies: Array<Record<string, unknown>> = [];
      await runtime.completeSimple(
        model,
        {
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: text, timestamp: NOW }],
          tools: [{ name: 'speak', description: 'Speaks.', parameters: Type.Object({}) }],
        },
        {
          ...(reasoning ? { reasoning } : {}),
          maxRetries: 0,
          onPayload: (payload) => ({ ...(payload as object), tool_choice: 'required' }),
          fetch: async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return new Response('{}', { status: 400 });
          },
        },
      );
      return bodies[0];
    } finally {
      handle.close();
    }
  };

  it('sends no effort beside tools to its own service, and keeps it for any other', async () => {
    const own = { reasoning_effort: 'none', tool_choice: 'required' };
    expect(await bodyFor(null)).toMatchObject(own);
    expect(await bodyFor('https://api.openai.com/v1')).toMatchObject(own);
    expect(await bodyFor('https://relay.example/v1')).toMatchObject({
      reasoning_effort: 'medium',
      tool_choice: 'required',
    });
  });

  it('switches thinking the way Alibaba Cloud does, and gives Qwen a budget', async () => {
    const shared = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const workspace = 'https://ws-1.ap-northeast-1.maas.aliyuncs.com/compatible-mode/v1';
    const thinking = async (...args: Parameters<typeof bodyFor>) => {
      const { enable_thinking, thinking_budget, reasoning_effort } = (await bodyFor(...args)) ?? {};
      return { enable_thinking, thinking_budget, reasoning_effort };
    };
    for (const address of [shared, workspace]) {
      expect(await thinking(address, 'qwen3.7-plus', 'hi', 'low')).toEqual({
        enable_thinking: true,
        thinking_budget: 2048,
      });
    }
    // Room for the answer stays below the output limit of 8192.
    expect(await thinking(shared, 'qwen3.7-plus', 'hi', 'high')).toEqual({
      enable_thinking: true,
      thinking_budget: 7168,
    });
    expect(await thinking(shared, 'deepseek-v4.1-flash', 'hi', 'low')).toEqual({
      enable_thinking: true,
      reasoning_effort: 'low',
    });
    expect(await thinking(shared, 'glm-5.4', 'hi', 'low')).toEqual({ reasoning_effort: 'low' });
    expect(await thinking('https://relay.example/v1', 'qwen3.7-plus', 'hi', 'low')).toEqual({
      reasoning_effort: 'low',
    });
  });

  it('turns thinking off at Alibaba Cloud where the model can do without', async () => {
    const shared = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const off = async (modelId: string) =>
      (await bodyFor(shared, modelId, 'hi', null))?.enable_thinking;
    expect(await off('qwen3.7-plus')).toBe(false);
    expect(await off('kimi-k3')).toBe(false);
    expect(await off('glm-5.4')).toBeUndefined();
  });

  it('marks the batch rather than the turn note for Claude on OpenRouter', async () => {
    const batch = '<chat>早</chat>';
    const note = '<turn_note>【被叫】</turn_note>';
    const lastMessage = async (modelId: string) => {
      const body = await bodyFor('https://openrouter.ai/api/v1', modelId, `${batch}\n${note}`);
      return (body?.messages as unknown[] | undefined)?.at(-1);
    };
    expect(await lastMessage('anthropic/claude-x')).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: batch, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: note },
      ],
    });
    expect(await lastMessage('google/gemini-x')).toEqual({
      role: 'user',
      content: `${batch}\n${note}`,
    });
  });
});

describe('toPiProviderConfig models', () => {
  const register = (
    baseUrl: string | null,
    model: Partial<typeof providerModels.$inferSelect> = {},
  ) => {
    const handle = openDatabase(':memory:');
    try {
      handle.db
        .insert(providers)
        .values({ id: 'prvG', name: 'Go', kind: 'openai_compat', createdAt: NOW, updatedAt: NOW })
        .run();
      handle.db
        .insert(providerModels)
        .values({
          id: 'pm1',
          providerId: 'prvG',
          modelId: 'm1',
          displayName: 'M1',
          ...model,
        })
        .run();
      const config = toPiProviderConfig(
        {
          id: 'prvG',
          name: 'Go',
          kind: 'openai_compat',
          baseUrl,
          extraHeaders: {},
          sessionHeader: null,
          secret: 'key',
        },
        handle.db.select().from(providerModels).all(),
      );
      return config.models?.[0];
    } finally {
      handle.close();
    }
  };

  it('prices cached tokens like others where they have no price of their own', () => {
    const cost = (pricing: object) =>
      register(null, { listedPricingJson: JSON.stringify(pricing) })?.cost;
    expect(cost({ inputPerMillionUsd: 2, outputPerMillionUsd: 8 })).toEqual({
      input: 2,
      output: 8,
      cacheRead: 2,
      cacheWrite: 2,
    });
    expect(cost({ inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0 })).toMatchObject({
      cacheRead: 0,
    });
    expect(cost({})).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('prices what Claude on OpenRouter stores a quarter above input', () => {
    const listedPricingJson = JSON.stringify({
      inputPerMillionUsd: 4,
      cachedInputPerMillionUsd: 1,
    });
    const costOf = (modelId: string) =>
      register('https://openrouter.ai/api/v1', { modelId, listedPricingJson })?.cost;
    expect(costOf('anthropic/claude-x')).toMatchObject({ input: 4, cacheRead: 1, cacheWrite: 5 });
    expect(costOf('google/gemini-x')).toMatchObject({ cacheWrite: 4 });
  });

  it('has no off level for a Qwen model that always thinks', () => {
    const levels = (modelId: string) => {
      const model = register('https://dashscope.aliyuncs.com/compatible-mode/v1', { modelId });
      return model && 'thinkingLevelMap' in model ? model.thinkingLevelMap : undefined;
    };
    expect(levels('qwen3-next-80b-a3b-thinking')).toEqual({ off: null });
    expect(levels('qwen3.7-plus')).toBeUndefined();
  });

  it('marks the cache only for Claude on OpenRouter', () => {
    const compat = (baseUrl: string | null, modelId: string) => {
      const model = register(baseUrl, { modelId });
      return model && 'compat' in model ? model.compat : undefined;
    };
    expect(compat('https://openrouter.ai/api/v1', 'anthropic/claude-x')).toEqual({
      cacheControlFormat: 'anthropic',
    });
    expect(compat('https://openrouter.ai/api/v1', '~anthropic/claude-latest')).toEqual({
      cacheControlFormat: 'anthropic',
    });
    expect(compat('https://openrouter.ai/api/v1', 'google/gemini-x')).toBeUndefined();
    expect(compat('https://openrouter.ai.example.com/v1', 'anthropic/claude-x')).toBeUndefined();
    expect(compat(null, 'anthropic/claude-x')).toBeUndefined();
  });
});

describe('toPiProviderConfig repeats', () => {
  /** How often a request goes out when every attempt fails the same way, and pi's error. */
  const failing = async (
    kind: 'openai_compat' | 'google',
    attempt: () => Response,
    maxRetries?: number,
  ) => {
    const handle = openDatabase(':memory:');
    try {
      handle.db
        .insert(providers)
        .values({ id: 'prvR', name: 'R', kind, createdAt: NOW, updatedAt: NOW })
        .run();
      handle.db
        .insert(providerModels)
        .values({ id: 'pm1', providerId: 'prvR', modelId: 'm1', displayName: 'M1' })
        .run();
      const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        allowModelNetwork: false,
        modelsPath: null,
      });
      const provider: ResolvedStep['provider'] = {
        id: 'prvR',
        name: 'R',
        kind,
        baseUrl: 'https://service.test/v1',
        extraHeaders: {},
        sessionHeader: null,
        secret: 'key',
      };
      runtime.registerProvider(
        'prvR',
        toPiProviderConfig(provider, handle.db.select().from(providerModels).all()),
      );
      const model = runtime.getModel('prvR', 'm1');
      if (!model) throw new Error('m1 is not registered');
      let sent = 0;
      const reply = await runtime.completeSimple(
        model,
        { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi', timestamp: NOW }] },
        {
          maxRetryDelayMs: 5_000,
          ...(maxRetries === undefined ? {} : { maxRetries }),
          fetch: async () => {
            sent += 1;
            return attempt();
          },
        },
      );
      return { sent, error: reply.errorMessage ?? '' };
    } finally {
      handle.close();
    }
  };
  const lost = (): Response => {
    throw new TypeError('fetch failed');
  };
  const quota = () =>
    Response.json(
      { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } },
      { status: 429, headers: { 'retry-after': '60' } },
    );

  it.each(['openai_compat', 'google'] as const)(
    'sends a request of a %s service again as often as pi was told to',
    async (kind) => {
      const [none, two, asked] = await Promise.all([
        failing(kind, lost),
        failing(kind, lost, 2),
        failing(kind, quota, 2),
      ]);
      expect(none.sent).toBe(1);
      expect(two.sent).toBe(3);
      expect(asked.sent).toBe(1);
      expect(asked.error).toContain('You exceeded your current quota');
      expect(asked.error).not.toContain('retry delay');
    },
  );
});

describe('a reply the service blocked', () => {
  // hy4 answers a blocked reply with a refusal of its own and finish_reason content_filter. The
  // turn ends in an error the fallback reads as content_filter, so the refusal is neither sent
  // (messages go out through send_message only) nor replayed to the model.
  it('ends in an error classified as content_filter', async () => {
    const server = await completionsServer(
      "Sorry, I haven't learned how to answer this question yet.",
      'content_filter',
    );
    const message = await ask(server.baseUrl, null, undefined);
    expect(message.stopReason).toBe('error');
    const classified = classifyProviderError(new Error(message.errorMessage), {
      assistant: message,
    });
    expect(classified.category).toBe('content_filter');
  });
});
