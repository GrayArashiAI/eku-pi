import {
  DEFAULT_MODEL_GROUP_OPTIONS,
  MAX_TEMPERATURE,
  type ModelFallbackMode,
  type ModelFallbackStep,
  type ModelRole,
  modelFitsRole,
} from '@eku-pi/shared';
import type { ModelGroupRow, ProviderModelRow, ProviderRow } from '../../api/responses.js';

/** The models of a service that can be used for a role, by ID. */
export function roleModels(role: ModelRole, provider: ProviderRow): ProviderModelRow[] {
  return provider.models
    .filter((m) => m.deprecatedAt === null && modelFitsRole(role, provider.kind, m))
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
}

/** The enabled services with a model for a role. */
export function roleProviders(role: ModelRole, providers: readonly ProviderRow[]): ProviderRow[] {
  return providers.filter((p) => p.enabled && roleModels(role, p).length > 0);
}

/** The only model there is to pick; '' when the owner has to choose. */
function onlyModel(role: ModelRole, provider: ProviderRow): string {
  const [only, ...others] = roleModels(role, provider);
  if (!only || others.length > 0 || !fitsUnpicked(role, only)) return '';
  return only.modelId;
}

/** Whether a model nobody picked for the role may get it: for pictures its own setting decides. */
function fitsUnpicked(role: ModelRole, model: ProviderModelRow): boolean {
  return role !== 'media_describe' || model.visionMode !== 'disabled';
}

/**
 * What an added step starts with: the first service with a model that the role does not use yet,
 * or the first one when all are used. null when no service has a model for the role.
 */
export function nextRoleStep(
  role: ModelRole,
  providers: readonly ProviderRow[],
  steps: readonly ModelFallbackStep[],
): Pick<ModelFallbackStep, 'providerId' | 'modelId'> | null {
  const usable = roleProviders(role, providers);
  const unused = (p: ProviderRow) =>
    roleModels(role, p).filter(
      (m) => !steps.some((s) => s.providerId === p.id && s.modelId === m.modelId),
    );
  const provider = usable.find((p) => unused(p).length > 0) ?? usable[0];
  if (!provider) return null;
  return { providerId: provider.id, modelId: onlyModel(role, provider) };
}

/** The model a step gets when its service changes: the same one where the new service has it. */
export function modelAfterProviderChange(
  role: ModelRole,
  provider: ProviderRow,
  modelId: string,
): string {
  const has = roleModels(role, provider).some((m) => m.modelId === modelId);
  return has ? modelId : onlyModel(role, provider);
}

/** What the temperature box says: undefined when it is empty, null when it is no temperature. */
export function parseTemperature(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return value >= 0 && value <= MAX_TEMPERATURE ? value : null;
}

/** The step on another model; the temperature was chosen for the one before. */
export function withModel(
  step: ModelFallbackStep,
  to: Pick<ModelFallbackStep, 'providerId' | 'modelId'>,
): ModelFallbackStep {
  const { temperature, ...rest } = step;
  const kept = to.modelId === step.modelId && temperature !== undefined;
  return { ...rest, ...to, ...(kept ? { temperature } : {}) };
}

export interface StepProblem {
  text: string;
  tone: 'warning' | 'destructive';
}

/** Why a step is skipped when the role runs; null when it can be used. */
export function stepProblem(
  role: ModelRole,
  step: Pick<ModelFallbackStep, 'modelId'>,
  provider: ProviderRow | undefined,
): StepProblem | null {
  if (!provider) return { text: '服务已删除', tone: 'destructive' };
  if (!provider.enabled) return { text: '服务已停用', tone: 'warning' };
  if (provider.secretSource === 'env' && !provider.envConfigured) {
    return { text: '缺少环境变量', tone: 'warning' };
  }
  const model = provider.models.find((m) => m.modelId === step.modelId);
  if (!model) return { text: '服务里没有这个模型', tone: 'warning' };
  if (model.deprecatedAt !== null) return { text: '模型不可用', tone: 'warning' };
  if (!modelFitsRole(role, provider.kind, model)) {
    return { text: '模型不能用于这个用途', tone: 'warning' };
  }
  return null;
}

/** Whether 主对话 does the work of a role without steps, as it has a model that can. */
export function mainStandsIn(
  role: ModelRole,
  { roles }: Pick<ModelGroupRow, 'roles'>,
  providers: readonly ProviderRow[],
): boolean {
  if ((roles[role]?.length ?? 0) > 0) return false;
  return (roles.main ?? []).some((step) => {
    const provider = providers.find((p) => p.id === step.providerId);
    const model = provider?.models.find((m) => m.modelId === step.modelId);
    return model && fitsUnpicked(role, model) && stepProblem(role, step, provider) === null;
  });
}

/** false once the step's model is known to run at its own thinking depth only. */
export function takesThinkingLevel(
  step: Pick<ModelFallbackStep, 'modelId'>,
  provider: ProviderRow | undefined,
): boolean {
  return provider?.models.find((m) => m.modelId === step.modelId)?.supportsThinking ?? true;
}

/** The modes to save, of every role that had one: a single step has nothing to rotate. */
export function savedRoleModes(
  roles: Partial<Record<string, ModelFallbackStep[]>>,
  modes: Partial<Record<string, ModelFallbackMode>>,
): Record<string, ModelFallbackMode> {
  return Object.fromEntries(
    Object.entries(modes).map(([role, mode]) => [
      role,
      mode === 'rotate' && (roles[role]?.length ?? 0) > 1 ? 'rotate' : 'fallback',
    ]),
  );
}

export const ROLE_LABELS: Record<ModelRole, string> = {
  main: '主对话',
  decision: '发言判断',
  media_describe: '看图理解',
  web_search: '联网搜索',
  memory_extract: '记忆整理',
  memory_recall: '记忆检索',
  transcribe: '语音转文字',
  compaction_summary: '上下文压缩',
};

/** Whether a role has settings to show: those of 主对话 are used by the judgment only. */
export function hasRoleOptions(
  role: ModelRole,
  roles: Partial<Record<string, ModelFallbackStep[]>>,
): boolean {
  const isSet = (key: ModelRole) => (roles[key]?.length ?? 0) > 0;
  if (role === 'main') return isSet('main') && isSet('decision');
  return role === 'decision' && isSet('decision');
}

/** What a group sets for a role unlike a new one, for the group's own rows. */
export function optionNotes(
  role: ModelRole,
  { options, roles }: Pick<ModelGroupRow, 'options' | 'roles'>,
): string[] {
  if (!hasRoleOptions(role, roles)) return [];
  const { thinkingChoiceLevels: levels, lookupThinkingFloor: floor, judgmentImageMode } = options;
  const notes: string[] = [];
  if (role === 'main') {
    // One level leaves nothing to choose.
    if (levels.length > 1) notes.push(`判断模型选思考深度：${levels.join('、')}`);
    if (floor !== DEFAULT_MODEL_GROUP_OPTIONS.lookupThinkingFloor) {
      notes.push(floor === null ? '查资料时不提高思考深度' : `查资料时思考至少 ${floor}`);
    }
  }
  if (role === 'decision' && judgmentImageMode === 'raw_image') notes.push('判断时看原图');
  return notes;
}
