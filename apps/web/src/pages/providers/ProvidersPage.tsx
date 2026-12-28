import { searchServiceOf } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { ProviderRow } from '../../api/responses.js';
import { DetailFrame, DetailPane, useDetailPane } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Field } from '../../components/ui/input.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { Select } from '../../components/ui/select.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { ModelList, type NewModel } from './ModelList.js';
import { ServiceForm } from './ServiceForm.js';
import { addressOf, ServiceTable, ServiceTile } from './ServiceTable.js';
import {
  createBody,
  draftOfService,
  newServiceDraft,
  renameNewService,
  SERVICE_CHOICES,
  type ServiceDraft,
  updateBody,
} from './service-draft.js';

interface Notice {
  tone: 'success' | 'warning' | 'destructive';
  title: string;
}

const syncModels = (id: string) =>
  apiFetch<{ synced: number }>(`/api/providers/${id}/sync-models`, { method: 'POST' });

export function ProvidersPage() {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [form, setForm] = useState<'new' | { id: string } | null>(null);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<ProviderRow | null>(null);
  const pane = useDetailPane({ beside: false, onClose: () => setForm(null) });
  const openForm = (next: 'new' | { id: string }) => {
    setNotice(null);
    setForm(next);
    pane.show();
  };
  const toggleModels = (id: string) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const providersQ = useQuery({
    queryKey: ['providers'],
    queryFn: () => apiFetch<{ providers: ProviderRow[] }>('/api/providers'),
  });
  const services = providersQ.data?.providers ?? [];

  const refresh = () => qc.invalidateQueries({ queryKey: ['providers'] });
  const succeed = (title: string) => {
    setNotice({ tone: 'success', title });
    void refresh();
  };
  const fail = (e: Error) => setNotice({ tone: 'destructive', title: e.message });

  const syncMut = useMutation({
    mutationFn: (prov: ProviderRow) => syncModels(prov.id),
    onSuccess: (res, prov) => succeed(`已同步「${prov.name}」的 ${res.synced} 个模型`),
    onError: fail,
  });
  const toggleMut = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      apiFetch(`/api/providers/${input.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: input.enabled }),
      }),
    onSuccess: () => void refresh(),
    onError: fail,
  });
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/providers/${id}`, { method: 'DELETE' }),
    onSuccess: () => succeed('服务已删除'),
    onError: fail,
    onSettled: () => setDeleteTarget(null),
  });
  const addModelMut = useMutation({
    mutationFn: ({ providerId, model }: { providerId: string; model: NewModel }) =>
      apiFetch(`/api/providers/${providerId}/models`, {
        method: 'POST',
        body: JSON.stringify({
          modelId: model.modelId.trim(),
          displayName: model.displayName.trim() || model.modelId.trim(),
          category: model.category,
        }),
      }),
    onSuccess: () => succeed('已添加模型'),
    onError: fail,
  });
  const removeModelMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/models/${id}`, { method: 'DELETE' }),
    onSuccess: () => void refresh(),
    onError: fail,
  });

  const editing =
    form === null || form === 'new' ? undefined : services.find((p) => p.id === form.id);
  const addButton = (
    <Button variant="primary" onClick={() => openForm('new')}>
      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
      添加服务
    </Button>
  );
  const groups = [
    { title: '模型服务', services: services.filter((p) => searchServiceOf(p.kind) === null) },
    { title: '搜索服务', services: services.filter((p) => searchServiceOf(p.kind) !== null) },
  ];

  return (
    <div className="page-stack">
      <PageHeader
        title="服务与密钥"
        description="每个服务使用一个密钥。同一家有多个密钥时，分别添加成多个服务。"
        actions={services.length > 0 && addButton}
      />

      {notice && (
        <InlineBanner
          tone={notice.tone}
          title={notice.title}
          action={
            <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>
              关闭
            </Button>
          }
        />
      )}

      {providersQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : providersQ.isError ? (
        <InlineBanner tone="destructive" title={providersQ.error.message} />
      ) : services.length === 0 ? (
        <Frame>
          <EmptyState
            title="还没有服务"
            description="添加模型服务后，就可以在「模型组合」里选它的模型。"
            action={addButton}
          />
        </Frame>
      ) : (
        groups.map(
          (group) =>
            group.services.length > 0 && (
              <ServiceTable
                key={group.title}
                title={group.title}
                services={group.services}
                openIds={openIds}
                syncingId={syncMut.isPending ? syncMut.variables.id : null}
                onToggleModels={toggleModels}
                onEdit={(prov) => openForm({ id: prov.id })}
                onSync={(prov) => syncMut.mutate(prov)}
                onToggle={(prov, enabled) => toggleMut.mutate({ id: prov.id, enabled })}
                onDelete={setDeleteTarget}
              >
                {(prov) => (
                  <ModelList
                    prov={prov}
                    addBusy={addModelMut.isPending}
                    onAdd={(model) => addModelMut.mutateAsync({ providerId: prov.id, model })}
                    onRemove={(id) => removeModelMut.mutate(id)}
                    onSaved={() => succeed('模型参数已保存，下一轮对话生效')}
                  />
                )}
              </ServiceTable>
            ),
        )
      )}

      {form !== null && (form === 'new' || editing) && (
        <DetailPane pane={pane}>
          {editing ? (
            <EditService
              prov={editing}
              onCancel={pane.close}
              onSaved={() => {
                succeed('服务已更新');
                pane.close();
              }}
            />
          ) : (
            <AddService
              services={services}
              onCancel={pane.close}
              onDone={(result) => {
                setNotice(result);
                void refresh();
                pane.close();
              }}
            />
          )}
        </DetailPane>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`删除服务「${deleteTarget?.name ?? ''}」？`}
        description="关联的模型列表会一并清除，引用该服务的模型组合将无法继续调用。"
        confirmLabel="删除服务"
        busy={deleteMut.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteMut.mutate(deleteTarget.id);
        }}
      />
    </div>
  );
}

/** The form of a new service: which one is chosen first, and fills in the rest. */
function AddService({
  services,
  onDone,
  onCancel,
}: {
  services: readonly ProviderRow[];
  onDone: (result: Notice) => void;
  onCancel: () => void;
}) {
  const [choice, setChoice] = useState(SERVICE_CHOICES[0]?.value ?? '');
  const [draft, setDraft] = useState<ServiceDraft>(() => newServiceDraft(choice, services));
  const [error, setError] = useState<string | null>(null);
  useUnsavedChanges(JSON.stringify(draft) !== JSON.stringify(newServiceDraft(choice, services)));

  const addMut = useMutation({
    mutationFn: async (): Promise<Notice> => {
      const { id } = await apiFetch<{ id: string }>('/api/providers', {
        method: 'POST',
        body: JSON.stringify(createBody(draft)),
      });
      try {
        const { synced } = await syncModels(id);
        return {
          tone: 'success',
          title: `已添加服务「${draft.name.trim()}」，同步了 ${synced} 个模型`,
        };
      } catch (err) {
        return {
          tone: 'warning',
          title: `服务已添加，但没有取到模型列表：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    onSuccess: onDone,
    onError: (e) => setError(e.message),
  });

  return (
    <DetailFrame title="添加服务" description="添加后会自动同步它的模型列表。">
      <ServiceForm
        key={choice}
        draft={draft}
        onChange={setDraft}
        onRename={(name) => setDraft(renameNewService(draft, name))}
        choice={
          <Field label="服务">
            <Select
              ariaLabel="服务"
              value={choice}
              onChange={(v) => {
                setChoice(v);
                setDraft(newServiceDraft(v, services));
              }}
              options={[...SERVICE_CHOICES]}
            />
          </Field>
        }
        submitLabel={addMut.isPending ? '添加中…' : '添加服务'}
        busy={addMut.isPending}
        onSubmit={() => addMut.mutate()}
        onCancel={onCancel}
        error={error}
      />
    </DetailFrame>
  );
}

function EditService({
  prov,
  onCancel,
  onSaved,
}: {
  prov: ProviderRow;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<ServiceDraft>(() => draftOfService(prov));
  useUnsavedChanges(JSON.stringify(draft) !== JSON.stringify(draftOfService(prov)));
  const saveMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/providers/${prov.id}`, {
        method: 'PATCH',
        body: JSON.stringify(updateBody(draft)),
      }),
    onSuccess: onSaved,
  });
  return (
    <DetailFrame
      status="编辑服务"
      title={prov.name}
      description={addressOf(prov)}
      avatar={<ServiceTile name={prov.name} />}
    >
      <ServiceForm
        draft={draft}
        onChange={setDraft}
        keepsKey={prov.secretSource === 'inline'}
        submitLabel={saveMut.isPending ? '保存中…' : '保存'}
        busy={saveMut.isPending}
        onSubmit={() => saveMut.mutate()}
        onCancel={onCancel}
        error={saveMut.isError ? saveMut.error.message : null}
      />
    </DetailFrame>
  );
}
