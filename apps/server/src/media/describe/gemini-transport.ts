import type { ModelCategory, ProviderKind, ThinkingLevel } from '@eku-pi/shared';
import {
  ThinkingLevel as GeminiThinkingLevel,
  type GenerateContentConfig,
  type GenerateContentResponse,
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  MediaModality,
  type Part,
  type ThinkingConfig,
} from '@google/genai';
import { GOOGLE_DEFAULT_BASE_URL } from '../../providers/default-addresses.js';
import type { ResolvedStep } from '../../providers/key-pool.js';
import { PICTURE_SCHEMA, VIDEO_SCHEMA } from './prompts.js';
import {
  DescribeBlockedError,
  type DescribeReply,
  type DescribeRequest,
  DescribeResponseError,
  type DescribeTransport,
} from './types.js';

/** Gemini samples a video part at up to this rate. */
const MAX_VIDEO_FPS = 24;

const GEMINI_THINKING_LEVELS: Record<Exclude<ThinkingLevel, 'off'>, GeminiThinkingLevel> = {
  minimal: GeminiThinkingLevel.MINIMAL,
  low: GeminiThinkingLevel.LOW,
  medium: GeminiThinkingLevel.MEDIUM,
  high: GeminiThinkingLevel.HIGH,
  xhigh: GeminiThinkingLevel.XHIGH,
};

// Chat stickers and memes trip the default filters; what is left are the filters that cannot be
// turned off, and a step they block hands the item to the next one.
const SAFETY_SETTINGS = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));

/** Finish reasons that mean the provider refused the content rather than failed to answer. */
const BLOCKED_FINISH_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'RECITATION',
]);

function mediaPart(req: DescribeRequest): Part {
  const inlineData = { mimeType: req.mimeType, data: req.data.toString('base64') };
  if (req.form === 'image') {
    if (req.fps !== null) throw new Error(`An image part has no fps, got ${req.fps}`);
    return { inlineData };
  }
  if (req.fps === null || !(req.fps > 0 && req.fps <= MAX_VIDEO_FPS)) {
    throw new Error(`A ${req.form} part needs an fps in (0, ${MAX_VIDEO_FPS}], got ${req.fps}`);
  }
  return { inlineData, videoMetadata: { fps: req.fps } };
}

function thinkingConfig(req: DescribeRequest): ThinkingConfig | undefined {
  if (req.thinkingLevel === undefined || !req.supportsThinking) return undefined;
  if (req.thinkingLevel === 'off') return { thinkingBudget: 0 };
  return { thinkingLevel: GEMINI_THINKING_LEVELS[req.thinkingLevel] };
}

function requestConfig(req: DescribeRequest): GenerateContentConfig {
  const config: GenerateContentConfig = {
    responseMimeType: req.schema === null ? 'text/plain' : 'application/json',
    safetySettings: SAFETY_SETTINGS,
    abortSignal: req.signal,
  };
  if (req.schema !== null) {
    config.responseSchema = req.schema === 'picture' ? PICTURE_SCHEMA : VIDEO_SCHEMA;
  }
  const thinking = thinkingConfig(req);
  if (thinking !== undefined) config.thinkingConfig = thinking;
  if (req.maxOutputTokens !== null) config.maxOutputTokens = req.maxOutputTokens;
  return config;
}

/** Blocked input, an unfinished answer and media the model never got are all step failures. */
function readReply(req: DescribeRequest, response: GenerateContentResponse): DescribeReply {
  const blockReason = response.promptFeedback?.blockReason;
  if (blockReason !== undefined) throw new DescribeBlockedError(blockReason);
  const finishReason = response.candidates?.[0]?.finishReason;
  if (finishReason !== undefined && BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw new DescribeBlockedError(finishReason);
  }
  if (finishReason !== 'STOP') {
    throw new DescribeResponseError(`finish reason ${finishReason ?? 'missing'}`);
  }
  const usage = response.usageMetadata;
  const modality = req.form === 'image' ? MediaModality.IMAGE : MediaModality.VIDEO;
  const mediaTokens = (usage?.promptTokensDetails ?? [])
    .filter((d) => d.modality === modality)
    .reduce((sum, d) => sum + (d.tokenCount ?? 0), 0);
  if (!(mediaTokens > 0)) throw new DescribeResponseError('media not received');
  const text = response.text;
  if (text === undefined) throw new DescribeResponseError('no text part');
  return {
    text,
    inputTokens: usage?.promptTokenCount ?? 0,
    // Thinking is billed as output.
    outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    mediaTokens,
  };
}

/** Gemini generateContent for google provider rows of category llm. */
export class GeminiDescribeTransport implements DescribeTransport {
  readonly takes = 'media';
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { fetch: typeof fetch }) {
    this.fetchImpl = opts.fetch;
  }

  accepts(step: { providerKind: ProviderKind; category: ModelCategory }): boolean {
    return step.providerKind === 'google' && step.category === 'llm';
  }

  async generate(step: ResolvedStep, req: DescribeRequest): Promise<DescribeReply> {
    const ai = new GoogleGenAI({
      apiKey: step.provider.secret,
      httpOptions: {
        // Always given: without a fetch the SDK installs a dispatcher without header and body
        // timeouts. Retries are the key pool's fallback chain.
        fetch: this.fetchImpl,
        headers: step.provider.extraHeaders,
        retryOptions: { attempts: 1 },
        // Stored base URLs end in the version path, so the SDK must not add its own.
        baseUrl: step.provider.baseUrl ?? GOOGLE_DEFAULT_BASE_URL,
        apiVersion: '',
      },
    });
    const response = await ai.models.generateContent({
      model: step.step.modelId,
      contents: [{ role: 'user', parts: [mediaPart(req), { text: req.prompt }] }],
      config: requestConfig(req),
    });
    return readReply(req, response);
  }
}
