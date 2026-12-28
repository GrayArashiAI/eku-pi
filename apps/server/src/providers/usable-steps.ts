import type { ModelRole } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { AlertSink } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { providerModels } from '../db/schema.js';
import type { ProviderModelRow } from '../pi/provider-registration.js';
import { type ResolvedStep, stepLabel } from './key-pool.js';

export interface UsableStep extends ResolvedStep {
  model: ProviderModelRow;
}

/**
 * Drops steps whose model row is missing, deprecated or rejected by `accepts`. `alerted` keeps one
 * alert per owner of the set (a runtime, the decision client) and step, because this runs on every
 * turn and every judgment request.
 */
export function filterUsableSteps(input: {
  handle: DatabaseHandle;
  /** null: the steps are another role's, which alerts about them itself. */
  alerts: AlertSink | null;
  role: ModelRole;
  resolved: readonly ResolvedStep[];
  now: number;
  alerted: Set<string>;
  /** Reject reason for a present, non-deprecated row, or null when the role can use it. */
  accepts: (row: ProviderModelRow, step: ResolvedStep) => string | null;
}): UsableStep[] {
  const usable: UsableStep[] = [];
  for (const step of input.resolved) {
    const row = input.handle.db
      .select()
      .from(providerModels)
      .where(
        and(
          eq(providerModels.providerId, step.provider.id),
          eq(providerModels.modelId, step.step.modelId),
        ),
      )
      .get();
    const reason = !row
      ? 'missing'
      : row.deprecatedAt !== null
        ? 'deprecated'
        : input.accepts(row, step);
    if (row && reason === null) {
      usable.push({ ...step, model: row });
      continue;
    }
    const key = `${input.role}/${stepLabel(step)}/${reason}`;
    if (input.alerted.has(key)) continue;
    input.alerted.add(key);
    input.alerts?.record({
      code: 'MODEL_STEP_UNUSABLE',
      severity: 'warn',
      source: `provider:${step.provider.id}`,
      title: `模型 ${step.step.modelId} 无法用于 ${input.role}`,
      detail: {
        role: input.role,
        providerId: step.provider.id,
        modelId: step.step.modelId,
        reason,
      },
      now: input.now,
    });
  }
  return usable;
}
