import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Pencil } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiFetch, downloadFile } from '../../api/client.js';
import type { PersonaRow, PersonasResponse, StickerPackRow } from '../../api/responses.js';
import { DetailPane, useDetailPager, useDetailPane } from '../../components/DetailPane.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { SearchInput } from '../../components/ui/input.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { SegmentedToggle, Switch } from '../../components/ui/toggle.js';
import { switched } from '../switched.js';
import { AddStickerForm, EditPackForm, ImportPackForm, NewPackForm } from './AddForms.js';
import { StickerGrid } from './StickerGrid.js';
import { StickerPanel } from './StickerPanel.js';
import { matchesSearch } from './sticker-view.js';
import { useStickerPacks } from './use-sticker-packs.js';

/** What the side column shows: the forms that add, one sticker, or the pack's own fields. */
type Side = { kind: 'add' } | { kind: 'sticker'; id: string } | { kind: 'pack' };

/** Which personas may send the pack; the same links 角色设定 edits. */
function PersonaSwitches({ pack }: { pack: StickerPackRow }) {
  const qc = useQueryClient();
  const personasQ = useQuery({
    queryKey: ['personas'],
    queryFn: () => apiFetch<PersonasResponse>('/api/personas'),
  });
  const switchMut = useMutation({
    mutationFn: ({ persona, on }: { persona: PersonaRow; on: boolean }) =>
      apiFetch(`/api/personas/${persona.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          stickerPackIds: switched(persona.stickerPackIds, pack.id, on),
        }),
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['personas'] }),
  });
  const personas = personasQ.data?.personas ?? [];
  const error = switchMut.error ?? personasQ.error;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-7">
        <span className="text-[13px] text-[var(--color-graphite)]">启用</span>
        {personas.map((p) => (
          <Switch
            key={p.id}
            label={p.name}
            checked={p.stickerPackIds.includes(pack.id)}
            disabled={switchMut.isPending}
            onChange={(on) => switchMut.mutate({ persona: p, on })}
          />
        ))}
        {personasQ.isSuccess && personas.length === 0 && (
          <span className="text-[13px] text-[var(--color-graphite)]">还没有角色</span>
        )}
      </div>
      {error && <InlineBanner tone="destructive" title={error.message} />}
    </>
  );
}

function PackActions({
  pack,
  onEdit,
  onDeleted,
}: {
  pack: StickerPackRow;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const exportMut = useMutation({
    mutationFn: () => downloadFile(`/api/sticker-packs/${pack.id}/export`, 'sticker-pack.zip'),
  });
  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/sticker-packs/${pack.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      onDeleted();
      await Promise.all(
        ['sticker-packs', 'personas'].map((key) => qc.invalidateQueries({ queryKey: [key] })),
      );
    },
    onSettled: () => setConfirming(false),
  });
  const error = exportMut.error ?? deleteMut.error;
  const n = pack.stickers.length;
  return (
    <>
      <div className="flex items-center gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          disabled={exportMut.isPending}
          onClick={() => exportMut.mutate()}
        >
          <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
          导出
        </Button>
        <Button size="sm" variant="ghost" onClick={onEdit}>
          <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
          编辑
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
          删除
        </Button>
      </div>
      {error && (
        <div className="basis-full">
          <InlineBanner tone="destructive" title={error.message} />
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={`删除「${pack.name}」？`}
        description={
          n > 0
            ? `里面的 ${n} 个表情会一起删除，不能恢复。想留一份的话可以先导出。`
            : '这个表情包是空的。'
        }
        confirmLabel="删除"
        busy={deleteMut.isPending}
        onConfirm={() => deleteMut.mutate()}
        onClose={() => setConfirming(false)}
      />
    </>
  );
}

export function StickerPacksPage() {
  const [packId, setPackId] = useState<string | null>(null);
  const [side, setSide] = useState<Side>({ kind: 'add' });
  const [search, setSearch] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  const packsQ = useStickerPacks();
  const packs = packsQ.data?.stickerPacks ?? [];
  const pack = packs.find((p) => p.id === packId) ?? packs[0];
  const shown = pack?.stickers.filter((s) => matchesSearch(s, search)) ?? [];
  // Looked up in every pack: a sticker just moved stays open, though its list no longer has it.
  const sticker =
    side.kind === 'sticker'
      ? packs.flatMap((p) => p.stickers).find((s) => s.id === side.id)
      : undefined;

  const openPack = (id: string) => {
    setPackId(id);
    setSearch('');
    setSide({ kind: 'add' });
  };
  const pane = useDetailPane({
    onClose: () => {
      if (side.kind === 'sticker' && pane.isBeside) {
        listRef.current
          ?.querySelector(`[data-detail-item="${side.id}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      setSide({ kind: 'add' });
    },
  });
  const openSide = (next: Side) => {
    setSide(next);
    pane.show();
  };
  const pager = useDetailPager({
    pane,
    items: shown,
    itemId: side.kind === 'sticker' ? side.id : null,
    idOf: (s) => s.id,
    open: (s) => openSide({ kind: 'sticker', id: s.id }),
  });

  const edit =
    pack && sticker ? (
      <StickerPanel key={sticker.id} sticker={sticker} packs={packs} onClose={pane.close} />
    ) : pack && side.kind === 'pack' ? (
      <EditPackForm key={pack.id} pack={pack} onClose={pane.close} />
    ) : null;

  /** A new pack may be ready long after it was asked for: an edit begun meanwhile stays open. */
  const openNewPack = (id: string) => {
    if (edit === null) openPack(id);
  };

  return (
    <div className="page-stack">
      <PageHeader
        title="表情包"
        description="角色按说明挑选表情来发，收到同样的图时也用这里的说明。有改动后，用到这个表情包的对话下一轮会开新会话。"
      />

      {packsQ.isError && (
        <InlineBanner
          tone="destructive"
          title="表情包加载失败"
          detail={packsQ.error.message}
          action={
            <Button size="sm" onClick={() => void packsQ.refetch()}>
              重试
            </Button>
          }
        />
      )}

      {packsQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : packsQ.data === undefined ? null : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_272px] gap-6 items-start">
          <div ref={listRef} className="min-w-0 space-y-4">
            {pack === undefined ? (
              <Frame>
                <EmptyState
                  title="还没有表情包"
                  description="先新建一个表情包，或者导入以前导出的压缩包。"
                />
              </Frame>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="max-w-full overflow-x-auto">
                    <SegmentedToggle
                      ariaLabel="表情包"
                      value={pack.id}
                      options={packs.map((p) => ({
                        value: p.id,
                        label: `${p.name} ${p.stickers.length}`,
                      }))}
                      onChange={openPack}
                    />
                  </div>
                  <PackActions
                    key={pack.id}
                    pack={pack}
                    onEdit={() => openSide({ kind: 'pack' })}
                    onDeleted={() => {
                      setPackId(null);
                      setSide({ kind: 'add' });
                    }}
                  />
                </div>
                <p className="text-[13px] leading-5 text-[var(--color-graphite)] break-words">
                  {pack.description}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <PersonaSwitches key={pack.id} pack={pack} />
                  <SearchInput
                    className="w-full sm:w-48"
                    aria-label="搜索编号或说明"
                    placeholder="搜索编号或说明"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                {shown.length > 0 ? (
                  <Frame body="list">
                    <StickerGrid
                      stickers={shown}
                      selectedId={sticker?.id ?? null}
                      onSelect={(id) =>
                        sticker?.id === id ? pane.close() : openSide({ kind: 'sticker', id })
                      }
                    />
                  </Frame>
                ) : (
                  <Frame>
                    <EmptyState
                      title={pack.stickers.length === 0 ? '还没有表情' : '没有符合的表情'}
                      description={
                        pack.stickers.length === 0
                          ? '选一张图片、写上说明，就能添加第一个。'
                          : '换个词试试。'
                      }
                    />
                  </Frame>
                )}
              </>
            )}
          </div>

          {/* Below lg these forms stand under the list, and an edit opens over the page. Beside it
              they only step back, since one of them may have an upload under way. */}
          <div className={`min-w-0 space-y-6 ${edit !== null && pane.isBeside ? 'hidden' : ''}`}>
            {pack && <AddStickerForm pack={pack} packs={packs} />}
            <NewPackForm onCreated={openNewPack} />
            <ImportPackForm onImported={openNewPack} />
          </div>
          {edit !== null && (
            <DetailPane pane={pane} pager={pager} className="lg:sticky lg:top-6">
              {edit}
            </DetailPane>
          )}
        </div>
      )}
    </div>
  );
}
