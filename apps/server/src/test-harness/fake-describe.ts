import {
  type ModelCategory,
  type ProviderKind,
  VISUAL_KIND_LABELS,
  type VisualKind,
} from '@eku-pi/shared';
import type { DescribeReply, DescribeRequest, DescribeTransport } from '../media/describe/types.js';
import type { ResolvedStep } from '../providers/key-pool.js';
import type { Clock } from '../util/clock.js';

/** What a step does with one request: answer or fail, after `delayMs` on the clock, or hang. */
export type FakeDescribeOutcome =
  { reply: DescribeReply; delayMs?: number } | { error: Error; delayMs?: number } | { hang: true };

export interface FakeDescribeCall {
  /** 'providerId/modelId' */
  step: string;
  thinkingLevel: string | null;
  request: DescribeRequest;
  at: number;
  /** When the request's signal aborted; null while it has not. */
  abortedAt: number | null;
  /** When it answered or failed on its own; null otherwise. */
  endedAt: number | null;
}

const TOKENS = { inputTokens: 300, outputTokens: 40, mediaTokens: 258 };

/** A picture-schema reply as Gemini writes it: the kind as its Chinese label. */
export function pictureReply(o: {
  kind?: VisualKind;
  description: string;
  text?: string;
}): DescribeReply {
  return {
    text: JSON.stringify({
      kind: VISUAL_KIND_LABELS[o.kind ?? 'other'],
      description: o.description,
      text: o.text ?? '',
    }),
    ...TOKENS,
  };
}

export function videoReply(o: { description: string; text?: string }): DescribeReply {
  return { text: JSON.stringify({ description: o.description, text: o.text ?? '' }), ...TOKENS };
}

/** A description as a chat model writes it, in the lines it is asked for. */
export function linesReply(o: {
  kind?: VisualKind;
  description: string;
  text?: string;
}): DescribeReply {
  const lines = [
    ...(o.kind !== undefined ? [`kind: ${VISUAL_KIND_LABELS[o.kind]}`] : []),
    `description: ${o.description}`,
    `text: ${o.text ?? ''}`,
  ];
  return { text: lines.join('\n'), ...TOKENS, mediaTokens: null };
}

export function answerReply(text: string): DescribeReply {
  return { text, ...TOKENS };
}

/** An error the key pool classifies by its HTTP status, as @google/genai's ApiError is. */
export function statusError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** Answers every request the way its schema asks, with a description naming the form. */
export function defaultOutcome(req: DescribeRequest): FakeDescribeOutcome {
  if (req.schema === 'video') return { reply: videoReply({ description: '视频里有人在说话' }) };
  if (req.schema === 'picture') {
    return { reply: pictureReply({ kind: 'photo', description: `一张${req.form}` }) };
  }
  if (req.prompt.includes('\ndescription: ')) {
    return { reply: linesReply({ kind: 'photo', description: `一张${req.form}` }) };
  }
  return { reply: answerReply('看得清：是一只猫。') };
}

/**
 * A DescribeTransport for the llm rows of one kind of service, google unless told otherwise,
 * whose steps answer from per-step scripts (keyed 'providerId/modelId', consumed in order), then
 * from `fallback`. Records every request; a
 * delayed or hanging request ends with its signal's reason when that aborts first.
 */
export class FakeDescribeTransport implements DescribeTransport {
  readonly takes: DescribeTransport['takes'];
  private readonly kind: ProviderKind;
  readonly calls: FakeDescribeCall[] = [];
  fallback: (req: DescribeRequest, step: ResolvedStep) => FakeDescribeOutcome = defaultOutcome;
  private readonly scripts = new Map<string, FakeDescribeOutcome[]>();
  private inFlightNow = 0;
  /** The most requests in flight at once so far. */
  maxInFlight = 0;

  constructor(
    private readonly clock: Clock,
    o: { kind?: ProviderKind; takes?: DescribeTransport['takes'] } = {},
  ) {
    this.kind = o.kind ?? 'google';
    this.takes = o.takes ?? 'media';
  }

  /** Appends outcomes for the step 'providerId/modelId'. */
  script(step: string, ...outcomes: FakeDescribeOutcome[]): void {
    this.scripts.set(step, [...(this.scripts.get(step) ?? []), ...outcomes]);
  }

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === this.kind && step.category === 'llm';
  }

  get inFlight(): number {
    return this.inFlightNow;
  }

  /** Calls of one step, in order. */
  callsOf(step: string): FakeDescribeCall[] {
    return this.calls.filter((c) => c.step === step);
  }

  async generate(step: ResolvedStep, req: DescribeRequest): Promise<DescribeReply> {
    const key = `${step.provider.id}/${step.step.modelId}`;
    const call: FakeDescribeCall = {
      step: key,
      thinkingLevel: step.step.thinkingLevel ?? null,
      request: req,
      at: this.clock.now(),
      abortedAt: null,
      endedAt: null,
    };
    this.calls.push(call);
    req.signal.addEventListener(
      'abort',
      () => {
        call.abortedAt = this.clock.now();
      },
      { once: true },
    );
    const outcome = this.scripts.get(key)?.shift() ?? this.fallback(req, step);
    this.inFlightNow += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlightNow);
    try {
      await this.wait(outcome, req.signal);
      call.endedAt = this.clock.now();
      if ('error' in outcome) throw outcome.error;
      if ('hang' in outcome) throw new Error('unreachable: a hanging request only aborts');
      return outcome.reply;
    } finally {
      this.inFlightNow -= 1;
    }
  }

  private wait(outcome: FakeDescribeOutcome, signal: AbortSignal): Promise<void> {
    const delayMs = 'hang' in outcome ? null : (outcome.delayMs ?? 0);
    if (delayMs === 0) {
      signal.throwIfAborted();
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        timer?.cancel();
        reject(signal.reason);
      };
      const timer =
        delayMs === null
          ? null
          : this.clock.setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, delayMs);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
