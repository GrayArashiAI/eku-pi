import type { z } from 'zod';
import { parseJsonReply } from '../http-reply.js';
import type { ResolvedStep, StepUsage } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';

export interface TranscribeRequest {
  /** The compressed audio, raw bytes. */
  audio: Buffer;
  mimeType: 'audio/ogg';
}

export interface TranscribeTransport {
  accepts(step: StepMatch): boolean;
  /** The transcript as the model wrote it. */
  transcribe(
    req: TranscribeRequest,
    step: ResolvedStep,
    signal: AbortSignal,
  ): Promise<{ value: string; usage?: StepUsage }>;
}

/**
 * A 2xx reply without a field the transport needs, or one that holds no complete transcript. It
 * carries no status, so it classifies as unknown, or as content_filter when it names a safety
 * stop: either way the next step is tried and nothing cools down, since the provider answered.
 */
export class TranscribeResponseError extends Error {
  override name = 'TranscribeResponseError';
}

/** Reads a reply body as JSON checked against `schema`; throws TranscribeResponseError otherwise. */
export function parseTranscribeReply<T>(text: string, schema: z.ZodType<T>): T {
  return parseJsonReply(
    text,
    schema,
    (problem) => new TranscribeResponseError(`transcription reply ${problem}`),
  );
}
