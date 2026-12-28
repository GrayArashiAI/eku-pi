import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classifyProviderError, type ResolvedStep } from '../../providers/key-pool.js';
import { GeminiDescribeTransport } from './gemini-transport.js';
import { parsePictureDescription, parseVideoDescription } from './parse.js';
import { PICTURE_SCHEMA, VIDEO_SCHEMA } from './prompts.js';
import {
  DescribeBlockedError,
  type DescribeRequest,
  DescribeResponseError,
  DescribeTimeoutError,
} from './types.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__');

interface Fixture {
  status: number;
  body: unknown;
}

function fixture(name: string): Fixture {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `gemini-${name}.json`), 'utf8'));
}

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

function replying(reply: Fixture, captured: Captured[] = []): typeof fetch {
  return async (input, init) => {
    captured.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
      signal: init?.signal ?? null,
    });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function step(
  provider: Partial<ResolvedStep['provider']> = {},
  o: Partial<ResolvedStep['step']> = {},
): ResolvedStep {
  return {
    step: { providerId: 'ga', modelId: 'gemini-describe', ...o },
    provider: {
      id: 'ga',
      name: 'Gemini',
      kind: 'google',
      baseUrl: null,
      extraHeaders: {},
      sessionHeader: null,
      secret: 'sk-test',
      ...provider,
    },
  };
}

const BYTES = Buffer.from('not really an image');

function request(o: Partial<DescribeRequest> = {}): DescribeRequest {
  return {
    form: 'image',
    mimeType: 'image/png',
    data: BYTES,
    fps: null,
    prompt: '描述这张图片',
    schema: 'picture',
    thinkingLevel: undefined,
    supportsThinking: true,
    maxOutputTokens: null,
    sessionId: 'media_describe:ent_test',
    signal: new AbortController().signal,
    ...o,
  };
}

async function send(
  reply: Fixture,
  o: { req?: Partial<DescribeRequest>; step?: ResolvedStep } = {},
): Promise<Captured> {
  const captured: Captured[] = [];
  const transport = new GeminiDescribeTransport({ fetch: replying(reply, captured) });
  await transport.generate(o.step ?? step(), request(o.req));
  const [only] = captured;
  if (!only || captured.length !== 1)
    throw new Error(`expected one request, got ${captured.length}`);
  return only;
}

async function failure(
  reply: Fixture,
  req: Partial<DescribeRequest> = {},
): Promise<{ error: unknown; fetches: number }> {
  const captured: Captured[] = [];
  const transport = new GeminiDescribeTransport({ fetch: replying(reply, captured) });
  try {
    await transport.generate(step(), request(req));
  } catch (error) {
    return { error, fetches: captured.length };
  }
  throw new Error('expected the request to fail');
}

describe('GeminiDescribeTransport', () => {
  it('accepts google chat models only', () => {
    const transport = new GeminiDescribeTransport({ fetch: replying(fixture('ok-picture')) });
    expect(transport.accepts({ providerKind: 'google', category: 'llm' })).toBe(true);
    expect(transport.accepts({ providerKind: 'google', category: 'decision' })).toBe(false);
    expect(transport.accepts({ providerKind: 'openai_compat', category: 'llm' })).toBe(false);
  });

  it('sends the picture first, then the prompt, with the picture schema and no filters', async () => {
    const sent = await send(fixture('ok-picture'), { req: { maxOutputTokens: 2048 } });
    expect(sent.body).toEqual({
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/png', data: BYTES.toString('base64') } },
            { text: '描述这张图片' },
          ],
        },
      ],
      safetySettings: [
        'HARM_CATEGORY_HARASSMENT',
        'HARM_CATEGORY_HATE_SPEECH',
        'HARM_CATEGORY_SEXUALLY_EXPLICIT',
        'HARM_CATEGORY_DANGEROUS_CONTENT',
      ].map((category) => ({ category, threshold: 'BLOCK_NONE' })),
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: JSON.parse(JSON.stringify(PICTURE_SCHEMA)),
        maxOutputTokens: 2048,
      },
    });
    expect(sent.headers.get('x-goog-api-key')).toBe('sk-test');
  });

  it('gives animation and video parts their fps and the video schema', async () => {
    const animation = await send(fixture('ok-video'), {
      req: { form: 'animation', mimeType: 'video/avi', fps: 1, schema: 'picture' },
    });
    expect((animation.body.contents as Array<{ parts: unknown[] }>)[0]?.parts[0]).toEqual({
      inlineData: { mimeType: 'video/avi', data: BYTES.toString('base64') },
      videoMetadata: { fps: 1 },
    });
    const video = await send(fixture('ok-video'), {
      req: { form: 'video', mimeType: 'video/mp4', fps: 2, schema: 'video' },
    });
    expect((video.body.contents as Array<{ parts: unknown[] }>)[0]?.parts[0]).toEqual({
      inlineData: { mimeType: 'video/mp4', data: BYTES.toString('base64') },
      videoMetadata: { fps: 2 },
    });
    expect(video.body.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      responseSchema: JSON.parse(JSON.stringify(VIDEO_SCHEMA)),
    });
  });

  it('asks for plain text and no schema for an answer', async () => {
    const answer = await send(
      {
        status: 200,
        body: {
          ...(fixture('ok-picture').body as object),
          candidates: [
            { content: { parts: [{ text: '是一只猫。' }], role: 'model' }, finishReason: 'STOP' },
          ],
        },
      },
      { req: { form: 'image', schema: null } },
    );
    expect(answer.body.generationConfig).toEqual({ responseMimeType: 'text/plain' });
  });

  it('refuses an fps the form cannot carry', async () => {
    const transport = new GeminiDescribeTransport({ fetch: replying(fixture('ok-video')) });
    await expect(transport.generate(step(), request({ fps: 1 }))).rejects.toThrow(/no fps/);
    for (const fps of [null, 0, 25]) {
      await expect(
        transport.generate(step(), request({ form: 'video', mimeType: 'video/mp4', fps })),
      ).rejects.toThrow(/needs an fps/);
    }
  });

  it('maps the thinking level, and sends none when the model does not think', async () => {
    const config = async (o: Partial<DescribeRequest>) =>
      (await send(fixture('ok-picture'), { req: o })).body.generationConfig as Record<
        string,
        unknown
      >;
    expect((await config({ thinkingLevel: 'off' })).thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect((await config({ thinkingLevel: 'minimal' })).thinkingConfig).toEqual({
      thinkingLevel: 'MINIMAL',
    });
    expect((await config({ thinkingLevel: 'xhigh' })).thinkingConfig).toEqual({
      thinkingLevel: 'XHIGH',
    });
    expect((await config({ thinkingLevel: 'high', supportsThinking: false })).thinkingConfig).toBe(
      undefined,
    );
    expect((await config({ thinkingLevel: undefined })).thinkingConfig).toBe(undefined);
  });

  it('calls the injected fetch at the versioned default URL, or the stored base as it is', async () => {
    expect((await send(fixture('ok-picture'))).url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-describe:generateContent',
    );
    const proxied = await send(fixture('ok-picture'), {
      step: step({ baseUrl: 'https://proxy.example/v1beta', extraHeaders: { 'x-route': 'jp' } }),
    });
    expect(proxied.url).toBe('https://proxy.example/v1beta/models/gemini-describe:generateContent');
    expect(proxied.headers.get('x-route')).toBe('jp');
  });

  it('passes the request signal to fetch', async () => {
    const controller = new AbortController();
    const sent = await send(fixture('ok-picture'), { req: { signal: controller.signal } });
    expect(sent.signal).not.toBe(null);
    controller.abort();
    expect(sent.signal?.aborted).toBe(true);
  });

  it('returns the text with prompt, output (thinking included) and media tokens', async () => {
    const transport = new GeminiDescribeTransport({ fetch: replying(fixture('ok-picture')) });
    const reply = await transport.generate(step(), request());
    expect(reply).toEqual({
      text: expect.any(String),
      inputTokens: 1371,
      outputTokens: 46 + 112,
      mediaTokens: 1258,
    });
    expect(parsePictureDescription(reply.text)).toEqual({
      kind: 'screenshot',
      description: '聊天软件的截图，对话里有人在约周末出去玩',
      text: '周六去爬山吗\n好啊几点',
    });
    const video = await new GeminiDescribeTransport({
      fetch: replying(fixture('ok-video')),
    }).generate(step(), request({ form: 'video', mimeType: 'video/mp4', fps: 1, schema: 'video' }));
    expect(video.mediaTokens).toBe(1806);
    expect(parseVideoDescription(video.text)).toEqual({
      description: '一只橘猫跳上桌子，把杯子推到地上',
      text: '',
    });
  });

  it('maps each failure to its error and key pool category', async () => {
    const cases: Array<{
      name: string;
      req?: Partial<DescribeRequest>;
      error: new (...args: never[]) => Error;
      message: RegExp;
      category: string;
    }> = [
      {
        name: 'safety-block',
        error: DescribeBlockedError,
        message: /^content_filter: SAFETY$/,
        category: 'content_filter',
      },
      {
        name: 'max-tokens',
        error: DescribeResponseError,
        message: /^describe response invalid: finish reason MAX_TOKENS$/,
        category: 'unknown',
      },
      {
        name: 'no-image-tokens',
        error: DescribeResponseError,
        message: /^describe response invalid: media not received$/,
        category: 'unknown',
      },
      {
        // Image tokens do not count for a video part.
        name: 'ok-picture',
        req: { form: 'video', mimeType: 'video/mp4', fps: 1, schema: 'video' },
        error: DescribeResponseError,
        message: /media not received/,
        category: 'unknown',
      },
      {
        name: 'model-gone',
        error: Error,
        message: /no longer available/,
        category: 'model_deprecated',
      },
      { name: 'overloaded', error: Error, message: /overloaded/, category: 'transient' },
    ];
    for (const c of cases) {
      const { error, fetches } = await failure(fixture(c.name), c.req);
      expect(error, c.name).toBeInstanceOf(c.error);
      expect((error as Error).message, c.name).toMatch(c.message);
      expect(classifyProviderError(error).category, c.name).toBe(c.category);
      // The SDK's own retries are off: the key pool's chain is the retry.
      expect(fetches, c.name).toBe(1);
    }
    expect(classifyProviderError(new DescribeTimeoutError(60_000)).category).toBe('timeout');
  });

  it('treats a blocked prompt as blocked even without candidates', async () => {
    const { error } = await failure({
      status: 200,
      body: {
        promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
        usageMetadata: { promptTokenCount: 1371, totalTokenCount: 1371 },
      },
    });
    expect(error).toBeInstanceOf(DescribeBlockedError);
    expect((error as Error).message).toBe('content_filter: PROHIBITED_CONTENT');
  });
});
