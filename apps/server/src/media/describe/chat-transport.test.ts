import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../../db/database.js';
import { providerModels, providers } from '../../db/schema.js';
import { classifyProviderError, type ResolvedStep } from '../../providers/key-pool.js';
import { VirtualClock } from '../../util/virtual-clock.js';
import { ChatDescribeTransport } from './chat-transport.js';
import { type DescribeRequest, DescribeResponseError } from './types.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

interface Answer {
  status?: number;
  /** The error body when `status` is one. */
  error?: string;
  text?: string;
  finishReason?: string;
  /** Never answers. */
  hang?: boolean;
}

interface Seen {
  headers: http.IncomingHttpHeaders;
  // biome-ignore lint/suspicious/noExplicitAny: the test reads the parts it asserts
  body: any;
}

/** An OpenAI-compatible service on this machine, and the transport asking its one model. */
async function setup(answer: Answer, model: Partial<typeof providerModels.$inferInsert> = {}) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      if (answer.hang) return;
      if (answer.status !== undefined) {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: answer.error } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (o: object) => res.write(`data: ${JSON.stringify({ id: 'c1', ...o })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { content: answer.text ?? '' } }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: answer.finishReason ?? 'stop' }] });
      chunk({ choices: [], usage: { prompt_tokens: 201, completion_tokens: 40 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const handle: DatabaseHandle = openDatabase(':memory:');
  closers.push(() => handle.close());
  handle.db
    .insert(providers)
    .values({
      id: 'relay',
      name: 'relay',
      kind: 'openai_compat',
      baseUrl,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  handle.db
    .insert(providerModels)
    .values({
      id: 'mdl_eyes',
      providerId: 'relay',
      modelId: 'eyes',
      displayName: 'eyes',
      category: 'llm',
      visionMode: 'on_demand',
      supportsThinking: true,
      ...model,
    })
    .run();
  const step: ResolvedStep = {
    step: { providerId: 'relay', modelId: 'eyes' },
    provider: {
      id: 'relay',
      name: 'relay',
      kind: 'openai_compat',
      baseUrl,
      extraHeaders: {},
      sessionHeader: 'x-session',
      secret: 'sk-test',
    },
  };
  const transport = new ChatDescribeTransport({ handle, clock: new VirtualClock() });
  return { seen, ask: (o: Partial<DescribeRequest> = {}) => transport.generate(step, request(o)) };
}

function request(o: Partial<DescribeRequest>): DescribeRequest {
  return {
    form: 'image',
    mimeType: 'image/jpeg',
    data: Buffer.from('jpeg bytes'),
    fps: null,
    prompt: '描述这张图片',
    schema: null,
    thinkingLevel: undefined,
    supportsThinking: true,
    maxOutputTokens: null,
    sessionId: 'media_describe:ent_test',
    signal: new AbortController().signal,
    ...o,
  };
}

describe('ChatDescribeTransport', () => {
  it('sends the picture and the prompt as one message and returns the text and its tokens', async () => {
    const h = await setup({ text: 'kind: 照片\ndescription: 一只猫' });
    expect(await h.ask()).toEqual({
      text: 'kind: 照片\ndescription: 一只猫',
      inputTokens: 201,
      outputTokens: 40,
      mediaTokens: null,
    });
    const [only] = h.seen;
    expect(h.seen).toHaveLength(1);
    expect(only?.headers).toMatchObject({
      authorization: 'Bearer sk-test',
      'x-session': 'media_describe:ent_test',
    });
    expect(only?.body.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: {
              url: `data:image/jpeg;base64,${Buffer.from('jpeg bytes').toString('base64')}`,
            },
          },
          { type: 'text', text: '描述这张图片' },
        ],
      },
    ]);
  });

  it('sends the picture to a model whose row says that it sees none', async () => {
    const h = await setup({ text: 'ok' }, { visionMode: 'disabled' });
    await h.ask();
    expect(h.seen[0]?.body.messages[0].content).toMatchObject([
      { type: 'image_url' },
      { type: 'text' },
    ]);
  });

  it('thinks as much as the step says, and little when it says nothing', async () => {
    const h = await setup({ text: 'ok' });
    await h.ask();
    await h.ask({ thinkingLevel: 'high' });
    await h.ask({ thinkingLevel: 'off' });
    expect(h.seen.map((s) => s.body.reasoning_effort)).toEqual(['low', 'high', undefined]);
  });

  it('reports the status of an error, for the key pool to classify', async () => {
    const h = await setup({ status: 401, error: 'bad key' });
    await expect(h.ask()).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('bad key'),
    });
  });

  it('leaves the service to the chat when only the picture is refused', async () => {
    for (const [status, error] of [
      [404, 'No endpoints found that support image input'],
      [500, 'image input is not supported - hint: you may need to provide the mmproj'],
    ] as const) {
      const h = await setup({ status, error });
      const refusal: unknown = await h.ask().catch((err: unknown) => err);
      expect(classifyProviderError(refusal).category).toBe('invalid_request');
    }
  });

  it('refuses an answer cut off at the output limit', async () => {
    const h = await setup({ text: 'kind: 照片\ndescription: 一', finishReason: 'length' });
    await expect(h.ask()).rejects.toBeInstanceOf(DescribeResponseError);
  });

  it("ends with the signal's reason", async () => {
    const h = await setup({ hang: true });
    const abort = new AbortController();
    const asked = h.ask({ signal: abort.signal });
    await expect.poll(() => h.seen.length).toBe(1);
    const reason = new Error('no longer needed');
    abort.abort(reason);
    await expect(asked).rejects.toBe(reason);
  });
});
