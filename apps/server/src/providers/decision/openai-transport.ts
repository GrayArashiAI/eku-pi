import type { ModelCategory, ProviderKind } from '@eku-pi/shared';
import { z } from 'zod';
import type { FetchLike } from '../../util/fetch.js';
import { OPENAI_DEFAULT_BASE_URL } from '../default-addresses.js';
import type { ResolvedStep } from '../key-pool.js';
import { decisionHttpError, keyedQuestions, parseDecisionBody, readAnswers } from './reply.js';
import {
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionRequest,
  DecisionResponseError,
  type DecisionTransport,
} from './types.js';

type WirePart = { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string };

type WireQuestion =
  | { type: 'predicate'; name: string; instructions: string }
  | {
      type: 'score';
      name: string;
      instructions: string;
      levels: Array<{ label: string; description: string }>;
    }
  | {
      type: 'choice';
      name: string;
      instructions: string;
      choices: Array<{ value: string; description: string }>;
    };

interface DecisionWireBody {
  model: string;
  input: [{ role: 'user'; content: WirePart[] }];
  questions: WireQuestion[];
}

const probability = z.number().min(0).max(1);
const answerSchema = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('predicate'), name: z.string(), probability }),
  z.looseObject({
    type: z.literal('score'),
    name: z.string(),
    probabilities: z.array(z.looseObject({ value: z.number().int().nonnegative(), probability })),
  }),
  z.looseObject({
    type: z.literal('choice'),
    name: z.string(),
    choice: z.string(),
    probabilities: z.array(z.looseObject({ value: z.string(), probability })),
  }),
  // The model may decline one question and answer the others.
  z.looseObject({ type: z.literal('refusal'), name: z.string() }),
]);
const replySchema = z.looseObject({
  answers: z.array(answerSchema),
  usage: z.looseObject({ input_tokens: z.number().int().nonnegative() }),
});

function decisionsUrl(baseUrl: string | null): string {
  return `${(baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '')}/decisions`;
}

function wireQuestion(name: string, question: DecisionQuestion): WireQuestion {
  const { instructions } = question;
  switch (question.type) {
    case 'noul':
      // A predicate has no criteria field, so what counts as yes and no goes with the question.
      return {
        type: 'predicate',
        name,
        instructions: `${instructions}\n是：${question.trueDescription}\n否：${question.falseDescription}`,
      };
    case 'score':
      return {
        type: 'score',
        name,
        instructions,
        levels: question.levels.map((description, i) => ({ label: String(i), description })),
      };
    case 'choice':
      return {
        type: 'choice',
        name,
        instructions,
        choices: Object.entries(question.options).map(([value, description]) => ({
          value,
          description,
        })),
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
    input: [
      {
        role: 'user',
        content: request.input.map(
          (block): WirePart =>
            block.type === 'text'
              ? { type: 'input_text', text: block.text }
              : {
                  type: 'input_image',
                  image_url: `data:${block.mimeType};base64,${block.data.toString('base64')}`,
                },
        ),
      },
    ],
    questions: keyedQuestions(request, keys).map(([key, , question]) =>
      wireQuestion(key, question),
    ),
  };
}

/** An answer in the form `readAnswers` checks against its question. */
function commonAnswer(answer: z.infer<typeof answerSchema>): unknown {
  switch (answer.type) {
    case 'predicate':
      return { type: 'noul', noul: answer.probability };
    case 'score':
      return {
        type: 'score',
        probabilities: Object.fromEntries(
          answer.probabilities.map((p) => [String(p.value), p.probability]),
        ),
      };
    case 'choice':
      return {
        type: 'choice',
        choice: answer.choice,
        probabilities: Object.fromEntries(
          answer.probabilities.map((p) => [p.value, p.probability]),
        ),
      };
    case 'refusal':
      throw new DecisionResponseError(`Decisions reply: the model refused question ${answer.name}`);
  }
}

function parseDecisionReply(
  text: string,
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): { answers: Map<string, DecisionAnswer>; inputTokens: number } {
  const reply = parseDecisionBody(text, replySchema);
  const raws = new Map<string, unknown>();
  for (const answer of reply.answers) {
    if (raws.has(answer.name)) {
      throw new DecisionResponseError(`Decisions reply answers ${answer.name} twice`);
    }
    raws.set(answer.name, commonAnswer(answer));
  }
  return { answers: readAnswers(raws, request, keys), inputTokens: reply.usage.input_tokens };
}

/**
 * OpenAI Decisions API (`POST {base}/decisions`) for openai_compat provider rows of category
 * decision.
 */
export class OpenaiDecisionTransport implements DecisionTransport {
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === 'openai_compat' && step.category === 'decision';
  }

  async call(
    step: ResolvedStep,
    request: DecisionRequest,
    keys: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<{ answers: Map<string, DecisionAnswer>; inputTokens: number }> {
    const headers = new Headers(step.provider.extraHeaders);
    headers.set('content-type', 'application/json');
    if (step.provider.secret !== '') {
      headers.set('authorization', `Bearer ${step.provider.secret}`);
    }
    const res = await this.fetchImpl(decisionsUrl(step.provider.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(buildDecisionBody(step.step.modelId, request, keys)),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw decisionHttpError(res.status, text, res.headers.get('retry-after'));
    return parseDecisionReply(text, request, keys);
  }
}
