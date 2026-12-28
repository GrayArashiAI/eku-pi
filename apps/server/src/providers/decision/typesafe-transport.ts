import { randomUUID } from 'node:crypto';
import type { ModelCategory, ProviderKind } from '@eku-pi/shared';
import { z } from 'zod';
import { fitSides } from '../../media/image-ops.js';
import type { FetchLike } from '../../util/fetch.js';
import { TYPESAFE_DEFAULT_BASE_URL } from '../default-addresses.js';
import type { ResolvedStep } from '../key-pool.js';
import { decisionHttpError, keyedQuestions, parseDecisionBody, readAnswers } from './reply.js';
import type {
  DecisionAnswer,
  DecisionInputBlock,
  DecisionQuestion,
  DecisionRequest,
  DecisionTransport,
} from './types.js';

type WireQuestion =
  | { type: 'noul'; instructions: string; criteria: { true: string; false: string } }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> };

interface WireAsset {
  type: 'image';
  format: 'jpg' | 'png';
  data_base64: string;
}

interface SystemOneWireBody {
  model: string;
  state: string;
  questions: Record<string, WireQuestion>;
  assets?: Record<string, WireAsset>;
}

const replySchema = z.looseObject({
  answers: z.record(z.string(), z.unknown()),
  usage: z.looseObject({ input_tokens: z.number().int().nonnegative() }),
});

/** Pictures are an opt-in feature of the API: a request with one is refused without this. */
const IMAGES_HEADER = 'TypeSafe-Danger-Zone-Images';

const IMAGE_FORMATS: ReadonlyMap<string, WireAsset['format']> = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
]);

/** A picture with a side outside this range fails the whole request. */
const IMAGE_SIDE_PX = { min: 280, max: 1568 };

function systemOneUrl(baseUrl: string | null): string {
  return `${(baseUrl ?? TYPESAFE_DEFAULT_BASE_URL).replace(/\/+$/, '')}/v1/systemone`;
}

function wireQuestion(question: DecisionQuestion): WireQuestion {
  const { instructions } = question;
  switch (question.type) {
    case 'noul':
      return {
        type: 'noul',
        instructions,
        criteria: { true: question.trueDescription, false: question.falseDescription },
      };
    case 'score':
      return { type: 'score', instructions, criteria: [...question.levels] };
    case 'choice':
      return { type: 'choice', instructions, criteria: { ...question.options } };
  }
}

async function imageAsset(block: DecisionInputBlock & { type: 'image' }): Promise<WireAsset> {
  const format = IMAGE_FORMATS.get(block.mimeType);
  if (!format) throw new Error(`TypeSafe reads no ${block.mimeType} pictures`);
  const data = await fitSides(block.data, IMAGE_SIDE_PX.min, IMAGE_SIDE_PX.max);
  return {
    type: 'image',
    format: data === block.data ? format : 'jpg',
    data_base64: data.toString('base64'),
  };
}

/**
 * The input is one string, in which a picture stands as a reference that the API replaces with
 * the picture itself. References are matched as plain text, so each one is a new UUID.
 */
async function buildSystemOneBody(
  modelId: string,
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): Promise<SystemOneWireBody> {
  const assets: Record<string, WireAsset> = {};
  let state = '';
  for (const block of request.input) {
    if (block.type === 'text') {
      state += block.text;
      continue;
    }
    const reference = randomUUID();
    assets[reference] = await imageAsset(block);
    state += reference;
  }
  return {
    model: modelId,
    state,
    questions: Object.fromEntries(
      keyedQuestions(request, keys).map(([key, , question]) => [key, wireQuestion(question)]),
    ),
    ...(Object.keys(assets).length > 0 ? { assets } : {}),
  };
}

/** TypeSafe System One API (`POST {base}/v1/systemone`) for typesafe provider rows. */
export class TypesafeDecisionTransport implements DecisionTransport {
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === 'typesafe' && step.category === 'decision';
  }

  async call(
    step: ResolvedStep,
    request: DecisionRequest,
    keys: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<{ answers: Map<string, DecisionAnswer>; inputTokens: number }> {
    const body = await buildSystemOneBody(step.step.modelId, request, keys);
    const headers = new Headers(step.provider.extraHeaders);
    headers.set('content-type', 'application/json');
    if (body.assets) headers.set(IMAGES_HEADER, 'true');
    if (step.provider.secret !== '') {
      headers.set('authorization', `Bearer ${step.provider.secret}`);
    }
    const res = await this.fetchImpl(systemOneUrl(step.provider.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw decisionHttpError(res.status, text, res.headers.get('retry-after'));
    const reply = parseDecisionBody(text, replySchema);
    return {
      answers: readAnswers(new Map(Object.entries(reply.answers)), request, keys),
      inputTokens: reply.usage.input_tokens,
    };
  }
}
