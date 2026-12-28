import { modelGroupRolesSchema } from '@eku-pi/shared';
import type { DatabaseHandle } from '../db/database.js';
import { modelGroups } from '../db/schema.js';
import type { EntitySessionManager } from './session-manager.js';

/**
 * Rebuilds the runtimes that registered the provider, plus every runtime whose model group names
 * it: a provider that was unusable when the runtime was built is not among its dependencies yet.
 */
export function invalidateProvider(
  handle: DatabaseHandle,
  sessionManager: Pick<EntitySessionManager, 'invalidate'>,
  providerId: string,
): void {
  sessionManager.invalidate({ kind: 'provider', providerId });
  for (const group of handle.db.select().from(modelGroups).all()) {
    const roles = modelGroupRolesSchema.parse(JSON.parse(group.rolesJson));
    const named = Object.values(roles).some((steps) =>
      steps.some((s) => s.providerId === providerId),
    );
    if (named) sessionManager.invalidate({ kind: 'modelGroup', modelGroupId: group.id });
  }
}
