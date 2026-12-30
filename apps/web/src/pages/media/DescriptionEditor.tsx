import type { MediaDetailDto } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button, InlineConfirmButton } from '../../components/ui/button.js';
import { Field, Textarea } from '../../components/ui/input.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import { id8, STATUS_TEXT } from './media-view.js';

const MANUAL_MAX_CHARS = 500;

function manualDraftError(text: string): string | null {
  if (/[\r\n]/.test(text)) return '描述只能写一行';
  if (text.trim() !== text) return '描述前后不能有空格';
  return null;
}

/** Which description the box starts with; nothing for one written here, which the label says. */
function shownSourceText(detail: MediaDetailDto): string | undefined {
  const d = detail.description;
  if (d === null) return '还没有描述';
  if (d.fromContentId !== null) {
    return `当前用的是 #${id8(d.fromContentId)} 的${d.source === 'manual' ? '描述' : ' AI 描述'}`;
  }
  switch (d.source) {
    case 'manual':
      return undefined;
    case 'sticker':
      return '当前用的是表情包说明';
    case 'auto':
      return '当前用的是 AI 描述';
  }
}

/**
 * The description the chat shows, editable: the box starts with it, and saving a changed text
 * stores it as this item's manual description.
 */
export function DescriptionEditor({
  detail,
  onEdit,
}: {
  detail: MediaDetailDto;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const shown = detail.manualDescription ?? detail.description?.text ?? '';
  // null until the owner types, so a description that arrives meanwhile shows in the box.
  const [edit, setEdit] = useState<string | null>(null);
  const draft = edit ?? shown;
  const [feedback, setFeedback] = useState<string | null>(null);
  const changed = draft !== shown;
  const draftError = changed ? manualDraftError(draft) : null;
  useUnsavedChanges(changed);

  const saveMut = useMutation({
    mutationFn: ({
      manualDescription,
    }: {
      manualDescription: string | null;
      edit: string | null;
    }) =>
      apiFetch<MediaDetailDto>(`/api/media/${detail.contentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ manualDescription }),
      }),
    onSuccess: (res, sent) => {
      qc.setQueryData(['media', detail.contentId], res);
      // Near copies reuse the text, so other rows and details may change too.
      void qc.invalidateQueries({ queryKey: ['media-list'] });
      void qc.invalidateQueries({
        queryKey: ['media'],
        predicate: (q) => q.queryKey[1] !== detail.contentId,
      });
      setEdit((now) => (now === sent.edit ? null : now));
      setFeedback(sent.manualDescription === null ? '已改回原来的描述' : '描述已保存');
    },
    onError: () => setFeedback(null),
  });

  return (
    <div className="space-y-2">
      <Field
        label="描述"
        hint={shownSourceText(detail)}
        help="改过并保存的描述会代替表情包说明和 AI 描述，显示在给模型看的聊天记录里。看起来相同的图（比如重新压缩过的副本）也会用它。"
      >
        <Textarea
          rows={3}
          maxLength={MANUAL_MAX_CHARS}
          value={draft}
          placeholder="写一行描述"
          aria-invalid={draftError !== null}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
          onChange={(e) => {
            setEdit(e.target.value);
            setFeedback(null);
            onEdit();
          }}
        />
        <div className="flex items-center justify-between gap-3 text-[12px]">
          <span className="text-[var(--color-destructive-fg)]">{draftError}</span>
          <span className="text-[var(--color-graphite)] tabular-nums">
            {draft.length} / {MANUAL_MAX_CHARS}
          </span>
        </div>
      </Field>
      <div className="flex items-center justify-end gap-1.5">
        {detail.manualDescription !== null && (
          <InlineConfirmButton
            confirmLabel="确认还原"
            ariaLabel="删掉这条描述，改回原来的描述"
            disabled={saveMut.isPending}
            onConfirm={() => saveMut.mutate({ manualDescription: null, edit })}
          >
            还原
          </InlineConfirmButton>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={draft === '' || !changed || draftError !== null || saveMut.isPending}
          onClick={() => saveMut.mutate({ manualDescription: draft, edit })}
        >
          {saveMut.isPending ? '保存中…' : '保存'}
        </Button>
      </div>
      {saveMut.isError && <InlineBanner tone="destructive" title={saveMut.error.message} />}
      {feedback && <InlineBanner tone="success" title={feedback} />}
    </div>
  );
}

/** Shown for an item with a file and no description: nothing else retries it until it arrives again. */
export function DescribeAgain({ detail }: { detail: MediaDetailDto }) {
  const qc = useQueryClient();
  const [queued, setQueued] = useState(false);
  const describeMut = useMutation({
    mutationFn: () =>
      apiFetch<MediaDetailDto>(`/api/media/${detail.contentId}/describe`, { method: 'POST' }),
    onSuccess: (res) => {
      qc.setQueryData(['media', detail.contentId], res);
      void qc.invalidateQueries({ queryKey: ['media-list'] });
      setQueued(true);
    },
    onError: () => setQueued(false),
  });

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-[var(--color-graphite)]">
          {detail.describeStatus === 'failed' ? '上次 AI 描述失败了。' : '还没有 AI 描述。'}
        </p>
        <Button size="sm" disabled={describeMut.isPending} onClick={() => describeMut.mutate()}>
          {describeMut.isPending ? '提交中…' : '重新描述'}
        </Button>
      </div>
      {describeMut.isError && <InlineBanner tone="destructive" title={describeMut.error.message} />}
      {queued && <InlineBanner tone="success" title="已经排进描述队列，过一会儿刷新看看" />}
    </div>
  );
}

/** How the item is doing, by the description the chat shows. */
export function DescriptionState({ detail }: { detail: MediaDetailDto }) {
  if (detail.description !== null) return <StatusDot tone="success" label={STATUS_TEXT.ok} />;
  const failed = detail.describeStatus === 'failed' || detail.describeStatus === 'unsupported';
  return (
    <StatusDot
      tone={failed ? 'destructive' : 'neutral'}
      label={failed ? STATUS_TEXT.failed : STATUS_TEXT.none}
    />
  );
}
