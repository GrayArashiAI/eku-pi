import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ProviderConfig } from '@earendil-works/pi-coding-agent';
import { errorText } from '../util/error-text.js';

export interface FakeLLMResponsePlan {
  thinking?: string;
  text?: string;
  toolCalls?: Array<{ id?: string; name: string; arguments: JsonObject }>;
  /** The answer ends at the output limit. */
  cutOff?: boolean;
  errorMessage?: string;
  /** HTTP status reported through onResponse (200 when omitted); >= 400 makes the reply an error. */
  status?: number;
  /** A request that never got an HTTP response, such as a network failure: onResponse is not called. */
  noResponse?: boolean;
  /** Never answers; the request ends only when its signal aborts. */
  hang?: boolean;
  /** The request stays in flight until this resolves, then answers as planned. */
  waitFor?: Promise<void>;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

export interface CapturedLLMRequest {
  providerId: string;
  modelId: string;
  /** The leading system message rendered as text. */
  systemPrompt: string;
  /** Sections of the leading system message; empty when it has none. */
  systemSections: Record<string, string | null>;
  systemMessages: SystemMessage[];
  /** Every non-system message, in order. */
  messages: Message[];
  /** Tools the system messages make available, in declaration order. */
  toolNames: string[];
  maxTokens: number;
  contextWindow: number;
  apiKey: string | undefined;
  reasoning: SimpleStreamOptions['reasoning'];
  /** How often a real provider would repeat a request that got no usable answer. */
  maxRetries: number | undefined;
  /**
   * The request body as before_provider_request left it. The fake starts from an OpenAI chat body
   * that offers the available tools.
   */
  payload: unknown;
}

export interface FakeProviderRegistration {
  providerId: string;
  config: ProviderConfig;
}

type ScriptEntry = FakeLLMResponsePlan | ((req: CapturedLLMRequest) => FakeLLMResponsePlan);

function availableTools(systemMessages: readonly SystemMessage[]): string[] {
  const names: string[] = [];
  for (const msg of systemMessages) {
    for (const tool of msg.toolsAdded ?? []) if (!names.includes(tool.name)) names.push(tool.name);
    const removed = new Set((msg.toolsRemoved ?? []).map((t) => t.name));
    for (let i = names.length - 1; i >= 0; i--) {
      const name = names[i];
      if (name !== undefined && removed.has(name)) names.splice(i, 1);
    }
  }
  return names;
}

/** Content plus sections; pi's section values are already self-delimiting and render verbatim. */
function systemText(msg: SystemMessage): string {
  const content =
    typeof msg.content === 'string' ? msg.content : msg.content.map((p) => p.text).join('\n');
  const sections = Object.values(msg.sections ?? {}).filter(
    (text): text is string => typeof text === 'string' && text !== '',
  );
  return [content, ...sections].filter((part) => part.length > 0).join('\n\n');
}

function assistantMessage(
  model: Model<Api>,
  plan: FakeLLMResponsePlan,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  errorMessage: string | undefined,
): AssistantMessage {
  const input = plan.inputTokens ?? 100;
  const output = plan.outputTokens ?? 20;
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input,
      output,
      cacheRead: plan.cachedInputTokens ?? 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

/**
 * A scripted pi provider for tests against a real AgentSession. It calls onPayload and onResponse
 * the way an HTTP provider does, so before_provider_request and after_provider_response fire.
 */
export function createFakeLLMProvider(options: {
  providerId: string;
  modelId: string;
  /** More models of the service; they answer from the same script. */
  moreModelIds?: string[];
  script: ScriptEntry[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}): {
  registration: FakeProviderRegistration;
  capturedRequests: CapturedLLMRequest[];
  /** Resolves once at least `count` requests have reached the provider. */
  waitForRequests(count: number): Promise<void>;
} {
  const capturedRequests: CapturedLLMRequest[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  let callIndex = 0;

  const notify = () => {
    for (const w of [...waiters]) {
      if (capturedRequests.length >= w.count) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  };

  const run = async (
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    context: TranscriptContext,
    opts: SimpleStreamOptions | undefined,
  ) => {
    const systemMessages = context.messages.filter((m): m is SystemMessage => m.role === 'system');
    const first = systemMessages[0];
    const toolNames = availableTools(systemMessages);
    const body = {
      model: model.id,
      messages: context.messages,
      tools: toolNames.map((name) => ({ type: 'function', function: { name } })),
    };
    const captured: CapturedLLMRequest = {
      providerId: String(model.provider),
      modelId: model.id,
      systemPrompt: first ? systemText(first) : '',
      systemSections: { ...(first?.sections ?? {}) },
      systemMessages: structuredClone(systemMessages),
      messages: structuredClone(context.messages.filter((m) => m.role !== 'system')),
      toolNames,
      maxTokens: model.maxTokens,
      contextWindow: model.contextWindow,
      apiKey: opts?.apiKey,
      reasoning: opts?.reasoning,
      maxRetries: opts?.maxRetries,
      payload: body,
    };
    const entry = options.script[callIndex++] ?? { text: '' };
    const plan = typeof entry === 'function' ? entry(captured) : entry;

    captured.payload = (await opts?.onPayload?.(body, model)) ?? body;
    capturedRequests.push(captured);
    notify();

    if (plan.hang) {
      const abort = () => {
        const msg = assistantMessage(model, plan, [], 'aborted', 'Request was aborted');
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'error', reason: 'aborted', error: msg });
        stream.end();
      };
      if (opts?.signal?.aborted) abort();
      else opts?.signal?.addEventListener('abort', abort, { once: true });
      return;
    }

    if (plan.waitFor) await plan.waitFor;
    const status = plan.status ?? 200;
    if (!plan.noResponse) await opts?.onResponse?.({ status, headers: {} }, model);

    const content: (ThinkingContent | TextContent | ToolCall)[] = [];
    if (plan.thinking) content.push({ type: 'thinking', thinking: plan.thinking });
    if (plan.text) content.push({ type: 'text', text: plan.text });
    for (const [i, tc] of (plan.toolCalls ?? []).entries()) {
      content.push({
        type: 'toolCall',
        id: tc.id ?? `call_${options.modelId}_${callIndex}_${i + 1}`,
        name: tc.name,
        arguments: tc.arguments,
      });
    }
    const errorMessage =
      plan.errorMessage ?? (status >= 400 ? `${status} status code (no body)` : undefined);
    if (errorMessage !== undefined) {
      const msg = assistantMessage(model, plan, [], 'error', errorMessage);
      stream.push({ type: 'start', partial: msg });
      stream.push({ type: 'error', reason: 'error', error: msg });
    } else {
      const called = content.some((c) => c.type === 'toolCall');
      const stopReason = plan.cutOff ? 'length' : called ? 'toolUse' : 'stop';
      const msg = assistantMessage(model, plan, content, stopReason, undefined);
      stream.push({ type: 'start', partial: msg });
      stream.push({ type: 'done', reason: stopReason, message: msg });
    }
    stream.end();
  };

  const config: ProviderConfig = {
    name: options.providerId,
    baseUrl: 'http://fake.local',
    apiKey: 'fake-api-key',
    api: 'openai-completions',
    models: [options.modelId, ...(options.moreModelIds ?? [])].map((id) => ({
      id,
      name: `Fake ${id}`,
      api: 'openai-completions',
      reasoning: options.reasoning ?? false,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: options.contextWindow ?? 128_000,
      maxTokens: options.maxTokens ?? 4_096,
    })),
    streamSimple: (model, context, opts) => {
      const stream = createAssistantMessageEventStream();
      run(stream, model, context, opts).catch((err: unknown) => {
        const msg = assistantMessage(model, {}, [], 'error', errorText(err));
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'error', reason: 'error', error: msg });
        stream.end();
      });
      return stream;
    },
  };

  return {
    registration: { providerId: options.providerId, config },
    capturedRequests,
    waitForRequests(count) {
      if (capturedRequests.length >= count) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ count, resolve }));
    },
  };
}
