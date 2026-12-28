import { z } from 'zod';
import type { AppSettingsService } from '../../settings/app-settings.js';
import type { FetchLike } from '../../util/fetch.js';
import { GOOGLE_DEFAULT_BASE_URL } from '../default-addresses.js';
import { providerHttpError } from '../http-reply.js';
import type { ResolvedStep, StepUsage } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import {
  parseTranscribeReply,
  type TranscribeRequest,
  TranscribeResponseError,
  type TranscribeTransport,
} from './types.js';

/** What the transcription model is asked. */
export const TRANSCRIBE_PROMPT =
  '逐字转写这段音频里说的话。中文用简体字写，其他语言照原文写。每句一行，不加时间、说话人或任何说明。没有人说话就只输出「（没有人声）」。';

// Only the fields read are checked; Gemini adds safety ratings, the model version and more.
const replySchema = z.looseObject({
  candidates: z
    .array(
      z.looseObject({
        content: z.looseObject({
          parts: z.array(z.looseObject({ text: z.string() })).min(1),
        }),
        finishReason: z.string().optional(),
      }),
    )
    .min(1),
  usageMetadata: z
    .looseObject({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional(),
      thoughtsTokenCount: z.number().int().nonnegative().optional(),
      promptTokensDetails: z
        .array(
          z.looseObject({
            modality: z.string(),
            tokenCount: z.number().int().nonnegative().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

/**
 * Gemini generateContent (`POST {base}/models/{model}:generateContent`) with the audio inline,
 * for transcribe models of a google row.
 */
export class GoogleTranscribeTransport implements TranscribeTransport {
  private readonly fetchImpl: FetchLike;
  private readonly settings: AppSettingsService;

  constructor(opts: { fetch: FetchLike; settings: AppSettingsService }) {
    this.fetchImpl = opts.fetch;
    this.settings = opts.settings;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'google' && step.category === 'transcribe';
  }

  async transcribe(
    req: TranscribeRequest,
    step: ResolvedStep,
    signal: AbortSignal,
  ): Promise<{ value: string; usage?: StepUsage }> {
    const s = this.settings.get().bilibili;
    const base = (step.provider.baseUrl ?? GOOGLE_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const headers = new Headers(step.provider.extraHeaders);
    headers.set('content-type', 'application/json');
    // A provider without a secret (a keyless proxy) sends no key header at all.
    if (step.provider.secret !== '') headers.set('x-goog-api-key', step.provider.secret);
    const res = await this.fetchImpl(`${base}/models/${step.step.modelId}:generateContent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: TRANSCRIBE_PROMPT },
              { inline_data: { mime_type: req.mimeType, data: req.audio.toString('base64') } },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: s.transcribeMaxOutputTokens },
      }),
      signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw providerHttpError(
        'Google transcription',
        res.status,
        text,
        res.headers.get('retry-after'),
      );
    }
    const reply = parseTranscribeReply(text, replySchema);
    const [candidate] = reply.candidates;
    if (!candidate) throw new Error('The reply schema requires a candidate');
    // A reply cut off at maxOutputTokens, which thinking counts toward, or stopped for any other
    // reason is not the whole transcript.
    if (candidate.finishReason !== 'STOP') {
      throw new TranscribeResponseError(
        `transcription reply finished with ${candidate.finishReason ?? 'no finish reason'}`,
      );
    }
    const usage = reply.usageMetadata;
    // A model that got no audio (a proxy can drop inline data) answers as if nobody spoke.
    const audioTokens = (usage?.promptTokensDetails ?? [])
      .filter((d) => d.modality === 'AUDIO')
      .reduce((sum, d) => sum + (d.tokenCount ?? 0), 0);
    if (audioTokens === 0) {
      throw new TranscribeResponseError('transcription reply counts no audio tokens');
    }
    return {
      value: candidate.content.parts.map((p) => p.text).join(''),
      ...(usage
        ? {
            usage: {
              inputTokens: usage.promptTokenCount ?? 0,
              // Thinking is billed as output.
              outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
            },
          }
        : {}),
    };
  }
}
