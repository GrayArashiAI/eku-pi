import type { ModelCategory, ProviderKind } from '@eku-pi/shared';
import type { DatabaseHandle } from '../../db/database.js';
import {
  completeOnce,
  type ExtraProviderRegistration,
  oneShotRuntime,
} from '../../pi/complete-once.js';
import { assistantText } from '../../pi/one-shot.js';
import { sumUsage } from '../../pi/usage.js';
import type { ResolvedStep } from '../../providers/key-pool.js';
import type { Clock } from '../../util/clock.js';
import {
  type DescribeReply,
  type DescribeRequest,
  DescribeResponseError,
  type DescribeTransport,
} from './types.js';

/**
 * Chat models of OpenAI-compatible services, asked the way the chat asks them. None of these
 * services takes a GIF or a video, so they get still pictures only.
 */
export class ChatDescribeTransport implements DescribeTransport {
  readonly takes = 'stills';

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      clock: Clock;
      extraProviderRegistrations?: readonly ExtraProviderRegistration[];
    },
  ) {}

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === 'openai_compat' && step.category === 'llm';
  }

  async generate(step: ResolvedStep, req: DescribeRequest): Promise<DescribeReply> {
    const modelRuntime = await oneShotRuntime({
      handle: this.opts.handle,
      providers: [step.provider],
      extras: this.opts.extraProviderRegistrations ?? [],
    });
    let status: number | undefined;
    const message = await completeOnce(modelRuntime, step, {
      content: [
        { type: 'image', data: req.data.toString('base64'), mimeType: req.mimeType },
        { type: 'text', text: req.prompt },
      ],
      // pi has to be told a level, and more thinking does not make a description better.
      thinkingLevel: req.thinkingLevel ?? 'low',
      sessionId: req.sessionId,
      now: this.opts.clock.now(),
      signal: req.signal,
      onStatus: (s) => {
        status = s;
      },
    });
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      req.signal.throwIfAborted();
      const reason = message.errorMessage ?? message.stopReason;
      // OpenRouter answers 404 when no host of the model takes pictures. The address is right, and
      // the chat goes on using it.
      if (status === 404 && /image/i.test(reason)) throw new DescribeResponseError(reason);
      throw Object.assign(new Error(reason), status !== undefined ? { status } : {});
    }
    if (message.stopReason !== 'stop') {
      throw new DescribeResponseError(`stop reason ${message.stopReason}`);
    }
    const { inputTokens, outputTokens } = sumUsage([message.usage]);
    return { text: assistantText(message), inputTokens, outputTokens, mediaTokens: null };
  }
}
