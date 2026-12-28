import { z } from 'zod';
import {
  personaCapabilitiesInputSchema,
  personaJudgmentConfigSchema,
  personaMemoryConfigSchema,
} from './api.js';

/**
 * A persona file. The three config objects hold the persona's stored overrides, not merged
 * values, so a default changed later applies to an imported persona as it does to the original,
 * and an export of the import is byte-identical to the file. The limits are those of a new
 * persona.
 */
export const personaExportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('eku-pi.persona'),
  name: z.string().min(1).max(120),
  aliases: z.array(z.string().min(1).max(64)),
  systemPrompt: z.string(),
  background: z.string(),
  judgmentRules: z.string().max(2000),
  capabilities: personaCapabilitiesInputSchema,
  judgmentConfig: personaJudgmentConfigSchema,
  memoryConfig: personaMemoryConfigSchema,
});
export type PersonaExportDto = z.infer<typeof personaExportSchema>;

const md5Hex = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * pack.json of a sticker-pack zip. Each picture is stored once as stickers/{md5}.{ext}, named by
 * the MD5 that is its content id; stickers may share one. Packs travel without their persona
 * links, since pack ids are local.
 */
export const stickerPackManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('eku-pi.sticker-pack'),
  name: z.string().min(1).max(120),
  description: z.string().max(1000),
  stickers: z.array(
    z.strictObject({
      shortCode: z.string().min(1).max(64),
      file: z.string().regex(/^stickers\/[0-9a-f]{32}\.(png|jpg|gif|webp)$/),
      md5: md5Hex,
      description: z.string().min(1).max(1000),
    }),
  ),
});
export type StickerPackExportDto = z.infer<typeof stickerPackManifestSchema>;
