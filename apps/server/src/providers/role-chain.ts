import {
  type ModelFallbackMode,
  type ModelFallbackStep,
  type ModelGroupOptions,
  type ModelRole,
  modelGroupRoleModesSchema,
  modelGroupRolesSchema,
  parseModelGroupOptions,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { modelGroups, modelRolePositions } from '../db/schema.js';
import type { Clock } from '../util/clock.js';

/** Told how the steps of one call went, so the role's later calls start on the right one. */
export interface RoleRotation {
  /** The step failed: the role moves on to the one after it, unless it has already left it. */
  failed(step: ModelFallbackStep): void;
  /** The step answered: the role stays on it. */
  answered(step: ModelFallbackStep): void;
}

export interface RoleChain {
  /** Every configured step, in the order one call tries them. */
  steps: readonly ModelFallbackStep[];
  /** null in fallback mode, where every call starts from the first step. */
  rotation: RoleRotation | null;
}

/** A role as the owner configured it. */
export interface RoleStepList {
  modelGroupId: string;
  role: ModelRole;
  mode: ModelFallbackMode;
  steps: readonly ModelFallbackStep[];
}

type Db = Pick<DatabaseHandle, 'db'>;

export function readGroupOptions(handle: Db, modelGroupId: string): ModelGroupOptions {
  const group = handle.db
    .select({ optionsJson: modelGroups.optionsJson })
    .from(modelGroups)
    .where(eq(modelGroups.id, modelGroupId))
    .get();
  if (!group) throw new Error(`Model group ${modelGroupId} not found`);
  return parseModelGroupOptions(group.optionsJson);
}

export function readRoleSteps(handle: Db, modelGroupId: string, role: ModelRole): RoleStepList {
  const group = handle.db
    .select({ rolesJson: modelGroups.rolesJson, roleModesJson: modelGroups.roleModesJson })
    .from(modelGroups)
    .where(eq(modelGroups.id, modelGroupId))
    .get();
  if (!group) throw new Error(`Model group ${modelGroupId} not found`);
  return {
    modelGroupId,
    role,
    mode: modelGroupRoleModesSchema.parse(JSON.parse(group.roleModesJson))[role] ?? 'fallback',
    steps: modelGroupRolesSchema.parse(JSON.parse(group.rolesJson))[role] ?? [],
  };
}

/**
 * The index of the step a role in rotate mode is on. The stored step is compared whole: once the
 * owner changed or removed it, the role starts from the first one again.
 */
export function currentStepIndex(handle: Db, list: RoleStepList): number {
  const row = handle.db
    .select({ stepJson: modelRolePositions.stepJson })
    .from(modelRolePositions)
    .where(
      and(
        eq(modelRolePositions.modelGroupId, list.modelGroupId),
        eq(modelRolePositions.role, list.role),
      ),
    )
    .get();
  if (!row) return 0;
  return Math.max(
    0,
    list.steps.findIndex((s) => stepKey(s) === row.stepJson),
  );
}

/** The order for one call of the role, and in rotate mode the port that takes its outcomes. */
export function roleChain(handle: Db, clock: Clock, list: RoleStepList): RoleChain {
  const { steps } = list;
  if (list.mode === 'fallback' || steps.length < 2) return { steps, rotation: null };
  const startIndex = currentStepIndex(handle, list);
  const start = steps[startIndex];
  const moveTo = (index: number) => {
    const step = steps[index % steps.length];
    if (!step) throw new Error(`Role ${list.role} has no step ${index}`);
    const position = { stepJson: stepKey(step), updatedAt: clock.now() };
    handle.db
      .insert(modelRolePositions)
      .values({ modelGroupId: list.modelGroupId, role: list.role, ...position })
      .onConflictDoUpdate({
        target: [modelRolePositions.modelGroupId, modelRolePositions.role],
        set: position,
      })
      .run();
  };
  const indexOf = (step: ModelFallbackStep) => {
    const index = steps.indexOf(step);
    if (index < 0) throw new Error(`Step ${step.providerId}/${step.modelId} is not in the chain`);
    return index;
  };
  return {
    steps: [...steps.slice(startIndex), ...steps.slice(0, startIndex)],
    rotation: {
      failed: (step) => {
        const index = indexOf(step);
        if (index === currentStepIndex(handle, list)) moveTo(index + 1);
      },
      // An answer from the step the call started on moves nothing: another call may have seen
      // that step fail in the meantime.
      answered: (step) => {
        if (step !== start) moveTo(indexOf(step));
      },
    },
  };
}

export function loadRoleChain(
  handle: Db,
  clock: Clock,
  modelGroupId: string,
  role: ModelRole,
): RoleChain {
  return roleChain(handle, clock, readRoleSteps(handle, modelGroupId, role));
}

/** Every rotating role of the group starts from its first step again. */
export function resetRolePositions(handle: Db, modelGroupId: string): void {
  handle.db
    .delete(modelRolePositions)
    .where(eq(modelRolePositions.modelGroupId, modelGroupId))
    .run();
}

/** Written from one list of keys, so the order of a stored step's fields does not matter. */
function stepKey(step: ModelFallbackStep): string {
  return JSON.stringify([
    step.providerId,
    step.modelId,
    step.thinkingLevel ?? null,
    step.visionMode ?? null,
    ...(step.temperature === undefined ? [] : [step.temperature]),
  ]);
}
