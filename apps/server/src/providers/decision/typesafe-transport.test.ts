import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../util/fetch.js';
import { classifyProviderError, type ResolvedStep } from '../key-pool.js';
import {
  assignApiKeys,
  DecisionHttpError,
  type DecisionRequest,
  DecisionResponseError,
} from './types.js';
import { TypesafeDecisionTransport } from './typesafe-transport.js';

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#c03030' } });

const QUESTIONS: DecisionRequest['questions'] = [
  {
    id: 'to.self.m7',
    question: {
      type: 'noul',
      instructions: 'm7 是在跟我说话吗？',
      trueDescription: '是在跟我说',
      falseDescription: '不是',
    },
  },
  {
    id: 'chime.m7',
    question: { type: 'score', instructions: '我想插话吗？', levels: ['不想', '有点想', '很想'] },
  },
  {
    id: 'think',
    question: {
      type: 'choice',
      instructions: '要想多久？',
      options: { low: '随口回答', high: '仔细想' },
    },
  },
];
const TEXT_REQUEST: DecisionRequest = {
  input: [{ type: 'text', text: '<chat><msg id="m7">在吗</msg></chat>' }],
  questions: QUESTIONS,
};

/** The documented reply shape, fields the transport does not read included. */
const DOCUMENTED_REPLY = {
  model: 'jev-1.16.0',
  answers: {
    q0: { type: 'noul', noul: 0.98 },
    q1: {
      type: 'score',
      score: 1.4,
      confidence: 0.55,
      legend: { '0': '不想', '1': '有点想', '2': '很想' },
      probabilities: { '0': 0.1, '1': 0.4, '2': 0.5 },
    },
    q2: {
      type: 'choice',
      choice: 'high',
      confidence: 0.7,
      probabilities: { low: 0.25, high: 0.75 },
    },
  },
  usage: { input_tokens: 120, output_tokens: 12 },
};

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function call(
  opts: {
    request?: DecisionRequest;
    provider?: Partial<ResolvedStep['provider']>;
    reply?: { status?: number; body: unknown; headers?: Record<string, string> };
  } = {},
) {
  const sent: Sent[] = [];
  const reply = opts.reply ?? { body: DOCUMENTED_REPLY };
  const fetch: FetchLike = async (url, init) => {
    sent.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
    });
  };
  const request = opts.request ?? TEXT_REQUEST;
  const result = await new TypesafeDecisionTransport({ fetch }).call(
    {
      step: { providerId: 'prvT', modelId: 'jev-1.16.0' },
      provider: {
        id: 'prvT',
        name: 'TypeSafe',
        kind: 'typesafe',
        baseUrl: null,
        extraHeaders: {},
        sessionHeader: null,
        secret: 'sk-test',
        ...opts.provider,
      },
    },
    request,
    assignApiKeys(request.questions.map((q) => q.id)),
    new AbortController().signal,
  );
  return { result, sent: sent[0] as Sent };
}

const callError = (reply: { status?: number; body: unknown; headers?: Record<string, string> }) =>
  call({ reply }).then(
    () => {
      throw new Error('the call did not fail');
    },
    (err: unknown) => err,
  );

describe('TypesafeDecisionTransport request', () => {
  it('posts the text as the state with every question and its criteria', async () => {
    const { sent } = await call();
    expect(sent.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(sent.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer sk-test',
    });
    expect(sent.body).toEqual({
      model: 'jev-1.16.0',
      state: '<chat><msg id="m7">在吗</msg></chat>',
      questions: {
        q0: {
          type: 'noul',
          instructions: 'm7 是在跟我说话吗？',
          criteria: { true: '是在跟我说', false: '不是' },
        },
        q1: { type: 'score', instructions: '我想插话吗？', criteria: ['不想', '有点想', '很想'] },
        q2: {
          type: 'choice',
          instructions: '要想多久？',
          criteria: { low: '随口回答', high: '仔细想' },
        },
      },
    });
  });

  it('puts a reference of its own where each picture belongs', async () => {
    const jpeg = await picture(400, 300).jpeg().toBuffer();
    const png = await picture(300, 400).png().toBuffer();
    const { sent } = await call({
      request: {
        input: [
          { type: 'text', text: '聊天\nm7 的图片：' },
          { type: 'image', mimeType: 'image/jpeg', data: jpeg },
          { type: 'text', text: '\nm8 的图片：' },
          { type: 'image', mimeType: 'image/png', data: png },
        ],
        questions: QUESTIONS,
      },
    });
    expect(sent.headers['typesafe-danger-zone-images']).toBe('true');
    const assets = sent.body.assets as Record<string, unknown>;
    const [first, second] = Object.keys(assets);
    expect(first).not.toBe(second);
    expect(sent.body.state).toBe(`聊天\nm7 的图片：${first}\nm8 的图片：${second}`);
    expect(Object.values(assets)).toEqual([
      { type: 'image', format: 'jpg', data_base64: jpeg.toString('base64') },
      { type: 'image', format: 'png', data_base64: png.toString('base64') },
    ]);
  });

  // The API refuses a request with a side under 280 or over 1568 pixels.
  it.each([
    ['a small sticker', 120, 100, 336, 280],
    ['a long screenshot', 1536, 200, 1568, 280],
    ['a large picture', 3136, 1568, 1568, 784],
  ])('sends %s in a size the API takes', async (_label, width, height, sentWidth, sentHeight) => {
    const data = await picture(width, height).png().toBuffer();
    const { sent } = await call({
      request: { input: [{ type: 'image', mimeType: 'image/png', data }], questions: QUESTIONS },
    });
    const [asset] = Object.values(sent.body.assets as Record<string, Record<string, string>>);
    expect(asset?.format).toBe('jpg');
    const meta = await sharp(Buffer.from(asset?.data_base64 ?? '', 'base64')).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: sentWidth, height: sentHeight });
  });

  it('refuses a picture the API cannot read', async () => {
    const request: DecisionRequest = {
      input: [{ type: 'image', mimeType: 'image/webp', data: Buffer.from('RIFF') }],
      questions: QUESTIONS,
    };
    await expect(call({ request })).rejects.toThrow('image/webp');
  });

  it('uses the address and headers of the service', async () => {
    const { sent } = await call({
      provider: { baseUrl: 'https://api.us.typesafe.ai/', extraHeaders: { 'x-team': 'eku' } },
    });
    expect(sent.url).toBe('https://api.us.typesafe.ai/v1/systemone');
    expect(sent.headers['x-team']).toBe('eku');
  });
});

describe('TypesafeDecisionTransport reply', () => {
  it('reads the documented reply by internal id', async () => {
    const { result } = await call();
    expect(result.inputTokens).toBe(120);
    expect(result.answers.get('to.self.m7')).toEqual({ type: 'noul', probability: 0.98 });
    expect(result.answers.get('chime.m7')).toMatchObject({ type: 'score', notLowest: 0.9 });
    expect(result.answers.get('think')).toEqual({
      type: 'choice',
      choice: 'high',
      probabilities: { low: 0.25, high: 0.75 },
    });
  });

  it('rejects a reply that leaves a question out', async () => {
    const { q0 } = DOCUMENTED_REPLY.answers;
    const err = await callError({ body: { ...DOCUMENTED_REPLY, answers: { q0 } } });
    expect(err).toBeInstanceOf(DecisionResponseError);
  });

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [422, 'invalid_request'],
    [429, 'rate_limit'],
    [529, 'transient'],
  ])('sorts HTTP %i as %s', async (status, category) => {
    const err = await callError({
      status,
      body: { detail: { error_type: 'some_error', message: 'what went wrong' } },
      headers: { 'retry-after': '2' },
    });
    expect(err).toBeInstanceOf(DecisionHttpError);
    expect((err as Error).message).toBe(`Decisions API HTTP ${status} some_error: what went wrong`);
    expect(classifyProviderError(err)).toMatchObject({ category, retryAfterMs: 2000 });
  });

  it('quotes the errors of a request that fails validation', async () => {
    const detail = [{ loc: ['body', 'state'], msg: 'Field required', type: 'missing' }];
    const err = await callError({ status: 422, body: { detail } });
    expect((err as Error).message).toContain('Field required');
  });
});
