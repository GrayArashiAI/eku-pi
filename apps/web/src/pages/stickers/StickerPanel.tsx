import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { PersonasResponse, StickerPackRow, StickerRow } from '../../api/responses.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useInDetailSheet, useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button, InlineConfirmButton } from '../../components/ui/button.js';
import { Field, Input, Textarea } from '../../components/ui/input.js';
import { Select } from '../../components/ui/select.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import { formatBytes, formatShortDay } from '../format.js';
import { StickerPicture } from './StickerPicture.js';
import { sendNote } from './sticker-view.js';

/** Where the sticker went, and whether it can be sent from there. */
function MovedNotice({ pack }: { pack: StickerPackRow }) {
  const personasQ = useQuery({
    queryKey: ['personas'],
    queryFn: () => apiFetch<PersonasResponse>('/api/personas'),
  });
  const unused = personasQ.data?.personas.every((p) => !p.stickerPackIds.includes(pack.id));
  return (
    <InlineBanner
      tone={unused ? 'warning' : 'success'}
      title={`已移到「${pack.name}」`}
      detail={unused ? '这个表情包还没有启用，角色发不了里面的表情。' : undefined}
    />
  );
}

/** One sticker, larger and playing, with its code, description and pack to change. */
export function StickerPanel({
  sticker,
  packs,
  onClose,
}: {
  sticker: StickerRow;
  packs: readonly StickerPackRow[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const inSheet = useInDetailSheet();
  const [packId, setPackId] = useState(sticker.packId);
  const [shortCode, setShortCode] = useState(sticker.shortCode);
  const [description, setDescription] = useState(sticker.description);
  const changed =
    packId !== sticker.packId ||
    shortCode.trim() !== sticker.shortCode ||
    description.trim() !== sticker.description;
  useUnsavedChanges(changed);
  const refresh = () => qc.invalidateQueries({ queryKey: ['sticker-packs'] });

  const saveMut = useMutation({
    mutationFn: async () => {
      await apiFetch(`/api/stickers/${sticker.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          packId,
          shortCode: shortCode.trim(),
          description: description.trim(),
        }),
      });
      return { movedTo: packId === sticker.packId ? null : packId };
    },
    onSuccess: refresh,
  });
  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/stickers/${sticker.id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      await refresh();
      onClose();
    },
  });
  const error = saveMut.error ?? deleteMut.error;
  const movedTo = packs.find((p) => p.id === saveMut.data?.movedTo);

  return (
    <DetailFrame
      title={sticker.shortCode}
      status={inSheet && packs.find((p) => p.id === sticker.packId)?.name}
      action={
        !inSheet && (
          <Button variant="ghost" size="icon" aria-label="关闭" title="关闭" onClick={onClose}>
            <X className="w-4 h-4" strokeWidth={1.75} />
          </Button>
        )
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          deleteMut.reset();
          saveMut.mutate();
        }}
      >
        <div className="flex justify-center rounded-[var(--radius-control)] bg-[var(--color-paper)] shadow-raised p-2">
          <StickerPicture sticker={sticker} play sizePx={208} />
        </div>
        <div className={`grid gap-3 ${packs.length > 1 ? 'grid-cols-2' : ''}`}>
          <Field label="编号">
            <Input
              aria-label="编号"
              value={shortCode}
              maxLength={64}
              onChange={(e) => setShortCode(e.target.value)}
              required
            />
          </Field>
          {packs.length > 1 && (
            <Field label="表情包">
              <Select
                ariaLabel="表情包"
                value={packId}
                options={packs.map((p) => ({ value: p.id, label: p.name }))}
                onChange={setPackId}
              />
            </Field>
          )}
        </div>
        <Field label="说明">
          <Textarea
            aria-label="说明"
            rows={3}
            value={description}
            maxLength={1000}
            onChange={(e) => setDescription(e.target.value)}
            required
          />
        </Field>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12px] leading-[18px]">
          <dt className="text-[var(--color-graphite)]">图片</dt>
          <dd>
            {sticker.mimeType?.replace('image/', '').toUpperCase()}，{formatBytes(sticker.byteSize)}
          </dd>
          <dt className="text-[var(--color-graphite)]">发送</dt>
          <dd>
            {sticker.sendable === false ? (
              <StatusDot tone="warning" label={sendNote(sticker)} />
            ) : (
              sendNote(sticker)
            )}
          </dd>
          <dt className="text-[var(--color-graphite)]">发过</dt>
          <dd className="tabular-nums">
            {sticker.sentCount} 次
            {sticker.lastSentAt !== null && `，最近 ${formatShortDay(sticker.lastSentAt)}`}
          </dd>
        </dl>
        {movedTo && !changed && <MovedNotice pack={movedTo} />}
        {error && <InlineBanner tone="destructive" title={error.message} />}
        <div className="flex items-center justify-between gap-2">
          <InlineConfirmButton
            ariaLabel="删除表情"
            disabled={deleteMut.isPending}
            onConfirm={() => {
              saveMut.reset();
              deleteMut.mutate();
            }}
          >
            删除
          </InlineConfirmButton>
          <Button
            type="submit"
            variant="primary"
            disabled={
              !changed || shortCode.trim() === '' || description.trim() === '' || saveMut.isPending
            }
          >
            {saveMut.isSuccess && !changed ? '已保存' : '保存'}
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}
