import {
  type PersonaExportDto,
  parsePersonaAliases,
  personaExportSchema,
  storedJudgmentSettings,
  storedMemorySettings,
  storedPersonaCapabilities,
} from '@eku-pi/shared';
import { z } from 'zod';
import type { personas } from '../db/schema.js';
import { HttpError, requireNoSurroundingSpace } from '../util/http-error.js';

type PersonaRow = typeof personas.$inferSelect;

const PERSONA_FILE_KIND = 'eku-pi.persona';

/** Read before the strict parse, so another program's file or a later version gets a plain answer. */
const personaFileHeaderSchema = z.looseObject({
  schemaVersion: z.literal(1),
  kind: z.literal(PERSONA_FILE_KIND),
});

/**
 * Text of an exported file: two-space indent and a final newline. The schemas give keys in their
 * own order, so exporting an imported file gives the same bytes.
 */
export function jsonFileText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * The persona as a file: its stored overrides, read as every reader of the row reads them. A
 * stored value that fails is corruption, so it is a server error, not a refusal.
 */
export function exportPersona(row: PersonaRow): PersonaExportDto {
  const parsed = personaExportSchema.safeParse({
    schemaVersion: 1,
    kind: PERSONA_FILE_KIND,
    name: row.name,
    aliases: parsePersonaAliases(row.aliasesJson),
    systemPrompt: row.systemPrompt,
    background: row.background,
    judgmentRules: row.judgmentRules,
    capabilities: storedPersonaCapabilities(row.capabilitiesJson),
    judgmentConfig: storedJudgmentSettings(row.judgmentConfigJson),
    memoryConfig: storedMemorySettings(row.memoryConfigJson),
  });
  if (!parsed.success) {
    throw new Error(`Persona ${row.id} holds values its export refuses: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * An uploaded persona file, held to a new persona's limits. Stored text is never trimmed, so a
 * name or alias with surrounding whitespace is refused.
 */
export function parsePersonaFile(body: unknown): PersonaExportDto {
  if (!personaFileHeaderSchema.safeParse(body).success) {
    throw new HttpError(400, '文件不是 Eku π 角色导出文件，或版本不受支持');
  }
  const persona = personaExportSchema.parse(body);
  requireNoSurroundingSpace(persona.name, '角色名称');
  for (const alias of persona.aliases) requireNoSurroundingSpace(alias, '别名');
  return persona;
}
