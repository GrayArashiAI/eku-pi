import {
  createModelGroupSchema,
  modelGroupRoleModesSchema,
  modelRoleSchema,
  parseModelGroupOptions,
  updateModelGroupSchema,
} from '@eku-pi/shared';
import { count, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { entities, modelGroups } from '../db/schema.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import { currentStepIndex, readRoleSteps, resetRolePositions } from '../providers/role-chain.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { readJson } from './http.js';

/** A change names only the roles it is about; the others stay. */
function withRoles(storedJson: string, changed: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(storedJson), ...changed });
}

interface ModelGroupRouteDeps {
  handle: DatabaseHandle;
  sessionManager: EntitySessionManager;
  clock: Clock;
}

/** The 模型组合 page. */
export function registerModelGroupRoutes(app: Hono, deps: ModelGroupRouteDeps): void {
  const { clock } = deps;

  app.get('/api/model-groups', (c) => {
    const rows = deps.handle.db.select().from(modelGroups).all();
    return c.json({
      modelGroups: rows.map(({ rolesJson, roleModesJson, optionsJson, ...r }) => {
        const roleModes = modelGroupRoleModesSchema.parse(JSON.parse(roleModesJson));
        return {
          ...r,
          roles: JSON.parse(rolesJson),
          roleModes,
          options: parseModelGroupOptions(optionsJson),
          // Where each rotating role is now, as an index into its steps.
          currentSteps: Object.fromEntries(
            modelRoleSchema.options
              .filter((role) => roleModes[role] === 'rotate')
              .map((role) => [
                role,
                currentStepIndex(deps.handle, readRoleSteps(deps.handle, r.id, role)),
              ]),
          ),
        };
      }),
    });
  });

  app.post('/api/model-groups', async (c) => {
    const body = createModelGroupSchema.parse(await readJson(c));
    const now = clock.now();
    const id = newId('mg');
    deps.handle.db
      .insert(modelGroups)
      .values({
        id,
        name: body.name,
        description: body.description,
        rolesJson: JSON.stringify(body.roles),
        roleModesJson: JSON.stringify(body.roleModes),
        optionsJson: JSON.stringify(body.options),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return c.json({ id }, 201);
  });

  app.patch('/api/model-groups/:id', async (c) => {
    const id = c.req.param('id');
    // Before the row is read: another request can change it while the body still arrives.
    const body = updateModelGroupSchema.parse(await readJson(c));
    const existing = deps.handle.db
      .select({
        rolesJson: modelGroups.rolesJson,
        roleModesJson: modelGroups.roleModesJson,
        optionsJson: modelGroups.optionsJson,
      })
      .from(modelGroups)
      .where(eq(modelGroups.id, id))
      .get();
    if (!existing) return c.json({ error: '模型组合不存在' }, 404);
    // A role whose owner just saved its steps starts from the first one of them.
    if (body.roles !== undefined || body.roleModes !== undefined) {
      resetRolePositions(deps.handle, id);
    }
    deps.handle.db
      .update(modelGroups)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.roles !== undefined
          ? { rolesJson: withRoles(existing.rolesJson, body.roles) }
          : {}),
        ...(body.roleModes !== undefined
          ? { roleModesJson: withRoles(existing.roleModesJson, body.roleModes) }
          : {}),
        ...(body.options !== undefined
          ? {
              optionsJson: JSON.stringify({
                ...parseModelGroupOptions(existing.optionsJson),
                ...body.options,
              }),
            }
          : {}),
        updatedAt: clock.now(),
      })
      .where(eq(modelGroups.id, id))
      .run();
    deps.sessionManager.invalidate({ kind: 'modelGroup', modelGroupId: id });
    return c.json({ ok: true });
  });

  app.delete('/api/model-groups/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: modelGroups.id })
      .from(modelGroups)
      .where(eq(modelGroups.id, id))
      .get();
    if (!existing) return c.json({ error: '模型组合不存在' }, 404);
    const chats =
      deps.handle.db
        .select({ n: count() })
        .from(entities)
        .where(eq(entities.modelGroupId, id))
        .get()?.n ?? 0;
    if (chats > 0) {
      throw new HttpError(409, `还有 ${chats} 个对话接入在使用这个组合，请先给它们换成别的组合`);
    }
    deps.handle.db.delete(modelGroups).where(eq(modelGroups.id, id)).run();
    deps.sessionManager.invalidate({ kind: 'modelGroup', modelGroupId: id });
    return c.json({ ok: true });
  });
}
