import { DEFAULT_PERSONA_MEMORY_SETTINGS, type PersonaMemorySettings } from '@eku-pi/shared';
import { expect, it } from 'vitest';
import { MEMORY_FIELDS, type MemoryFieldKey, memoryPatch, memoryValue } from './persona-memory.js';

const BASELINE: PersonaMemorySettings = {
  ...DEFAULT_PERSONA_MEMORY_SETTINGS,
  maxEntriesPerNotebook: 500,
  forgetAfterDays: { ...DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays, news: 3 },
};
const OVERRIDES = { maxEntriesPerNotebook: 500, forgetAfterDays: { news: 3 } };

it('keeps every default within the bounds of its field', () => {
  for (const [key, spec] of Object.entries(MEMORY_FIELDS)) {
    const value = memoryValue(DEFAULT_PERSONA_MEMORY_SETTINGS, key as MemoryFieldKey);
    expect(value, key).toBeGreaterThanOrEqual(spec.min);
    expect(value, key).toBeLessThanOrEqual(spec.max);
  }
});

it('reads the days per category', () => {
  expect(memoryValue(BASELINE, 'forgetAfterDays.news')).toBe(3);
  expect(memoryValue(BASELINE, 'forgetAfterDays.personal')).toBe(
    DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays.personal,
  );
});

it('sends changed values and removes stored overrides with null', () => {
  expect(
    memoryPatch(
      {
        maxEntriesPerNotebook: null,
        extractDecisionGate: 0.3,
        'forgetAfterDays.news': null,
        'forgetAfterDays.personal': 365,
        'forgetAfterDays.group_meme': null,
      },
      BASELINE,
      OVERRIDES,
    ),
  ).toEqual({
    maxEntriesPerNotebook: null,
    extractDecisionGate: 0.3,
    forgetAfterDays: { news: null, personal: 365 },
  });
  expect(memoryPatch({ maxEntriesPerNotebook: 500 }, BASELINE, OVERRIDES)).toEqual({});
});
