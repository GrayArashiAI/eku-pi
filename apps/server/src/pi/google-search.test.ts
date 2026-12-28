import type { AssistantMessage, Context, Model, TranscriptContext } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../util/virtual-clock.js';
import { GoogleSearch, searchesByItself } from './google-search.js';
import { type ProviderModelRow, toPiProviderConfig } from './provider-registration.js';
import { requireToolCall } from './tool-choice.js';

type Json = Record<string, unknown>;

const MODEL_ID = 'gemini-3.5-flash-lite';

// The parts of a recorded reply, shortened: what the server did, then the function call.
const SEARCH = {
  toolCall: {
    toolType: 'GOOGLE_SEARCH_WEB',
    args: { queries: ['有马纪念 2026 日期'] },
    id: 'call_1',
  },
  thoughtSignature: 'c2VhcmNo',
};
const FOUND = {
  toolResponse: {
    toolType: 'GOOGLE_SEARCH_WEB',
    response: { search_suggestions: '<div>有马纪念</div>' },
    id: 'call_1',
  },
  thoughtSignature: 'Zm91bmQ=',
};
const call = (name: string, args: Json, id = 'fc_1', thoughtSignature = 'Y2FsbA==') => ({
  functionCall: { name, args, id },
  thoughtSignature,
});

const event = (parts: Json[], finishReason?: string) => ({
  candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
});

type Reply = { events: Json[]; cut?: number } | { status: number; message: string };

/** A streamed reply as Gemini sends it, in pieces of `cut` bytes. */
function respond(reply: Reply): Response {
  if ('status' in reply) {
    return Response.json(
      { error: { code: reply.status, message: reply.message, status: 'X' } },
      { status: reply.status },
    );
  }
  const bytes = new TextEncoder().encode(
    reply.events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''),
  );
  const size = reply.cut ?? bytes.length;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function setup(replies: Reply[], modelId = MODEL_ID) {
  const clock = new VirtualClock();
  const refused: string[] = [];
  const search = new GoogleSearch({
    clock,
    pausedUntil: new Map(),
    sendTool: 'send_message',
    onRefused: (step, reason) => refused.push(`${step.providerId}/${step.modelId} ${reason}`),
  });
  const row: ProviderModelRow = {
    id: 'pm_g',
    providerId: 'prvG',
    modelId,
    displayName: modelId,
    category: 'llm',
    visionMode: 'disabled',
    supportsThinking: false,
    contextWindow: 100_000,
    maxOutputTokens: 1000,
    toolTerminationClosure: false,
    cacheTtlSec: 300,
    compactionPolicyJson: '{}',
    pricingJson: '{}',
    listedPricingJson: '{}',
    idleCompactRatio: 0.5,
    deprecatedAt: null,
  };
  const provider = {
    id: 'prvG',
    name: 'Gemini',
    kind: 'google' as const,
    baseUrl: null,
    extraHeaders: {},
    sessionHeader: null,
    secret: 'goog-test',
  };
  const config = toPiProviderConfig(provider, [row], search);
  const [registered] = config.models ?? [];
  if (!registered || !config.streamSimple) throw new Error('no Google model');
  const model = {
    ...registered,
    provider: 'prvG',
    baseUrl: config.baseUrl,
  } as Model<'google-generative-ai'>;
  const bodies: Json[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Json);
    const reply = replies.shift();
    if (!reply) throw new Error('no reply left');
    return respond(reply);
  };
  /** `messages` starts with its system message, as a transcript does. */
  const ask = async (messages: Context['messages']): Promise<AssistantMessage> => {
    const stream = config.streamSimple?.(model, { messages } as TranscriptContext, {
      apiKey: 'goog-test',
      fetch,
      maxRetries: 0,
      onPayload: (payload) => requireToolCall(payload, model.api),
    });
    if (!stream) throw new Error('no stream');
    return (await stream).result();
  };
  return { clock, search, refused, bodies, ask };
}

const text = (value: string) => ({ type: 'string' as const, description: value });
const tool = (name: string, parameter: string) => ({
  name,
  description: name,
  parameters: { type: 'object' as const, properties: { [parameter]: text(parameter) } },
});
const START = [
  {
    role: 'system',
    content: '说话只能用 send_message。',
    toolsAdded: [tool('send_message', 'text'), tool('write', 'content')],
    timestamp: 0,
  },
  { role: 'user', content: '有马纪念哪天跑？', timestamp: 1 },
] as unknown as Context['messages'];

const sent = (reply: AssistantMessage, toolName = 'send_message') =>
  [
    ...START,
    reply,
    ...reply.content.flatMap((b) =>
      b.type === 'toolCall'
        ? [
            {
              role: 'toolResult',
              toolCallId: b.id,
              toolName,
              content: [{ type: 'text', text: '已发送。' }],
              isError: false,
              timestamp: 2,
            },
          ]
        : [],
    ),
  ] as unknown as Context['messages'];

const calls = (reply: AssistantMessage) =>
  reply.content.flatMap((b) => (b.type === 'toolCall' ? [[b.name, b.arguments]] : []));

const SEARCHED = {
  tools: [{ functionDeclarations: expect.any(Array) }, { googleSearch: {} }],
  toolConfig: {
    functionCallingConfig: { mode: 'ANY' },
    includeServerSideToolInvocations: true,
  },
};

describe('GoogleSearch', () => {
  it('offers the search beside the tools and removes result numbers from her message', async () => {
    const h = setup([
      {
        events: [
          event([SEARCH]),
          event([FOUND]),
          event(
            [
              call('send_message', { text: '12 月 27 日跑 [1.1.2]，在中山 [1.1.2, 1.4.8]。' }),
              call('write', { content: '## [1.1.2] 更新' }, 'fc_2', ''),
            ],
            'STOP',
          ),
        ],
        // Smaller than a character, so every line and character arrives in pieces.
        cut: 2,
      },
    ]);
    const reply = await h.ask(START);
    expect(h.bodies).toEqual([expect.objectContaining(SEARCHED)]);
    expect(reply.stopReason).toBe('toolUse');
    expect(calls(reply)).toEqual([
      ['send_message', { text: '12 月 27 日跑，在中山。' }],
      ['write', { content: '## [1.1.2] 更新' }],
    ]);
  });

  it('leaves a reply that searched nothing as it is', async () => {
    const args = { text: '升级到 [1.1.2] 了' };
    const h = setup([{ events: [event([call('send_message', args)], 'STOP')] }]);
    expect(calls(await h.ask(START))).toEqual([['send_message', args]]);
  });

  it('sends the search and its results back with the reply they came in', async () => {
    const h = setup([
      {
        events: [
          event([SEARCH, FOUND]),
          event([call('send_message', { text: '27 号跑 [1.1.2]' })], 'STOP'),
        ],
      },
      {
        events: [
          event([call('send_message', { text: '在中山 [1.4.8]' }, 'fc_3', 'bmV4dA==')], 'STOP'),
        ],
      },
      { events: [event([call('send_message', { text: '好' }, 'fc_4', 'bGFzdA==')], 'STOP')] },
    ]);
    const history = sent(await h.ask(START));
    const second = await h.ask(history);
    const [, model, result] = (h.bodies[1]?.contents ?? []) as Array<{ parts: Json[] }>;
    expect(model?.parts).toEqual([SEARCH, FOUND, call('send_message', { text: '27 号跑' })]);
    expect(result?.parts).toMatchObject([{ functionResponse: { id: 'fc_1' } }]);
    // The numbers of a search made earlier in the history are removed too.
    expect(calls(second)).toEqual([['send_message', { text: '在中山' }]]);

    // A history without that reply sends nothing of the search.
    await h.ask(START);
    expect(JSON.stringify(h.bodies[2])).not.toContain('GOOGLE_SEARCH_WEB');
  });

  it('answers without the search when the service refuses it, and tries again an hour later', async () => {
    const plain: Reply = { events: [event([call('send_message', { text: '嗯' })], 'STOP')] };
    const quota: Reply = { status: 429, message: 'You exceeded your current quota' };
    const h = setup([quota, plain, plain, plain]);
    expect(h.search.available('prvG', MODEL_ID)).toBe(true);
    expect(calls(await h.ask(START))).toEqual([['send_message', { text: '嗯' }]]);
    expect(h.bodies[0]).toMatchObject(SEARCHED);
    expect(h.bodies[1]?.tools).toEqual([{ functionDeclarations: expect.any(Array) }]);
    expect(h.bodies[1]?.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(h.refused).toEqual([
      expect.stringMatching(
        /^prvG\/gemini-3\.5-flash-lite HTTP 429: .*exceeded your current quota/s,
      ),
    ]);
    expect(h.search.available('prvG', MODEL_ID)).toBe(false);

    await h.ask(START);
    expect(h.bodies).toHaveLength(3);
    expect(h.bodies[2]?.tools).toHaveLength(1);
    await h.clock.advanceBy(60 * 60_000);
    expect(h.search.available('prvG', MODEL_ID)).toBe(true);
    await h.ask(START);
    expect(h.bodies[3]?.tools).toHaveLength(2);
  });

  it('keeps the search when the request fails without it as well', async () => {
    const quota: Reply = { status: 429, message: 'quota' };
    const h = setup([quota, { status: 429, message: 'quota of the key' }]);
    const reply = await h.ask(START);
    expect(reply.stopReason).toBe('error');
    expect(reply.errorMessage).toContain('quota of the key');
    expect(h.refused).toEqual([]);
    expect(h.search.available('prvG', MODEL_ID)).toBe(true);
  });

  it('passes any other failure on without a second request', async () => {
    const h = setup([{ status: 503, message: 'overloaded' }]);
    expect((await h.ask(START)).errorMessage).toContain('overloaded');
    expect(h.bodies).toHaveLength(1);
  });

  it('leaves alone a request without tools and a model that cannot do both', async () => {
    const plain: Reply = { events: [event([{ text: '嗯' }], 'STOP')] };
    const noTools = setup([plain]);
    await noTools.ask(START.slice(1));
    expect(noTools.bodies[0]).not.toHaveProperty('tools');
    const old = setup([plain], 'gemini-2.5-flash');
    await old.ask(START);
    expect(old.bodies[0]?.tools).toHaveLength(1);
  });

  it('knows the generations that search beside function tools', () => {
    const ids = ['gemini-3.5-flash', 'gemini-4-pro', 'gemini-flash-latest', 'gemini-12-pro'];
    expect(ids.map(searchesByItself)).toEqual([true, true, true, true]);
    const others = ['gemini-2.5-pro', 'gemini-2-flash', 'gemini-1.5-pro', 'gemma-4', 'hy4'];
    expect(others.map(searchesByItself)).toEqual([false, false, false, false, false]);
  });
});
