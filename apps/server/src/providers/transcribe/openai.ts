import type { FetchLike } from '../../util/fetch.js';
import { OPENAI_DEFAULT_BASE_URL } from '../default-addresses.js';
import { providerHttpError } from '../http-reply.js';
import type { ResolvedStep, StepUsage } from '../key-pool.js';
import type { StepMatch } from '../role-steps.js';
import type { TranscribeRequest, TranscribeTransport } from './types.js';

/** Whisper reads the prompt as preceding text: it steers the script towards simplified Chinese. */
const OPENAI_TRANSCRIBE_PROMPT = '以下是简体中文的句子。';

/**
 * The OpenAI audio API (`POST {base}/audio/transcriptions`, multipart) for transcribe models of
 * an openai_compat row: OpenAI itself and Whisper servers that copy its API.
 */
export class OpenaiTranscribeTransport implements TranscribeTransport {
  private readonly fetchImpl: FetchLike;

  constructor(opts: { fetch: FetchLike }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: StepMatch): boolean {
    return step.providerKind === 'openai_compat' && step.category === 'transcribe';
  }

  async transcribe(
    req: TranscribeRequest,
    step: ResolvedStep,
    signal: AbortSignal,
  ): Promise<{ value: string; usage?: StepUsage }> {
    const base = (step.provider.baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
    // fetch writes the multipart content type with its boundary itself.
    const headers = new Headers(step.provider.extraHeaders);
    if (step.provider.secret !== '') {
      headers.set('authorization', `Bearer ${step.provider.secret}`);
    }
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(req.audio)], { type: req.mimeType }), 'audio.ogg');
    form.set('model', step.step.modelId);
    form.set('response_format', 'text');
    form.set('prompt', OPENAI_TRANSCRIBE_PROMPT);
    const res = await this.fetchImpl(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw providerHttpError(
        'OpenAI transcription',
        res.status,
        text,
        res.headers.get('retry-after'),
      );
    }
    return { value: text };
  }
}
