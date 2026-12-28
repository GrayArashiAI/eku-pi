import type { DescribeInputForm, ModelCategory, ProviderKind, ThinkingLevel } from '@eku-pi/shared';
import type { ResolvedStep } from '../../providers/key-pool.js';

export interface DescribeRequest {
  form: DescribeInputForm;
  mimeType: string;
  data: Buffer;
  /** Sampling rate of a video or animation part; null for a still picture, sheets included. */
  fps: number | null;
  prompt: string;
  /** null: plain text, for an inspect question or in the lines the prompt asks for. */
  schema: 'picture' | 'video' | null;
  thinkingLevel: ThinkingLevel | undefined;
  supportsThinking: boolean;
  maxOutputTokens: number | null;
  /** The same for every request of one chat, for services that route by it. */
  sessionId: string;
  /** The job's abort and the attempt's timeout. */
  signal: AbortSignal;
}

/** The model's text as returned, before it is parsed. */
export interface DescribeReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens of the image or video modality; null when the service does not tell. */
  mediaTokens: number | null;
}

/**
 * Sends one media request with one resolved step. Errors carrying `status` are classified by the
 * key pool like any provider error.
 */
export interface DescribeTransport {
  /**
   * 'media': any media, and a description comes back as JSON held to a schema. 'stills': still
   * pictures only, so an animation or a video goes as a contact sheet, and a description comes
   * back in the lines its prompt asks for.
   */
  readonly takes: 'media' | 'stills';
  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean;
  generate(step: ResolvedStep, req: DescribeRequest): Promise<DescribeReply>;
}

/** The attempt ran out of time; the key pool classifies it as 'timeout' and stops the chain. */
export class DescribeTimeoutError extends Error {
  override name = 'DescribeTimeoutError';
  constructor(timeoutMs: number) {
    super(`describe request timed out after ${timeoutMs} ms`);
  }
}

/** The provider refused the input; classified as 'content_filter', so the next step tries. */
export class DescribeBlockedError extends Error {
  override name = 'DescribeBlockedError';
  constructor(reason: string) {
    super(`content_filter: ${reason}`);
  }
}

/** A reply that does not hold a usable answer; classified as 'unknown', so the next step tries. */
export class DescribeResponseError extends Error {
  override name = 'DescribeResponseError';
  constructor(detail: string) {
    super(`describe response invalid: ${detail}`);
  }
}
