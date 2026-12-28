import {
  parsePersonaJudgmentConfig,
  type personaCapabilitiesInputSchema,
  type personaJudgmentConfigSchema,
  type personaMemoryConfigSchema,
} from '@eku-pi/shared';
import type { z } from 'zod';
import type { DatabaseHandle } from './database.js';
import { newId } from './ids.js';
import { personaStickerPacks, personas } from './schema.js';

export interface PersonaConfigOverrides {
  capabilities: z.infer<typeof personaCapabilitiesInputSchema>;
  judgmentConfig: z.infer<typeof personaJudgmentConfigSchema>;
  memoryConfig: z.infer<typeof personaMemoryConfigSchema>;
}

export interface PersonaConfigColumns {
  capabilitiesJson: string;
  judgmentConfigJson: string;
  memoryConfigJson: string;
}

/**
 * The JSON columns of a new persona: only the overrides given, so readers merge them over the
 * defaults. Throws a ZodError when the stored partials are not valid once merged as well.
 */
export function personaConfigColumns(overrides: PersonaConfigOverrides): PersonaConfigColumns {
  const columns = {
    capabilitiesJson: JSON.stringify(overrides.capabilities),
    judgmentConfigJson: JSON.stringify(overrides.judgmentConfig),
    memoryConfigJson: JSON.stringify(overrides.memoryConfig),
  };
  parsePersonaJudgmentConfig(columns.judgmentConfigJson);
  return columns;
}

export interface NewPersona extends PersonaConfigColumns {
  name: string;
  aliases: readonly string[];
  systemPrompt: string;
  background: string;
  judgmentRules: string;
  /** Checked by the caller: they exist and share no sticker code. */
  stickerPackIds: readonly string[];
}

/** Inserts the persona and its sticker-pack links in one transaction; returns its id. */
export function insertPersona(handle: DatabaseHandle, persona: NewPersona, now: number): string {
  const id = newId('per');
  handle.db.transaction(() => {
    handle.db
      .insert(personas)
      .values({
        id,
        name: persona.name,
        aliasesJson: JSON.stringify(persona.aliases),
        systemPrompt: persona.systemPrompt,
        background: persona.background,
        judgmentRules: persona.judgmentRules,
        capabilitiesJson: persona.capabilitiesJson,
        judgmentConfigJson: persona.judgmentConfigJson,
        memoryConfigJson: persona.memoryConfigJson,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    persona.stickerPackIds.forEach((packId, i) => {
      handle.db.insert(personaStickerPacks).values({ personaId: id, packId, sortOrder: i }).run();
    });
  });
  return id;
}
