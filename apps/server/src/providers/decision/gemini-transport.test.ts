import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../util/fetch.js';
import { classifyProviderError, type ResolvedStep } from '../key-pool.js';
import { GeminiDecisionTransport } from './gemini-transport.js';
import {
  assignApiKeys,
  type DecisionAnswer,
  DecisionHttpError,
  type DecisionRequest,
  DecisionResponseError,
} from './types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const REQUEST: DecisionRequest = {
  input: [
    { type: 'text', text: '<chat>\n<msg id="m7">在吗</msg>\n' },
    { type: 'image', mimeType: 'image/png', data: PNG },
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
const KEYS = assignApiKeys(REQUEST.questions.map((q) => q.id));

function step(
  overrides: Partial<ResolvedStep['provider']> = {},
  stepOverrides: Partial<ResolvedStep['step']> = {},
): ResolvedStep {
  return {
    step: { providerId: 'prvG', modelId: 'gemini-decision-2', ...stepOverrides },
    provider: {
      id: 'prvG',
      name: 'Gemini',
      kind: 'google',
      baseUrl: null,
      extraHeaders: {},
      sessionHeader: null,
      secret: 'sk-test',
      ...overrides,
    },
  };
}

interface Captured {
  url: string;
  headers: Headers;
  body: unknown;
}

function replyFetch(
  reply: { status?: number; body: unknown; headers?: Record<string, string> },
  captured: Captured[] = [],
): FetchLike {
  return async (url, init) => {
    captured.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers ?? {} });
  };
}

/** The documented reply shape, fields the transport does not read included. */
const DOCUMENTED_REPLY = {
  answers: {
    q0: { type: 'noul', noul: 0.03, confidence: 0.97 },
    q1: {
      type: 'score',
      score: 1.4,
      probabilities: { '0': 0.1, '1': 0.4, '2': 0.5 },
      legend: { '0': '不想', '1': '有点想', '2': '很想' },
      confidence: 0.8,
    },
    q2: {
      type: 'choice',
      choice: 'high',
      probabilities: { low: 0.25, high: 0.75 },
      confidence: 0.9,
    },
  },
  usage: {
    total_input_tokens: 412,
    total_output_tokens: 0,
    total_tokens: 412,
    input_tokens_by_modality: [
      { modality: 'TEXT', tokens: 154 },
      { modality: 'IMAGE', tokens: 258 },
    ],
  },
};

async function call(
  reply: { status?: number; body: unknown; headers?: Record<string, string> },
  request: DecisionRequest = REQUEST,
): Promise<{ answers: Map<string, DecisionAnswer>; inputTokens: number }> {
  const transport = new GeminiDecisionTransport({ fetch: replyFetch(reply) });
  return transport.call(
    step(),
    request,
    assignApiKeys(request.questions.map((q) => q.id)),
    new AbortController().signal,
  );
}

async function callError(reply: {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}): Promise<unknown> {
  try {
    await call(reply);
  } catch (err) {
    return err;
  }
  throw new Error('the call did not fail');
}

function replyWith(answers: Record<string, unknown>): { body: unknown } {
  return { body: { ...DOCUMENTED_REPLY, answers: { ...DOCUMENTED_REPLY.answers, ...answers } } };
}

describe('GeminiDecisionTransport request', () => {
  it('posts the golden body with keys, criteria and image blocks to the default base URL', async () => {
    const captured: Captured[] = [];
    const transport = new GeminiDecisionTransport({
      fetch: replyFetch({ body: DOCUMENTED_REPLY }, captured),
    });
    await transport.call(
      step({ extraHeaders: { 'x-team': 'eku', 'Content-Type': 'text/plain' } }),
      REQUEST,
      KEYS,
      new AbortController().signal,
    );

    expect(captured).toHaveLength(1);
    const [sent] = captured;
    expect(sent?.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(Object.fromEntries(sent?.headers ?? [])).toEqual({
      'content-type': 'application/json',
      'x-goog-api-key': 'sk-test',
      'x-team': 'eku',
    });
    expect(sent?.body).toEqual({
      model: 'gemini-decision-2',
      input: [
        { type: 'text', text: '<chat>\n<msg id="m7">在吗</msg>\n' },
        { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png' },
        { type: 'text', text: '</chat>' },
      ],
      questions: {
        q0: {
          type: 'noul',
          instructions: 'm7 是在跟我说话吗？',
          criteria: { true_description: '是在跟我说', false_description: '不是' },
        },
        q1: { type: 'score', instructions: '我想插话吗？', criteria: ['不想', '有点想', '很想'] },
        q2: {
          type: 'choice',
          instructions: '要想多久？',
          criteria: { low: '随口回答', high: '仔细想' },
        },
      },
    });
    expect(Object.keys(sent?.body as Record<string, unknown>)).toEqual([
      'model',
      'input',
      'questions',
    ]);
  });

  it('uses the provider base URL without trailing slashes', async () => {
    const captured: Captured[] = [];
    const transport = new GeminiDecisionTransport({
      fetch: replyFetch({ body: DOCUMENTED_REPLY }, captured),
    });
    await transport.call(
      step({ baseUrl: 'https://proxy.example/google/v1beta//' }),
      REQUEST,
      KEYS,
      new AbortController().signal,
    );
    expect(captured[0]?.url).toBe('https://proxy.example/google/v1beta/decisions');
  });

  it('accepts google rows of category decision only', () => {
    const transport = new GeminiDecisionTransport({ fetch: replyFetch({ body: {} }) });
    expect(transport.accepts({ providerKind: 'google', category: 'decision' })).toBe(true);
    expect(transport.accepts({ providerKind: 'google', category: 'llm' })).toBe(false);
    expect(transport.accepts({ providerKind: 'openai_compat', category: 'decision' })).toBe(false);
  });
});

describe('GeminiDecisionTransport reply', () => {
  it('reads the documented reply by internal id', async () => {
    const result = await call({ body: DOCUMENTED_REPLY });
    expect(result.inputTokens).toBe(412);
    expect([...result.answers.keys()]).toEqual(['to.self.m7', 'chime.m7', 'think']);
    expect(result.answers.get('to.self.m7')).toEqual({ type: 'noul', probability: 0.03 });
    const score = result.answers.get('chime.m7');
    expect(score?.type).toBe('score');
    if (score?.type !== 'score') throw new Error('not a score');
    expect(score.levels).toHaveLength(3);
    score.levels.forEach((p, i) => {
      expect(p).toBeCloseTo([0.1, 0.4, 0.5][i] ?? -1, 12);
    });
    // 1 - p(lowest), not the API's weighted score 1.4.
    expect(score.notLowest).toBeCloseTo(0.9, 12);
    expect(result.answers.get('think')).toEqual({
      type: 'choice',
      choice: 'high',
      probabilities: { low: 0.25, high: 0.75 },
    });
  });

  it('normalises score probabilities and reads absent levels and options as 0', async () => {
    const result = await call(
      replyWith({
        q1: { type: 'score', score: 2, probabilities: { '0': 1, '2': 3 } },
        q2: { type: 'choice', choice: 'low', probabilities: { low: 1 } },
      }),
    );
    expect(result.answers.get('chime.m7')).toEqual({
      type: 'score',
      levels: [0.25, 0, 0.75],
      notLowest: 0.75,
    });
    expect(result.answers.get('think')).toEqual({
      type: 'choice',
      choice: 'low',
      probabilities: { low: 1, high: 0 },
    });
  });

  it.each([
    [
      'a missing answer',
      {
        body: {
          ...DOCUMENTED_REPLY,
          answers: { q0: DOCUMENTED_REPLY.answers.q0, q1: DOCUMENTED_REPLY.answers.q1 },
        },
      },
    ],
    ['an answer for a key that was not sent', replyWith({ q3: { type: 'noul', noul: 0.5 } })],
    ['a wrong answer type', replyWith({ q0: { type: 'score', probabilities: { '0': 1 } } })],
    ['noul above 1', replyWith({ q0: { type: 'noul', noul: 1.2 } })],
    ['noul read from another field', replyWith({ q0: { type: 'noul', probability: 0.5 } })],
    [
      'a negative level probability',
      replyWith({ q1: { type: 'score', probabilities: { '0': -0.1, '1': 1 } } }),
    ],
    [
      'a level that was not sent',
      replyWith({ q1: { type: 'score', probabilities: { '0': 0.5, '3': 0.5 } } }),
    ],
    [
      'a level key with a leading zero',
      replyWith({ q1: { type: 'score', probabilities: { '00': 1 } } }),
    ],
    [
      'score probabilities summing to 0',
      replyWith({ q1: { type: 'score', probabilities: { '0': 0 } } }),
    ],
    [
      'a choice that was not offered',
      replyWith({ q2: { type: 'choice', choice: 'mid', probabilities: {} } }),
    ],
    [
      'a probability for an option that was not offered',
      replyWith({ q2: { type: 'choice', choice: 'low', probabilities: { mid: 1 } } }),
    ],
    ['missing usage', { body: { answers: DOCUMENTED_REPLY.answers } }],
    ['negative input tokens', { body: { ...DOCUMENTED_REPLY, usage: { total_input_tokens: -1 } } }],
    ['a body that is not JSON', { body: 'not json' }],
  ])('rejects %s with DecisionResponseError', async (_label, reply) => {
    const err = await callError(reply);
    expect(err).toBeInstanceOf(DecisionResponseError);
    // Fallback to the next step without a cooldown.
    expect(classifyProviderError(err).category).toBe('unknown');
  });
});

describe('GeminiDecisionTransport errors', () => {
  it('carries status, code and Retry-After of a rate limit', async () => {
    const err = await callError({
      status: 429,
      body: {
        error: { code: 429, message: 'Resource has been exhausted', status: 'RESOURCE_EXHAUSTED' },
      },
      headers: { 'retry-after': '30' },
    });
    expect(err).toBeInstanceOf(DecisionHttpError);
    expect(err).toMatchObject({ status: 429, code: 'RESOURCE_EXHAUSTED', retryAfterMs: 30_000 });
    expect(classifyProviderError(err)).toMatchObject({
      category: 'rate_limit',
      retryAfterMs: 30_000,
    });
  });

  it.each([
    ['safety', 'content_filter'],
    ['prohibited_content', 'content_filter'],
    ['image_safety', 'content_filter'],
    // The message mentions safety, but the code decides.
    ['blocklist', 'invalid_request'],
    ['content_blocked', 'invalid_request'],
  ])('classifies a 400 with code %s as %s', async (code, category) => {
    const err = await callError({
      status: 400,
      body: { error: { code, message: 'Input blocked by safety settings' } },
    });
    expect(err).toMatchObject({ status: 400, code });
    expect(classifyProviderError(err).category).toBe(category);
  });

  it('keeps a non-JSON error body as the message', async () => {
    const err = await callError({ status: 503, body: '<html>upstream unavailable</html>' });
    expect(err).toMatchObject({ status: 503, code: null });
    expect((err as Error).message).toContain('<html>upstream unavailable</html>');
    expect(classifyProviderError(err).category).toBe('transient');
  });
});
