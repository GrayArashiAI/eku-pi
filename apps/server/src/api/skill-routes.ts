import { addSkillsSchema, previewSkillsSchema, updateSkillSchema } from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { SkillLibrary } from '../skills/library.js';
import { readJson } from './http.js';

export interface SkillRouteDeps {
  skills: SkillLibrary;
  sessionManager: Pick<EntitySessionManager, 'invalidate'>;
}

/** The Skill page. */
export function registerSkillRoutes<E extends Env>(
  app: Hono<E>,
  { skills, sessionManager }: SkillRouteDeps,
): void {
  /** The system prompt lists the skills, so a change starts new sessions. */
  const invalidate = (personaIds: readonly string[]) => {
    for (const personaId of personaIds) sessionManager.invalidate({ kind: 'persona', personaId });
  };

  app.get('/api/skills', (c) => c.json(skills.list()));

  app.get('/api/skills/:id/content', async (c) => c.json(await skills.content(c.req.param('id'))));

  app.post('/api/skills/preview', async (c) => {
    const { url } = previewSkillsSchema.parse(await readJson(c));
    return c.json(await skills.preview(url));
  });

  app.post('/api/skills', async (c) => {
    const body = addSkillsSchema.parse(await readJson(c));
    const added = await skills.add(body);
    invalidate(body.personaIds);
    return c.json({ added }, 201);
  });

  app.patch('/api/skills/:id', async (c) => {
    const { personaIds } = updateSkillSchema.parse(await readJson(c));
    invalidate(skills.setPersonas(c.req.param('id'), personaIds));
    return c.json({ ok: true });
  });

  app.post('/api/skills/:id/update', async (c) => {
    const result = await skills.update(c.req.param('id'));
    if (result.updated) invalidate(result.skill.personaIds);
    return c.json(result);
  });

  app.delete('/api/skills/:id', async (c) => {
    invalidate(await skills.remove(c.req.param('id')));
    return c.json({ ok: true });
  });
}
