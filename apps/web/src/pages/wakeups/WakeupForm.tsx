import { formatAbsoluteTimestamp, type WakeupDto, type WorkspaceFileAdded } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { Paperclip } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { toWorkspace } from '../../api/workspace.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { UploadStatus, useUpload } from '../../components/upload.js';
import { useFileDrop } from '../../components/use-file-drop.js';
import { LOCAL_DATE_TIME, LOCAL_DATE_TIME_ERROR, wakeupPatch } from './wakeup-view.js';

/** The time and the prompt of a new wakeup, or of the one that is edited. */
export function WakeupForm({
  wakeup,
  entities,
  timeZone,
  onClose,
  onDone,
}: {
  wakeup: WakeupDto | null;
  entities: SelectOption[];
  timeZone: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const saved = wakeup
    ? { at: formatAbsoluteTimestamp(new Date(wakeup.fireAt), timeZone), prompt: wakeup.prompt }
    : { at: '', prompt: '' };
  const [draft, setDraft] = useState(saved);
  const [entityId, setEntityId] = useState(wakeup?.entityId ?? entities[0]?.value ?? '');
  const [timeError, setTimeError] = useState(false);
  const patch = wakeupPatch(saved, draft);
  useUnsavedChanges(patch !== null);

  const saveMut = useMutation({
    mutationFn: () =>
      wakeup
        ? apiFetch<WakeupDto>(`/api/wakeups/${wakeup.id}`, {
            method: 'PATCH',
            body: JSON.stringify(patch),
          })
        : apiFetch<WakeupDto>('/api/wakeups', {
            method: 'POST',
            body: JSON.stringify({ entityId, ...draft }),
          }),
    onSuccess: (row) =>
      onDone(
        wakeup
          ? `${row.label} 已修改`
          : `已新建 ${row.label}，${formatAbsoluteTimestamp(new Date(row.fireAt), timeZone)} 唤醒`,
      ),
  });
  const pickerRef = useRef<HTMLInputElement>(null);
  const { uploading, upload } = useUpload();
  /** Files are in the workspace of the chat that was picked, which then stays the one. */
  const [hasFiles, setHasFiles] = useState(false);
  const attachMut = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) {
        const added = await upload<WorkspaceFileAdded>(
          toWorkspace(entityId, file, { existing: 'number' }),
        );
        if (added === null) return;
        setHasFiles(true);
        // What was typed in the meantime stays.
        setDraft((now) => ({ ...now, prompt: `${now.prompt}工作区里的 ${added.path} ` }));
      }
    },
  });
  const attach = (files: File[]) => {
    if (files.length > 0) attachMut.mutate(files);
  };
  const canAttach = entityId !== '' && !attachMut.isPending;
  const drop = useFileDrop(canAttach ? attach : null);
  const error = timeError
    ? LOCAL_DATE_TIME_ERROR
    : (saveMut.error?.message ?? attachMut.error?.message ?? null);
  const edit = (fields: Partial<typeof saved>) => {
    setDraft((now) => ({ ...now, ...fields }));
    setTimeError(false);
    // Clears an error. A request under way stays, or the buttons it disables would work again.
    if (saveMut.isError) saveMut.reset();
    if (attachMut.isError) attachMut.reset();
  };

  return (
    <DetailFrame
      status={wakeup && '编辑唤醒'}
      title={wakeup ? wakeup.label : '新建唤醒'}
      description={
        wakeup
          ? entities.find((e) => e.value === wakeup.entityId)?.label
          : '不受数量限制，但会占用角色的待唤醒名额。角色关了定时唤醒时，到点也照常唤醒。'
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (LOCAL_DATE_TIME.test(draft.at)) saveMut.mutate(undefined, { onSuccess: onClose });
          else setTimeError(true);
        }}
      >
        {!wakeup && (
          <Field label="对话">
            <Select
              ariaLabel="对话"
              value={entityId}
              options={entities}
              placeholder="还没有对话接入"
              disabled={entities.length === 0 || attachMut.isPending || hasFiles}
              onChange={setEntityId}
            />
          </Field>
        )}
        <Field
          label="时间"
          hint={`按 ${timeZone}，现在是 ${formatAbsoluteTimestamp(new Date(), timeZone)}`}
        >
          <Input
            aria-label="时间"
            value={draft.at}
            placeholder="YYYY-MM-DD HH:mm"
            spellCheck={false}
            required
            onChange={(e) => edit({ at: e.target.value })}
          />
        </Field>
        <Field
          label="提示"
          hint="到点时角色会看到这句话。加了附件的话，写清楚要拿它做什么，如 把工作区里的 新年.png 发出来。"
        >
          <div
            {...drop.dropProps}
            className={`flex gap-1.5 rounded-[var(--radius-control)] ${
              drop.over ? 'outline-2 outline-offset-2 outline-[var(--color-ring)]' : ''
            }`}
          >
            <Input
              aria-label="提示"
              value={draft.prompt}
              placeholder="如 提醒大家今晚八点开黑"
              required
              onChange={(e) => edit({ prompt: e.target.value })}
            />
            <input
              ref={pickerRef}
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
              onChange={(e) => {
                attach([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
            <Button
              size="icon"
              className="shrink-0"
              aria-label="添加附件"
              title="添加附件，也可以拖到输入框里"
              disabled={!canAttach}
              onClick={() => pickerRef.current?.click()}
            >
              <Paperclip className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        </Field>
        {uploading && <UploadStatus state={uploading} working="已传完，正在放进工作区" />}
        {error && <InlineBanner tone="destructive" title={error} />}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={entityId === '' || patch === null || saveMut.isPending || attachMut.isPending}
          >
            {wakeup ? '保存' : '新建'}
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}
