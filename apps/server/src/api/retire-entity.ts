import type { Gateway } from '../gateway/gateway.js';
import type { EntitySessionManager } from '../pi/session-manager.js';

/** Stops the entity's turns and drops its runtime, so nothing runs against a removed row. */
export async function retireEntity(
  deps: { gateway: Gateway; sessionManager: EntitySessionManager },
  entityId: string,
): Promise<void> {
  await deps.gateway.forgetEntity(entityId);
  await deps.sessionManager.disposeEntity(entityId);
}
