import {
  type MemoryTuning,
  type PersonaMemoryConfig,
  parsePersonaCapabilities,
  parsePersonaMemoryConfig,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { personas } from '../db/schema.js';

/** The memory settings of the personas, read when they are needed. */
export class MemoryPersonas {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly tuning?: MemoryTuning,
  ) {}

  name(personaId: string): string {
    return this.row(personaId).name;
  }

  isEnabled(personaId: string): boolean {
    return parsePersonaCapabilities(this.row(personaId).capabilitiesJson).memoryEnabled;
  }

  config(personaId: string): PersonaMemoryConfig {
    return parsePersonaMemoryConfig(this.row(personaId).memoryConfigJson, this.tuning);
  }

  private row(personaId: string) {
    const row = this.handle.db
      .select({
        name: personas.name,
        capabilitiesJson: personas.capabilitiesJson,
        memoryConfigJson: personas.memoryConfigJson,
      })
      .from(personas)
      .where(eq(personas.id, personaId))
      .get();
    if (!row) throw new Error(`Persona ${personaId} not found`);
    return row;
  }
}
