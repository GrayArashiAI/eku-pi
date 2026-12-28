import {
  createPersonaSchema,
  DEFAULT_PERSONA_JUDGMENT_SETTINGS,
  DEFAULT_PERSONA_MEMORY_SETTINGS,
  judgmentSettingsOf,
  memorySettingsOf,
  parsePersonaAliases,
  parsePersonaCapabilities,
  parsePersonaJudgmentConfig,
  storedJudgmentSettings,
  storedMemorySettings,
  storedPersonaCapabilities,
  updatePersonaSchema,
} from '@eku-pi/shared';
import { and, count, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { DatabaseHandle } from '../db/database.js';
import { insertPersona, personaConfigColumns } from '../db/new-persona.js';
import { entities, memories, personaStickerPacks, personas } from '../db/schema.js';
import type { MemoryService } from '../memory/service.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { readJson } from './http.js';
import { requireStickerPacks } from './sticker-rules.js';

interface PersonaRouteDeps {
  handle: DatabaseHandle;
  sessionManager: EntitySessionManager;
  memory: MemoryService;
  clock: Clock;
}

/** The 角色设定 page. */
export function registerPersonaRoutes(app: Hono, deps: PersonaRouteDeps): void {
  const { clock } = deps;

  // The JSON columns hold only the fields the owner set; readers merge them over the defaults,
  // so a default changed later applies to every persona that never overrode it.
  app.get('/api/personas', (c) => {
    const rows = deps.handle.db.select().from(personas).all();
    const links = deps.handle.db.select().from(personaStickerPacks).all();
    return c.json({
      // What a new persona starts from, so an editor shows real values before anything is set.
      defaultJudgmentConfig: DEFAULT_PERSONA_JUDGMENT_SETTINGS,
      defaultMemoryConfig: DEFAULT_PERSONA_MEMORY_SETTINGS,
      personas: rows.map(
        ({ aliasesJson, capabilitiesJson, judgmentConfigJson, memoryConfigJson, ...p }) => ({
          ...p,
          aliases: parsePersonaAliases(aliasesJson),
          capabilities: parsePersonaCapabilities(capabilitiesJson),
          judgmentConfig: judgmentSettingsOf(judgmentConfigJson),
          // The fields the owner set, so an editor can tell an override from a default and
          // offer to remove it.
          judgmentConfigOverrides: storedJudgmentSettings(judgmentConfigJson),
          memoryConfig: memorySettingsOf(memoryConfigJson),
          memoryConfigOverrides: storedMemorySettings(memoryConfigJson),
          stickerPackIds: links
            .filter((l) => l.personaId === p.id)
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((l) => l.packId),
        }),
      ),
    });
  });

  app.post('/api/personas', async (c) => {
    const body = createPersonaSchema.parse(await readJson(c));
    const columns = personaConfigColumns({
      capabilities: body.capabilities ?? {},
      judgmentConfig: body.judgmentConfig ?? {},
      memoryConfig: body.memoryConfig ?? {},
    });
    const packIds = body.stickerPackIds ?? [];
    requireStickerPacks(deps.handle, packIds);
    const id = insertPersona(
      deps.handle,
      {
        name: body.name,
        aliases: body.aliases,
        systemPrompt: body.systemPrompt,
        background: body.background,
        judgmentRules: body.judgmentRules,
        ...columns,
        stickerPackIds: packIds,
      },
      clock.now(),
    );
    return c.json({ id }, 201);
  });

  app.patch('/api/personas/:id', async (c) => {
    const id = c.req.param('id');
    const body = updatePersonaSchema.parse(await readJson(c));
    const existing = deps.handle.db.select().from(personas).where(eq(personas.id, id)).get();
    if (!existing) return c.json({ error: '角色不存在' }, 404);

    let capabilitiesJson: string | undefined;
    if (body.capabilities !== undefined) {
      const stored = storedPersonaCapabilities(existing.capabilitiesJson);
      capabilitiesJson = JSON.stringify({ ...stored, ...body.capabilities });
    }
    let judgmentConfigJson: string | undefined;
    if (body.judgmentConfig !== undefined) {
      const next: Record<string, number> = storedJudgmentSettings(existing.judgmentConfigJson);
      // null removes the override, so the field follows the default again.
      for (const [field, value] of Object.entries(body.judgmentConfig)) {
        if (value === null) delete next[field];
        else if (value !== undefined) next[field] = value;
      }
      judgmentConfigJson = JSON.stringify(next);
      parsePersonaJudgmentConfig(judgmentConfigJson);
    }
    let memoryConfigJson: string | undefined;
    if (body.memoryConfig !== undefined) {
      const { forgetAfterDays: storedDays, ...stored } = storedMemorySettings(
        existing.memoryConfigJson,
      );
      const { forgetAfterDays: daysPatch, ...fieldPatch } = body.memoryConfig;
      const next: Record<string, unknown> = { ...stored };
      const days: Record<string, number> = { ...storedDays };
      // null removes the override, so the field follows the default again; the days per category.
      for (const [field, value] of Object.entries(fieldPatch)) {
        if (value === null) delete next[field];
        else if (value !== undefined) next[field] = value;
      }
      for (const [category, value] of Object.entries(daysPatch ?? {})) {
        if (value === null) delete days[category];
        else if (value !== undefined) days[category] = value;
      }
      if (Object.keys(days).length > 0) next.forgetAfterDays = days;
      memoryConfigJson = JSON.stringify(next);
    }
    if (body.stickerPackIds !== undefined) requireStickerPacks(deps.handle, body.stickerPackIds);

    deps.handle.db.transaction(() => {
      deps.handle.db
        .update(personas)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.aliases !== undefined ? { aliasesJson: JSON.stringify(body.aliases) } : {}),
          ...(body.systemPrompt !== undefined ? { systemPrompt: body.systemPrompt } : {}),
          ...(body.background !== undefined ? { background: body.background } : {}),
          ...(body.judgmentRules !== undefined ? { judgmentRules: body.judgmentRules } : {}),
          ...(capabilitiesJson !== undefined ? { capabilitiesJson } : {}),
          ...(judgmentConfigJson !== undefined ? { judgmentConfigJson } : {}),
          ...(memoryConfigJson !== undefined ? { memoryConfigJson } : {}),
          updatedAt: clock.now(),
        })
        .where(eq(personas.id, id))
        .run();

      if (body.stickerPackIds !== undefined) {
        deps.handle.db
          .delete(personaStickerPacks)
          .where(eq(personaStickerPacks.personaId, id))
          .run();
        body.stickerPackIds.forEach((packId, i) => {
          deps.handle.db
            .insert(personaStickerPacks)
            .values({ personaId: id, packId, sortOrder: i })
            .run();
        });
      }
    });
    if (capabilitiesJson !== undefined) {
      const memoryIn = (json: string) => parsePersonaCapabilities(json).memoryEnabled;
      const enabled = memoryIn(capabilitiesJson);
      if (enabled !== memoryIn(existing.capabilitiesJson)) deps.memory.memorySwitched(id, enabled);
    }
    // Every judgment and every memory step reads its own part of the row; a loaded session holds
    // only the others.
    const { judgmentRules, judgmentConfig, memoryConfig, ...inSession } = body;
    if (Object.keys(inSession).length > 0) {
      deps.sessionManager.invalidate({ kind: 'persona', personaId: id });
    }
    return c.json({ ok: true });
  });

  app.delete('/api/personas/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: personas.id })
      .from(personas)
      .where(eq(personas.id, id))
      .get();
    if (!existing) return c.json({ error: '角色不存在' }, 404);
    const usedByEntities =
      deps.handle.db.select({ n: count() }).from(entities).where(eq(entities.personaId, id)).get()
        ?.n ?? 0;
    const usedByMemories =
      deps.handle.db
        .select({ n: count() })
        .from(memories)
        .where(and(eq(memories.personaId, id), eq(memories.status, 'active')))
        .get()?.n ?? 0;
    if (usedByEntities > 0 || usedByMemories > 0) {
      throw new HttpError(
        409,
        usedByEntities > 0
          ? `该角色仍被 ${usedByEntities} 个对话接入使用，请先改用其他角色或删除这些接入`
          : `该角色还有 ${usedByMemories} 条记忆，删除会丢失这些记忆，因此不能删除`,
      );
    }
    // Entries that were forgotten, merged or deleted go with the character.
    deps.handle.db.transaction((tx) => {
      tx.delete(memories).where(eq(memories.personaId, id)).run();
      tx.delete(personas).where(eq(personas.id, id)).run();
    });
    return c.json({ ok: true });
  });
}
