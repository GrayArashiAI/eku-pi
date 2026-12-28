import type { StickerUploadResponse } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { StickerPackRow } from '../../api/responses.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { Button } from '../../components/ui/button.js';
import { Field, FilePicker, Input, Textarea } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { InlineBanner } from '../../components/ui/status.js';
import { type Notice, nextShortCode, uploadNotices } from './sticker-view.js';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** The chosen picture before it is uploaded, to look at while describing it. */
function ChosenPicture({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  return (
    <div className="flex justify-center h-32 rounded-[var(--radius-control)] bg-[var(--color-paper)] shadow-raised p-2">
      {url !== null && <img src={url} alt="" className="max-w-full h-full object-contain" />}
    </div>
  );
}

export function AddStickerForm({
  pack,
  packs,
}: {
  pack: StickerPackRow;
  packs: readonly StickerPackRow[];
}) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [description, setDescription] = useState('');
  // A typed code belongs to the pack it was typed for; otherwise the next free one is offered.
  const [typed, setTyped] = useState<{ packId: string; code: string } | null>(null);
  const shortCode = typed?.packId === pack.id ? typed.code : nextShortCode(pack, packs);
  const [notices, setNotices] = useState<Notice[]>([]);

  const addMut = useMutation({
    mutationFn: async (input: { packId: string; file: File }) =>
      apiFetch<StickerUploadResponse>(`/api/sticker-packs/${input.packId}/stickers`, {
        method: 'POST',
        body: JSON.stringify({
          shortCode: shortCode.trim(),
          description: description.trim(),
          fileBase64: await fileToBase64(input.file),
        }),
      }),
    onMutate: () => setNotices([]),
    onSuccess: async (res) => {
      setNotices(uploadNotices(res));
      setFile(null);
      setDescription('');
      await qc.invalidateQueries({ queryKey: ['sticker-packs'] });
      setTyped(null);
    },
  });

  return (
    <Frame title={`添加到「${pack.name}」`}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (file) addMut.mutate({ packId: pack.id, file });
        }}
      >
        <Field label="图片" hint="支持 GIF、PNG、JPG 和 WebP。">
          <FilePicker
            file={file}
            accept="image/gif,image/png,image/jpeg,image/webp"
            placeholder="选择图片"
            onChange={setFile}
          />
        </Field>
        {file && <ChosenPicture file={file} />}
        <Field label="编号">
          <Input
            aria-label="编号"
            value={shortCode}
            maxLength={64}
            onChange={(e) => setTyped({ packId: pack.id, code: e.target.value })}
            required
          />
        </Field>
        <Field label="说明">
          <Textarea
            aria-label="说明"
            rows={2}
            value={description}
            maxLength={1000}
            placeholder="在做什么，是什么心情"
            onChange={(e) => setDescription(e.target.value)}
            required
          />
        </Field>
        {addMut.isError && <InlineBanner tone="destructive" title={addMut.error.message} />}
        {notices.map((n) => (
          <InlineBanner key={n.title} tone={n.tone} title={n.title} />
        ))}
        <Button
          type="submit"
          variant="primary"
          className="w-full"
          disabled={
            file === null ||
            shortCode.trim() === '' ||
            description.trim() === '' ||
            addMut.isPending
          }
        >
          {addMut.isPending ? '上传中…' : '添加表情'}
        </Button>
      </form>
    </Frame>
  );
}

function PackFields({
  name,
  note,
  onName,
  onNote,
}: {
  name: string;
  note: string;
  onName: (v: string) => void;
  onNote: (v: string) => void;
}) {
  return (
    <>
      <Field label="名称">
        <Input
          aria-label="名称"
          value={name}
          maxLength={120}
          onChange={(e) => onName(e.target.value)}
          required
        />
      </Field>
      <Field label="备注">
        <Input
          aria-label="备注"
          value={note}
          maxLength={1000}
          placeholder="里面是什么表情"
          onChange={(e) => onNote(e.target.value)}
          required
        />
      </Field>
    </>
  );
}

export function NewPackForm({ onCreated }: { onCreated: (packId: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const createMut = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string }>('/api/sticker-packs', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), description: note.trim() }),
      }),
    onSuccess: async (res) => {
      setName('');
      setNote('');
      await qc.invalidateQueries({ queryKey: ['sticker-packs'] });
      onCreated(res.id);
    },
  });
  return (
    <Frame title="新建表情包">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          createMut.mutate();
        }}
      >
        <PackFields name={name} note={note} onName={setName} onNote={setNote} />
        {createMut.isError && <InlineBanner tone="destructive" title={createMut.error.message} />}
        <Button
          type="submit"
          className="w-full"
          disabled={name.trim() === '' || note.trim() === '' || createMut.isPending}
        >
          新建
        </Button>
      </form>
    </Frame>
  );
}

export function ImportPackForm({ onImported }: { onImported: (packId: string) => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const importMut = useMutation({
    mutationFn: (zip: File) =>
      apiFetch<{ id: string; stickerCount: number }>('/api/sticker-packs/import', {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: zip,
      }),
    onSuccess: async (res) => {
      setFile(null);
      await qc.invalidateQueries({ queryKey: ['sticker-packs'] });
      onImported(res.id);
    },
  });
  return (
    <Frame title="导入表情包" help="选择从 Eku π 导出的压缩包，导入后是一个新的表情包。">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (file) importMut.mutate(file);
        }}
      >
        <FilePicker
          file={file}
          accept=".zip,application/zip"
          placeholder="选择 .zip 文件"
          onChange={setFile}
        />
        {importMut.isError && <InlineBanner tone="destructive" title={importMut.error.message} />}
        {importMut.isSuccess && file === null && (
          <InlineBanner
            tone="success"
            title={`已导入 ${importMut.data.stickerCount} 个表情，在「启用」里打开后角色才能发。`}
          />
        )}
        <Button type="submit" className="w-full" disabled={file === null || importMut.isPending}>
          {importMut.isPending ? '导入中…' : '导入'}
        </Button>
      </form>
    </Frame>
  );
}

export function EditPackForm({ pack, onClose }: { pack: StickerPackRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(pack.name);
  const [note, setNote] = useState(pack.description);
  const saveMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sticker-packs/${pack.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim(), description: note.trim() }),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['sticker-packs'] });
      onClose();
    },
  });
  return (
    <DetailFrame title={`编辑「${pack.name}」`}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
      >
        <PackFields name={name} note={note} onName={setName} onNote={setNote} />
        {saveMut.isError && <InlineBanner tone="destructive" title={saveMut.error.message} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={name.trim() === '' || note.trim() === '' || saveMut.isPending}
          >
            保存
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}
