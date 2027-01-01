import { isRecord } from './tool-choice.js';

/** The chat request with the temperature the owner set; without one the service's default holds. */
export function withTemperature(
  payload: unknown,
  api: string,
  temperature: number | undefined,
): unknown {
  if (temperature === undefined || !isRecord(payload)) return payload;
  if (api === 'openai-completions') return { ...payload, temperature };
  if (api === 'google-generative-ai') {
    return {
      ...payload,
      config: { ...(isRecord(payload.config) ? payload.config : {}), temperature },
    };
  }
  return payload;
}
