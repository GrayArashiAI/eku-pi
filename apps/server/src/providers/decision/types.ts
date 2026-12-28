import type { ModelCategory, ModelFallbackStep, ProviderKind } from '@eku-pi/shared';
import type { ProviderErrorCategory, ResolvedStep } from '../key-pool.js';

export type DecisionQuestion =
  | { type: 'noul'; instructions: string; trueDescription: string; falseDescription: string }
  /** levels: lowest first, 2..255. */
  | { type: 'score'; instructions: string; levels: readonly string[] }
  /** options: option key -> description, at least two. */
  | { type: 'choice'; instructions: string; options: Readonly<Record<string, string>> };

export type DecisionInputBlock =
  { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: Buffer };

export interface DecisionRequest {
  input: readonly DecisionInputBlock[];
  /** Internal ids (to.self.m7) in send order, 1..1000. */
  questions: ReadonlyArray<{ id: string; question: DecisionQuestion }>;
}

export type DecisionAnswer =
  | { type: 'noul'; probability: number }
  /** levels: normalised over the returned levels; notLowest = 1 - levels[0]. */
  | { type: 'score'; levels: readonly number[]; notLowest: number }
  | { type: 'choice'; choice: string; probabilities: Readonly<Record<string, number>> };

export interface DecisionAttempt {
  providerId: string;
  modelId: string;
  startedAt: number;
  durationMs: number;
  /** null for the attempt that answered. */
  error: string | null;
  category: ProviderErrorCategory | null;
}

export interface DecisionResult {
  /**
   * By internal id. Complete for every production client (a transport that cannot answer every
   * question throws). Only the replay oracle leaves ids out; the engine reads a missing answer as
   * "question not asked".
   */
  answers: ReadonlyMap<string, DecisionAnswer>;
  providerId: string;
  modelId: string;
  inputTokens: number;
  /** The whole request, failed steps before the answering one included. */
  durationMs: number;
  /** Every step tried, in order; the last one answered. */
  attempts: readonly DecisionAttempt[];
}

/** Every step failed, or none was usable. */
export class DecisionFailedError extends Error {
  override name = 'DecisionFailedError';
  constructor(
    message: string,
    readonly attempts: readonly DecisionAttempt[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Non-2xx reply. `status`, `code` and `retryAfterMs` are own properties because
 * classifyProviderError reads them by name.
 */
export class DecisionHttpError extends Error {
  override name = 'DecisionHttpError';
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** 2xx reply whose answers do not match the request. */
export class DecisionResponseError extends Error {
  override name = 'DecisionResponseError';
}

export interface DecisionScope {
  entityId: string | null;
  groupId: string | null;
  modelGroupId: string;
  /** Replaces the group's decision steps (judgment:reask --model). */
  steps?: readonly ModelFallbackStep[];
}

export interface DecisionClient {
  /** True when the scope has at least one usable decision step. Reads the DB, no network. */
  isConfigured(scope: DecisionScope): boolean;
  /** Throws DecisionFailedError when every step failed; the signal's reason when it aborted. */
  decide(
    request: DecisionRequest,
    scope: DecisionScope,
    signal: AbortSignal,
  ): Promise<DecisionResult>;
}

/**
 * Answers a request with one resolved step. The client picks the first transport that accepts
 * the step's service kind and model category.
 */
export interface DecisionTransport {
  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean;
  /**
   * Must answer every question or throw. Errors carrying `status` (and `retryAfterMs`) are
   * classified like any provider error; the signal covers the whole call.
   */
  call(
    step: ResolvedStep,
    request: DecisionRequest,
    keys: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<{ answers: Map<string, DecisionAnswer>; inputTokens: number }>;
}

export const MAX_DECISION_QUESTIONS = 1000;
const MIN_SCORE_LEVELS = 2;
const MAX_SCORE_LEVELS = 255;
const MIN_CHOICE_OPTIONS = 2;

/**
 * q0..q{n-1} in question order (API key -> internal id). Internal ids contain dots, which the API
 * does not accept in keys. Throws on 0 or more than 1000 questions or duplicate ids.
 */
export function assignApiKeys(ids: readonly string[]): Record<string, string> {
  if (ids.length === 0 || ids.length > MAX_DECISION_QUESTIONS) {
    throw new Error(
      `A decision request needs 1..${MAX_DECISION_QUESTIONS} questions, got ${ids.length}`,
    );
  }
  const keys: Record<string, string> = {};
  const seen = new Set<string>();
  ids.forEach((id, i) => {
    if (id.length === 0) throw new Error('Decision question id is empty');
    if (seen.has(id)) throw new Error(`Duplicate decision question id ${id}`);
    seen.add(id);
    keys[`q${i}`] = id;
  });
  return keys;
}

/**
 * Throws for a request no step could answer: no input, an empty image, a question without
 * instructions, a score outside 2..255 levels or a choice with fewer than two options. These are
 * programming errors, so they never reach a provider (where they would only cost fallbacks).
 * Returns the API keys.
 */
export function prepareDecisionRequest(request: DecisionRequest): Record<string, string> {
  if (request.input.length === 0) throw new Error('Decision request has no input');
  for (const block of request.input) {
    if (block.type === 'image' && (block.mimeType.length === 0 || block.data.length === 0)) {
      throw new Error('Decision image block has no MIME type or no data');
    }
  }
  const keys = assignApiKeys(request.questions.map((q) => q.id));
  for (const { id, question } of request.questions) {
    if (question.instructions.length === 0) {
      throw new Error(`Decision question ${id} has no instructions`);
    }
    if (
      question.type === 'score' &&
      (question.levels.length < MIN_SCORE_LEVELS || question.levels.length > MAX_SCORE_LEVELS)
    ) {
      throw new Error(
        `Score question ${id} needs ${MIN_SCORE_LEVELS}..${MAX_SCORE_LEVELS} levels, got ${question.levels.length}`,
      );
    }
    if (question.type === 'choice') {
      const options = Object.keys(question.options);
      if (options.length < MIN_CHOICE_OPTIONS || options.some((k) => k.length === 0)) {
        throw new Error(
          `Choice question ${id} needs at least ${MIN_CHOICE_OPTIONS} non-empty option keys`,
        );
      }
    }
  }
  return keys;
}
