import { z } from 'zod';
import { errorBodyExcerpt, retryAfterMs } from '../http-reply.js';
import {
  type DecisionAnswer,
  DecisionHttpError,
  type DecisionQuestion,
  type DecisionRequest,
  DecisionResponseError,
} from './types.js';

// Answers in the form the Gemini and TypeSafe APIs write them; the OpenAI transport brings its own
// into this form. The schemas check every field that is read and let the rest through.
const noulAnswerSchema = z.looseObject({
  type: z.literal('noul'),
  noul: z.number().min(0).max(1),
});
const scoreAnswerSchema = z.looseObject({
  type: z.literal('score'),
  probabilities: z.record(z.string(), z.number().nonnegative()),
});
const choiceAnswerSchema = z.looseObject({
  type: z.literal('choice'),
  choice: z.string(),
  probabilities: z.record(z.string(), z.number().min(0).max(1)),
});
const answerTypeSchema = z.looseObject({ type: z.string() });
const errorBodySchema = z.looseObject({
  error: z.looseObject({
    message: z.string().optional(),
    // The Decisions APIs name safety blocks with a string code; Google's generic errors carry
    // the numeric HTTP code and a string status instead, OpenAI's a null code.
    code: z.union([z.string(), z.number()]).nullish(),
    status: z.string().optional(),
  }),
});

/** TypeSafe's errors; a request that fails its validation has a list here instead. */
const detailBodySchema = z.looseObject({
  detail: z.looseObject({ message: z.string(), error_type: z.string().optional() }),
});

/** Level keys as the API writes them: "0", "1", … without leading zeros. */
const LEVEL_KEY_RE = /^(?:0|[1-9]\d*)$/;

/** Questions keyed by API key, in key order; `keys` must name every question exactly once. */
export function keyedQuestions(
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): Array<[key: string, id: string, question: DecisionQuestion]> {
  const byId = new Map(request.questions.map((q) => [q.id, q.question]));
  const entries = Object.entries(keys);
  const named = new Set(entries.map(([, id]) => id));
  if (
    entries.length !== request.questions.length ||
    byId.size !== request.questions.length ||
    named.size !== entries.length
  ) {
    throw new Error('Decision API keys do not match the request questions one to one');
  }
  return entries.map(([key, id]) => {
    const question = byId.get(id);
    if (!question) throw new Error(`Decision API key ${key} names unknown question ${id}`);
    return [key, id, question];
  });
}

function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ');
}

function readAnswer(
  key: string,
  id: string,
  question: DecisionQuestion,
  raw: unknown,
): DecisionAnswer {
  const label = `answer ${key} (${id})`;
  const typed = answerTypeSchema.safeParse(raw);
  if (!typed.success) {
    throw new DecisionResponseError(
      `Decisions reply: ${label} is invalid: ${issuesText(typed.error)}`,
    );
  }
  if (typed.data.type !== question.type) {
    throw new DecisionResponseError(
      `Decisions reply: ${label} has type ${typed.data.type}, sent ${question.type}`,
    );
  }
  const invalid = (error: z.ZodError) =>
    new DecisionResponseError(`Decisions reply: ${label} is invalid: ${issuesText(error)}`);

  switch (question.type) {
    case 'noul': {
      const parsed = noulAnswerSchema.safeParse(raw);
      if (!parsed.success) throw invalid(parsed.error);
      return { type: 'noul', probability: parsed.data.noul };
    }
    case 'score': {
      const parsed = scoreAnswerSchema.safeParse(raw);
      if (!parsed.success) throw invalid(parsed.error);
      // A level the reply leaves out has probability 0.
      const raws = question.levels.map(() => 0);
      for (const [level, p] of Object.entries(parsed.data.probabilities)) {
        const index = LEVEL_KEY_RE.test(level) ? Number(level) : -1;
        if (index < 0 || index >= raws.length) {
          throw new DecisionResponseError(
            `Decisions reply: ${label} has level ${level}, sent ${raws.length} levels`,
          );
        }
        raws[index] = p;
      }
      const sum = raws.reduce((a, b) => a + b, 0);
      if (!(sum > 0) || !Number.isFinite(sum)) {
        throw new DecisionResponseError(
          `Decisions reply: ${label} has level probabilities summing to ${sum}`,
        );
      }
      const levels = raws.map((p) => p / sum);
      const lowest = levels[0];
      if (lowest === undefined) throw new Error(`Score question ${id} has no levels`);
      // The API's weighted `score` field is not read: the probability of "not the lowest level"
      // is the reading the thresholds are calibrated on.
      return { type: 'score', levels, notLowest: 1 - lowest };
    }
    case 'choice': {
      const parsed = choiceAnswerSchema.safeParse(raw);
      if (!parsed.success) throw invalid(parsed.error);
      const options = Object.keys(question.options);
      if (!options.includes(parsed.data.choice)) {
        throw new DecisionResponseError(
          `Decisions reply: ${label} chose ${parsed.data.choice}, which was not offered`,
        );
      }
      for (const option of Object.keys(parsed.data.probabilities)) {
        if (!options.includes(option)) {
          throw new DecisionResponseError(
            `Decisions reply: ${label} has a probability for ${option}, which was not offered`,
          );
        }
      }
      // Like a score level, an option the reply leaves out has probability 0.
      const probabilities = Object.fromEntries(
        options.map((option) => [option, parsed.data.probabilities[option] ?? 0]),
      );
      return { type: 'choice', choice: parsed.data.choice, probabilities };
    }
  }
}

/** A 2xx reply body as JSON checked against `schema`. */
export function parseDecisionBody<T>(text: string, schema: z.ZodType<T>): T {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new DecisionResponseError('Decisions reply is not JSON');
  }
  const reply = schema.safeParse(json);
  if (!reply.success) {
    throw new DecisionResponseError(`Decisions reply is invalid: ${issuesText(reply.error)}`);
  }
  return reply.data;
}

/**
 * The answers of every question by internal id, from the reply's answers by API key. Throws for
 * an answer to a key that was not sent and for a question without one.
 */
export function readAnswers(
  raws: ReadonlyMap<string, unknown>,
  request: DecisionRequest,
  keys: Readonly<Record<string, string>>,
): Map<string, DecisionAnswer> {
  for (const key of raws.keys()) {
    if (!Object.hasOwn(keys, key)) {
      throw new DecisionResponseError(
        `Decisions reply has an answer for ${key}, which was not sent`,
      );
    }
  }
  const answers = new Map<string, DecisionAnswer>();
  for (const [key, id, question] of keyedQuestions(request, keys)) {
    if (!raws.has(key)) {
      throw new DecisionResponseError(`Decisions reply has no answer for ${key} (${id})`);
    }
    answers.set(id, readAnswer(key, id, question, raws.get(key)));
  }
  return answers;
}

export function decisionHttpError(
  status: number,
  bodyText: string,
  retryAfter: string | null,
): DecisionHttpError {
  let parsedBody: unknown = null;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    // Not JSON (a proxy's HTML page, an empty body): the excerpt below says what came back.
  }
  const body = errorBodySchema.safeParse(parsedBody);
  const error = body.success ? body.data.error : null;
  const typesafe = detailBodySchema.safeParse(parsedBody).data?.detail;
  const code =
    typeof error?.code === 'string' ? error.code : (error?.status ?? typesafe?.error_type ?? null);
  const detail = error?.message ?? typesafe?.message ?? errorBodyExcerpt(bodyText);
  return new DecisionHttpError(
    status,
    code,
    `Decisions API HTTP ${status}${code !== null ? ` ${code}` : ''}: ${detail}`,
    retryAfterMs(retryAfter),
  );
}
