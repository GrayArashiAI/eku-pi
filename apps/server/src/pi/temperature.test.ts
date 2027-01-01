import { describe, expect, it } from 'vitest';
import { withTemperature } from './temperature.js';

describe('withTemperature', () => {
  it('goes where each API reads it and keeps the rest', () => {
    const chat = { model: 'hy4', messages: [] };
    expect(withTemperature(chat, 'openai-completions', 1.1)).toEqual({ ...chat, temperature: 1.1 });
    const gemini = { model: 'gemini', contents: [], config: { maxOutputTokens: 5 } };
    expect(withTemperature(gemini, 'google-generative-ai', 0)).toEqual({
      ...gemini,
      config: { maxOutputTokens: 5, temperature: 0 },
    });
  });

  it('leaves the request alone when none is set', () => {
    const chat = { model: 'hy4', messages: [] };
    expect(withTemperature(chat, 'openai-completions', undefined)).toBe(chat);
  });
});
