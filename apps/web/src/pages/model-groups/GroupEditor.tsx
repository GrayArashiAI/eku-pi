import {
  DEFAULT_MODEL_GROUP_OPTIONS,
  type ModelFallbackMode,
  type ModelFallbackStep,
  type ModelGroupOptions,
} from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { ModelGroupRow, ProviderRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { InlineBanner } from '../../components/ui/status.js';
import { hasRoleOptions, savedRoleModes } from './model-group-view.js';
import { RoleEditor } from './RoleEditor.js';
import { RoleOptions } from './RoleOptions.js';
import { CORE_ROLES, type RoleMeta, SECONDARY_ROLES } from './roles.js';

/** What the form starts with: a group to change, a copy of one to save as new, or nothing. */
export interface EditorSource {
  group: ModelGroupRow;
  copy: boolean;
}

function cloneRoles(
  src: Partial<Record<string, ModelFallbackStep[]>>,
): Record<string, ModelFallbackStep[]> {
  const out: Record<string, ModelFallbackStep[]> = {};
  for (const [k, steps] of Object.entries(src)) {
    if (steps && steps.length > 0) {
      out[k] = steps.map((s) => ({ ...s }));
    }
  }
  return out;
}

/** The form of a group. It reads `source` once, so another source needs another key. */
export function GroupEditor({
  source,
  providers,
  providersLoading,
  canClose,
  onClose,
  onSaved,
  onError,
}: {
  source: EditorSource | null;
  /** undefined until they are loaded. */
  providers: readonly ProviderRow[] | undefined;
  providersLoading: boolean;
  canClose: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
  onError: (message: string) => void;
}) {
  const qc = useQueryClient();
  const group = source?.group;
  const editingId = source && !source.copy ? source.group.id : null;
  const [name, setName] = useState(source?.copy ? `${group?.name}（副本）` : (group?.name ?? ''));
  const [description, setDescription] = useState(group?.description ?? '');
  const [roles, setRoles] = useState(() => cloneRoles(group?.roles ?? {}));
  const [roleModes, setRoleModes] = useState<Partial<Record<string, ModelFallbackMode>>>({
    ...group?.roleModes,
  });
  const [options, setOptions] = useState<ModelGroupOptions>(
    group?.options ?? DEFAULT_MODEL_GROUP_OPTIONS,
  );
  const secondaryConfiguredCount = SECONDARY_ROLES.filter(
    (r) => (roles[r.key]?.length ?? 0) > 0,
  ).length;
  const [showMoreRoles, setShowMoreRoles] = useState(secondaryConfiguredCount > 0);
  const services = providers ?? [];

  const syncMut = useMutation({
    mutationFn: async () => {
      const targets = services.filter((p) => p.enabled);
      const results = await Promise.allSettled(
        targets.map((p) => apiFetch(`/api/providers/${p.id}/sync-models`, { method: 'POST' })),
      );
      return results.flatMap((result, i) =>
        result.status === 'rejected'
          ? [`${targets[i]?.name}：${(result.reason as Error).message}`]
          : [],
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['providers'] }),
  });

  const saveMut = useMutation({
    mutationFn: () => {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        roles,
        roleModes: savedRoleModes(roles, roleModes),
        options,
      };
      if (editingId) {
        return apiFetch(`/api/model-groups/${editingId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      }
      return apiFetch('/api/model-groups', { method: 'POST', body: JSON.stringify(payload) });
    },
    onSuccess: () => {
      onSaved(editingId ? '模型组合已更新' : '模型组合已创建');
      void qc.invalidateQueries({ queryKey: ['model-groups'] });
    },
    onError: (e) => onError(e.message),
  });

  const roleEditor = (role: RoleMeta) => (
    <RoleEditor
      key={role.key}
      role={role}
      steps={roles[role.key] ?? []}
      mode={roleModes[role.key] ?? 'fallback'}
      providers={providers}
      providersLoading={providersLoading}
      onSteps={(change) =>
        setRoles((prev) => ({ ...prev, [role.key]: change(prev[role.key] ?? []) }))
      }
      onMode={(mode) => setRoleModes((prev) => ({ ...prev, [role.key]: mode }))}
    >
      {hasRoleOptions(role.key, roles) && (
        <div className="space-y-2.5 pt-0.5">
          <RoleOptions
            role={role.key}
            options={options}
            onChange={(change) => setOptions((prev) => ({ ...prev, ...change }))}
          />
        </div>
      )}
    </RoleEditor>
  );

  return (
    <Frame
      title={editingId ? `编辑：${name || '未命名'}` : '新建模型组合'}
      action={
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={syncMut.isPending || services.length === 0}
            onClick={() => syncMut.mutate()}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${syncMut.isPending ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
            />
            {syncMut.isPending ? '正在同步' : '同步模型'}
          </Button>
          {canClose && (
            <Button size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
          )}
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate(undefined, { onSuccess: onClose });
        }}
      >
        {syncMut.data &&
          (syncMut.data.length === 0 ? (
            <InlineBanner tone="success" title="模型列表已同步" />
          ) : (
            <InlineBanner
              tone="warning"
              title="有服务没有同步成功"
              detail={syncMut.data.join('；')}
            />
          ))}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="名称">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如 日常对话"
              required
            />
          </Field>
          <Field label="备注">
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="选填"
            />
          </Field>
        </div>

        <div className="divide-y divide-[var(--color-divider)] rounded-[var(--radius-chip)] bg-[var(--color-paper)] shadow-raised">
          {CORE_ROLES.map(roleEditor)}
        </div>

        <div className="rounded-[var(--radius-chip)] bg-[var(--color-paper)] shadow-raised overflow-hidden">
          <button
            type="button"
            onClick={() => setShowMoreRoles((v) => !v)}
            className="w-full px-4 py-2.5 hover:bg-[var(--color-layer)] transition-colors flex items-center justify-between gap-2 text-[13px] cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-left text-[var(--color-ink)] font-medium">
              <ChevronRight
                className={`shrink-0 w-3.5 h-3.5 text-[var(--color-graphite)] transition-transform duration-150 ${
                  showMoreRoles ? 'rotate-90' : ''
                }`}
                strokeWidth={1.75}
              />
              <span className="shrink-0">更多用途</span>
              <span className="text-[12px] font-normal text-[var(--color-graphite)]">
                {secondaryConfiguredCount > 0
                  ? `已单独配置 ${secondaryConfiguredCount} 项`
                  : '记忆和上下文压缩默认沿用主对话模型'}
              </span>
            </span>
            <span className="shrink-0 text-[12px] text-[var(--color-graphite)]">
              {showMoreRoles ? '收起' : '展开'}
            </span>
          </button>
          {showMoreRoles && (
            <div className="divide-y divide-[var(--color-divider)] border-t border-[var(--color-hairline)]">
              {SECONDARY_ROLES.map(roleEditor)}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          {canClose && (
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={saveMut.isPending}>
            {editingId ? '保存' : '创建'}
          </Button>
        </div>
      </form>
    </Frame>
  );
}
