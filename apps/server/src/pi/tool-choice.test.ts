import { describe, expect, it } from 'vitest';
import { classifyProviderError } from '../providers/key-pool.js';
import {
  refusesRequiredToolCall,
  requireToolCall,
  withoutEffortBesideTools,
} from './tool-choice.js';

const tool = { type: 'function', function: { name: 'send_message' } };

describe('withoutEffortBesideTools', () => {
  const sent = (payload: object) =>
    (withoutEffortBesideTools(payload) as { reasoning_effort?: string }).reasoning_effort;

  it.each(['gpt-5.4', 'gpt-5.4-mini-2026-03-05', 'gpt-5.10', 'gpt-6-sol', 'gpt-9'])(
    'turns the effort of %s off beside tools',
    (model) => {
      expect(sent({ model, tools: [tool], reasoning_effort: 'medium' })).toBe('none');
      expect(sent({ model, tools: [tool] })).toBe('none');
      expect(sent({ model, reasoning_effort: 'medium' })).toBe('medium');
    },
  );

  it.each([
    'gpt-5',
    'gpt-5-mini-2025-08-07',
    'gpt-5.1',
    'gpt-4.1',
    'o3',
    'my-gpt-7',
    // These always think, and refuse the value.
    'gpt-5.4-pro',
    'gpt-6-astra',
    'gpt-6-astra-2026-09-01',
  ])('leaves the effort of %s alone', (model) => {
    expect(sent({ model, tools: [tool], reasoning_effort: 'medium' })).toBe('medium');
    expect(sent({ model, tools: [tool] })).toBeUndefined();
  });
});

describe('requireToolCall', () => {
  it('requires a tool call in an OpenAI chat body that offers tools', () => {
    const payload = { model: 'hy4', messages: [], tools: [tool] };
    expect(requireToolCall(payload, 'openai-completions')).toEqual({
      ...payload,
      tool_choice: 'required',
    });
  });

  it('leaves a body without tools alone', () => {
    for (const payload of [
      { model: 'hy4', messages: [] },
      { model: 'hy4', tools: [] },
    ]) {
      expect(requireToolCall(payload, 'openai-completions')).toBe(payload);
    }
  });

  it('sets the ANY mode on a Gemini request and keeps the rest of its config', () => {
    const signal = new AbortController().signal;
    const payload = {
      model: 'gemini',
      contents: [],
      config: {
        temperature: 0.5,
        abortSignal: signal,
        tools: [{ functionDeclarations: [{ name: 'send_message' }] }],
        toolConfig: { functionCallingConfig: { mode: 'VALIDATED' }, retrievalConfig: { x: 1 } },
      },
    };
    expect(requireToolCall(payload, 'google-generative-ai')).toEqual({
      ...payload,
      config: {
        ...payload.config,
        toolConfig: { functionCallingConfig: { mode: 'ANY' }, retrievalConfig: { x: 1 } },
      },
    });
  });

  it('leaves a Gemini request without tools, and other APIs, alone', () => {
    const gemini = { model: 'gemini', contents: [], config: { temperature: 0.5 } };
    expect(requireToolCall(gemini, 'google-generative-ai')).toBe(gemini);
    const anthropic = { model: 'claude', messages: [], tools: [tool] };
    expect(requireToolCall(anthropic, 'anthropic-messages')).toBe(anthropic);
  });
});

describe('refusesRequiredToolCall', () => {
  const refuses = (message: string, status: number) =>
    refusesRequiredToolCall(classifyProviderError(new Error(message), { status }));

  it('recognizes the refusal of a model that chooses for itself', () => {
    expect(
      refuses(
        '400: {"message":"Upstream request failed: [invalid_request_error] only `\\"auto\\"` is ' +
          'supported for `tool_choice`. `\\"none\\"`, `\\"required\\"`, and named function ' +
          'choices are not currently supported","type":"server_error"}',
        400,
      ),
    ).toBe(true);
  });

  it('leaves other errors alone', () => {
    expect(refuses('400: messages: text content blocks must be non-empty', 400)).toBe(false);
    expect(refuses('429: rate limit reached for tool_choice', 429)).toBe(false);
  });
});
