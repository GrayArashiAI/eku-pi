import { DEFAULT_PERSONA_CAPABILITIES } from '@eku-pi/shared';
import type { PersonaRow, PersonasResponse } from '../../api/responses.js';
import { type JudgmentEdits, judgmentPatch } from './judgment-fields.js';
import { type MemoryConfigPatch, type MemoryEdits, memoryPatch } from './persona-memory.js';

export type Capabilities = PersonaRow['capabilities'];

/** What the editor starts from: a stored persona, or the defaults of a new one. */
export type PersonaBase = Omit<PersonaRow, 'id'>;

/** Only what the owner touched, so everything else keeps following the stored persona. */
export interface PersonaEdits {
  name?: string;
  /** As typed; `parseAliases` reads it. */
  aliases?: string;
  systemPrompt?: string;
  background?: string;
  judgmentRules?: string;
  capabilities?: Partial<Capabilities>;
  /** The packs switched, by id; 表情包 edits the same links, so the rest is not repeated here. */
  stickerPacks?: Record<string, boolean>;
  judgment?: JudgmentEdits;
  memory?: MemoryEdits;
}

/** The body of a PATCH, or of a POST once it has a name. */
export interface PersonaPatch {
  name?: string;
  aliases?: string[];
  systemPrompt?: string;
  background?: string;
  judgmentRules?: string;
  capabilities?: Partial<Capabilities>;
  stickerPackIds?: string[];
  judgmentConfig?: JudgmentEdits;
  memoryConfig?: MemoryConfigPatch;
}

export function newPersona(
  defaults: Pick<PersonasResponse, 'defaultJudgmentConfig' | 'defaultMemoryConfig'>,
): PersonaBase {
  return {
    name: '',
    aliases: [],
    systemPrompt: '',
    background: '',
    judgmentRules: '',
    capabilities: DEFAULT_PERSONA_CAPABILITIES,
    judgmentConfig: defaults.defaultJudgmentConfig,
    judgmentConfigOverrides: {},
    memoryConfig: defaults.defaultMemoryConfig,
    memoryConfigOverrides: {},
    stickerPackIds: [],
  };
}

/** The names between commas; one may have spaces in it. */
export function parseAliases(text: string): string[] {
  return text
    .split(/[,，、\n]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

/** The packs once the switched ones are applied. `known` leaves out packs that no longer exist. */
export function packIdsAfter(
  ids: readonly string[],
  switched: Record<string, boolean> = {},
  known?: readonly string[],
): string[] {
  const added = Object.keys(switched).filter(
    (id) => switched[id] && !ids.includes(id) && (known?.includes(id) ?? true),
  );
  return [...ids.filter((id) => switched[id] !== false), ...added];
}

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What saving the edits would send: only what differs from the persona. */
export function personaPatch(
  base: PersonaBase,
  edits: PersonaEdits,
  knownPackIds?: readonly string[],
): PersonaPatch {
  const patch: PersonaPatch = {};
  const put = <K extends keyof PersonaPatch>(
    key: K,
    value: PersonaPatch[K],
    current: PersonaPatch[K],
  ) => {
    if (value !== undefined && !isSame(value, current)) patch[key] = value;
  };
  put('name', edits.name?.trim(), base.name);
  put(
    'aliases',
    edits.aliases === undefined ? undefined : parseAliases(edits.aliases),
    base.aliases,
  );
  put('systemPrompt', edits.systemPrompt, base.systemPrompt);
  put('background', edits.background, base.background);
  put('judgmentRules', edits.judgmentRules, base.judgmentRules);
  put(
    'stickerPackIds',
    packIdsAfter(base.stickerPackIds, edits.stickerPacks, knownPackIds),
    base.stickerPackIds,
  );

  const capabilities = Object.fromEntries(
    Object.entries(edits.capabilities ?? {}).filter(
      ([key, value]) => !isSame(value, base.capabilities[key as keyof Capabilities]),
    ),
  );
  const judgment = judgmentPatch(
    edits.judgment ?? {},
    base.judgmentConfig,
    base.judgmentConfigOverrides,
  );
  const memory = memoryPatch(edits.memory ?? {}, base.memoryConfig, base.memoryConfigOverrides);
  put('capabilities', capabilities, {});
  put('judgmentConfig', judgment, {});
  put('memoryConfig', memory, {});
  return patch;
}

/** What of the switches the system prompt tells. */
const toldOf = (c: Capabilities) => [c.memoryEnabled, c.habitRepeats > 0, c.habitLongChars > 0];

/**
 * Whether saving changes the system prompt, after which every chat of the character starts over
 * with its recent messages only.
 */
export function restartsChats(base: PersonaBase, patch: PersonaPatch): boolean {
  const {
    capabilities = {},
    systemPrompt = base.systemPrompt,
    background = base.background,
  } = patch;
  const isPromptEmpty = systemPrompt.trim() === '';
  return (
    systemPrompt.trim() !== base.systemPrompt.trim() ||
    background.trim() !== base.background.trim() ||
    // The names stand in for an empty prompt only.
    (isPromptEmpty && (patch.name !== undefined || patch.aliases !== undefined)) ||
    patch.stickerPackIds !== undefined ||
    // Without it, pi's own line about the model is there or not and does not count as a change.
    capabilities.hideModelName === true ||
    !isSame(toldOf(base.capabilities), toldOf({ ...base.capabilities, ...capabilities }))
  );
}

/** The draft of the persona that is not created yet. */
export const NEW_PERSONA = 'new';

/** Unsaved edits by persona, kept while the owner looks at another page. */
const drafts = new Map<string, PersonaEdits>();

const warnBeforeLeaving = (e: BeforeUnloadEvent) => e.preventDefault();

export function draftOf(key: string): PersonaEdits | undefined {
  return drafts.get(key);
}

export function keepDraft(key: string, edits: PersonaEdits | null): void {
  if (edits === null) drafts.delete(key);
  else drafts.set(key, edits);
  watchLeaving();
}

/** Drops the drafts of personas that no longer exist. */
export function pruneDrafts(ids: readonly string[]): void {
  for (const key of drafts.keys()) {
    if (key !== NEW_PERSONA && !ids.includes(key)) drafts.delete(key);
  }
  watchLeaving();
}

export function hasDrafts(): boolean {
  return drafts.size > 0;
}

export function dropDrafts(): void {
  drafts.clear();
  watchLeaving();
}

function watchLeaving(): void {
  if (drafts.size > 0) window.addEventListener('beforeunload', warnBeforeLeaving);
  else window.removeEventListener('beforeunload', warnBeforeLeaving);
}
