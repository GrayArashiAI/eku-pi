import { formatAbsoluteTimestamp, type WakeupDto } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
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
  const error = timeError ? LOCAL_DATE_TIME_ERROR : (saveMut.error?.message ?? null);
  const edit = (fields: Partial<typeof saved>) => {
    setDraft({ ...draft, ...fields });
    setTimeError(false);
    saveMut.reset();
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
          if (LOCAL_DATE_TIME.test(draft.at)) saveMut.mutate();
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
              disabled={entities.length === 0}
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
        <Field label="提示" hint="到点时角色会看到这句话">
          <Input
            aria-label="提示"
            value={draft.prompt}
            placeholder="如 提醒大家今晚八点开黑"
            required
            onChange={(e) => edit({ prompt: e.target.value })}
          />
        </Field>
        {error && <InlineBanner tone="destructive" title={error} />}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={entityId === '' || patch === null || saveMut.isPending}
          >
            {wakeup ? '保存' : '新建'}
          </Button>
        </div>
      </form>
    </DetailFrame>
  );
}
