import {
  DEFAULT_PERSONA_CAPABILITIES,
  DEFAULT_PERSONA_JUDGMENT_SETTINGS,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
} from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  newPersona,
  type PersonaBase,
  type PersonaEdits,
  parseAliases,
  personaPatch,
  restartsChats,
} from './persona-draft.js';

const DEFAULTS = {
  defaultJudgmentConfig: DEFAULT_PERSONA_JUDGMENT_SETTINGS,
  defaultMemoryConfig: DEFAULT_PERSONA_MEMORY_SETTINGS,
};

const STORED: PersonaBase = {
  ...newPersona(DEFAULTS),
  name: '小圆',
  aliases: ['圆圆'],
  systemPrompt: '你是小圆。',
  judgmentConfig: { ...DEFAULT_PERSONA_JUDGMENT_SETTINGS, chimeThreshold: 0.9 },
  judgmentConfigOverrides: { chimeThreshold: 0.9 },
};

describe('parseAliases', () => {
  it('splits at commas and enumeration commas, and keeps the spaces of a name', () => {
    expect(parseAliases(' 圆圆, 小圆，圆、Round  Yuan ,')).toEqual([
      '圆圆',
      '小圆',
      '圆',
      'Round  Yuan',
    ]);
    expect(parseAliases(' ')).toEqual([]);
  });
});

describe('personaPatch', () => {
  it('is empty when nothing differs, also after an edit was typed back', () => {
    expect(personaPatch(STORED, {})).toEqual({});
    expect(
      personaPatch(STORED, {
        name: '小圆 ',
        aliases: '圆圆，',
        systemPrompt: STORED.systemPrompt,
        capabilities: { memoryEnabled: STORED.capabilities.memoryEnabled },
        stickerPacks: { gone: false },
        judgment: { chimeThreshold: 0.9 },
        memory: {},
      }),
    ).toEqual({});
  });

  it('sends only the changed fields and switches', () => {
    const memoryEnabled = !STORED.capabilities.memoryEnabled;
    expect(
      personaPatch(STORED, {
        name: '新圆',
        aliases: '',
        capabilities: { memoryEnabled, wakeupEnabled: STORED.capabilities.wakeupEnabled },
        stickerPacks: { pack: true },
      }),
    ).toEqual({
      name: '新圆',
      aliases: [],
      capabilities: { memoryEnabled },
      stickerPackIds: ['pack'],
    });
  });

  it('keeps the packs that were switched elsewhere', () => {
    const base = { ...STORED, stickerPackIds: ['a', 'c'] };
    expect(personaPatch(base, { stickerPacks: { b: true, c: true } })).toEqual({
      stickerPackIds: ['a', 'c', 'b'],
    });
    expect(personaPatch(base, { stickerPacks: { a: true, b: false } })).toEqual({});
    expect(personaPatch(base, { stickerPacks: { b: true } }, ['a', 'c'])).toEqual({});
  });

  it('removes a stored parameter, and sends no removal of one that is not stored', () => {
    expect(
      personaPatch(STORED, { judgment: { chimeThreshold: null, wakeThreshold: null } }),
    ).toEqual({ judgmentConfig: { chimeThreshold: null } });
  });

  it('starts a new persona from the default switches', () => {
    expect(newPersona(DEFAULTS).capabilities).toEqual(DEFAULT_PERSONA_CAPABILITIES);
    expect(personaPatch(newPersona(DEFAULTS), { name: '小圆' })).toEqual({ name: '小圆' });
  });
});

describe('restartsChats', () => {
  const restarts = (edits: PersonaEdits, base = STORED) =>
    restartsChats(base, personaPatch(base, edits));

  it('is so when the system prompt changes', () => {
    expect(restarts({ systemPrompt: '你是新圆。' })).toBe(true);
    expect(restarts({ background: '猫耳少女。' })).toBe(true);
    expect(restarts({ stickerPacks: { pack: true } })).toBe(true);
    expect(restarts({ capabilities: { memoryEnabled: false } })).toBe(true);
    expect(restarts({ capabilities: { habitRepeats: 0 } })).toBe(true);
    const shown = { ...STORED, capabilities: { ...STORED.capabilities, hideModelName: false } };
    expect(restarts({ capabilities: { hideModelName: true } }, shown)).toBe(true);
  });

  it('is not so for what is read anew each time', () => {
    expect(restarts({})).toBe(false);
    expect(restarts({ systemPrompt: `${STORED.systemPrompt}\n` })).toBe(false);
    expect(restarts({ judgment: { chimeThreshold: 0.5 }, judgmentRules: '新的' })).toBe(false);
    expect(restarts({ memory: { maxEntriesPerNotebook: 100 } })).toBe(false);
    expect(restarts({ capabilities: { allowUnsend: false, habitRepeats: 6 } })).toBe(false);
    expect(restarts({ capabilities: { workspace: 'off', bilibiliEnabled: false } })).toBe(false);
  });

  it('counts the names only while they stand in for an empty prompt', () => {
    expect(restarts({ name: '新圆', aliases: '' })).toBe(false);
    expect(restarts({ name: '新圆' }, { ...STORED, systemPrompt: ' ' })).toBe(true);
  });
});
