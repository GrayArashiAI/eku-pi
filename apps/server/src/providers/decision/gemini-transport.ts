import type { ModelCategory, ProviderKind } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import { GOOGLE_DEFAULT_BASE_URL } from '../default-addresses.js';
import type { ResolvedStep } from '../key-pool.js';
import { decisionHttpError, keyedQuestions, parseDecisionBody, readAnswers } from './reply.js';
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionRequest,
  DecisionTransport,
} from './types.js';

type WireBlock =
  { type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string };

type WireQuestion =
  | {
      type: 'noul';
      instructions: string;
      criteria: { true_description: string; false_description: string };
    }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> };

interface DecisionWireBody {
  model: string;
  input: WireBlock[];
  questions: Record<string, WireQuestion>;
}

// Only the fields that are read: the documented reply also carries per-modality token counts, and
// Google may add more.
const replySchema = z.looseObject({
  answers: z.record(z.string(), z.unknown()),
  usage: z.looseObject({ total_input_tokens: z.number().int().nonnegative() }),
});

function decisionsUrl(baseUrl: string | null): string {
  return `${(baseUrl ?? GOOGLE_DEFAULT_BASE_URL).replace(/\/+$/, '')}/decisions`;
}

function wireQuestion(question: DecisionQuestion): WireQuestion {
  switch (question.type) {
    case 'noul':
      return {
        type: 'noul',
        instructions: question.instructions,
        criteria: {
          true_description: question.trueDescription,
          false_description: question.falseDescription,
        },
      };
    case 'score':
      return { type: 'score', instructions: question.instructions, criteria: [...question.levels] };
    case 'choice':
      return {
        type: 'choice',
        instructions: question.instructions,
        criteria: { ...question.options },
      };
  }
}

function buildDecisionBody(
  modelId: string,
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): DecisionWireBody {
  return {
    model: modelId,
    input: request.input.map(
      (block): WireBlock =>
        block.type === 'text'
          ? { type: 'text', text: block.text }
          : { type: 'image', data: block.data.toString('base64'), mime_type: block.mimeType },
    ),
    questions: Object.fromEntries(
      keyedQuestions(request, keys).map(([key, , question]) => [key, wireQuestion(question)]),
    ),
  };
}

function parseDecisionReply(
  text: string,
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): { answers: Map<string, DecisionAnswer>; inputTokens: number } {
  const reply = parseDecisionBody(text, replySchema);
  return {
    answers: readAnswers(new Map(Object.entries(reply.answers)), request, keys),
    inputTokens: reply.usage.total_input_tokens,
  };
}

/** Gemini Decisions API (`POST {base}/decisions`) for google provider rows of category decision. */
export class GeminiDecisionTransport implements DecisionTransport {
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === 'google' && step.category === 'decision';
  }

  async call(
    step: ResolvedStep,
    request: DecisionRequest,
    keys: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<{ answers: Map<string, DecisionAnswer>; inputTokens: number }> {
    const body = buildDecisionBody(step.step.modelId, request, keys);
    const headers = new Headers(step.provider.extraHeaders);
    headers.set('content-type', 'application/json');
    // A provider without a secret (a keyless proxy) sends no key header at all.
    if (step.provider.secret !== '') headers.set('x-goog-api-key', step.provider.secret);
    const res = await this.fetchImpl(decisionsUrl(step.provider.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw decisionHttpError(res.status, text, res.headers.get('retry-after'));
    return parseDecisionReply(text, request, keys);
  }
}
