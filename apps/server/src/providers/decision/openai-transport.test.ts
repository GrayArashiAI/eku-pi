import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../util/fetch.js';
import { classifyProviderError, type ResolvedStep } from '../key-pool.js';
import { OpenaiDecisionTransport } from './openai-transport.js';
import {
  assignApiKeys,
  DecisionHttpError,
  type DecisionRequest,
  DecisionResponseError,
} from './types.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

const REQUEST: DecisionRequest = {
  input: [
    { type: 'text', text: '<chat>\n<msg id="m7">在吗</msg>\n' },
    { type: 'image', mimeType: 'image/jpeg', data: JPEG },
    { type: 'text', text: '</chat>' },
  ],
  questions: [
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
  ],
};

const PREDICATE = { type: 'predicate', name: 'q0', probability: 0.03 };
const SCORE = {
  type: 'score',
  name: 'q1',
  score: 1.4,
  confidence: 0.4,
  probabilities: [
    { value: 0, label: '0', probability: 0.125 },
    { value: 1, label: '1', probability: 0.375 },
    { value: 2, label: '2', probability: 0.5 },
  ],
};
const CHOICE = {
  type: 'choice',
  name: 'q2',
  choice: 'high',
  confidence: 0.75,
  probabilities: [
    { value: 'low', probability: 0.25 },
    { value: 'high', probability: 0.75 },
  ],
};
const USAGE = {
  input_tokens: 412,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 0,
  total_tokens: 412,
};

function step(overrides: Partial<ResolvedStep['provider']> = {}): ResolvedStep {
  return {
    step: { providerId: 'prvO', modelId: 'some-decision' },
    provider: {
      id: 'prvO',
      name: 'Gateway',
      kind: 'openai_compat',
      baseUrl: 'https://gateway.example/openai/v1/',
      extraHeaders: { 'User-Agent': 'test' },
      sessionHeader: null,
      secret: 'sk-test',
      ...overrides,
    },
  };
}

async function call(reply: { status?: number; body: unknown }, resolved = step()) {
  const sent: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status ?? 200 });
  };
  const result = new OpenaiDecisionTransport({ fetch }).call(
    resolved,
    REQUEST,
    assignApiKeys(REQUEST.questions.map((q) => q.id)),
    new AbortController().signal,
  );
  return { sent, result: await result.catch((err: unknown) => err as Error) };
}

const answers = (...list: unknown[]) => ({
  body: { model: 'some-decision', answers: list, usage: USAGE },
});

describe('OpenaiDecisionTransport', () => {
  it('posts the input in order and every question by its key', async () => {
    const { sent } = await call(answers(PREDICATE, SCORE, CHOICE));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://gateway.example/openai/v1/decisions');
    expect(Object.fromEntries(sent[0]?.headers ?? [])).toEqual({
      authorization: 'Bearer sk-test',
      'content-type': 'application/json',
      'user-agent': 'test',
    });
    expect(sent[0]?.body).toEqual({
      model: 'some-decision',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '<chat>\n<msg id="m7">在吗</msg>\n' },
            {
              type: 'input_image',
              image_url: `data:image/jpeg;base64,${JPEG.toString('base64')}`,
            },
            { type: 'input_text', text: '</chat>' },
          ],
        },
      ],
      questions: [
        {
          type: 'predicate',
          name: 'q0',
          instructions: 'm7 是在跟我说话吗？\n是：是在跟我说\n否：不是',
        },
        {
          type: 'score',
          name: 'q1',
          instructions: '我想插话吗？',
          levels: [
            { label: '0', description: '不想' },
            { label: '1', description: '有点想' },
            { label: '2', description: '很想' },
          ],
        },
        {
          type: 'choice',
          name: 'q2',
          instructions: '要想多久？',
          choices: [
            { value: 'low', description: '随口回答' },
            { value: 'high', description: '仔细想' },
          ],
        },
      ],
    });
  });

  it('goes to OpenAI without a base URL and sends no key it does not have', async () => {
    const { sent } = await call(
      answers(PREDICATE, SCORE, CHOICE),
      step({ baseUrl: null, secret: '' }),
    );
    expect(sent[0]?.url).toBe('https://api.openai.com/v1/decisions');
    expect(sent[0]?.headers.has('authorization')).toBe(false);
  });

  it('reads the answers by internal id, whatever their order', async () => {
    const { result } = await call(answers(CHOICE, PREDICATE, SCORE));
    if (result instanceof Error) throw result;
    expect(result.inputTokens).toBe(412);
    expect(Object.fromEntries(result.answers)).toEqual({
      'to.self.m7': { type: 'noul', probability: 0.03 },
      'chime.m7': { type: 'score', levels: [0.125, 0.375, 0.5], notLowest: 0.875 },
      think: { type: 'choice', choice: 'high', probabilities: { low: 0.25, high: 0.75 } },
    });
  });

  it.each([
    ['a refused question', answers(PREDICATE, SCORE, { type: 'refusal', name: 'q2' })],
    ['a missing answer', answers(PREDICATE, SCORE)],
    ['a question answered twice', answers(PREDICATE, PREDICATE, SCORE, CHOICE)],
    [
      'an answer that was not asked for',
      answers(PREDICATE, SCORE, CHOICE, { ...PREDICATE, name: 'q3' }),
    ],
    ['an answer of another type', answers({ ...SCORE, name: 'q0' }, SCORE, CHOICE)],
    ['a probability above 1', answers({ ...PREDICATE, probability: 1.2 }, SCORE, CHOICE)],
    [
      'a level that was not sent',
      answers(PREDICATE, { ...SCORE, probabilities: [{ value: 3, probability: 1 }] }, CHOICE),
    ],
    ['an unnamed answer', answers({ ...PREDICATE, name: null }, SCORE, CHOICE)],
    ['missing usage', { body: { answers: [PREDICATE, SCORE, CHOICE] } }],
    ['a body that is not JSON', { body: 'not json' }],
  ])('rejects %s', async (_label, reply) => {
    const { result } = await call(reply);
    expect(result).toBeInstanceOf(DecisionResponseError);
    // Fallback to the next step without a cooldown.
    expect(classifyProviderError(result).category).toBe('unknown');
  });

  it('carries the status and message of an error reply', async () => {
    const { result } = await call({
      status: 400,
      body: {
        error: { type: 'invalid_request_error', message: 'Invalid image dimensions.', code: null },
      },
    });
    expect(result).toBeInstanceOf(DecisionHttpError);
    expect(result).toMatchObject({
      status: 400,
      code: null,
      message: 'Decisions API HTTP 400: Invalid image dimensions.',
    });
    expect(classifyProviderError(result).category).toBe('invalid_request');
  });

  it('accepts openai_compat rows of category decision only', () => {
    const transport = new OpenaiDecisionTransport({ fetch: () => Promise.reject(new Error()) });
    expect(transport.accepts({ providerKind: 'openai_compat', category: 'decision' })).toBe(true);
    expect(transport.accepts({ providerKind: 'openai_compat', category: 'llm' })).toBe(false);
    expect(transport.accepts({ providerKind: 'google', category: 'decision' })).toBe(false);
  });
});
