import { PROVIDER_PRESETS, type ProviderPreset, searchServiceOf, unusedName } from '@eku-pi/shared';
import type { ProviderRow } from '../../api/responses.js';

/** What the form of a new or an edited service holds. */
export interface ServiceDraft {
  kind: ProviderRow['kind'];
  name: string;
  baseUrl: string;
  modelsUrl: string;
  sessionHeader: string;
  /** Not shown: a preset's own, or left alone on an edit. */
  extraHeaders: Record<string, string>;
  secretSource: ProviderRow['secretSource'];
  envVarName: string;
  /** Empty on an edit keeps the stored key. */
  secret: string;
}

const isSearch = (p: ProviderPreset) => searchServiceOf(p.kind) !== null;

/** Everything that can be added, models first. */
export const SERVICE_CHOICES: ReadonlyArray<{ value: string; label: string; hint?: string }> = [
  ...PROVIDER_PRESETS.filter((p) => !isSearch(p)).map((p) => ({
    value: p.id,
    label: p.label,
    ...(p.kind === 'typesafe' ? { hint: '发言判断' } : {}),
  })),
  // Without a preset: the owner names it and enters its address.
  { value: 'other', label: '其他 OpenAI 兼容服务' },
  ...PROVIDER_PRESETS.filter(isSearch).map((p) => ({ value: p.id, label: p.label, hint: '搜索' })),
];

/** The form of a new service, filled with everything that is known about it. */
export function newServiceDraft(
  choiceId: string,
  existing: ReadonlyArray<Pick<ProviderRow, 'name' | 'envVarName'>>,
): ServiceDraft {
  const preset = PROVIDER_PRESETS.find((p) => p.id === choiceId);
  if (!preset) {
    return {
      kind: 'openai_compat',
      name: '',
      baseUrl: '',
      modelsUrl: '',
      sessionHeader: '',
      extraHeaders: {},
      secretSource: 'env',
      envVarName: '',
      secret: '',
    };
  }
  return {
    kind: preset.kind,
    name: unusedName(
      preset.label,
      existing.map((p) => p.name),
    ),
    baseUrl: preset.baseUrl ?? '',
    modelsUrl: preset.modelsUrl ?? '',
    sessionHeader: preset.sessionHeader ?? '',
    extraHeaders: preset.extraHeaders ?? {},
    secretSource: preset.envVarName === null ? 'none' : 'env',
    envVarName: preset.envVarName === null ? '' : unusedEnvVar(preset.envVarName, existing),
    secret: '',
  };
}

function unusedEnvVar(
  name: string,
  existing: ReadonlyArray<Pick<ProviderRow, 'envVarName'>>,
): string {
  return unusedName(
    name,
    existing.flatMap((p) => p.envVarName ?? []),
    '_',
  );
}

/** The usual variable for a service of this name; empty when the name has no Latin letters. */
function usualEnvVar(serviceName: string): string {
  const words = serviceName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^[_\d]+|_+$/g, '');
  return words === '' ? '' : `${words}_API_KEY`;
}

/** Renames a new service. Its variable follows until the owner enters one of their own. */
export function renameNewService(draft: ServiceDraft, name: string): ServiceDraft {
  const follows = draft.envVarName === usualEnvVar(draft.name);
  return { ...draft, name, ...(follows ? { envVarName: usualEnvVar(name) } : {}) };
}

export function draftOfService(prov: ProviderRow): ServiceDraft {
  return {
    kind: prov.kind,
    name: prov.name,
    baseUrl: prov.baseUrl ?? '',
    modelsUrl: prov.modelsUrl ?? '',
    sessionHeader: prov.sessionHeader ?? '',
    extraHeaders: prov.extraHeaders,
    secretSource: prov.secretSource,
    envVarName: prov.envVarName ?? '',
    secret: '',
  };
}

/** Whether the address is entered at all; the other services have one of their own. */
export function entersAddress(kind: ProviderRow['kind']): boolean {
  return kind === 'openai_compat' || kind === 'searxng';
}

/** The fields the form shows for this kind; the others keep what the row has. */
function editedFields(draft: ServiceDraft): Record<string, unknown> {
  return {
    name: draft.name.trim(),
    ...(entersAddress(draft.kind) ? { baseUrl: draft.baseUrl.trim() || null } : {}),
    ...(draft.kind === 'openai_compat'
      ? {
          modelsUrl: draft.modelsUrl.trim() || null,
          sessionHeader: draft.sessionHeader.trim() || null,
        }
      : {}),
    secretSource: draft.secretSource,
    ...(draft.secretSource === 'env' ? { envVarName: draft.envVarName.trim() } : {}),
    // Sent as typed: the server refuses a key with surrounding whitespace.
    ...(draft.secretSource === 'inline' && draft.secret !== '' ? { secret: draft.secret } : {}),
  };
}

export function createBody(draft: ServiceDraft): Record<string, unknown> {
  return { ...editedFields(draft), kind: draft.kind, extraHeaders: draft.extraHeaders };
}

export const updateBody = editedFields;
