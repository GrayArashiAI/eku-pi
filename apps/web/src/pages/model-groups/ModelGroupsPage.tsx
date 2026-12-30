import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { ModelGroupRow, ProviderRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { GroupCard } from './GroupCard.js';
import { type EditorSource, GroupEditor } from './GroupEditor.js';

export function ModelGroupsPage() {
  const qc = useQueryClient();
  const editorRef = useRef<HTMLDivElement>(null);

  /** A new key gives a fresh form. */
  const [editor, setEditor] = useState<{ key: number; open: boolean; source: EditorSource | null }>(
    {
      key: 0,
      open: false,
      source: null,
    },
  );
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ModelGroupRow | null>(null);

  const mgQ = useQuery({
    queryKey: ['model-groups'],
    queryFn: () => apiFetch<{ modelGroups: ModelGroupRow[] }>('/api/model-groups'),
  });
  const provQ = useQuery({
    queryKey: ['providers'],
    queryFn: () => apiFetch<{ providers: ProviderRow[] }>('/api/providers'),
  });
  const savedGroups = mgQ.data?.modelGroups ?? [];

  const openEditor = (source: EditorSource | null) => {
    setEditor((prev) => ({ key: prev.key + 1, open: true, source }));
    setSavedMsg(null);
    setError(null);
    setTimeout(() => editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40);
  };

  const closeEditor = () => setEditor((prev) => ({ key: prev.key + 1, open: false, source: null }));

  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/model-groups/${id}`, { method: 'DELETE' }),
    onSuccess: (_d, deletedId) => {
      if (editor.source?.copy === false && editor.source.group.id === deletedId) {
        closeEditor();
      }
      setError(null);
      setSavedMsg('模型组合已删除');
      void qc.invalidateQueries({ queryKey: ['model-groups'] });
    },
    onError: (e) => setError(e.message),
    onSettled: () => setDeleteTarget(null),
  });

  const showForm = editor.open || (mgQ.isSuccess && savedGroups.length === 0);

  return (
    <div className="page-stack">
      <PageHeader
        title="模型组合"
        count={mgQ.data && savedGroups.length}
        description="给不同用途分配模型；同一用途添加多个时，限流或出错时会自动换下一个。"
        actions={
          !showForm && (
            <Button variant="primary" onClick={() => openEditor(null)}>
              <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
              新建组合
            </Button>
          )
        }
      />

      {error && <InlineBanner tone="destructive" title={error} />}
      {savedMsg && <InlineBanner tone="success" title={savedMsg} />}

      {showForm && (
        <div ref={editorRef}>
          <GroupEditor
            key={editor.key}
            source={editor.source}
            providers={provQ.data?.providers}
            providersLoading={provQ.isLoading}
            canClose={savedGroups.length > 0}
            onClose={closeEditor}
            onSaved={(message) => {
              setError(null);
              setSavedMsg(message);
            }}
            onError={setError}
          />
        </div>
      )}

      {mgQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : mgQ.isError ? (
        <InlineBanner
          tone="destructive"
          title="模型组合加载失败"
          detail={mgQ.error.message}
          action={
            <Button size="sm" onClick={() => void mgQ.refetch()}>
              重试
            </Button>
          }
        />
      ) : savedGroups.length === 0 ? (
        <Frame>
          <EmptyState title="还没有模型组合" description="在上方搭配好各用途的模型并保存" />
        </Frame>
      ) : (
        <div className="space-y-11">
          {savedGroups.map((mg) => (
            <GroupCard
              key={mg.id}
              group={mg}
              providers={provQ.data?.providers}
              onEdit={() => openEditor({ group: mg, copy: false })}
              onCopy={() => openEditor({ group: mg, copy: true })}
              onDelete={() => setDeleteTarget(mg)}
            />
          ))}
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`删除模型组合「${deleteTarget?.name ?? ''}」？`}
        description="正在使用它的对话接入要先换成别的组合，否则不能删除。"
        confirmLabel="删除组合"
        busy={deleteMut.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteMut.mutate(deleteTarget.id);
        }}
      />
    </div>
  );
}
