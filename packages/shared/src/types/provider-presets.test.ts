import { describe, expect, it } from 'vitest';
import { PROVIDER_PRESETS, unusedName } from './provider-presets.js';

describe('provider presets', () => {
  it('names each service, address and variable once', () => {
    for (const key of ['id', 'label', 'envVarName', 'baseUrl'] as const) {
      const values = PROVIDER_PRESETS.map((p) => p[key]).filter((v) => v !== null);
      expect(new Set(values).size, key).toBe(values.length);
    }
  });

  it('gives every generic service an address', () => {
    for (const preset of PROVIDER_PRESETS) {
      if (preset.kind === 'openai_compat') expect(preset.baseUrl, preset.id).not.toBeNull();
    }
  });
});

describe('unusedName', () => {
  it('numbers a name only when it is taken', () => {
    expect(unusedName('Exa', [])).toBe('Exa');
    expect(unusedName('Exa', ['Exa'])).toBe('Exa 2');
    expect(unusedName('EXA_API_KEY', ['EXA_API_KEY', 'EXA_API_KEY_2'], '_')).toBe('EXA_API_KEY_3');
  });
});
