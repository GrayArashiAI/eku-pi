import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import type { ClassifiedProviderError } from '../providers/key-pool.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasTools(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** Whether an error is about the parameter that requires a tool call. */
export function namesToolChoice(message: string): boolean {
  return /tool_choice|tool choice|function_calling_config/i.test(message);
}

/**
 * Whether a provider turned a request down because its model does not let a tool call be required.
 * Such models still call tools on their own.
 */
export function refusesRequiredToolCall(error: ClassifiedProviderError): boolean {
  return error.category === 'invalid_request' && namesToolChoice(error.message);
}

/** The models of OpenAI that pi knows to think always, by ID. */
const ALWAYS_THINKING: ReadonlySet<string> = new Set(
  Object.values(OPENAI_MODELS)
    .filter((m) => 'thinkingLevelMap' in m && m.thinkingLevelMap?.off === null)
    .map((m) => m.id),
);

/**
 * OpenAI's own Chat Completions takes tools from GPT-5.4 on only with the effort 'none', and some
 * of these models think by default, so a request that offers tools states it. An older model does
 * not know the value and keeps its effort. So does a model that always thinks, such as GPT-6
 * Astra: it takes tools only over the Responses API, and the service's own error says so.
 */
export function withoutEffortBesideTools(payload: unknown): unknown {
  if (!isRecord(payload) || !hasTools(payload.tools)) return payload;
  const model = String(payload.model);
  const version = /^gpt-(\d+)(?:\.(\d+))?(?!\d)/.exec(model);
  if (!version || ALWAYS_THINKING.has(model.replace(/-\d{4}-\d{2}-\d{2}$/, ''))) return payload;
  const major = Number(version[1]);
  if (major < 5 || (major === 5 && Number(version[2] ?? 0) < 4)) return payload;
  return { ...payload, reasoning_effort: 'none' };
}

/**
 * Makes a request that offers tools require a call to one of them. She speaks with send_message
 * and keeps quiet with stay_silent, so a reply written as plain text, which never reaches the
 * chat, cannot happen. A payload without tools, or of another API, passes through unchanged.
 */
export function requireToolCall(payload: unknown, api: string): unknown {
  if (!isRecord(payload)) return payload;
  if (api === 'openai-completions') {
    return hasTools(payload.tools) ? { ...payload, tool_choice: 'required' } : payload;
  }
  if (api === 'google-generative-ai') {
    const config = payload.config;
    if (!isRecord(config) || !hasTools(config.tools)) return payload;
    const toolConfig = isRecord(config.toolConfig) ? config.toolConfig : {};
    const calling = isRecord(toolConfig.functionCallingConfig)
      ? toolConfig.functionCallingConfig
      : {};
    return {
      ...payload,
      config: {
        ...config,
        toolConfig: { ...toolConfig, functionCallingConfig: { ...calling, mode: 'ANY' } },
      },
    };
  }
  return payload;
}
