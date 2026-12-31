import {
  type FileAdded,
  formatAbsoluteTimestamp,
  SHARED_PLACE,
  type WakeupDto,
} from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { type PlacedFile, toPlace } from '../../api/files.js';
import { AttachButton } from '../../components/AttachButton.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { UploadStatus, useUpload } from '../../components/upload.js';
import { useFileDrop } from '../../components/use-file-drop.js';
import {
  fileInPrompt,
  LOCAL_DATE_TIME,
  LOCAL_DATE_TIME_ERROR,
  wakeupPatch,
} from './wakeup-view.js';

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
            body: JSON.stringify({ entityId, at: draft.at, prompt: draft.prompt.trim() }),
          }),
    onSuccess: (row) =>
      onDone(
        wakeup
          ? `${row.label} 已修改`
          : `已新建 ${row.label}，${formatAbsoluteTimestamp(new Date(row.fireAt), timeZone)} 唤醒`,
      ),
  });
  const promptRef = useRef<HTMLInputElement>(null);
  const { uploading, upload } = useUpload();
  /** What the prompt says of files that only the picked chat has. */
  const [ownFiles, setOwnFiles] = useState<readonly string[]>([]);
  const needsChat = ownFiles.some((named) => draft.prompt.includes(named));
  const nameFile = (file: Pick<PlacedFile, 'place' | 'path'>) => {
    const named = fileInPrompt(file);
    if (file.place !== SHARED_PLACE) setOwnFiles((before) => [...before, named]);
    // What was typed in the meantime stays.
    setDraft((now) => ({ ...now, prompt: `${now.prompt}${named} ` }));
  };
  const attachMut = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) {
        const added = await upload<FileAdded>(toPlace(SHARED_PLACE, file, { existing: 'number' }));
        if (added === null) return;
        nameFile({ place: SHARED_PLACE, path: added.path });
      }
    },
  });
  const canAttach = entityId !== '' && !attachMut.isPending;
  const drop = useFileDrop(canAttach ? attachMut.mutate : null);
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
          <Field
            label="对话"
            hint={needsChat ? '提示里用了这个对话工作区里的文件，不能换成别的对话。' : undefined}
          >
            <Select
              ariaLabel="对话"
              value={entityId}
              options={entities}
              placeholder="还没有对话接入"
              disabled={entities.length === 0 || needsChat}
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
          hint="到点时角色会看到这句话。加了附件的话，写清楚要拿它做什么，如 把 /shared/新年.png 发出来。"
        >
          <div
            {...drop.dropProps}
            className={`flex gap-1.5 rounded-[var(--radius-control)] ${
              drop.over ? 'outline-2 outline-offset-2 outline-[var(--color-ring)]' : ''
            }`}
          >
            <Input
              ref={promptRef}
              aria-label="提示"
              value={draft.prompt}
              placeholder="如 提醒大家今晚八点开黑"
              required
              onChange={(e) => edit({ prompt: e.target.value })}
            />
            <AttachButton
              entityId={entityId}
              align="right"
              className="shrink-0"
              title="添加附件，也可以拖到输入框里"
              disabled={!canAttach}
              onUpload={attachMut.mutate}
              onChosen={(files) => {
                for (const file of files) nameFile(file);
                promptRef.current?.focus();
              }}
            />
          </div>
        </Field>
        {uploading && <UploadStatus state={uploading} working="已传完，正在放进共享区域" />}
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
