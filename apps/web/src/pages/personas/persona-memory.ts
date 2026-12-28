import type { MemoryCategory, PersonaMemorySettings } from '@eku-pi/shared';
import type { PersonaMemoryOverrides } from '../../api/responses.js';
import { CATEGORY_ORDER, CATEGORY_TEXT } from '../memory/memory-view.js';
import type { ParamEdits, ParamSpec } from './params.js';

type MemoryScalarKey = Exclude<keyof PersonaMemorySettings, 'forgetAfterDays'>;
/** The days are stored per category, so each one is a field of the editor. */
export type MemoryFieldKey = MemoryScalarKey | `forgetAfterDays.${MemoryCategory}`;

export type MemoryEdits = ParamEdits<MemoryFieldKey>;

/** The PATCH body's memoryConfig: null removes an override, the days one category at a time. */
export type MemoryConfigPatch = { [K in MemoryScalarKey]?: number | null } & {
  forgetAfterDays?: Partial<Record<MemoryCategory, number | null>>;
};

const DAYS_PREFIX = 'forgetAfterDays.';

function categoryOf(key: MemoryFieldKey): MemoryCategory | null {
  return key.startsWith(DAYS_PREFIX) ? (key.slice(DAYS_PREFIX.length) as MemoryCategory) : null;
}

const days = (category: MemoryCategory, step: number): ParamSpec => ({
  label: CATEGORY_TEXT[category],
  min: 1,
  max: 3650,
  step,
  precision: 0,
});

// A Record, so a memory setting cannot be left without its texts.
export const MEMORY_FIELDS: Record<MemoryFieldKey, ParamSpec> = {
  maxEntriesPerNotebook: {
    label: '每个聊天最多记几条',
    description: '超过时合并相近的，还多就去掉最快要忘的。置顶的不算在内。',
    min: 10,
    max: 1000,
    step: 10,
    precision: 0,
  },
  extractDecisionGate: {
    label: '值得记',
    description: '整理聊天前，先判断里面有没有值得记的。记得越多，越费额度。',
    min: 0,
    max: 1,
    step: 0.05,
    isThreshold: true,
  },
  'forgetAfterDays.personal': days('personal', 10),
  'forgetAfterDays.group_meme': days('group_meme', 10),
  'forgetAfterDays.bot_directive': days('bot_directive', 10),
  'forgetAfterDays.ephemeral_event': days('ephemeral_event', 1),
  'forgetAfterDays.news': days('news', 1),
};

export const FORGET_AFTER: readonly MemoryFieldKey[] = CATEGORY_ORDER.map(
  (category): MemoryFieldKey => `forgetAfterDays.${category}`,
);

export function memoryValue(settings: PersonaMemorySettings, key: MemoryFieldKey): number {
  const category = categoryOf(key);
  return category === null ? settings[key as MemoryScalarKey] : settings.forgetAfterDays[category];
}

function isOverride(overrides: PersonaMemoryOverrides, key: MemoryFieldKey): boolean {
  const category = categoryOf(key);
  return category === null
    ? key in overrides
    : overrides.forgetAfterDays !== undefined && category in overrides.forgetAfterDays;
}

/** The memory fields to send: changed values, and removals of stored overrides. */
export function memoryPatch(
  edits: MemoryEdits,
  baseline: PersonaMemorySettings,
  overrides: PersonaMemoryOverrides,
): MemoryConfigPatch {
  const patch: MemoryConfigPatch = {};
  for (const key of Object.keys(edits) as MemoryFieldKey[]) {
    const edit = edits[key];
    if (edit === undefined) continue;
    let value: number | null;
    if (edit === null) {
      if (!isOverride(overrides, key)) continue;
      value = null;
    } else if (edit !== memoryValue(baseline, key)) {
      value = edit;
    } else {
      continue;
    }
    const category = categoryOf(key);
    if (category === null) patch[key as MemoryScalarKey] = value;
    else patch.forgetAfterDays = { ...patch.forgetAfterDays, [category]: value };
  }
  return patch;
}
