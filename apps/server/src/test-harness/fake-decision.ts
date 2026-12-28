import type { AnswerRecord } from '@eku-pi/shared';
import {
  type DecisionAnswer,
  type DecisionAttempt,
  type DecisionClient,
  DecisionFailedError,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  type DecisionScope,
  prepareDecisionRequest,
} from '../providers/decision/types.js';
import type { Clock } from '../util/clock.js';

export const FAKE_DECISION_PROVIDER_ID = 'fake';
export const FAKE_DECISION_MODEL_ID = 'fake-decision';

export interface FakeDecisionQuestion {
  id: string;
  question: DecisionQuestion;
}

export type FakeDecisionAnswer =
  AnswerRecord | ((question: FakeDecisionQuestion, request: DecisionRequest) => AnswerRecord);

export interface FakeDecisionRule {
  /** A string matches the internal question id exactly; a RegExp is searched in it. */
  match: string | RegExp;
  answer: FakeDecisionAnswer;
}

export interface FakeDecisionRequestRecord {
  request: DecisionRequest;
  scope: DecisionScope;
  /** Internal ids in send order. */
  ids: string[];
  questions: FakeDecisionQuestion[];
  /** Every text block joined without a separator, as the API reads them. */
  inputText: string;
  at: number;
}

export interface FakeDecisionClient {
  client: DecisionClient;
  /** Every decide() call, failed and hanging ones included, in call order. */
  requests: FakeDecisionRequestRecord[];
  /** The first matching rule answers; tests may change the list between requests. */
  rules: FakeDecisionRule[];
  /** The next decide() fails with this error (a DecisionFailedError by default). */
  failNext(error?: Error): void;
  /** The next decide() never answers; it rejects once its signal aborts. */
  hangNext(): void;
}

export interface FakeDecisionClientOptions {
  /** isConfigured() for every scope; default true. */
  configured?: boolean;
  rules?: FakeDecisionRule[];
  /** Required with latencyMs: the latency runs on this clock. */
  clock?: Clock;
  latencyMs?: number;
}

export function noulAnswer(probability: number): AnswerRecord {
  return { type: 'noul', probability };
}

/** Normalises the given level weights, as the transport does with the API's probabilities. */
export function scoreAnswer(weights: readonly number[]): AnswerRecord {
  const sum = weights.reduce((a, b) => a + b, 0);
  const levels = weights.map((w) => w / sum);
  const lowest = levels[0];
  if (!(sum > 0) || lowest === undefined) throw new Error('scoreAnswer needs a positive weight');
  return { type: 'score', levels, notLowest: 1 - lowest };
}

/** Probability 1 on the choice unless the probabilities are given. */
export function choiceAnswer(
  choice: string,
  probabilities: Record<string, number> = { [choice]: 1 },
): AnswerRecord {
  return { type: 'choice', choice, probabilities };
}

/** Unmatched questions: noul 0, all score mass on the lowest level, the first choice option. */
function defaultAnswer(question: DecisionQuestion): AnswerRecord {
  switch (question.type) {
    case 'noul':
      return noulAnswer(0);
    case 'score':
      return scoreAnswer(question.levels.map((_, i) => (i === 0 ? 1 : 0)));
    case 'choice': {
      const options = Object.keys(question.options);
      const first = options[0];
      if (first === undefined) throw new Error('Choice question without options');
      return choiceAnswer(first, Object.fromEntries(options.map((o) => [o, o === first ? 1 : 0])));
    }
  }
}

/** A rule that answers the wrong shape is a broken test, so it fails loudly. */
function checkAnswer(q: FakeDecisionQuestion, answer: AnswerRecord): DecisionAnswer {
  if (answer.type !== q.question.type) {
    throw new Error(
      `Fake decision rule answers ${q.id} with ${answer.type}, asked ${q.question.type}`,
    );
  }
  if (q.question.type === 'score' && answer.type === 'score') {
    if (answer.levels.length !== q.question.levels.length) {
      throw new Error(
        `Fake decision rule answers ${q.id} with ${answer.levels.length} levels, asked ${q.question.levels.length}`,
      );
    }
  }
  if (q.question.type === 'choice' && answer.type === 'choice') {
    if (!Object.hasOwn(q.question.options, answer.choice)) {
      throw new Error(`Fake decision rule answers ${q.id} with unknown option ${answer.choice}`);
    }
  }
  return answer;
}

function waitAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function sleepOn(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = clock.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      timer.cancel();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * A DecisionClient that answers from rules. With latency it waits on the given (virtual) clock,
 * so the test advances the clock to get the answer.
 */
export function createFakeDecisionClient(opts: FakeDecisionClientOptions = {}): FakeDecisionClient {
  const latencyMs = opts.latencyMs ?? 0;
  const clock = opts.clock;
  if (latencyMs > 0 && !clock) throw new Error('A fake decision client with latency needs a clock');
  const configured = opts.configured ?? true;
  const requests: FakeDecisionRequestRecord[] = [];
  const rules: FakeDecisionRule[] = [...(opts.rules ?? [])];
  // failNext/hangNext calls not consumed yet, oldest first.
  const pending: Array<{ kind: 'fail'; error: Error | null } | { kind: 'hang' }> = [];
  const now = () => clock?.now() ?? 0;

  const answerFor = (q: FakeDecisionQuestion, request: DecisionRequest): DecisionAnswer => {
    const rule = rules.find((r) =>
      typeof r.match === 'string' ? r.match === q.id : q.id.search(r.match) >= 0,
    );
    if (!rule) return defaultAnswer(q.question);
    const answer = typeof rule.answer === 'function' ? rule.answer(q, request) : rule.answer;
    return checkAnswer(q, answer);
  };

  const client: DecisionClient = {
    isConfigured: () => configured,
    async decide(request, scope, signal): Promise<DecisionResult> {
      prepareDecisionRequest(request);
      signal.throwIfAborted();
      const startedAt = now();
      const questions = request.questions.map((q) => ({ id: q.id, question: q.question }));
      requests.push({
        request,
        scope,
        ids: questions.map((q) => q.id),
        questions,
        inputText: request.input.map((b) => (b.type === 'text' ? b.text : '')).join(''),
        at: startedAt,
      });
      if (!configured) throw new DecisionFailedError('no usable decision step', []);

      const action = pending.shift();
      if (action?.kind === 'hang') return waitAbort(signal);
      if (clock && latencyMs > 0) await sleepOn(clock, latencyMs, signal);
      const attempt = (error: string | null): DecisionAttempt => ({
        providerId: FAKE_DECISION_PROVIDER_ID,
        modelId: FAKE_DECISION_MODEL_ID,
        startedAt,
        durationMs: now() - startedAt,
        error,
        category: error === null ? null : 'transient',
      });
      if (action?.kind === 'fail') {
        throw (
          action.error ??
          new DecisionFailedError('fake decision failure', [attempt('fake decision failure')])
        );
      }

      return {
        answers: new Map(questions.map((q) => [q.id, answerFor(q, request)])),
        providerId: FAKE_DECISION_PROVIDER_ID,
        modelId: FAKE_DECISION_MODEL_ID,
        inputTokens: 0,
        durationMs: now() - startedAt,
        attempts: [attempt(null)],
      };
    },
  };

  return {
    client,
    requests,
    rules,
    failNext(error) {
      pending.push({ kind: 'fail', error: error ?? null });
    },
    hangNext() {
      pending.push({ kind: 'hang' });
    },
  };
}
